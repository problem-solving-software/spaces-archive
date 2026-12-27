import type { MessageShape } from "@bufbuild/protobuf";
import { clone, toBinary } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { createHash } from "node:crypto";
import type {
  AgentTurnProviderSessionDisposition,
  AgentTurnProviderTerminalOutcome,
  AgentTurnProviderTerminalSource,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";

const PROOF_DOMAIN = new TextEncoder().encode(
  "spaces.recovery-successor-cleanup-proof/v1",
);
const CANCELLATION_REQUEST_DOMAIN = new TextEncoder().encode(
  "spaces.recovery-successor-cancellation-request/v1",
);
const SYSTEM_CANCELLATION_REQUEST_DOMAIN = new TextEncoder().encode(
  "spaces.recovery-successor-cancellation-request/v2",
);
const PENDING_GENERATION_TEARDOWN_RECEIPT_DOMAIN = new TextEncoder().encode(
  "spaces.recovery-successor-pending-generation-teardown-receipt/v1",
);

export interface RecoverySuccessorCleanupProofFields {
  readonly predecessorExecutionLeaseUid: string;
  readonly workerGeneration: bigint;
  readonly successorExecutionLeaseUid: string;
  readonly nativeAbsenceReceiptSha256: Uint8Array;
  readonly providerTerminalReceiptSha256: Uint8Array;
  readonly providerTurnBindingSha256: Uint8Array;
  readonly harnessRef: string;
  readonly providerRef: string;
  readonly providerSessionRef: string;
  readonly providerTurnRef: string;
  readonly terminalSource: AgentTurnProviderTerminalSource;
  readonly terminalOutcome: AgentTurnProviderTerminalOutcome;
  readonly sessionDisposition: AgentTurnProviderSessionDisposition;
  readonly assembledAt: MessageShape<typeof TimestampSchema>;
  readonly idempotencyKey: string;
}

export interface RecoverySuccessorCleanupProof
  extends RecoverySuccessorCleanupProofFields {
  readonly proofSha256: Uint8Array;
}

export interface RecoverySuccessorCancellationRequestFields {
  readonly successorExecutionLeaseUid: string;
  readonly cleanupProofSha256: Uint8Array;
  readonly requestingParticipantUid?: string;
  readonly systemAttributed?: true;
  readonly state: number;
  readonly reasonRef: string;
  readonly idempotencyKey: string;
}

export interface RecoverySuccessorPendingGenerationTeardownReceiptFields {
  readonly successorExecutionLeaseUid: string;
  readonly cancellationRequestSha256: Uint8Array;
  readonly workerGeneration: bigint;
  readonly nativeProof: Uint8Array;
  readonly observedAt: MessageShape<typeof TimestampSchema>;
  readonly confirmedAt: MessageShape<typeof TimestampSchema>;
}

export function createRecoverySuccessorCleanupProof(
  fields: RecoverySuccessorCleanupProofFields,
): RecoverySuccessorCleanupProof {
  validateFields(fields);
  const copied = {
    ...fields,
    nativeAbsenceReceiptSha256: Uint8Array.from(fields.nativeAbsenceReceiptSha256),
    providerTerminalReceiptSha256: Uint8Array.from(
      fields.providerTerminalReceiptSha256,
    ),
    providerTurnBindingSha256: Uint8Array.from(fields.providerTurnBindingSha256),
    assembledAt: clone(TimestampSchema, fields.assembledAt),
  };
  const proofSha256 = createHash("sha256")
    .update(canonicalRecoverySuccessorCleanupProof(copied))
    .digest();
  return { ...copied, proofSha256 };
}

export function canonicalRecoverySuccessorCleanupProof(
  fields: RecoverySuccessorCleanupProofFields,
): Uint8Array {
  validateFields(fields);
  return encodeFields(PROOF_DOMAIN, [
    text(fields.predecessorExecutionLeaseUid),
    uint64(fields.workerGeneration),
    text(fields.successorExecutionLeaseUid),
    fields.nativeAbsenceReceiptSha256,
    fields.providerTerminalReceiptSha256,
    fields.providerTurnBindingSha256,
    text(fields.harnessRef),
    text(fields.providerRef),
    text(fields.providerSessionRef),
    text(fields.providerTurnRef),
    uint32(fields.terminalSource),
    uint32(fields.terminalOutcome),
    uint32(fields.sessionDisposition),
    toBinary(TimestampSchema, fields.assembledAt, { writeUnknownFields: false }),
    text(fields.idempotencyKey),
  ]);
}

export function canonicalRecoverySuccessorCancellationRequest(
  request: RecoverySuccessorCancellationRequestFields,
): Uint8Array {
  const actorAttributed =
    request.requestingParticipantUid !== undefined &&
    request.requestingParticipantUid.length > 0 &&
    request.systemAttributed !== true;
  const systemAttributed =
    request.requestingParticipantUid === undefined &&
    request.systemAttributed === true &&
    request.state === 5 &&
    request.reasonRef === "lease_expired";
  if (
    request.successorExecutionLeaseUid.length === 0 ||
    request.cleanupProofSha256.byteLength !== 32 ||
    (!actorAttributed && !systemAttributed) ||
    ![4, 5].includes(request.state) ||
    request.reasonRef.length === 0 ||
    request.idempotencyKey.length === 0
  ) {
    throw new Error("recovery successor cancellation request is incomplete");
  }
  if (systemAttributed) {
    return encodeFields(SYSTEM_CANCELLATION_REQUEST_DOMAIN, [
      text(request.successorExecutionLeaseUid),
      request.cleanupProofSha256,
      uint32(2),
      uint32(request.state),
      text(request.reasonRef),
      text(request.idempotencyKey),
    ]);
  }
  return encodeFields(CANCELLATION_REQUEST_DOMAIN, [
    text(request.successorExecutionLeaseUid),
    request.cleanupProofSha256,
    text(request.requestingParticipantUid!),
    uint32(request.state),
    text(request.reasonRef),
    text(request.idempotencyKey),
  ]);
}

export function canonicalRecoverySuccessorPendingGenerationTeardownReceipt(
  fields: RecoverySuccessorPendingGenerationTeardownReceiptFields,
): Uint8Array {
  if (
    fields.successorExecutionLeaseUid.length === 0 ||
    fields.cancellationRequestSha256.byteLength !== 32 ||
    fields.workerGeneration < 1n ||
    fields.workerGeneration >= (1n << 64n) ||
    fields.nativeProof.byteLength !== 40
  ) {
    throw new Error(
      "recovery successor pending-generation teardown receipt is incomplete",
    );
  }
  return encodeFields(PENDING_GENERATION_TEARDOWN_RECEIPT_DOMAIN, [
    text(fields.successorExecutionLeaseUid),
    fields.cancellationRequestSha256,
    uint64(fields.workerGeneration),
    fields.nativeProof,
    toBinary(TimestampSchema, fields.observedAt, { writeUnknownFields: false }),
    toBinary(TimestampSchema, fields.confirmedAt, { writeUnknownFields: false }),
  ]);
}

function validateFields(fields: RecoverySuccessorCleanupProofFields): void {
  if (
    fields.predecessorExecutionLeaseUid.length === 0 ||
    fields.workerGeneration < 1n ||
    fields.workerGeneration >= (1n << 64n) ||
    fields.successorExecutionLeaseUid.length === 0 ||
    fields.nativeAbsenceReceiptSha256.byteLength !== 32 ||
    fields.providerTerminalReceiptSha256.byteLength !== 32 ||
    fields.providerTurnBindingSha256.byteLength !== 32 ||
    fields.harnessRef.length === 0 ||
    fields.providerRef.length === 0 ||
    fields.providerSessionRef.length === 0 ||
    fields.providerTurnRef.length === 0 ||
    ![1, 2].includes(fields.terminalSource) ||
    ![1, 2, 3].includes(fields.terminalOutcome) ||
    ![1, 2].includes(fields.sessionDisposition) ||
    fields.idempotencyKey.length === 0
  ) {
    throw new Error("recovery successor cleanup proof is incomplete");
  }
}

function encodeFields(domain: Uint8Array, fields: readonly Uint8Array[]): Uint8Array {
  const length = 4 + domain.byteLength +
    fields.reduce((total, field) => total + 4 + field.byteLength, 0);
  const encoded = new Uint8Array(length);
  const view = new DataView(encoded.buffer);
  let offset = 0;
  offset = writeField(view, encoded, offset, domain);
  for (const field of fields) offset = writeField(view, encoded, offset, field);
  return encoded;
}

function writeField(
  view: DataView,
  destination: Uint8Array,
  offset: number,
  field: Uint8Array,
): number {
  view.setUint32(offset, field.byteLength, false);
  destination.set(field, offset + 4);
  return offset + 4 + field.byteLength;
}

function text(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function uint32(value: number): Uint8Array {
  const encoded = new Uint8Array(4);
  new DataView(encoded.buffer).setUint32(0, value, false);
  return encoded;
}

function uint64(value: bigint): Uint8Array {
  const encoded = new Uint8Array(8);
  new DataView(encoded.buffer).setBigUint64(0, value, false);
  return encoded;
}
