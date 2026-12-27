import { create, toJson } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { createHash } from "node:crypto";
import {
  BridgeDeliveryInvocationSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import type { Bridge } from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import { BridgeSchema, BridgeState } from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import { EventEnvelopeSchema } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import { ExecutionLeasePurpose } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { BridgeDeliveryLeaseService } from "./bridge-delivery-lease-service.ts";
import {
  type BridgeActor,
  type BridgeStreamBoundary,
  type StoredBridgeRow,
} from "./bridge-service-contracts.ts";
import {
  bridgeDeliveryStateEvent,
  bridgeUpdatedSystemEvent,
  canonicalJson,
  cloneDestination,
  cloneStream,
  decodeBridge,
  deliveryIdentity,
  matchesFilter,
  nextSourceSequence,
  timestampRequiredDate,
  validateSourceEnvelope,
} from "./bridge-service-support.ts";

export class DurableBridgeService extends BridgeDeliveryLeaseService {
  listDeliverableBridges(): readonly Bridge[] {
    const now = this.clock().getTime();
    const rows = this.database.query(
      `SELECT message FROM bridge_records
       WHERE state = ? AND (retry_not_before_ms IS NULL OR retry_not_before_ms <= ?)
       ORDER BY bridge_uid`,
    ).all(BridgeState.ACTIVE, now) as StoredBridgeRow[];
    return rows.map(decodeBridge);
  }

  prepareDelivery(bridgeUid: string):
    | { readonly case: "none" }
    | { readonly case: "filtered"; readonly bridge: Bridge; readonly seq: bigint }
    | { readonly case: "failed"; readonly bridge: Bridge; readonly seq: bigint }
    | { readonly case: "gap"; readonly bridge: Bridge }
    | { readonly case: "delivery"; readonly bridge: Bridge; readonly executionLeaseFrame: Uint8Array } {
    const bridge = this.requiredBridge(bridgeUid);
    if (bridge.state !== BridgeState.ACTIVE) return { case: "none" };
    const source = bridge.source!;
    let boundary: BridgeStreamBoundary;
    try {
      boundary = this.source.boundary(source, bridge.executionPrincipalUid);
    } catch {
      return { case: "gap", bridge };
    }
    const next = (bridge.acknowledgedSeq ?? 0n) + 1n;
    if (
      boundary.lastSequence > 0n &&
      boundary.retentionFloorSequence > 0n &&
      next < boundary.retentionFloorSequence
    ) {
      return { case: "gap", bridge };
    }
    if (next > boundary.lastSequence) return { case: "none" };
    let envelope: EventEnvelope | undefined;
    try {
      envelope = this.source.read(source, next, bridge.executionPrincipalUid);
    } catch {
      return { case: "gap", bridge };
    }
    if (envelope === undefined) return { case: "gap", bridge };
    validateSourceEnvelope(envelope, source, next);
    if (!matchesFilter(bridge, envelope)) {
      return { case: "filtered", bridge, seq: next };
    }
    const acting: BridgeActor = {
      principalUid: bridge.executionPrincipalUid,
      participantUid: bridge.executionParticipantUid,
    };
    this.authority.requireActiveAutonomy(bridge.autonomySessionUid!);
    this.authority.authorize("execute", { actor: acting, bridge });
    this.authority.authorize("sourceRead", { actor: acting, bridge });
    this.authority.authorize("destinationEffect", { actor: acting, bridge });
    const canonicalBody = canonicalJson(toJson(EventEnvelopeSchema, envelope));
    if (new TextEncoder().encode(canonicalBody).byteLength > this.serviceLimits.maxPayloadBytes) {
      return { case: "failed", bridge, seq: next };
    }
    const idempotencyKey = deliveryIdentity(bridge.bridgeUid, source, next);
    const timestamp = this.clock().toISOString();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Spaces-Bridge-Uid": bridge.bridgeUid,
      "Spaces-Stream-Scope": source.scopeUid,
      "Spaces-Stream-Kind": String(source.kind),
      "Spaces-Event-Seq": next.toString(),
      "Idempotency-Key": idempotencyKey,
      "Spaces-Delivery-Timestamp": timestamp,
    };
    const purpose = bridge.destination!.destination.case === "webhook"
      ? ExecutionLeasePurpose.BRIDGE_WEBHOOK
      : ExecutionLeasePurpose.BRIDGE_COMMAND;
    const invocation = create(BridgeDeliveryInvocationSchema, {
      bridgeUid: bridge.bridgeUid,
      source: cloneStream(source),
      seq: next,
      canonicalBody: new TextEncoder().encode(canonicalBody),
      bodySha256: createHash("sha256").update(canonicalBody).digest(),
      idempotencyKey,
      destination: cloneDestination(bridge.destination!),
      headers,
    });
    const executionLeaseFrame = this.issueOrReuseDeliveryLease(
      bridge,
      invocation,
      purpose,
    );
    return {
      case: "delivery",
      bridge,
      executionLeaseFrame,
    };
  }

  acknowledgeFiltered(bridge: Bridge, seq: bigint): boolean {
    return this.#advanceIfCurrent(bridge, seq, true);
  }

  recordPreparationFailure(bridge: Bridge, seq: bigint): boolean {
    return this.#advanceIfCurrent(bridge, seq, false);
  }

  degradeForGap(bridge: Bridge): boolean {
    const transaction = this.database.transaction(() => {
      const current = this.requiredBridge(bridge.bridgeUid);
      if (
        current.state !== BridgeState.ACTIVE ||
        current.revisionCount !== bridge.revisionCount ||
        current.acknowledgedSeq !== bridge.acknowledgedSeq
      ) return false;
      const now = this.clock();
      const degraded = create(BridgeSchema, {
        ...current,
        state: BridgeState.DEGRADED,
        updatedAt: timestampFromDate(now),
        revisionCount: current.revisionCount + 1n,
      });
      this.replaceBridge(degraded);
      this.queueLifecycleEvent(
        `bridge-updated/${degraded.bridgeUid}/${degraded.revisionCount}`,
        degraded.spaceUid,
        bridgeUpdatedSystemEvent(degraded),
        undefined,
        timestampRequiredDate(degraded.updatedAt),
      );
      this.queueLifecycleEvent(
        `bridge-gap/${degraded.bridgeUid}/${degraded.revisionCount}`,
        degraded.spaceUid,
        bridgeDeliveryStateEvent(degraded, nextSourceSequence(current), "source_gap"),
        undefined,
        now,
      );
      return true;
    });
    const changed = transaction.immediate();
    if (changed) {
      this.flushLifecycleOutbox();
      this.notify(bridge.bridgeUid);
    }
    return changed;
  }

  #advanceIfCurrent(bridge: Bridge, seq: bigint, acknowledged: boolean): boolean {
    const transaction = this.database.transaction(() => {
      const current = this.requiredBridge(bridge.bridgeUid);
      if (
        current.state !== BridgeState.ACTIVE ||
        current.revisionCount !== bridge.revisionCount ||
        current.acknowledgedSeq !== bridge.acknowledgedSeq ||
        seq !== (current.acknowledgedSeq ?? 0n) + 1n
      ) return false;
      this.advanceInsideTransaction(current, seq, acknowledged);
      return true;
    });
    const changed = transaction.immediate();
    if (changed) {
      this.flushLifecycleOutbox();
      this.notify(bridge.bridgeUid);
    }
    return changed;
  }
}
