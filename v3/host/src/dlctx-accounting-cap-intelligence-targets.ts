import type { Database } from "bun:sqlite";
import type { MessageShape } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  BudgetLimitKind,
  type BudgetViolation,
  type Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ExecutionLeaseState,
  type ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type { DispatchAggregateUsageCapViolation } from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  compareUtf8,
  digestLengthFramed,
  encodeSequence,
} from "./durable-space-ledger-support.ts";

const UTF8_ENCODER = new TextEncoder();

type Trigger =
  | { readonly lease: ExecutionLease }
  | { readonly intelligenceTurn: Turn };

export interface IntelligenceAccountingSuspension {
  readonly turnUid: string;
  readonly suspensionSha256: Uint8Array;
}

export function accountingCapIntelligenceSiblingSuspensionDigest(input: {
  readonly executionLeaseUid: string;
  readonly triggerIntelligenceTurnUid: string;
  readonly triggerIdempotencyKey: string;
  readonly triggerRevisionCount: number;
  readonly triggerResponseSha256: Uint8Array;
  readonly dispatchUid: string;
  readonly priorLeaseState:
    | ExecutionLeaseState.ISSUED
    | ExecutionLeaseState.CONSUMED;
  readonly workerGeneration?: bigint;
  readonly interruptionSha256?: Uint8Array;
  readonly requestedAt: MessageShape<typeof TimestampSchema>;
}): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.accounting-cap-sibling-suspension.intelligence.v1"),
    UTF8_ENCODER.encode(input.executionLeaseUid),
    UTF8_ENCODER.encode(input.triggerIntelligenceTurnUid),
    UTF8_ENCODER.encode(input.triggerIdempotencyKey),
    encodeSequence(BigInt(input.triggerRevisionCount)),
    input.triggerResponseSha256,
    UTF8_ENCODER.encode(input.dispatchUid),
    encodeSequence(BigInt(input.priorLeaseState)),
    input.workerGeneration === undefined
      ? new Uint8Array()
      : encodeSequence(input.workerGeneration),
    input.interruptionSha256 ?? new Uint8Array(),
    canonicalProtoBytes(TimestampSchema, input.requestedAt),
  ]);
}

export function accountingCapIntelligenceSiblingSuspensionSetDigest(input: {
  readonly triggerIntelligenceTurnUid: string;
  readonly triggerIdempotencyKey: string;
  readonly triggerResponseSha256: Uint8Array;
  readonly suspensionDigests: readonly Uint8Array[];
}): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.accounting-cap-sibling-suspension-set.intelligence.v1"),
    UTF8_ENCODER.encode(input.triggerIntelligenceTurnUid),
    UTF8_ENCODER.encode(input.triggerIdempotencyKey),
    input.triggerResponseSha256,
    encodeSequence(BigInt(input.suspensionDigests.length)),
    ...input.suspensionDigests,
  ]);
}

export function intelligenceTurnCancellationRequestDigest(input: {
  readonly turnUid: string;
  readonly reasonRef: "accounting_cap_exceeded" | "budget_replanned";
  readonly requestedAt: MessageShape<typeof TimestampSchema>;
}): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.intelligence-turn-cancellation-request.v1"),
    UTF8_ENCODER.encode(input.turnUid),
    UTF8_ENCODER.encode(input.reasonRef),
    canonicalProtoBytes(TimestampSchema, input.requestedAt),
  ]);
}

export function accountingCapIntelligenceTargetSuspensionDigest(input: {
  readonly turnUid: string;
  readonly triggerExecutionLeaseUid?: string;
  readonly triggerIntelligenceTurnUid?: string;
  readonly triggerIdempotencyKey: string;
  readonly triggerTurnUid: string;
  readonly triggerRevisionCount: number;
  readonly triggerResponseSha256: Uint8Array;
  readonly dispatchUid: string;
  readonly requestedAt: MessageShape<typeof TimestampSchema>;
}): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.accounting-cap-intelligence-target-suspension.v1"),
    UTF8_ENCODER.encode(input.turnUid),
    UTF8_ENCODER.encode(input.triggerExecutionLeaseUid ?? ""),
    UTF8_ENCODER.encode(input.triggerIntelligenceTurnUid ?? ""),
    UTF8_ENCODER.encode(input.triggerIdempotencyKey),
    UTF8_ENCODER.encode(input.triggerTurnUid),
    encodeSequence(BigInt(input.triggerRevisionCount)),
    input.triggerResponseSha256,
    UTF8_ENCODER.encode(input.dispatchUid),
    canonicalProtoBytes(TimestampSchema, input.requestedAt),
  ]);
}

