import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { clone, create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { LocalHostUserPresenceProofSchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { PublicSigningKeySchema, SigningAlgorithm } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import fixture from "../../conformance/fixtures/v1/pairing-local-approval.json";
import { pairingLocalAttestationPayload, verifyPairingLocalAttestation } from "./pairing-local-attestation.ts";
import { pairingLocalApprovalDigest } from "./pairing-local-approval.ts";

const hex = (value: string) => Buffer.from(value, "hex");
function input() {
  const issuedAt = create(TimestampSchema, { seconds: BigInt(fixture.issuedAt.seconds), nanos: fixture.issuedAt.nanos });
  return {
    ceremonyUid: fixture.attestation.ceremonyUid,
    uiPeerDigest: hex(fixture.attestation.uiPeerDigestHex),
    displayedTranscriptDigest: hex(fixture.transcriptDigestHex),
    pinnedApprovalKey: create(PublicSigningKeySchema, { algorithm: SigningAlgorithm.P256_SHA256, publicKey: hex(fixture.attestation.publicKeyHex) }),
    now: issuedAt,
    proof: create(LocalHostUserPresenceProofSchema, {
      challengeNonce: hex(fixture.challengeNonceHex), approvalDigestSha256: hex(fixture.approvalDigestHex), issuedAt,
      expiresAt: create(TimestampSchema, { seconds: BigInt(fixture.expiresAt.seconds), nanos: fixture.expiresAt.nanos }),
      methodRef: fixture.attestation.methodRef, hostAttestation: hex(fixture.attestation.signatureHex),
    }),
  };
}

test("attestation matches independently signed P256 vector and exact context", () => {
  const value = input();
  expect(pairingLocalAttestationPayload(value.ceremonyUid, value.uiPeerDigest, value.proof.approvalDigestSha256)).toEqual(hex(fixture.attestation.payloadHex));
  expect(verifyPairingLocalAttestation(value)).toBe(true);
  expect(verifyPairingLocalAttestation({ ...value, uiPeerDigest: new Uint8Array(32) })).toBe(false);
  expect(verifyPairingLocalAttestation({ ...value, displayedTranscriptDigest: new Uint8Array(32) })).toBe(false);
  expect(verifyPairingLocalAttestation({ ...value, ceremonyUid: "prc_0198a8612a0b72598000000000000002" })).toBe(false);
});

test("attestation rejects expired, future, wrong-method and overlong proof windows", () => {
  const value = input();
  expect(verifyPairingLocalAttestation({ ...value, now: value.proof.expiresAt! })).toBe(false);
  const early = clone(TimestampSchema, value.now); early.nanos--;
  expect(verifyPairingLocalAttestation({ ...value, now: early })).toBe(false);
  const method = clone(LocalHostUserPresenceProofSchema, value.proof); method.methodRef = "unattended";
  expect(verifyPairingLocalAttestation({ ...value, proof: method })).toBe(false);
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const publicJwk = pair.publicKey.export({ format: "jwk" });
  const pinnedApprovalKey = create(PublicSigningKeySchema, {
    algorithm: SigningAlgorithm.P256_SHA256,
    publicKey: Buffer.concat([Buffer.from([4]), Buffer.from(publicJwk.x!, "base64url"), Buffer.from(publicJwk.y!, "base64url")]),
  });
  for (const extraNano of [0, 1]) {
    const proof = clone(LocalHostUserPresenceProofSchema, value.proof);
    proof.expiresAt = clone(TimestampSchema, proof.issuedAt!);
    proof.expiresAt.seconds += 60n; proof.expiresAt.nanos += extraNano;
    proof.approvalDigestSha256 = pairingLocalApprovalDigest({
      displayedTranscriptDigest: value.displayedTranscriptDigest, challengeNonce: proof.challengeNonce,
      issuedAt: proof.issuedAt!, expiresAt: proof.expiresAt,
    });
    proof.hostAttestation = sign("sha256", pairingLocalAttestationPayload(value.ceremonyUid, value.uiPeerDigest, proof.approvalDigestSha256), {
      key: pair.privateKey, dsaEncoding: "ieee-p1363",
    });
    expect(verifyPairingLocalAttestation({ ...value, pinnedApprovalKey, proof })).toBe(extraNano === 0);
  }
});
