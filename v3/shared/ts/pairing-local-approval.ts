import { createHash } from "node:crypto";
import { TimestampSchema, type Timestamp } from "@bufbuild/protobuf/wkt";
import { canonicalProtoBytes } from "./canonical-proto.ts";

/** Exact spec-09 local approval digest. Does not verify presence, attestation or freshness. */
export function pairingLocalApprovalDigest(input: {
  displayedTranscriptDigest: Uint8Array;
  challengeNonce: Uint8Array;
  issuedAt: Timestamp;
  expiresAt: Timestamp;
}): Uint8Array {
  if (input.displayedTranscriptDigest.length !== 32 || input.challengeNonce.length !== 32) {
    throw new TypeError("local pairing approval digest or nonce is invalid");
  }
  const issued = canonicalTimestamp(input.issuedAt);
  const expires = canonicalTimestamp(input.expiresAt);
  if (input.expiresAt.seconds < input.issuedAt.seconds ||
      (input.expiresAt.seconds === input.issuedAt.seconds && input.expiresAt.nanos <= input.issuedAt.nanos)) {
    throw new TypeError("local pairing approval window is invalid");
  }
  const hash = createHash("sha256");
  hash.update("spaces.v1/local-host-pairing-approval\0", "utf8");
  hash.update(input.displayedTranscriptDigest); hash.update(Uint8Array.of(0));
  hash.update(input.challengeNonce); hash.update(Uint8Array.of(0));
  hash.update(issued); hash.update(Uint8Array.of(0)); hash.update(expires);
  return new Uint8Array(hash.digest());
}

function canonicalTimestamp(value: Timestamp): Uint8Array {
  if (typeof value.seconds !== "bigint" || value.seconds < -62_135_596_800n ||
      value.seconds > 253_402_300_799n || !Number.isInteger(value.nanos) ||
      value.nanos < 0 || value.nanos > 999_999_999) {
    throw new TypeError("local pairing approval timestamp is invalid");
  }
  return canonicalProtoBytes(TimestampSchema, value);
}