function triggerTurnUid(trigger: Trigger): string {
  return "lease" in trigger ? trigger.lease.turnUid! : trigger.intelligenceTurn.turnUid;
}

function triggerDispatchUid(trigger: Trigger): string {
  return "lease" in trigger ? trigger.lease.dispatchUid! : trigger.intelligenceTurn.dispatchUid!;
}

function budgetTargets(
  database: Database,
  trigger: Trigger,
  budgetUid: string,
): string[] {
  const triggerUid = triggerTurnUid(trigger);
  const reporterTable = "lease" in trigger
    ? "execution_lease_budget_bindings"
    : "intelligence_turn_budget_bindings";
  const reporterColumn = "lease" in trigger
    ? "execution_lease_uid"
    : "turn_uid";
  const reporterUid = "lease" in trigger
    ? trigger.lease.executionLeaseUid
    : trigger.intelligenceTurn.turnUid;
  return (database.query(
    `SELECT sibling.turn_uid
     FROM ${reporterTable} AS reporter
     JOIN intelligence_turn_budget_bindings AS sibling
       ON sibling.budget_uid = reporter.budget_uid
      AND sibling.window_key = reporter.window_key
     JOIN intelligence_turn_executions AS execution
       ON execution.turn_uid = sibling.turn_uid AND execution.state = 1
     JOIN dispatch_target_admission_plans AS target
       ON target.turn_uid = sibling.turn_uid
     WHERE reporter.${reporterColumn} = ?
       AND reporter.budget_uid = ?
       AND sibling.turn_uid != ?
       AND target.dispatch_uid = ?
       AND NOT EXISTS (
         SELECT 1 FROM intelligence_turn_cancellation_requests AS request
         WHERE request.turn_uid = sibling.turn_uid
       )
     ORDER BY sibling.turn_uid`,
  ).all(
    reporterUid,
    budgetUid,
    triggerUid,
    triggerDispatchUid(trigger),
  ) as Array<{ turn_uid: string }>).map(({ turn_uid }) => turn_uid);
}

function aggregateTargets(
  database: Database,
  trigger: Trigger,
  limitKind: BudgetLimitKind.TOKEN_COUNT | BudgetLimitKind.COST,
): string[] {
  const triggerUid = triggerTurnUid(trigger);
  const reporterTable = "lease" in trigger
    ? "execution_lease_aggregate_bindings"
    : "intelligence_turn_aggregate_bindings";
  const reporterColumn = "lease" in trigger
    ? "execution_lease_uid"
    : "turn_uid";
  const reporterUid = "lease" in trigger
    ? trigger.lease.executionLeaseUid
    : trigger.intelligenceTurn.turnUid;
  return (database.query(
    `SELECT sibling.turn_uid
     FROM ${reporterTable} AS reporter
     JOIN intelligence_turn_aggregate_bindings AS sibling
       ON sibling.dispatch_uid = reporter.dispatch_uid
      AND sibling.limit_kind = reporter.limit_kind
      AND sibling.aggregate_reservation_sha256 =
        reporter.aggregate_reservation_sha256
     JOIN intelligence_turn_executions AS execution
       ON execution.turn_uid = sibling.turn_uid AND execution.state = 1
     WHERE reporter.${reporterColumn} = ?
       AND reporter.limit_kind = ?
       AND sibling.turn_uid != ?
       AND reporter.dispatch_uid = ?
       AND NOT EXISTS (
         SELECT 1 FROM intelligence_turn_cancellation_requests AS request
         WHERE request.turn_uid = sibling.turn_uid
       )
     ORDER BY sibling.turn_uid`,
  ).all(
    reporterUid,
    limitKind,
    triggerUid,
    triggerDispatchUid(trigger),
  ) as Array<{ turn_uid: string }>).map(({ turn_uid }) => turn_uid);
}

