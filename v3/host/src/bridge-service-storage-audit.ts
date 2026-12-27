import { Database } from "bun:sqlite";
import {
  BridgeDeliveryInvocationSchema,
  BridgeDeliveryResultSchema,
  ReportBridgeDeliveryResultRequestSchema,
  ReportBridgeDeliveryResultResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { bridgeDeliveryOperationInputSha256 } from "../../shared/ts/bridge-delivery-contract.ts";
import {
  BridgeValidationError,
  type StoredBridgeCompletionRow,
  type StoredBridgeLeaseRow,
  type StoredBridgeRow,
} from "./bridge-service-contracts.ts";
import {
  bigintMax,
  decodeBridge,
  decodeCanonicalMessage,
  decodeSequence,
  sameBytes,
  sameStream,
  sha256Bytes,
  timestampOptionalMillis,
  validateStoredBridge,
} from "./bridge-service-support.ts";

export function auditStoredRows(database: Database): void {
  const rows = database.query(
    "SELECT bridge_uid, space_uid, state, acknowledged_seq, retry_not_before_ms, message FROM bridge_records",
  ).all() as Array<StoredBridgeRow & {
    bridge_uid: string;
    space_uid: string;
    state: number;
    acknowledged_seq: Uint8Array | null;
    retry_not_before_ms: number | null;
  }>;
  for (const row of rows) {
    const bridge = decodeBridge(row);
    validateStoredBridge(bridge);
    if (
      bridge.bridgeUid !== row.bridge_uid ||
      bridge.spaceUid !== row.space_uid ||
      bridge.state !== row.state ||
      bridge.acknowledgedSeq !== (row.acknowledged_seq === null
        ? undefined
        : decodeSequence(row.acknowledged_seq)) ||
      timestampOptionalMillis(bridge.retryNotBeforeAt) !== row.retry_not_before_ms
    ) {
      throw new BridgeValidationError("stored_projection");
    }
  }
}


export function auditDeliveryLeases(database: Database): void {
  const rows = database.query(
    `SELECT execution_lease_uid, bridge_uid, source_scope_uid, source_kind,
            source_seq, bridge_revision_count, acknowledged_seq, state,
            message, invocation, consumed_at, worker_generation
     FROM bridge_execution_leases ORDER BY rowid`,
  ).all() as Array<StoredBridgeLeaseRow & {
    execution_lease_uid: string;
    bridge_uid: string;
    source_scope_uid: string;
    source_kind: number;
    source_seq: Uint8Array;
  }>;
  for (const row of rows) {
    const lease = decodeCanonicalMessage(ExecutionLeaseSchema, row.message, "execution_lease");
    const invocation = decodeCanonicalMessage(
      BridgeDeliveryInvocationSchema,
      row.invocation,
      "bridge_delivery_invocation",
    );
    const purpose = invocation.destination?.destination.case === "webhook"
      ? ExecutionLeasePurpose.BRIDGE_WEBHOOK
      : ExecutionLeasePurpose.BRIDGE_COMMAND;
    const operationInputSha256 = bridgeDeliveryOperationInputSha256({
      bridgeUid: invocation.bridgeUid,
      source: invocation.source!,
      seq: invocation.seq,
      purpose: purpose === ExecutionLeasePurpose.BRIDGE_WEBHOOK
        ? "BRIDGE_WEBHOOK"
        : "BRIDGE_COMMAND",
      bodySha256: invocation.bodySha256,
      idempotencyKey: invocation.idempotencyKey,
      destination: invocation.destination!,
      headers: invocation.headers,
    });
    const completion = database.query(
      `SELECT request, response FROM bridge_execution_completions
       WHERE execution_lease_uid = ?`,
    ).get(row.execution_lease_uid) as StoredBridgeCompletionRow | null;
    if (
      lease.executionLeaseUid !== row.execution_lease_uid ||
      lease.bridgeUid !== row.bridge_uid ||
      invocation.bridgeUid !== row.bridge_uid ||
      invocation.source?.scopeUid !== row.source_scope_uid ||
      invocation.source.kind !== row.source_kind ||
      invocation.seq !== decodeSequence(row.source_seq) ||
      lease.purpose !== purpose ||
      lease.operationInputSha256 === undefined ||
      !sameBytes(lease.operationInputSha256, operationInputSha256) ||
      ![
        ExecutionLeaseState.ISSUED,
        ExecutionLeaseState.CONSUMED,
        ExecutionLeaseState.COMPLETED,
        ExecutionLeaseState.REVOKED,
        ExecutionLeaseState.EXPIRED,
      ].includes(row.state as ExecutionLeaseState) ||
      (row.state === ExecutionLeaseState.ISSUED && row.consumed_at != null) ||
      (row.state === ExecutionLeaseState.CONSUMED && row.consumed_at == null) ||
      (row.state === ExecutionLeaseState.COMPLETED) !== (completion !== null)
    ) {
      throw new BridgeValidationError("stored_execution_lease");
    }
    if (
      row.worker_generation !== null &&
      row.worker_generation !== undefined &&
      decodeSequence(row.worker_generation) < 1n
    ) {
      throw new BridgeValidationError("stored_worker_generation");
    }
    if (completion !== null) {
      const request = decodeCanonicalMessage(
        ReportBridgeDeliveryResultRequestSchema,
        completion.request,
        "bridge_delivery_completion_request",
      );
      const response = decodeCanonicalMessage(
        ReportBridgeDeliveryResultResponseSchema,
        completion.response,
        "bridge_delivery_completion_response",
      );
      const resultBytes = request.result === undefined
        ? undefined
        : canonicalProtoBytes(BridgeDeliveryResultSchema, request.result);
      if (
        request.executionLeaseUid !== lease.executionLeaseUid ||
        request.bridgeUid !== invocation.bridgeUid ||
        request.seq !== invocation.seq ||
        !sameStream(request.source, invocation.source) ||
        request.idempotencyKey !== `complete:${lease.executionLeaseUid}` ||
        resultBytes === undefined ||
        !sameBytes(request.resultSha256, sha256Bytes(resultBytes)) ||
        response.bridge?.bridgeUid !== invocation.bridgeUid
      ) {
        throw new BridgeValidationError("stored_execution_completion");
      }
    }
  }
  const generationState = database.query(
    `SELECT next_generation FROM bridge_worker_generation_state WHERE singleton = 1`,
  ).get() as { next_generation: Uint8Array } | null;
  const largestGeneration = rows.reduce(
    (largest, row) => row.worker_generation == null
      ? largest
      : bigintMax(largest, decodeSequence(row.worker_generation)),
    0n,
  );
  if (
    generationState === null ||
    decodeSequence(generationState.next_generation) <= largestGeneration
  ) {
    throw new BridgeValidationError("stored_worker_generation_state");
  }
}
