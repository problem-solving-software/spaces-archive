import { create } from "@bufbuild/protobuf";
import { TimestampSchema, timestampFromDate } from "@bufbuild/protobuf/wkt";
import { createHash } from "node:crypto";
import type { BridgeDeliveryInvocation, ReportBridgeDeliveryResultRequest,
  ReportBridgeDeliveryResultResponse } from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  BridgeDeliveryInvocationSchema,
  BridgeDeliveryResultSchema,
  ReportBridgeDeliveryResultRequestSchema,
  ReportBridgeDeliveryResultResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import { BridgeState, type Bridge } from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  type ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ConsumeExecutionLeaseResponseSchema,
  type ConsumeExecutionLeaseRequest,
  type ConsumeExecutionLeaseResponse,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { bridgeDeliveryOperationInputSha256 } from "../../shared/ts/bridge-delivery-contract.ts";
import { BridgeConfigurationService } from "./bridge-configuration-service.ts";
import { BridgeTransitionError, BridgeValidationError,
  type StoredBridgeCompletionRow, type StoredBridgeLeaseRow,
} from "./bridge-service-contracts.ts";
import {
  decodeCanonicalMessage,
  decodeSequence,
  encodeSequence,
  MAX_UINT64,
  requireIdempotencyKey,
  requireUid,
  sameBytes,
  sameStream,
  sha256Bytes,
  timestampRequiredDate,
} from "./bridge-service-support.ts";

export class BridgeDeliveryLeaseService extends BridgeConfigurationService {
  consumeExecutionLease(
    request: ConsumeExecutionLeaseRequest,
  ): ConsumeExecutionLeaseResponse {
    requireUid(request.executionLeaseUid, "exl", "execution_lease_uid");
    const transaction = this.database.transaction(() => {
      const row = this.requiredBridgeLease(request.executionLeaseUid);
      if (row.state !== ExecutionLeaseState.ISSUED) {
        throw new BridgeTransitionError("execution_lease_not_issued");
      }
      const lease = decodeCanonicalMessage(
        ExecutionLeaseSchema,
        row.message,
        "execution_lease",
      );
      const invocation = decodeCanonicalMessage(
        BridgeDeliveryInvocationSchema,
        row.invocation,
        "bridge_delivery_invocation",
      );
      if (
        request.workerRef !== lease.workerRef ||
        !sameBytes(request.nonce, lease.nonce) ||
        !sameBytes(request.hostSignature, lease.hostSignature)
      ) {
        throw new BridgeValidationError("execution_lease_consume_binding");
      }
      const now = this.clock();
      if (
        lease.expiresAt === undefined ||
        timestampRequiredDate(lease.expiresAt).getTime() <= now.getTime()
      ) {
        this.database.query(
          `UPDATE bridge_execution_leases SET state = ?
           WHERE execution_lease_uid = ? AND state = ?`,
        ).run(
          ExecutionLeaseState.EXPIRED,
          lease.executionLeaseUid,
          ExecutionLeaseState.ISSUED,
        );
        throw new BridgeTransitionError("execution_lease_expired");
      }
      this.#requireCurrentDeliveryLease(row, lease, invocation);
      const consumedAt = timestampFromDate(now);
      const changed = this.database.query(
        `UPDATE bridge_execution_leases SET state = ?, consumed_at = ?
         WHERE execution_lease_uid = ? AND state = ?`,
      ).run(
        ExecutionLeaseState.CONSUMED,
        canonicalProtoBytes(TimestampSchema, consumedAt),
        lease.executionLeaseUid,
        ExecutionLeaseState.ISSUED,
      );
      if (changed.changes !== 1) {
        throw new BridgeTransitionError("execution_lease_consume_cas");
      }
      return create(ConsumeExecutionLeaseResponseSchema, {
        lease,
        consumedAt,
        state: ExecutionLeaseState.CONSUMED,
        bridgeDeliveryInvocation: invocation,
      });
    });
    return transaction.immediate();
  }

