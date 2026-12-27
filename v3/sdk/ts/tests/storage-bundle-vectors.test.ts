import { describe, expect, test } from "bun:test";
import { fromBinary, toBinary } from "@bufbuild/protobuf";
import { createHash, createPublicKey, verify } from "node:crypto";

import {
  buildHpkeBaselineVector,
  contentKeyDerivationLabel,
  decryptHpkeBaselineVector,
  ephemeralDerivationLabel,
  hpkeSuiteRef,
  recipientDerivationLabel,
  reservedHpkeSuiteRef,
  validateBundleRecipient,
} from "../../../conformance/ts/hpke-baseline.ts";
import {
  PublicSigningKeySchema,
  SigningAlgorithm,
} from "../src/gen/spaces/v1/session_pb.ts";
import {
  BundleEncryptionHeaderSchema,
  BundleManifestSchema,
} from "../src/gen/spaces/v1/storage_types_pb.ts";

type StorageBundleFixture = Record<
  | "public_key_hex"
  | "public_signing_key_canonical_hex"
  | "signing_key_fingerprint_sha256_hex"
  | "body_hex"
  | "body_sha256_hex"
  | "manifest_canonical_hex"
  | "signed_prefix_through_body_hex"
  | "signed_prefix_through_body_sha256_hex"
  | "signing_payload_hex"
  | "signature_hex"
  | "hpke_suite_ref"
  | "recipient_private_key_derivation_label"
  | "ephemeral_private_key_derivation_label"
  | "content_key_derivation_label"
  | "recipient_public_key_hex"
  | "recipient_key_fingerprint_sha256_hex"
  | "hpke_info_hex"
  | "encapsulated_key_hex"
  | "wrapped_content_key_hex"
  | "complete_signed_plaintext_hex"
  | "encryption_header_canonical_hex"
  | "encryption_header_cleared_canonical_hex"
  | "encryption_header_canonical_sha256_hex"
  | "chunk_0_aad_hex"
  | "chunk_0_ciphertext_hex",
  string
> & {
  encoding: string;
  fixture_usage: string;
};

const fixture = (await Bun.file(
  new URL("../../../conformance/fixtures/v1/storage-bundle.json", import.meta.url),
).json()) as StorageBundleFixture;

const hex = (value: string): Uint8Array => {
  if (!/^(?:[0-9a-f]{2})+$/.test(value)) {
    throw new Error(`Invalid canonical lowercase hex: ${value}`);
  }
  return Uint8Array.fromHex(value);
};
const toHex = (value: Uint8Array): string => Buffer.from(value).toString("hex");
const sha256 = (value: Uint8Array): Uint8Array =>
  createHash("sha256").update(value).digest();

