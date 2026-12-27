import { expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fromBinary, toBinary } from "@bufbuild/protobuf";
import { ClientKeyPurpose, PairingTranscriptSchema, PurposeBoundEncryptionKeySchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { NOISE_PAIRING_SUITE, pairingEncryptionKeyFingerprint } from "../../shared/ts/pairing-encryption-keys.ts";
import { create } from "@bufbuild/protobuf";
import {
  pairingTranscriptSigningMaterial,
  pairingHostCountersigningPayload,
} from "../../shared/ts/pairing-signatures.ts";

test("spec 09 canonical transcript client signature and Host countersignature", () => {
  const f = JSON.parse(readFileSync(join(import.meta.dir, "../fixtures/v1/pairing-transcript.json"), "utf8")); const bytes = Buffer.from(f.canonical_transcript_hex, "hex");
  expect(toBinary(PairingTranscriptSchema, fromBinary(PairingTranscriptSchema, bytes))).toEqual(bytes);
  const transcript = fromBinary(PairingTranscriptSchema, bytes);
  const material = pairingTranscriptSigningMaterial(transcript);
  const digest = Buffer.from(material.transcriptDigest); expect(digest.toString("hex")).toBe(f.transcript_sha256_hex);
  const clientPayload = Buffer.from(material.clientSigningPayload); expect(clientPayload.toString("hex")).toBe(f.client_signing_payload_hex);
  const key = (hex: string) => createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(hex, "hex")]), format: "der", type: "spki" });
  const clientSignature = Buffer.from(f.client_signature_hex, "hex"); expect(verify(null, clientPayload, key(f.client_test_only_ed25519_public_key_hex), clientSignature)).toBe(true);
  const hostPayload = Buffer.from(pairingHostCountersigningPayload(material.transcriptDigest, clientSignature)); expect(hostPayload.toString("hex")).toBe(f.host_countersigning_payload_hex);
  expect(verify(null, hostPayload, key(f.host_test_only_ed25519_public_key_hex), Buffer.from(f.host_countersignature_hex, "hex"))).toBe(true);
  const changed = Buffer.from(clientPayload); changed[changed.length - 1] = changed[changed.length - 1]! ^ 1; expect(verify(null, changed, key(f.client_test_only_ed25519_public_key_hex), clientSignature)).toBe(false);
});

test("Host approval signature uses a distinct transcript domain", () => {
  const f = JSON.parse(readFileSync(join(import.meta.dir, "../fixtures/v1/pairing-transcript.json"), "utf8"));
  const transcript = fromBinary(PairingTranscriptSchema, Buffer.from(f.canonical_transcript_hex, "hex"));
  transcript.hostNoiseStaticKey = create(PurposeBoundEncryptionKeySchema, {
    purpose: ClientKeyPurpose.NOISE_STATIC,
    suiteRef: NOISE_PAIRING_SUITE,
    publicKey: new Uint8Array(32).fill(7),
  });
  transcript.hostNoiseStaticKey.fingerprintSha256 = pairingEncryptionKeyFingerprint(transcript.hostNoiseStaticKey);
  const material = pairingTranscriptSigningMaterial(transcript);
  const hostPayload = Buffer.from(material.hostApprovalSigningPayload);
  expect(hostPayload.subarray(0, Buffer.from("spaces.v1/pairing-host-approval\0").length))
    .toEqual(Buffer.from("spaces.v1/pairing-host-approval\0"));
  expect(hostPayload).not.toEqual(Buffer.from(material.clientSigningPayload));
  const pair = generateKeyPairSync("ed25519");
  const signature = sign(null, hostPayload, pair.privateKey);
  expect(verify(null, hostPayload, pair.publicKey, signature)).toBe(true);
  expect(verify(null, material.clientSigningPayload, pair.publicKey, signature)).toBe(false);
  transcript.hostNoiseStaticKey.publicKey[0]! ^= 1;
  transcript.hostNoiseStaticKey.fingerprintSha256 = pairingEncryptionKeyFingerprint(transcript.hostNoiseStaticKey);
  const changed = pairingTranscriptSigningMaterial(transcript).hostApprovalSigningPayload;
  expect(verify(null, changed, pair.publicKey, signature)).toBe(false);
});
