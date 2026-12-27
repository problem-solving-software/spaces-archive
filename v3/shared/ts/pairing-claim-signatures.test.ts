import { expect, test } from "bun:test";
import { clone, create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { readFileSync } from "node:fs";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  ClientKeyPurpose,
  PurposeBoundEncryptionKeySchema,
  PurposeBoundSigningKeySchema,
} from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { SigningAlgorithm, PublicSigningKeySchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { publicSigningKeyFingerprint } from "../../sdk/ts/src/session-auth.ts";
import { SubmitPairingClaimRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_service_pb.ts";
import { pairingClaimSigningMaterial, verifyPairingClaimSignatures } from "./pairing-claim-signatures.ts";

test("claim proofs match the shared Swift/TypeScript golden vector", () => {
  const fixture = JSON.parse(readFileSync(
    new URL("../../conformance/fixtures/v1/pairing-claim.json", import.meta.url), "utf8",
  ));
  const claim = fromBinary(SubmitPairingClaimRequestSchema, Buffer.from(fixture.canonical_claim_hex, "hex"));
  const material = pairingClaimSigningMaterial(claim);
  expect(Buffer.from(material.claimDigest).toString("hex")).toBe(fixture.claim_digest_hex);
  expect(material.signingPayloads.map((bytes) => Buffer.from(bytes).toString("hex")))
    .toEqual(fixture.signing_payloads_hex);
  expect(verifyPairingClaimSignatures(claim)).toBe(true);
});

function keyPair(algorithm: SigningAlgorithm) {
  const pair = algorithm === SigningAlgorithm.ED25519
    ? generateKeyPairSync("ed25519")
    : generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const der = pair.publicKey.export({ type: "spki", format: "der" });
  const bytes = algorithm === SigningAlgorithm.ED25519 ? der.subarray(-32) : der.subarray(-65);
  return {
    privateKey: pair.privateKey,
    publicKey: create(PublicSigningKeySchema, {
      algorithm,
      publicKey: new Uint8Array(bytes),
    }),
  };
}

function validClaim() {
  const auth = keyPair(SigningAlgorithm.ED25519);
  const approval = keyPair(SigningAlgorithm.P256_SHA256);
  const claim = create(SubmitPairingClaimRequestSchema, {
    pairingCeremonyUid: "prc_018f0e7e2a0b72598000000000000001",
    claimToken: new Uint8Array(16).fill(1),
    displayName: "Phone",
    platformRef: "ios",
    signingKeys: [
      create(PurposeBoundSigningKeySchema, {
        key: auth.publicKey,
        purpose: ClientKeyPurpose.AUTHENTICATION,
        fingerprintSha256: new Uint8Array(32),
      }),
      create(PurposeBoundSigningKeySchema, {
        key: approval.publicKey,
        purpose: ClientKeyPurpose.APPROVAL,
        fingerprintSha256: new Uint8Array(32),
      }),
    ],
    encryptionKeys: [create(PurposeBoundEncryptionKeySchema, {
      suiteRef: "Noise_XX_25519_ChaChaPoly_SHA256",
      publicKey: new Uint8Array(32).fill(8),
      purpose: ClientKeyPurpose.NOISE_STATIC,
      fingerprintSha256: new Uint8Array(32).fill(9),
    })],
    phoneNonce: new Uint8Array(32).fill(2),
    phoneEphemeralKey: new Uint8Array(32).fill(3),
    hostUid: "host_018f0e7e2a0b72598000000000000001",
    hostSigningKeyFingerprintSha256: new Uint8Array(32).fill(4),
  });
  claim.signingKeys.forEach((entry) => {
    entry.fingerprintSha256 = publicSigningKeyFingerprint(entry.key!);
  });
  const material = pairingClaimSigningMaterial(claim);
  claim.keyPossessionSignatures = claim.signingKeys.map((entry, index) =>
    new Uint8Array(entry.key!.algorithm === SigningAlgorithm.ED25519
      ? sign(null, material.signingPayloads[index]!, auth.privateKey)
      : sign("sha256", material.signingPayloads[index]!, { key: approval.privateKey, dsaEncoding: "ieee-p1363" }))
  );
  return claim;
}

test("claim signing material includes the canonical claim digest", () => {
  const key = create(PublicSigningKeySchema, {
    algorithm: SigningAlgorithm.ED25519,
    publicKey: new Uint8Array(32).fill(7),
  });
  const claim = create(SubmitPairingClaimRequestSchema, {
    pairingCeremonyUid: "prc_018f0e7e2a0b72598000000000000001",
    claimToken: new Uint8Array(16).fill(1),
    displayName: "Phone",
    platformRef: "ios",
    signingKeys: [create(PurposeBoundSigningKeySchema, {
      key,
      purpose: ClientKeyPurpose.AUTHENTICATION,
      fingerprintSha256: publicSigningKeyFingerprint(key),
    })],
    encryptionKeys: [create(PurposeBoundEncryptionKeySchema, {
      suiteRef: "Noise_XX_25519_ChaChaPoly_SHA256",
      publicKey: new Uint8Array(32).fill(8),
      purpose: ClientKeyPurpose.NOISE_STATIC,
      fingerprintSha256: new Uint8Array(32).fill(9),
    })],
    phoneNonce: new Uint8Array(32).fill(2),
    phoneEphemeralKey: new Uint8Array(32).fill(3),
    hostUid: "host_018f0e7e2a0b72598000000000000001",
    hostSigningKeyFingerprintSha256: new Uint8Array(32).fill(4),
  });
  const expectedDigest = createHash("sha256")
    .update(toBinary(SubmitPairingClaimRequestSchema, claim)).digest();
  const expectedPayload = Buffer.concat([
    Buffer.from(`spaces.v1/pairing-key-possession\0${claim.pairingCeremonyUid}\0`),
    claim.phoneNonce,
    Buffer.from([0, 0, 0, 0, 1, 0]), // separator, uint32be(AUTHENTICATION), separator
    publicSigningKeyFingerprint(key), Buffer.from([0]), expectedDigest,
  ]);
  expect(Buffer.from(pairingClaimSigningMaterial(claim).signingPayloads[0]!)).toEqual(expectedPayload);
});

test("verifies Ed25519 and P-256 role proofs and binds metadata/encryption declarations", () => {
  const claim = validClaim();
  expect(verifyPairingClaimSignatures(claim)).toBe(true);
  const changed = clone(SubmitPairingClaimRequestSchema, claim);
  changed.displayName = "Changed";
  expect(verifyPairingClaimSignatures(changed)).toBe(false);
  const changedEncryption = clone(SubmitPairingClaimRequestSchema, claim);
  const encryptionKey = changedEncryption.encryptionKeys[0]!;
  const encryptionBytes = new Uint8Array(encryptionKey.publicKey);
  encryptionBytes[0] = (encryptionBytes[0] ?? 0) ^ 1;
  encryptionKey.publicKey = encryptionBytes;
  expect(verifyPairingClaimSignatures(changedEncryption)).toBe(false);
  const changedHost = clone(SubmitPairingClaimRequestSchema, claim);
  changedHost.hostUid = "host_018f0e7e2a0b72598000000000000002";
  expect(verifyPairingClaimSignatures(changedHost)).toBe(false);
  const changedPin = clone(SubmitPairingClaimRequestSchema, claim);
  changedPin.hostSigningKeyFingerprintSha256 = new Uint8Array(32).fill(5);
  expect(verifyPairingClaimSignatures(changedPin)).toBe(false);
});

test("rejects reordered proofs, duplicate/wrong purposes, and unknown fields", () => {
  const claim = validClaim();
  const reordered = clone(SubmitPairingClaimRequestSchema, claim);
  reordered.keyPossessionSignatures.reverse();
  expect(verifyPairingClaimSignatures(reordered)).toBe(false);
  const duplicatePurpose = clone(SubmitPairingClaimRequestSchema, claim);
  duplicatePurpose.signingKeys[1]!.purpose = ClientKeyPurpose.AUTHENTICATION;
  expect(verifyPairingClaimSignatures(duplicatePurpose)).toBe(false);
  const wrongPurpose = clone(SubmitPairingClaimRequestSchema, claim);
  wrongPurpose.signingKeys[0]!.purpose = ClientKeyPurpose.NOISE_STATIC;
  expect(verifyPairingClaimSignatures(wrongPurpose)).toBe(false);
  const unknown = clone(SubmitPairingClaimRequestSchema, claim);
  (unknown as { $unknown?: unknown[] }).$unknown = [new Uint8Array([0x80, 1])];
  expect(verifyPairingClaimSignatures(unknown)).toBe(false);
  const wrongVersion = clone(SubmitPairingClaimRequestSchema, claim);
  wrongVersion.pairingCeremonyUid = "prc_018f0e7e2a0b62598000000000000001";
  expect(() => pairingClaimSigningMaterial(wrongVersion)).toThrow("claim identity or nonce is invalid");
  const wrongHost = clone(SubmitPairingClaimRequestSchema, claim);
  wrongHost.hostUid = "host_018f0e7e2a0b62598000000000000001";
  expect(() => pairingClaimSigningMaterial(wrongHost)).toThrow("claim identity or nonce is invalid");
});