describe("spec 11 canonical storage bundle vector", () => {
  test("reproduces canonical manifest bytes, hashes, and Ed25519 signature", () => {
    expect(fixture.encoding).toBe("spaces.canonical-proto.v1");
    expect(fixture.fixture_usage).toContain("never stored");

    const manifestBytes = hex(fixture.manifest_canonical_hex);
    const manifest = fromBinary(BundleManifestSchema, manifestBytes, {
      readUnknownFields: false,
    });
    expect(manifest.bundleFormatVersion).toBe(1);
    expect(manifest.exportingHostKey?.algorithm).toBe(SigningAlgorithm.ED25519);
    expect(toHex(manifest.exportingHostKey?.publicKey ?? new Uint8Array())).toBe(
      fixture.public_key_hex,
    );
    expect(
      toHex(
        toBinary(BundleManifestSchema, manifest, { writeUnknownFields: false }),
      ),
    ).toBe(fixture.manifest_canonical_hex);
    expect(toHex(sha256(hex(fixture.body_hex)))).toBe(fixture.body_sha256_hex);
    expect(toHex(manifest.records[0]?.sha256 ?? new Uint8Array())).toBe(
      fixture.body_sha256_hex,
    );

    const publicKeyBytes = toBinary(
      PublicSigningKeySchema,
      manifest.exportingHostKey!,
      { writeUnknownFields: false },
    );
    expect(toHex(publicKeyBytes)).toBe(
      fixture.public_signing_key_canonical_hex,
    );
    expect(toHex(sha256(publicKeyBytes))).toBe(
      fixture.signing_key_fingerprint_sha256_hex,
    );

    const signedPrefix = hex(fixture.signed_prefix_through_body_hex);
    expect(toHex(sha256(signedPrefix))).toBe(
      fixture.signed_prefix_through_body_sha256_hex,
    );
    const signingPayload = Buffer.concat([
      Buffer.from("spaces.v1/bundle\0"),
      sha256(signedPrefix),
    ]);
    expect(toHex(signingPayload)).toBe(fixture.signing_payload_hex);

    const spki = Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"),
      hex(fixture.public_key_hex),
    ]);
    const publicKey = createPublicKey({ key: spki, format: "der", type: "spki" });
    expect(
      verify(null, signingPayload, publicKey, hex(fixture.signature_hex)),
    ).toBe(true);

    const tampered = Uint8Array.from(signingPayload);
    tampered[tampered.length - 1]! ^= 1;
    expect(verify(null, tampered, publicKey, hex(fixture.signature_hex))).toBe(
      false,
    );
  });

  test("reproduces the complete baseline HPKE and chunk vector", () => {
    expect(fixture.hpke_suite_ref).toBe(hpkeSuiteRef);
    expect(fixture.recipient_private_key_derivation_label).toBe(
      recipientDerivationLabel,
    );
    expect(fixture.ephemeral_private_key_derivation_label).toBe(
      ephemeralDerivationLabel,
    );
    expect(fixture.content_key_derivation_label).toBe(
      contentKeyDerivationLabel,
    );

    const fingerprintInput = Buffer.concat([
      Buffer.from("spaces.v1/bundle-recipient-key\0"),
      Buffer.from(fixture.hpke_suite_ref),
      Buffer.from([0]),
      hex(fixture.recipient_public_key_hex),
    ]);
    expect(toHex(sha256(fingerprintInput))).toBe(
      fixture.recipient_key_fingerprint_sha256_hex,
    );

    const vector = buildHpkeBaselineVector({
      signingKeyFingerprintSha256: hex(
        fixture.signing_key_fingerprint_sha256_hex,
      ),
      signature: hex(fixture.signature_hex),
      signedPrefixThroughBody: hex(fixture.signed_prefix_through_body_hex),
    });
    const expectedFields = new Map<Uint8Array, string>([
      [vector.recipientPublicKey, fixture.recipient_public_key_hex],
      [
        vector.recipientKeyFingerprintSha256,
        fixture.recipient_key_fingerprint_sha256_hex,
      ],
      [vector.hpkeInfo, fixture.hpke_info_hex],
      [vector.encapsulatedKey, fixture.encapsulated_key_hex],
      [vector.wrappedContentKey, fixture.wrapped_content_key_hex],
      [
        vector.completeSignedPlaintext,
        fixture.complete_signed_plaintext_hex,
      ],
      [
        vector.encryptionHeaderCanonical,
        fixture.encryption_header_canonical_hex,
      ],
      [
        vector.encryptionHeaderClearedCanonical,
        fixture.encryption_header_cleared_canonical_hex,
      ],
      [
        vector.encryptionHeaderCanonicalSha256,
        fixture.encryption_header_canonical_sha256_hex,
      ],
      [vector.chunkAad, fixture.chunk_0_aad_hex],
      [vector.chunkCiphertext, fixture.chunk_0_ciphertext_hex],
    ]);
    for (const [actual, expected] of expectedFields) {
      expect(toHex(actual)).toBe(expected);
    }

    const header = fromBinary(
      BundleEncryptionHeaderSchema,
      hex(fixture.encryption_header_canonical_hex),
      { readUnknownFields: false },
    );
    expect(header.hpkeSuiteRef).toBe(fixture.hpke_suite_ref);
    header.encapsulatedKey = new Uint8Array();
    header.wrappedContentKey = new Uint8Array();
    const cleared = toBinary(BundleEncryptionHeaderSchema, header, {
      writeUnknownFields: false,
    });
    expect(toHex(cleared)).toBe(
      fixture.encryption_header_cleared_canonical_hex,
    );
    expect(toHex(sha256(vector.encryptionHeaderCanonical))).toBe(
      fixture.encryption_header_canonical_sha256_hex,
    );

    expect(toHex(decryptHpkeBaselineVector(vector))).toBe(
      fixture.complete_signed_plaintext_hex,
    );
    expect(() =>
      decryptHpkeBaselineVector(
        vector,
        "spaceskit-test-only/hpke-wrong-recipient/1",
      ),
    ).toThrow();
    const tampered = {
      ...vector,
      chunkCiphertext: Uint8Array.from(vector.chunkCiphertext),
    };
    tampered.chunkCiphertext[0]! ^= 1;
    expect(() => decryptHpkeBaselineVector(tampered)).toThrow();
  });

  test("rejects fingerprint mismatch and reserved suite before HPKE", () => {
    const suppliedFingerprint = hex(
      fixture.recipient_key_fingerprint_sha256_hex,
    );
    suppliedFingerprint[0]! ^= 1;
    expect(() =>
      validateBundleRecipient(
        fixture.hpke_suite_ref,
        hex(fixture.recipient_public_key_hex),
        suppliedFingerprint,
      ),
    ).toThrow("INVALID_ARGUMENT:RECIPIENT_KEY_FINGERPRINT");
    expect(() =>
      validateBundleRecipient(
        reservedHpkeSuiteRef,
        hex(fixture.recipient_public_key_hex),
        hex(fixture.recipient_key_fingerprint_sha256_hex),
      ),
    ).toThrow("UNSUPPORTED_VERSION");
    expect(fixture.hpke_suite_ref).not.toBe(
      reservedHpkeSuiteRef,
    );
  });
});