  reportBridgeDeliveryResult(
    request: ReportBridgeDeliveryResultRequest,
  ): ReportBridgeDeliveryResultResponse {
    requireUid(request.executionLeaseUid, "exl", "execution_lease_uid");
    requireUid(request.bridgeUid, "brg", "bridge_uid");
    requireIdempotencyKey(request.idempotencyKey);
    const requestBytes = canonicalProtoBytes(
      ReportBridgeDeliveryResultRequestSchema,
      request,
    );
    const requestSha256 = createHash("sha256").update(requestBytes).digest();
    const resultBytes = request.result === undefined
      ? undefined
      : canonicalProtoBytes(BridgeDeliveryResultSchema, request.result);
    if (
      request.result === undefined ||
      request.source === undefined ||
      request.resultSha256.byteLength !== 32 ||
      !sameBytes(
        request.resultSha256,
        createHash("sha256").update(resultBytes!).digest(),
      )
    ) {
      throw new BridgeValidationError("bridge_delivery_result_digest");
    }
    const result = request.result;
    const transaction = this.database.transaction(() => {
      const replay = this.database.query(
        `SELECT request, response FROM bridge_execution_completions
         WHERE execution_lease_uid = ?`,
      ).get(request.executionLeaseUid) as StoredBridgeCompletionRow | null;
      if (replay !== null) {
        if (!sameBytes(replay.request, requestBytes)) {
          throw new BridgeValidationError("bridge_completion_idempotency_conflict");
        }
        return decodeCanonicalMessage(
          ReportBridgeDeliveryResultResponseSchema,
          replay.response,
          "bridge_delivery_completion",
        );
      }
      const row = this.requiredBridgeLease(request.executionLeaseUid);
      if (row.state !== ExecutionLeaseState.CONSUMED) {
        throw new BridgeTransitionError("execution_lease_not_consumed");
      }
      const lease = decodeCanonicalMessage(
        ExecutionLeaseSchema,
        row.message,
        "execution_lease",
      );
      const invocation = decodeCanonicalMessage(
        BridgeDeliveryInvocationSchema,
        row.invocation,
        "bridge_delivery_invocation",
      );
      if (
        request.idempotencyKey !== `complete:${lease.executionLeaseUid}` ||
        request.bridgeUid !== lease.bridgeUid ||
        request.bridgeUid !== invocation.bridgeUid ||
        request.seq !== invocation.seq ||
        !sameStream(request.source, invocation.source)
      ) {
        throw new BridgeValidationError("bridge_completion_binding");
      }
      const current = this.#requireCurrentDeliveryLease(row, lease, invocation);
      const updated = this.advanceInsideTransaction(
        current,
        invocation.seq,
        result.acknowledged,
      );
      const changed = this.database.query(
        `UPDATE bridge_execution_leases SET state = ?
         WHERE execution_lease_uid = ? AND state = ?`,
      ).run(
        ExecutionLeaseState.COMPLETED,
        lease.executionLeaseUid,
        ExecutionLeaseState.CONSUMED,
      );
      if (changed.changes !== 1) {
        throw new BridgeTransitionError("execution_lease_complete_cas");
      }
      const response = create(ReportBridgeDeliveryResultResponseSchema, {
        bridge: updated,
      });
      this.database.query(
        `INSERT INTO bridge_execution_completions(
           execution_lease_uid, idempotency_key, request_sha256, request,
           result_sha256, response
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        lease.executionLeaseUid,
        request.idempotencyKey,
        requestSha256,
        requestBytes,
        request.resultSha256,
        canonicalProtoBytes(ReportBridgeDeliveryResultResponseSchema, response),
      );
      return response;
    });
    const response = transaction.immediate();
    this.flushLifecycleOutbox();
    this.notify(request.bridgeUid);
    return response;
  }

  findExecutionLease(executionLeaseUid: string): {
    readonly lease: ExecutionLease;
    readonly state: ExecutionLeaseState;
  } | undefined {
    const row = this.database.query(
      `SELECT state, message FROM bridge_execution_leases
       WHERE execution_lease_uid = ?`,
    ).get(executionLeaseUid) as Pick<StoredBridgeLeaseRow, "state" | "message"> | null;
    return row === null ? undefined : {
      lease: decodeCanonicalMessage(ExecutionLeaseSchema, row.message, "execution_lease"),
      state: row.state as ExecutionLeaseState,
    };
  }

  allocateWorkerGeneration(executionLeaseUid: string): bigint {
    requireUid(executionLeaseUid, "exl", "execution_lease_uid");
    const transaction = this.database.transaction(() => {
      const row = this.database.query(
        `SELECT state, worker_generation FROM bridge_execution_leases
         WHERE execution_lease_uid = ?`,
      ).get(executionLeaseUid) as {
        state: number;
        worker_generation: Uint8Array | null;
      } | null;
      if (
        row === null ||
        row.state !== ExecutionLeaseState.ISSUED ||
        row.worker_generation !== null
      ) {
        throw new BridgeTransitionError("worker_generation_allocation");
      }
      const state = this.database.query(
        `SELECT next_generation FROM bridge_worker_generation_state WHERE singleton = 1`,
      ).get() as { next_generation: Uint8Array } | null;
      if (state === null) throw new BridgeValidationError("worker_generation_state");
      const generation = decodeSequence(state.next_generation);
      if (generation < 1n || generation === MAX_UINT64) {
        throw new BridgeValidationError("worker_generation_exhausted");
      }
      const generationBytes = encodeSequence(generation);
      const bound = this.database.query(
        `UPDATE bridge_execution_leases SET worker_generation = ?
         WHERE execution_lease_uid = ? AND state = ? AND worker_generation IS NULL`,
      ).run(
        generationBytes,
        executionLeaseUid,
        ExecutionLeaseState.ISSUED,
      );
      const advanced = this.database.query(
        `UPDATE bridge_worker_generation_state SET next_generation = ?
         WHERE singleton = 1 AND next_generation = ?`,
      ).run(encodeSequence(generation + 1n), generationBytes);
      if (bound.changes !== 1 || advanced.changes !== 1) {
        throw new BridgeTransitionError("worker_generation_cas");
      }
      return generation;
    });
    return transaction.immediate();
  }

  protected issueOrReuseDeliveryLease(
    bridge: Bridge,
    invocation: BridgeDeliveryInvocation,
    purpose: ExecutionLeasePurpose.BRIDGE_WEBHOOK | ExecutionLeasePurpose.BRIDGE_COMMAND,
  ): Uint8Array {
    const transaction = this.database.transaction(() => {
      const current = this.requiredBridge(bridge.bridgeUid);
      if (
        current.state !== BridgeState.ACTIVE ||
        current.revisionCount !== bridge.revisionCount ||
        current.acknowledgedSeq !== bridge.acknowledgedSeq ||
        invocation.seq !== (current.acknowledgedSeq ?? 0n) + 1n
      ) {
        throw new BridgeTransitionError("bridge_delivery_generation");
      }
      const existing = this.database.query(
        `SELECT state, message, invocation, bridge_revision_count, acknowledged_seq,
                worker_generation
         FROM bridge_execution_leases
         WHERE bridge_uid = ? AND source_seq = ?
         ORDER BY rowid DESC LIMIT 1`,
      ).get(bridge.bridgeUid, encodeSequence(invocation.seq)) as StoredBridgeLeaseRow | null;
      if (
        existing !== null &&
        existing.state === ExecutionLeaseState.ISSUED &&
        existing.worker_generation === null
      ) {
        const storedInvocation = decodeCanonicalMessage(
          BridgeDeliveryInvocationSchema,
          existing.invocation,
          "bridge_delivery_invocation",
        );
        if (!sameBytes(
          canonicalProtoBytes(BridgeDeliveryInvocationSchema, storedInvocation),
          canonicalProtoBytes(BridgeDeliveryInvocationSchema, invocation),
        )) {
          throw new BridgeValidationError("bridge_delivery_invocation_conflict");
        }
        return new Uint8Array(existing.message);
      }
      if (
        existing !== null &&
        existing.state === ExecutionLeaseState.ISSUED &&
        existing.worker_generation !== null
      ) {
        const fenced = this.database.query(
          `UPDATE bridge_execution_leases SET state = ?
           WHERE bridge_uid = ? AND source_seq = ? AND state = ?`,
        ).run(
          ExecutionLeaseState.REVOKED,
          bridge.bridgeUid,
          encodeSequence(invocation.seq),
          ExecutionLeaseState.ISSUED,
        );
        if (fenced.changes !== 1) {
          throw new BridgeTransitionError("bridge_delivery_generation_recovery_cas");
        }
      }
      if (existing !== null && existing.state === ExecutionLeaseState.CONSUMED) {
        const fenced = this.database.query(
          `UPDATE bridge_execution_leases SET state = ?
           WHERE execution_lease_uid = (
             SELECT execution_lease_uid FROM bridge_execution_leases
             WHERE bridge_uid = ? AND source_seq = ?
             ORDER BY rowid DESC LIMIT 1
           ) AND state = ?`,
        ).run(
          ExecutionLeaseState.REVOKED,
          bridge.bridgeUid,
          encodeSequence(invocation.seq),
          ExecutionLeaseState.CONSUMED,
        );
        if (fenced.changes !== 1) {
          throw new BridgeTransitionError("bridge_delivery_recovery_cas");
        }
      }
      const purposeRef = purpose === ExecutionLeasePurpose.BRIDGE_WEBHOOK
        ? "BRIDGE_WEBHOOK" as const
        : "BRIDGE_COMMAND" as const;
      const operationInputSha256 = bridgeDeliveryOperationInputSha256({
        bridgeUid: invocation.bridgeUid,
        source: invocation.source!,
        seq: invocation.seq,
        purpose: purposeRef,
        bodySha256: invocation.bodySha256,
        idempotencyKey: invocation.idempotencyKey,
        destination: invocation.destination!,
        headers: invocation.headers,
      });
      const lease = this.leaseIssuer.issue(invocation, operationInputSha256, {
        principalUid: bridge.executionPrincipalUid,
        participantUid: bridge.executionParticipantUid,
        autonomySessionUid: bridge.autonomySessionUid!,
        purpose,
      });
      this.#validateIssuedBridgeLease(lease, bridge, purpose, operationInputSha256);
      const leaseBytes = canonicalProtoBytes(ExecutionLeaseSchema, lease);
      this.database.query(
        `INSERT INTO bridge_execution_leases(
           execution_lease_uid, bridge_uid, source_scope_uid, source_kind,
           source_seq, bridge_revision_count, acknowledged_seq, state,
           message, invocation
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        lease.executionLeaseUid,
        bridge.bridgeUid,
        invocation.source!.scopeUid,
        invocation.source!.kind,
        encodeSequence(invocation.seq),
        encodeSequence(bridge.revisionCount),
        bridge.acknowledgedSeq === undefined ? null : encodeSequence(bridge.acknowledgedSeq),
        ExecutionLeaseState.ISSUED,
        leaseBytes,
        canonicalProtoBytes(BridgeDeliveryInvocationSchema, invocation),
      );
      return leaseBytes;
    });
    return transaction.immediate();
  }

  #validateIssuedBridgeLease(
    lease: ExecutionLease,
    bridge: Bridge,
    purpose: ExecutionLeasePurpose.BRIDGE_WEBHOOK | ExecutionLeasePurpose.BRIDGE_COMMAND,
    operationInputSha256: Uint8Array,
  ): void {
    requireUid(lease.executionLeaseUid, "exl", "execution_lease_uid");
    requireUid(lease.principalUid, "pri", "execution_principal_uid");
    requireUid(lease.participantUid, "prt", "execution_participant_uid");
    const manifest = lease.contextManifest;
    const authority = lease.authority;
    const manifestDigest = manifest === undefined
      ? undefined
      : sha256Bytes(canonicalProtoBytes(ContextManifestSchema, create(ContextManifestSchema, {
        ...manifest,
        canonicalSha256: new Uint8Array(),
      })));
    const authorityDigest = authority === undefined
      ? undefined
      : sha256Bytes(canonicalProtoBytes(ExecutionAuthoritySchema, authority));
    if (
      lease.workerRef.length === 0 ||
      lease.principalUid !== bridge.executionPrincipalUid ||
      lease.participantUid !== bridge.executionParticipantUid ||
      lease.bridgeUid !== bridge.bridgeUid ||
      lease.purpose !== purpose ||
      lease.agentSessionUid !== undefined ||
      lease.dispatchUid !== undefined ||
      lease.turnUid !== undefined ||
      lease.workItemUid !== undefined ||
      lease.workAttemptUid !== undefined ||
      lease.operationInputSha256 === undefined ||
      !sameBytes(lease.operationInputSha256, operationInputSha256) ||
      lease.nonce.byteLength < 32 ||
      lease.hostSignature.byteLength === 0 ||
      manifest === undefined ||
      manifestDigest === undefined ||
      !sameBytes(manifest.canonicalSha256, manifestDigest) ||
      !sameBytes(lease.contextManifestSha256, manifestDigest) ||
      authority === undefined ||
      authorityDigest === undefined ||
      !sameBytes(lease.authoritySha256, authorityDigest) ||
      lease.issuedAt === undefined ||
      lease.expiresAt === undefined ||
      timestampRequiredDate(lease.issuedAt).getTime() > this.clock().getTime() ||
      timestampRequiredDate(lease.expiresAt).getTime() <=
        timestampRequiredDate(lease.issuedAt).getTime() ||
      timestampRequiredDate(lease.expiresAt).getTime() <= this.clock().getTime()
    ) {
      throw new BridgeValidationError("execution_lease");
    }
  }

