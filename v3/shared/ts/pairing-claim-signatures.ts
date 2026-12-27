import { createHash } from "node:crypto";
import { clone } from "@bufbuild/protobuf";
import type {
  PurposeBoundSigningKey,
} from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { ClientKeyPurpose } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import type {
  SubmitPairingClaimRequest,
} from "../../sdk/ts/src/gen/spaces/v1/pairing_service_pb.ts";
import { SubmitPairingClaimRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_service_pb.ts";
import { publicSigningKeyFingerprint } from "../../sdk/ts/src/session-auth.ts";
import { verifySessionAuthSignature } from "../../sdk/ts/src/session-auth.ts";
import { canonicalProtoBytes } from "./canonical-proto.ts";

const DOMAIN = new TextEncoder().encode("spaces.v1/pairing-key-possession");
const MAX_CLAIM_BYTES = 16 * 1024;

export type PairingClaimSigningMaterial = Readonly<{
  claimDigest: Uint8Array;
  signingPayloads: readonly Uint8Array[];
}>;

export function pairingClaimSigningMaterial(
  claim: SubmitPairingClaimRequest,
): PairingClaimSigningMaterial {
  validateClaim(claim, false);
  const canonicalClaim = canonicalClaimBytes(claim);
  const claimDigest = new Uint8Array(createHash("sha256").update(canonicalClaim).digest());
  const signingPayloads = claim.signingKeys.map((key) => possessionPayload(claim, key));
  const authIndex = claim.signingKeys.findIndex((key) => key.purpose === ClientKeyPurpose.AUTHENTICATION);
  if (authIndex < 0) throw new TypeError("claim requires an authentication key");
  const finalPayloads = [...signingPayloads];
  finalPayloads[authIndex] = concat(signingPayloads[authIndex]!, Uint8Array.of(0), claimDigest);
  return { claimDigest, signingPayloads: finalPayloads };
}

/** Checks signing proofs only; the Host still owns token, pin, expiry and encryption-profile admission. */
export function verifyPairingClaimSignatures(claim: SubmitPairingClaimRequest): boolean {
  try {
    validateClaim(claim, true);
    const material = pairingClaimSigningMaterial(claim);
    return claim.signingKeys.every((key, index) =>
      key.key !== undefined && verifySessionAuthSignature(
        key.key,
        material.signingPayloads[index]!,
        claim.keyPossessionSignatures[index]!,
      )
    );
  } catch {
    return false;
  }
}

function validateClaim(claim: SubmitPairingClaimRequest, requireProofs: boolean): void {
  if (!typedUuidV7(claim.pairingCeremonyUid, "prc") ||
    !typedUuidV7(claim.hostUid, "host") ||
    claim.hostSigningKeyFingerprintSha256.length !== 32 ||
    claim.phoneNonce.length !== 32) {
    throw new TypeError("claim identity or nonce is invalid");
  }
  if (claim.signingKeys.length === 0 ||
    (requireProofs && claim.keyPossessionSignatures.length !== claim.signingKeys.length)) {
    throw new TypeError("claim signing proof count is invalid");
  }
  const purposes = new Set<number>();
  const fingerprints = new Set<string>();
  let authenticationCount = 0;
  for (const key of claim.signingKeys) {
    if (key.key === undefined || ![ClientKeyPurpose.AUTHENTICATION, ClientKeyPurpose.APPROVAL].includes(key.purpose)) {
      throw new TypeError("claim signing-key purpose is invalid");
    }
    if (purposes.has(key.purpose)) throw new TypeError("claim signing-key purpose is duplicated");
    purposes.add(key.purpose);
    const actual = publicSigningKeyFingerprint(key.key);
    if (!equal(actual, key.fingerprintSha256)) throw new TypeError("claim signing-key fingerprint is invalid");
    const fingerprint = Buffer.from(actual).toString("hex");
    if (fingerprints.has(fingerprint)) throw new TypeError("claim key fingerprint is duplicated");
    fingerprints.add(fingerprint);
    if (key.purpose === ClientKeyPurpose.AUTHENTICATION) authenticationCount++;
  }
  if (authenticationCount !== 1) throw new TypeError("claim requires exactly one authentication key");
  const encryptionPurposes = new Set<number>();
  let noiseStaticCount = 0;
  for (const key of claim.encryptionKeys) {
    if (![ClientKeyPurpose.NOISE_STATIC, ClientKeyPurpose.BUNDLE_RECIPIENT].includes(key.purpose) || key.fingerprintSha256.length !== 32) {
      throw new TypeError("claim encryption-key purpose is invalid");
    }
    if (encryptionPurposes.has(key.purpose)) throw new TypeError("claim encryption-key purpose is duplicated");
    encryptionPurposes.add(key.purpose);
    if (key.purpose === ClientKeyPurpose.NOISE_STATIC) noiseStaticCount++;
    const fingerprint = Buffer.from(key.fingerprintSha256).toString("hex");
    if (fingerprints.has(fingerprint)) throw new TypeError("claim key fingerprint is duplicated");
    fingerprints.add(fingerprint);
  }
  if (noiseStaticCount !== 1) throw new TypeError("claim requires exactly one Noise static key");
  if (canonicalProtoBytes(SubmitPairingClaimRequestSchema, claim).length > MAX_CLAIM_BYTES) {
    throw new TypeError("claim exceeds 16 KiB");
  }
}

function typedUuidV7(value: string, prefix: string): boolean {
  const match = new RegExp(`^${prefix}_[0-9a-f]{32}$`).exec(value);
  return match !== null && match[0][prefix.length + 1 + 12] === "7" &&
    ["8", "9", "a", "b"].includes(match[0][prefix.length + 1 + 16]!);
}

function canonicalClaimBytes(claim: SubmitPairingClaimRequest): Uint8Array {
  const withoutProofs = clone(SubmitPairingClaimRequestSchema, claim);
  withoutProofs.keyPossessionSignatures = [];
  return canonicalProtoBytes(SubmitPairingClaimRequestSchema, withoutProofs);
}

function possessionPayload(claim: SubmitPairingClaimRequest, key: PurposeBoundSigningKey): Uint8Array {
  if (key.key === undefined) throw new TypeError("claim signing key is missing");
  const purpose = new Uint8Array(4);
  new DataView(purpose.buffer).setUint32(0, key.purpose, false);
  return concat(
    DOMAIN,
    Uint8Array.of(0),
    new TextEncoder().encode(claim.pairingCeremonyUid),
    Uint8Array.of(0),
    claim.phoneNonce,
    Uint8Array.of(0),
    purpose,
    Uint8Array.of(0),
    publicSigningKeyFingerprint(key.key),
  );
}

function equal(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const output = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { output.set(part, offset); offset += part.length; }
  return output;
}
