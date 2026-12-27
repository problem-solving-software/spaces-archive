import { timingSafeEqual } from "node:crypto";
import { TimestampSchema, type Timestamp } from "@bufbuild/protobuf/wkt";
import { LocalHostUserPresenceProofSchema, type LocalHostUserPresenceProof } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { PublicSigningKeySchema, SigningAlgorithm, type PublicSigningKey } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { verifySessionAuthSignature } from "../../sdk/ts/src/session-auth.ts";
import { canonicalProtoBytes } from "./canonical-proto.ts";
import { pairingLocalApprovalDigest } from "./pairing-local-approval.ts";

export const PAIRING_NATIVE_APPROVAL_METHOD = "local_authentication.pairing_secure_enclave/1";

export function pairingLocalAttestationPayload(ceremonyUid: string, uiPeerDigest: Uint8Array, approvalDigest: Uint8Array): Uint8Array {
  if (!/^prc_[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$/.test(ceremonyUid) || uiPeerDigest.length !== 32 || approvalDigest.length !== 32) {
    throw new TypeError("pairing attestation context is invalid");
  }
  return new Uint8Array(Buffer.concat([
    Buffer.from("spaces.v1/local-host-pairing-attestation\0"), Buffer.from(ceremonyUid),
    Buffer.from([0]), uiPeerDigest, Buffer.from([0]), approvalDigest,
  ]));
}

/** Cryptographic/freshness check only. Pins and UI identity must come from authenticated native
 * context, never the request; the controller still verifies/consumes its stored challenge.
 */
export function verifyPairingLocalAttestation(input: {
  ceremonyUid: string;
  uiPeerDigest: Uint8Array;
  displayedTranscriptDigest: Uint8Array;
  pinnedApprovalKey: PublicSigningKey;
  now: Timestamp;
  proof: LocalHostUserPresenceProof;
}): boolean {
  try {
    const { proof } = input;
    if (canonicalProtoBytes(LocalHostUserPresenceProofSchema, proof).length > 4096 ||
        proof.methodRef !== PAIRING_NATIVE_APPROVAL_METHOD || proof.issuedAt === undefined ||
        proof.expiresAt === undefined || proof.approvalDigestSha256.length !== 32 ||
        proof.hostAttestation.length !== 64 || input.pinnedApprovalKey.algorithm !== SigningAlgorithm.P256_SHA256) return false;
    canonicalProtoBytes(PublicSigningKeySchema, input.pinnedApprovalKey);
    const digest = pairingLocalApprovalDigest({
      displayedTranscriptDigest: input.displayedTranscriptDigest, challengeNonce: proof.challengeNonce,
      issuedAt: proof.issuedAt, expiresAt: proof.expiresAt,
    });
    if (!timingSafeEqual(digest, proof.approvalDigestSha256)) return false;
    const issued = nanoseconds(proof.issuedAt), expires = nanoseconds(proof.expiresAt), now = nanoseconds(input.now);
    if (expires - issued > 60_000_000_000n || now < issued || now >= expires) return false;
    return verifySessionAuthSignature(input.pinnedApprovalKey,
      pairingLocalAttestationPayload(input.ceremonyUid, input.uiPeerDigest, digest), proof.hostAttestation);
  } catch { return false; }
}

function nanoseconds(value: Timestamp): bigint {
  if (typeof value.seconds !== "bigint" || value.seconds < -62_135_596_800n ||
      value.seconds > 253_402_300_799n || !Number.isInteger(value.nanos) ||
      value.nanos < 0 || value.nanos > 999_999_999) throw new TypeError("invalid timestamp");
  canonicalProtoBytes(TimestampSchema, value);
  return value.seconds * 1_000_000_000n + BigInt(value.nanos);
}
