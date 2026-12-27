import type { MessageShape } from "@bufbuild/protobuf";
import { clone, toBinary } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { createHash } from "node:crypto";

const MAX_UINT64 = (1n << 64n) - 1n;
const REQUEST_DOMAIN = new TextEncoder().encode("spaces.native-worker-absence-request/v1");
const RECEIPT_DOMAIN = new TextEncoder().encode("spaces.native-worker-absence-receipt/v1");

export interface NativeWorkerAbsenceEvidence {
  readonly workerGeneration: bigint;
  readonly nativeProof: Uint8Array;
}

export interface RecordNativeWorkerAbsenceInput {
  readonly predecessorExecutionLeaseUid: string;
  readonly successorExecutionLeaseUid: string;
  readonly absence: NativeWorkerAbsenceEvidence;
  readonly observedAt: MessageShape<typeof TimestampSchema>;
  readonly idempotencyKey: string;
}

export interface NativeWorkerAbsenceReceipt {
  readonly predecessorExecutionLeaseUid: string;
  readonly workerGeneration: bigint;
  readonly successorExecutionLeaseUid: string;
  readonly nativeProof: Uint8Array;
  readonly nativeProofSha256: Uint8Array;
  readonly observedAt: MessageShape<typeof TimestampSchema>;
  readonly recordedAt: MessageShape<typeof TimestampSchema>;
  readonly idempotencyKey: string;
  readonly requestSha256: Uint8Array;
  readonly receiptSha256: Uint8Array;
}

export function encodeNativeWorkerAbsenceProof(workerGeneration: bigint): Uint8Array {
  requireWorkerGeneration(workerGeneration);
  const proof = new Uint8Array(8);
  new DataView(proof.buffer).setBigUint64(0, workerGeneration, false);
  return proof;
}

export function validateNativeWorkerAbsenceProof(
  workerGeneration: bigint,
  nativeProof: Uint8Array,
): void {
  const expected = encodeNativeWorkerAbsenceProof(workerGeneration);
  if (!bytesEqual(nativeProof, expected)) {
    throw new Error("native Worker absence proof does not bind its generation");
  }
}

export function canonicalNativeWorkerAbsenceRequest(
  input: RecordNativeWorkerAbsenceInput,
): Uint8Array {
  if (
    input.predecessorExecutionLeaseUid.length === 0 ||
    input.successorExecutionLeaseUid.length === 0 ||
    input.idempotencyKey.length === 0
  ) {
    throw new Error("native Worker absence request is incomplete");
  }
  validateNativeWorkerAbsenceProof(
    input.absence.workerGeneration,
    input.absence.nativeProof,
  );
  return encodeFields(REQUEST_DOMAIN, [
    new TextEncoder().encode(input.predecessorExecutionLeaseUid),
    encodeNativeWorkerAbsenceProof(input.absence.workerGeneration),
    new TextEncoder().encode(input.successorExecutionLeaseUid),
    input.absence.nativeProof,
    toBinary(TimestampSchema, input.observedAt, { writeUnknownFields: false }),
    new TextEncoder().encode(input.idempotencyKey),
  ]);
}

export function createNativeWorkerAbsenceReceipt(
  input: RecordNativeWorkerAbsenceInput,
  recordedAt: MessageShape<typeof TimestampSchema>,
): NativeWorkerAbsenceReceipt {
  const request = canonicalNativeWorkerAbsenceRequest(input);
  const requestSha256 = createHash("sha256").update(request).digest();
  const nativeProofSha256 = createHash("sha256").update(input.absence.nativeProof).digest();
  const receiptWithoutDigest = {
    predecessorExecutionLeaseUid: input.predecessorExecutionLeaseUid,
    workerGeneration: input.absence.workerGeneration,
    successorExecutionLeaseUid: input.successorExecutionLeaseUid,
    nativeProof: Uint8Array.from(input.absence.nativeProof),
    nativeProofSha256: Uint8Array.from(nativeProofSha256),
    observedAt: clone(TimestampSchema, input.observedAt),
    recordedAt: clone(TimestampSchema, recordedAt),
    idempotencyKey: input.idempotencyKey,
    requestSha256: Uint8Array.from(requestSha256),
  };
  const receiptSha256 = createHash("sha256")
    .update(canonicalNativeWorkerAbsenceReceipt(receiptWithoutDigest))
    .digest();
  return { ...receiptWithoutDigest, receiptSha256 };
}

export function canonicalNativeWorkerAbsenceReceipt(
  receipt: Omit<NativeWorkerAbsenceReceipt, "receiptSha256">,
): Uint8Array {
  return encodeFields(RECEIPT_DOMAIN, [
    new TextEncoder().encode(receipt.predecessorExecutionLeaseUid),
    encodeNativeWorkerAbsenceProof(receipt.workerGeneration),
    new TextEncoder().encode(receipt.successorExecutionLeaseUid),
    receipt.nativeProof,
    receipt.nativeProofSha256,
    toBinary(TimestampSchema, receipt.observedAt, { writeUnknownFields: false }),
    toBinary(TimestampSchema, receipt.recordedAt, { writeUnknownFields: false }),
    new TextEncoder().encode(receipt.idempotencyKey),
    receipt.requestSha256,
  ]);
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

function requireWorkerGeneration(workerGeneration: bigint): void {
  if (workerGeneration < 1n || workerGeneration > MAX_UINT64) {
    throw new Error("native Worker absence generation is invalid");
  }
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength &&
    left.every((value, index) => value === right[index]);
}
