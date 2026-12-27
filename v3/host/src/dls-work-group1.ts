/**
 * Support functions extracted from durable-space-ledger.ts (Task 1).
 *
 * Pure move: these were already free functions outside the repository class.
 * No behaviour change. Immutable split provenance: 60a32ef.
 */

import type {
  Dispatch,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  DispatchStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  WorkAttemptState,
  WorkItemState,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import type {
  WorkSnapshotRow,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";

import {
  canonicalNativeWorkerAbsenceReceipt,
  type NativeWorkerAbsenceReceipt,
} from "./native-worker-absence.ts";

import {
  DurableLedgerInvariantError,
  DurableWorkSnapshotOrderKey,
  DurableWorkSnapshotRowCase,
  MAX_UINT64,
  SQLiteBlob,
} from "./durable-space-ledger.ts";
import {
  compareUtf8,
  framedSha256,
} from "./durable-ledger-support-misc.ts";

export interface WorkDispatchBindingRow {
  readonly work_item_uid: string;
  readonly space_uid: string;
  readonly dispatch_uid: string;
  readonly method: string;
  readonly idempotency_key: string;
  readonly work_item: SQLiteBlob;
  readonly work_item_sha256: SQLiteBlob;
  readonly request: SQLiteBlob;
  readonly request_sha256: SQLiteBlob;
  readonly authority_policy_revision_sha256: SQLiteBlob;
  readonly authority_binding_sha256: SQLiteBlob;
  readonly binding_sha256: SQLiteBlob;
  readonly conversation_seq: SQLiteBlob;
  readonly board_seq: SQLiteBlob;
  readonly bound_at: SQLiteBlob;
  readonly row_sha256: SQLiteBlob;
}

export interface WorkDispatchCancellationIntentRow {
  readonly space_uid: string;
  readonly actor_principal_uid: string;
  readonly actor_participant_uid: string;
  readonly accepted_at: SQLiteBlob;
  readonly target_set_sha256: SQLiteBlob;
  readonly row_sha256: SQLiteBlob;
}

export interface WorkDispatchTerminalBindingRow {
  readonly work_item_uid: string;
  readonly space_uid: string;
  readonly dispatch_uid: string;
  readonly outcome: number;
  readonly conversation_seq: SQLiteBlob;
  readonly conversation_envelope_sha256: SQLiteBlob;
  readonly attempt_board_seq: SQLiteBlob;
  readonly item_board_seq: SQLiteBlob;
  readonly cancellation_intent_sha256: SQLiteBlob | null;
  readonly work_attempt: SQLiteBlob;
  readonly work_attempt_sha256: SQLiteBlob;
  readonly work_item: SQLiteBlob;
  readonly work_item_sha256: SQLiteBlob;
  readonly projected_at: SQLiteBlob;
  readonly row_sha256: SQLiteBlob;
}

export interface WorkDispatchStateFloorRow {
  readonly work_item_uid: string;
  readonly space_uid: string;
  readonly dispatch_uid: string;
  readonly conversation_floor_seq: SQLiteBlob;
  readonly dispatch_status: number;
  readonly work_attempt_state: number;
  readonly work_item_state: number;
  readonly row_sha256: SQLiteBlob;
}

export interface WorkDispatchStateTransitionRow {
  readonly ordinal: number;
  readonly work_item_uid: string;
  readonly space_uid: string;
  readonly dispatch_uid: string;
  readonly ask_uid: string;
  readonly from_dispatch_status: number;
  readonly to_dispatch_status: number;
  readonly override_allowance_set_sha256: SQLiteBlob | null;
  readonly from_attempt_state: number;
  readonly to_attempt_state: number;
  readonly from_item_state: number;
  readonly to_item_state: number;
  readonly conversation_seq: SQLiteBlob;
  readonly conversation_envelope_sha256: SQLiteBlob;
  readonly ask_evidence_seq: SQLiteBlob;
  readonly ask_evidence_envelope_sha256: SQLiteBlob;
  readonly attempt_board_seq: SQLiteBlob;
  readonly item_board_seq: SQLiteBlob;
  readonly work_attempt: SQLiteBlob;
  readonly work_attempt_sha256: SQLiteBlob;
  readonly work_item: SQLiteBlob;
  readonly work_item_sha256: SQLiteBlob;
  readonly projected_at: SQLiteBlob;
  readonly row_sha256: SQLiteBlob;
}

export interface NativeWorkerAbsenceReceiptRow {
  readonly predecessor_execution_lease_uid: string;
  readonly worker_generation: SQLiteBlob;
  readonly native_proof: SQLiteBlob;
  readonly native_proof_sha256: SQLiteBlob;
  readonly observed_at: SQLiteBlob;
  readonly recorded_at: SQLiteBlob;
  readonly idempotency_key: string;
  readonly request_sha256: SQLiteBlob;
  readonly request: SQLiteBlob;
  readonly receipt_sha256: SQLiteBlob;
  readonly receipt: SQLiteBlob;
}

export function workDispatchBindingRowSha256(input: {
  readonly workAttemptUid: string;
  readonly workItemUid: string;
  readonly spaceUid: string;
  readonly dispatchUid: string;
  readonly method: string;
  readonly idempotencyKey: string;
  readonly workItemSha256: Uint8Array;
  readonly requestSha256: Uint8Array;
  readonly authorityPolicyRevisionSha256: Uint8Array;
  readonly authorityBindingSha256: Uint8Array;
  readonly bindingSha256: Uint8Array;
  readonly conversationSeq: Uint8Array;
  readonly boardSeq: Uint8Array;
  readonly boundAt: Uint8Array;
}): Uint8Array {
  const text = new TextEncoder();
  return framedSha256("spaceskit:work-dispatch-binding-row:v1", [
    text.encode(input.workAttemptUid),
    text.encode(input.workItemUid),
    text.encode(input.spaceUid),
    text.encode(input.dispatchUid),
    text.encode(input.method),
    text.encode(input.idempotencyKey),
    input.workItemSha256,
    input.requestSha256,
    input.authorityPolicyRevisionSha256,
    input.authorityBindingSha256,
    input.bindingSha256,
    input.conversationSeq,
    input.boardSeq,
    input.boundAt,
  ]);
}

export function workDispatchCancellationTargetSetSha256(
  dispatch: Dispatch,
): Uint8Array {
  const text = new TextEncoder();
  return framedSha256(
    "spaceskit:work-dispatch-cancellation-target-set:v1",
    dispatch.targets.flatMap((target) => [
      text.encode(target.participantUid),
      text.encode(target.turnUid),
    ]),
  );
}

export function workDispatchCancellationIntentRowSha256(input: {
  readonly dispatchUid: string;
  readonly workAttemptUid: string;
  readonly spaceUid: string;
  readonly actorPrincipalUid: string;
  readonly actorParticipantUid: string;
  readonly acceptedAt: Uint8Array;
  readonly targetSetSha256: Uint8Array;
}): Uint8Array {
  const text = new TextEncoder();
  return framedSha256("spaceskit:work-dispatch-cancellation-intent-row:v1", [
    text.encode(input.dispatchUid),
    text.encode(input.workAttemptUid),
    text.encode(input.spaceUid),
    text.encode(input.actorPrincipalUid),
    text.encode(input.actorParticipantUid),
    input.acceptedAt,
    input.targetSetSha256,
  ]);
}

export function workDispatchTerminalBindingRowSha256(input: {
  readonly workAttemptUid: string;
  readonly workItemUid: string;
  readonly spaceUid: string;
  readonly dispatchUid: string;
  readonly outcome: WorkAttemptState;
  readonly conversationSeq: Uint8Array;
  readonly conversationEnvelopeSha256: Uint8Array;
  readonly attemptBoardSeq: Uint8Array;
  readonly itemBoardSeq: Uint8Array;
  readonly cancellationIntentSha256?: Uint8Array;
  readonly workAttemptSha256: Uint8Array;
  readonly workItemSha256: Uint8Array;
  readonly projectedAt: Uint8Array;
}): Uint8Array {
  const text = new TextEncoder();
  return framedSha256("spaceskit:work-dispatch-terminal-binding-row:v1", [
    text.encode(input.workAttemptUid),
    text.encode(input.workItemUid),
    text.encode(input.spaceUid),
    text.encode(input.dispatchUid),
    Uint8Array.of(input.outcome),
    input.conversationSeq,
    input.conversationEnvelopeSha256,
    input.attemptBoardSeq,
    input.itemBoardSeq,
    input.cancellationIntentSha256 ?? new Uint8Array(),
    input.workAttemptSha256,
    input.workItemSha256,
    input.projectedAt,
  ]);
}

export function workDispatchStateFloorRowSha256(input: {
  readonly workAttemptUid: string;
  readonly workItemUid: string;
  readonly spaceUid: string;
  readonly dispatchUid: string;
  readonly conversationFloorSeq: Uint8Array;
  readonly dispatchStatus: DispatchStatus;
  readonly workAttemptState: WorkAttemptState;
  readonly workItemState: WorkItemState;
}): Uint8Array {
  const text = new TextEncoder();
  return framedSha256("spaceskit:work-dispatch-state-floor-row:v1", [
    text.encode(input.workAttemptUid),
    text.encode(input.workItemUid),
    text.encode(input.spaceUid),
    text.encode(input.dispatchUid),
    input.conversationFloorSeq,
    Uint8Array.of(input.dispatchStatus),
    Uint8Array.of(input.workAttemptState),
    Uint8Array.of(input.workItemState),
  ]);
}

export function workDispatchStateTransitionRowSha256(input: {
  readonly workAttemptUid: string;
  readonly ordinal: number;
  readonly workItemUid: string;
  readonly spaceUid: string;
  readonly dispatchUid: string;
  readonly askUid: string;
  readonly overrideAllowanceSetSha256?: Uint8Array;
  readonly fromDispatchStatus: DispatchStatus;
  readonly toDispatchStatus: DispatchStatus;
  readonly fromAttemptState: WorkAttemptState;
  readonly toAttemptState: WorkAttemptState;
  readonly fromItemState: WorkItemState;
  readonly toItemState: WorkItemState;
  readonly conversationSeq: Uint8Array;
  readonly conversationEnvelopeSha256: Uint8Array;
  readonly askEvidenceSeq: Uint8Array;
  readonly askEvidenceEnvelopeSha256: Uint8Array;
  readonly attemptBoardSeq: Uint8Array;
  readonly itemBoardSeq: Uint8Array;
  readonly workAttemptSha256: Uint8Array;
  readonly workItemSha256: Uint8Array;
  readonly projectedAt: Uint8Array;
}): Uint8Array {
  const text = new TextEncoder();
  const ordinal = Buffer.alloc(8);
  ordinal.writeBigUInt64BE(BigInt(input.ordinal));
  return framedSha256("spaceskit:work-dispatch-state-transition-row:v1", [
    text.encode(input.workAttemptUid),
    ordinal,
    text.encode(input.workItemUid),
    text.encode(input.spaceUid),
    text.encode(input.dispatchUid),
    text.encode(input.askUid),
    input.overrideAllowanceSetSha256 ?? new Uint8Array(),
    Uint8Array.of(input.fromDispatchStatus),
    Uint8Array.of(input.toDispatchStatus),
    Uint8Array.of(input.fromAttemptState),
    Uint8Array.of(input.toAttemptState),
    Uint8Array.of(input.fromItemState),
    Uint8Array.of(input.toItemState),
    input.conversationSeq,
    input.conversationEnvelopeSha256,
    input.askEvidenceSeq,
    input.askEvidenceEnvelopeSha256,
    input.attemptBoardSeq,
    input.itemBoardSeq,
    input.workAttemptSha256,
    input.workItemSha256,
    input.projectedAt,
  ]);
}

export function nativeWorkerAbsenceReceiptBytes(
  receipt: NativeWorkerAbsenceReceipt,
): Uint8Array {
  const {
    receiptSha256: _receiptSha256,
    ...receiptWithoutDigest
  } = receipt;
  return canonicalNativeWorkerAbsenceReceipt(receiptWithoutDigest);
}

export function workerGenerationTeardownProof(
  workerGeneration: bigint,
  teardownRequestSha256: Uint8Array,
): Uint8Array {
  if (
    workerGeneration < 1n ||
    workerGeneration > MAX_UINT64 ||
    teardownRequestSha256.byteLength !== 32
  ) {
    throw new DurableLedgerInvariantError(
      "Worker generation teardown proof coordinates are invalid",
    );
  }
  const proof = new Uint8Array(40);
  new DataView(proof.buffer).setBigUint64(0, workerGeneration, false);
  proof.set(teardownRequestSha256, 8);
  return proof;
}

export function workSnapshotOrderKey(
  row: WorkSnapshotRow,
): DurableWorkSnapshotOrderKey {
  if (row.row.case === "workItem") {
    return {
      rowCase: "workItem",
      uid: row.row.value.workItemUid,
    };
  }
  if (row.row.case === "workAttempt") {
    return {
      rowCase: "workAttempt",
      uid: row.row.value.workAttemptUid,
    };
  }
  if (row.row.case === "bridge") {
    return {
      rowCase: "bridge",
      uid: row.row.value.bridgeUid,
    };
  }
  throw new DurableLedgerInvariantError(
    "Work snapshot row arm is unsupported",
  );
}

export function compareWorkSnapshotOrder(
  left: DurableWorkSnapshotOrderKey,
  right: DurableWorkSnapshotOrderKey,
): number {
  const rank = (rowCase: DurableWorkSnapshotRowCase): number =>
    rowCase === "workItem" ? 1 : rowCase === "workAttempt" ? 2 : 3;
  return rank(left.rowCase) - rank(right.rowCase) ||
    compareUtf8(left.uid, right.uid);
}
