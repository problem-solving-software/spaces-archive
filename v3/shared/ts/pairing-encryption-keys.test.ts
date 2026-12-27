import { expect, test } from "bun:test";
import { clone, create } from "@bufbuild/protobuf";
import { ClientKeyPurpose, PurposeBoundEncryptionKeySchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { BASELINE_BUNDLE_HPKE_SUITE } from "./bundle-recipient-fingerprint.ts";
import { NOISE_PAIRING_SUITE, pairingEncryptionKeyFingerprint, validatePairingEncryptionKeys } from "./pairing-encryption-keys.ts";

function key(purpose = ClientKeyPurpose.NOISE_STATIC, offset = 0) {
  const result = create(PurposeBoundEncryptionKeySchema, {
    purpose,
    suiteRef: purpose === ClientKeyPurpose.NOISE_STATIC ? NOISE_PAIRING_SUITE : BASELINE_BUNDLE_HPKE_SUITE,
    publicKey: Uint8Array.from({ length: 32 }, (_, index) => index + offset),
  });
  result.fingerprintSha256 = pairingEncryptionKeyFingerprint(result);
  return result;
}

test("Noise declaration fingerprint matches the fixed suite-bound vector", () => {
  const noise = key();
  expect(Buffer.from(noise.fingerprintSha256).toString("hex"))
    .toBe("6911991df48296c978757127b0e06cf2987d905695840cc2285beedd754c2845");
  expect(() => validatePairingEncryptionKeys([noise])).not.toThrow();
  expect(() => validatePairingEncryptionKeys([noise, key(ClientKeyPurpose.BUNDLE_RECIPIENT, 1)])).not.toThrow();
});

test("admission rejects fingerprints, unsupported suites, and cross-purpose key reuse", () => {
  const noise = key();
  const changed = clone(PurposeBoundEncryptionKeySchema, noise);
  changed.publicKey[0]! ^= 1;
  expect(() => validatePairingEncryptionKeys([changed])).toThrow("fingerprint mismatch");
  changed.suiteRef = "reserved-suite";
  expect(() => validatePairingEncryptionKeys([changed])).toThrow("unsupported");
  const reused = key(ClientKeyPurpose.BUNDLE_RECIPIENT);
  expect(() => validatePairingEncryptionKeys([noise, reused])).toThrow("reused");
  expect(() => validatePairingEncryptionKeys([reused])).toThrow("missing Noise");
  const short = clone(PurposeBoundEncryptionKeySchema, noise);
  short.publicKey = new Uint8Array(31);
  expect(() => validatePairingEncryptionKeys([short])).toThrow("32 bytes");
});
