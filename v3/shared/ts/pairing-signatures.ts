import { createHash } from "node:crypto";
import type { PairingTranscript } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { PairingTranscriptSchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { canonicalProtoBytes } from "./canonical-proto.ts";

const CLIENT_TRANSCRIPT_DOMAIN = new TextEncoder().encode(
  "spaces.v1/pairing-transcript",
);
const HOST_APPROVAL_DOMAIN = new TextEncoder().encode(
  "spaces.v1/pairing-host-approval",
);
const HOST_COUNTERSIGNATURE_DOMAIN = new TextEncoder().encode(
  "spaces.v1/pairing-host-countersignature",
);

export type PairingTranscriptSigningMaterial = Readonly<{
  canonicalTranscript: Uint8Array;
  transcriptDigest: Uint8Array;
  clientSigningPayload: Uint8Array;
  hostApprovalSigningPayload: Uint8Array;
}>;

/** Builds all domain-separated payloads for the pairing transcript contract. */
export function pairingTranscriptSigningMaterial(
  transcript: PairingTranscript,
): PairingTranscriptSigningMaterial {
  const canonicalTranscript = canonicalProtoBytes(PairingTranscriptSchema, transcript);
  if (canonicalTranscript.length === 0) throw new TypeError("pairing transcript is empty");
  const transcriptDigest = new Uint8Array(
    createHash("sha256").update(canonicalTranscript).digest(),
  );
  const clientSigningPayload = domainPayload(CLIENT_TRANSCRIPT_DOMAIN, transcriptDigest);
  const hostApprovalSigningPayload = domainPayload(HOST_APPROVAL_DOMAIN, transcriptDigest);
  return {
    canonicalTranscript,
    transcriptDigest,
    clientSigningPayload,
    hostApprovalSigningPayload,
  };
}

export function pairingHostCountersigningPayload(
  transcriptDigest: Uint8Array,
  clientSignature: Uint8Array,
): Uint8Array {
  // Both supported signing algorithms use canonical 64-byte signatures (spec 01).
  if (transcriptDigest.length !== 32 || clientSignature.length !== 64) {
    throw new TypeError("pairing digest or client signature length is invalid");
  }
  return concat(
    HOST_COUNTERSIGNATURE_DOMAIN,
    Uint8Array.of(0),
    transcriptDigest,
    Uint8Array.of(0),
    clientSignature,
  );
}

function domainPayload(domain: Uint8Array, digest: Uint8Array): Uint8Array {
  return concat(domain, Uint8Array.of(0), digest);
}

function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}