export function suspendAccountingCapIntelligenceTargetsInsideTransaction(input: {
  readonly database: Database;
  readonly trigger: Trigger;
  readonly triggerIdempotencyKey: string;
  readonly triggerRevisionCount: number;
  readonly triggerResponseSha256: Uint8Array;
  readonly budgetViolations: readonly BudgetViolation[];
  readonly aggregateViolations: readonly DispatchAggregateUsageCapViolation[];
  readonly requestedAt: MessageShape<typeof TimestampSchema>;
}): readonly IntelligenceAccountingSuspension[] {
  const affected = new Set<string>();
  for (const violation of input.budgetViolations) {
    for (const uid of budgetTargets(input.database, input.trigger, violation.budgetUid)) {
      affected.add(uid);
    }
  }
  for (const violation of input.aggregateViolations) {
    const limitKind = violation.charged?.quantity.case === "tokenCount"
      ? BudgetLimitKind.TOKEN_COUNT
      : BudgetLimitKind.COST;
    for (const uid of aggregateTargets(input.database, input.trigger, limitKind)) {
      affected.add(uid);
    }
  }
  const dispatchUid = triggerDispatchUid(input.trigger);
  const triggerUid = triggerTurnUid(input.trigger);
  const triggerExecutionLeaseUid = "lease" in input.trigger
    ? input.trigger.lease.executionLeaseUid
    : undefined;
  const triggerIntelligenceTurnUid = "intelligenceTurn" in input.trigger
    ? input.trigger.intelligenceTurn.turnUid
    : undefined;
  return [...affected].sort(compareUtf8).map((turnUid) => {
    const requestSha256 = intelligenceTurnCancellationRequestDigest({
      turnUid,
      reasonRef: "accounting_cap_exceeded",
      requestedAt: input.requestedAt,
    });
    input.database.query(
      `INSERT INTO intelligence_turn_cancellation_requests(
         turn_uid, reason_ref, requested_at, request_sha256
       ) VALUES (?, 'accounting_cap_exceeded', ?, ?)`,
    ).run(
      turnUid,
      canonicalProtoBytes(TimestampSchema, input.requestedAt),
      requestSha256,
    );
    const suspensionSha256 = accountingCapIntelligenceTargetSuspensionDigest({
      turnUid,
      ...(triggerExecutionLeaseUid === undefined
        ? {}
        : { triggerExecutionLeaseUid }),
      ...(triggerIntelligenceTurnUid === undefined
        ? {}
        : { triggerIntelligenceTurnUid }),
      triggerIdempotencyKey: input.triggerIdempotencyKey,
      triggerTurnUid: triggerUid,
      triggerRevisionCount: input.triggerRevisionCount,
      triggerResponseSha256: input.triggerResponseSha256,
      dispatchUid,
      requestedAt: input.requestedAt,
    });
    input.database.query(
      `INSERT INTO accounting_cap_sibling_suspensions(
         execution_lease_uid, suspended_execution_lease_uid,
         suspended_intelligence_turn_uid, suspended_intelligence_lane,
         trigger_execution_lease_uid, trigger_intelligence_turn_uid,
         intelligence_lane, trigger_idempotency_key, trigger_turn_uid,
         trigger_revision_count, dispatch_uid, prior_lease_state,
         worker_generation, interruption_sha256, requested_at,
         suspension_sha256
       ) VALUES (NULL, NULL, ?, 1, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
    ).run(
      turnUid,
      triggerExecutionLeaseUid ?? null,
      triggerIntelligenceTurnUid ?? null,
      triggerExecutionLeaseUid === undefined ? 1 : 0,
      input.triggerIdempotencyKey,
      triggerUid,
      input.triggerRevisionCount,
      dispatchUid,
      canonicalProtoBytes(TimestampSchema, input.requestedAt),
      suspensionSha256,
    );
    return { turnUid, suspensionSha256 };
  });
}