  private requiredBridgeLease(executionLeaseUid: string): StoredBridgeLeaseRow {
    const row = this.database.query(
      `SELECT state, message, invocation, bridge_revision_count, acknowledged_seq,
              worker_generation
       FROM bridge_execution_leases WHERE execution_lease_uid = ?`,
    ).get(executionLeaseUid) as StoredBridgeLeaseRow | null;
    if (row === null) throw new BridgeValidationError("execution_lease_unknown");
    return row;
  }

  #requireCurrentDeliveryLease(
    row: StoredBridgeLeaseRow,
    lease: ExecutionLease,
    invocation: BridgeDeliveryInvocation,
  ): Bridge {
    const bridge = this.requiredBridge(invocation.bridgeUid);
    const purpose = invocation.destination?.destination.case === "webhook"
      ? ExecutionLeasePurpose.BRIDGE_WEBHOOK
      : ExecutionLeasePurpose.BRIDGE_COMMAND;
    const purposeRef = purpose === ExecutionLeasePurpose.BRIDGE_WEBHOOK
      ? "BRIDGE_WEBHOOK" as const
      : "BRIDGE_COMMAND" as const;
    const operationInputSha256 = bridgeDeliveryOperationInputSha256({
      bridgeUid: invocation.bridgeUid,
      source: invocation.source!,
      seq: invocation.seq,
      purpose: purposeRef,
      bodySha256: invocation.bodySha256,
      idempotencyKey: invocation.idempotencyKey,
      destination: invocation.destination!,
      headers: invocation.headers,
    });
    if (
      bridge.state !== BridgeState.ACTIVE ||
      bridge.revisionCount !== decodeSequence(row.bridge_revision_count) ||
      bridge.acknowledgedSeq !== (row.acknowledged_seq === null
        ? undefined
        : decodeSequence(row.acknowledged_seq)) ||
      invocation.seq !== (bridge.acknowledgedSeq ?? 0n) + 1n ||
      lease.bridgeUid !== bridge.bridgeUid ||
      lease.principalUid !== bridge.executionPrincipalUid ||
      lease.participantUid !== bridge.executionParticipantUid ||
      lease.purpose !== purpose ||
      lease.operationInputSha256 === undefined ||
      !sameBytes(lease.operationInputSha256, operationInputSha256)
    ) {
      throw new BridgeTransitionError("bridge_delivery_lease_stale");
    }
    return bridge;
  }
}
