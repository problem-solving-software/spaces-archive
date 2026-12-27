import { ObservationEvidenceKind, ReportedLaunchClassification } from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";

export const OBSERVATION_SUBMISSION_VERSION = 2;
export const OBSERVATION_SUBMISSION_MAXIMUM_BODY_BYTES = 1500;

export interface ObservationSubmissionReceipt {
  readonly sourceUid: string;
  readonly providerRef: string;
  readonly idempotencyKey: string;
  readonly providerSessionRef: string;
  readonly evidenceKind: ObservationEvidenceKind;
  readonly reportedLaunchClassification: ReportedLaunchClassification;
}

export class ObservationSubmissionProtocolError extends Error {
  constructor(readonly code: "invalid" | "oversized") {
    super(code);
    this.name = "ObservationSubmissionProtocolError";
  }
}

/** Encode the private Worker → HostAgent envelope. It carries no registration fence. */
export function encodeObservationSubmission(
  token: Uint8Array,
  receipt: ObservationSubmissionReceipt,
): Uint8Array {
  if (token.byteLength !== 32) throw new ObservationSubmissionProtocolError("invalid");
  if (!Number.isInteger(receipt.evidenceKind) || receipt.evidenceKind < 1 || receipt.evidenceKind > 6) {
    throw new ObservationSubmissionProtocolError("invalid");
  }
  if (!Number.isInteger(receipt.reportedLaunchClassification) ||
      receipt.reportedLaunchClassification < ReportedLaunchClassification.UNKNOWN ||
      receipt.reportedLaunchClassification > ReportedLaunchClassification.AUTOMATION) {
    throw new ObservationSubmissionProtocolError("invalid");
  }
  const fields = [
    text(receipt.sourceUid, 36, value => typedObservationSourceUid(value)),
    text(receipt.providerRef, 256),
    text(receipt.idempotencyKey, 128, printableASCII),
    text(receipt.providerSessionRef, 1024, noControls),
    Uint8Array.of(receipt.evidenceKind),
    Uint8Array.of(receipt.reportedLaunchClassification),
  ];
  const bodyLength = 1 + 2 + token.byteLength + fields.reduce((sum, field) => sum + field.byteLength, 0);
  if (bodyLength > OBSERVATION_SUBMISSION_MAXIMUM_BODY_BYTES) {
    throw new ObservationSubmissionProtocolError("oversized");
  }
  const output = new Uint8Array(bodyLength);
  let offset = 0;
  output[offset++] = OBSERVATION_SUBMISSION_VERSION;
  output[offset++] = 0;
  output[offset++] = token.byteLength;
  output.set(token, offset); offset += token.byteLength;
  for (const field of fields) { output.set(field, offset); offset += field.byteLength; }
  return output;
}

function text(value: string, maximumBytes: number, validate: (value: string) => boolean = noControls): Uint8Array {
  const encoded = new TextEncoder().encode(value);
  let roundTripped: string;
  try {
    roundTripped = new TextDecoder("utf-8", { fatal: true }).decode(encoded);
  } catch {
    throw new ObservationSubmissionProtocolError("invalid");
  }
  if (roundTripped !== value || encoded.byteLength === 0 || encoded.byteLength > maximumBytes || !validate(value)) {
    throw new ObservationSubmissionProtocolError("invalid");
  }
  if (encoded.byteLength > 0xffff) throw new ObservationSubmissionProtocolError("invalid");
  const result = new Uint8Array(encoded.byteLength + 2);
  result[0] = encoded.byteLength >>> 8;
  result[1] = encoded.byteLength & 0xff;
  result.set(encoded, 2);
  return result;
}

function noControls(value: string): boolean {
  return !/\p{Cc}/u.test(value);
}

function printableASCII(value: string): boolean {
  return /^[\x20-\x7e]+$/u.test(value);
}

function typedObservationSourceUid(value: string): boolean {
  return /^obr_[0-9a-f]{32}$/u.test(value) && value[16] === "7" && /^[89ab]$/u.test(value[20]!);
}
