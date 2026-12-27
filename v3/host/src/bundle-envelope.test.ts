import { afterEach, describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { createHash, createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BundleEncryptionHeaderSchema,
  BundleRecipientSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  decryptBundleEnvelope,
  encryptBundleEnvelope,
} from "./bundle-envelope.ts";
import { ProtectedBundleStagingStore } from "./bundle-staging.ts";
import {
  BASELINE_BUNDLE_HPKE_SUITE,
  bundleRecipientFingerprint,
} from "./durable-bundle-security.ts";
import { NodeBundleEnvelopeKeyProvider } from "./node-bundle-envelope-key-provider.ts";

interface Fixture {
  readonly recipient_private_key_derivation_label: string;
  readonly ephemeral_private_key_derivation_label: string;
  readonly content_key_derivation_label: string;
  readonly recipient_public_key_hex: string;
  readonly complete_signed_plaintext_hex: string;
  readonly encryption_header_canonical_hex: string;
  readonly encapsulated_key_hex: string;
  readonly wrapped_content_key_hex: string;
  readonly chunk_0_ciphertext_hex: string;
}
const fixture = await Bun.file(new URL(
  "../../conformance/fixtures/v1/storage-bundle.json",
  import.meta.url,
)).json() as Fixture;

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

function setup() {
  const root = mkdtempSync(join(tmpdir(), "spaceskit-bundle-envelope-"));
  roots.push(root);
  return new ProtectedBundleStagingStore(root);
}

function digest(bytes: Uint8Array): Uint8Array {
  return createHash("sha256").update(bytes).digest();
}

function createSealedStage(
  staging: ProtectedBundleStagingStore,
  handle: string,
  bytes: Uint8Array,
): void {
  staging.create(handle);
  staging.append(handle, 0n, bytes);
  staging.seal(handle, BigInt(bytes.byteLength), digest(bytes));
}

describe("streaming Bundle SPCE envelope", () => {
  test("reproduces the complete canonical baseline header and ciphertext", () => {
    const staging = setup();
    const keys = new DeterministicFixtureKeyProvider();
    const descriptor = keys.create(BASELINE_BUNDLE_HPKE_SUITE);
    expect(Buffer.from(descriptor.publicKey).toString("hex")).toBe(fixture.recipient_public_key_hex);
    const recipient = create(BundleRecipientSchema, {
      hpkeSuiteRef: BASELINE_BUNDLE_HPKE_SUITE,
      recipientPublicKey: descriptor.publicKey,
      recipientKeyFingerprintSha256: bundleRecipientFingerprint(
        BASELINE_BUNDLE_HPKE_SUITE,
        descriptor.publicKey,
      ),
    });
    const plaintext = Uint8Array.fromHex(fixture.complete_signed_plaintext_hex);
    const source = "bst_018f0e7e2a0b7cc09f3b4d5e6f708401";
    const output = "bst_018f0e7e2a0b7cc09f3b4d5e6f708402";
    createSealedStage(staging, source, plaintext);
    staging.create(output);
    const result = encryptBundleEnvelope({
      staging,
      plaintextStageRef: source,
      plaintextSizeBytes: BigInt(plaintext.byteLength),
      plaintextSha256: digest(plaintext),
      outputStageRef: output,
      recipient,
      keys,
    });
    expect(Buffer.from(canonicalProtoBytes(BundleEncryptionHeaderSchema, result.header)).toString("hex"))
      .toBe(fixture.encryption_header_canonical_hex);
    expect(Buffer.from(result.header.encapsulatedKey).toString("hex")).toBe(fixture.encapsulated_key_hex);
    expect(Buffer.from(result.header.wrappedContentKey).toString("hex")).toBe(fixture.wrapped_content_key_hex);
    const envelope = staging.read(output, 0n, Number(result.sizeBytes));
    const headerLength = decodeVarint(envelope, 5);
    const ciphertextOffset = headerLength.next + headerLength.value;
    const ciphertextLength = decodeVarint(envelope, ciphertextOffset);
    expect(Buffer.from(envelope.subarray(ciphertextLength.next)).toString("hex"))
      .toBe(fixture.chunk_0_ciphertext_hex);
    expect(keys.contentKeyCount()).toBe(0);
  });

  test("round-trips multiple chunks with bounded protected reads", () => {
    const staging = setup();
    const keys = new NodeBundleEnvelopeKeyProvider();
    const descriptor = keys.create(BASELINE_BUNDLE_HPKE_SUITE);
    const recipient = create(BundleRecipientSchema, {
      hpkeSuiteRef: descriptor.suiteRef,
      recipientPublicKey: descriptor.publicKey,
      recipientKeyFingerprintSha256: bundleRecipientFingerprint(descriptor.suiteRef, descriptor.publicKey),
    });
    const plaintext = new Uint8Array(65_536 + 23);
    for (let index = 0; index < plaintext.length; index += 1) plaintext[index] = index % 251;
    const source = "bst_018f0e7e2a0b7cc09f3b4d5e6f708403";
    const encrypted = "bst_018f0e7e2a0b7cc09f3b4d5e6f708404";
    const restored = "bst_018f0e7e2a0b7cc09f3b4d5e6f708405";
    createSealedStage(staging, source, plaintext);
    staging.create(encrypted);
    const sealed = encryptBundleEnvelope({
      staging,
      plaintextStageRef: source,
      plaintextSizeBytes: BigInt(plaintext.byteLength),
      plaintextSha256: digest(plaintext),
      outputStageRef: encrypted,
      recipient,
      keys,
    });
    staging.create(restored);
    const opened = decryptBundleEnvelope({
      staging,
      encryptedStageRef: encrypted,
      encryptedSizeBytes: sealed.sizeBytes,
      encryptedSha256: sealed.sha256,
      plaintextOutputStageRef: restored,
      maxPlaintextBytes: 1_000_000n,
      keys,
      resolveRecipientPrivateKey: (suite, fingerprint) =>
        suite === descriptor.suiteRef && Buffer.from(fingerprint).equals(Buffer.from(recipient.recipientKeyFingerprintSha256))
          ? descriptor
          : undefined,
    });
    expect(opened.sizeBytes).toBe(BigInt(plaintext.byteLength));
    expect(opened.sha256).toEqual(digest(plaintext));
    expect(staging.read(restored, 0n, plaintext.byteLength)).toEqual(plaintext);
    expect(keys.contentKeyCount()).toBe(0);
  });

  test("rejects tampering, wrong recipients, and non-minimal framing without plaintext residue", () => {
    const staging = setup();
    const keys = new NodeBundleEnvelopeKeyProvider();
    const descriptor = keys.create(BASELINE_BUNDLE_HPKE_SUITE);
    const wrong = keys.create(BASELINE_BUNDLE_HPKE_SUITE);
    const recipient = create(BundleRecipientSchema, {
      hpkeSuiteRef: descriptor.suiteRef,
      recipientPublicKey: descriptor.publicKey,
      recipientKeyFingerprintSha256: bundleRecipientFingerprint(descriptor.suiteRef, descriptor.publicKey),
    });
    const plaintext = Uint8Array.of(1, 2, 3, 4, 5);
    const source = "bst_018f0e7e2a0b7cc09f3b4d5e6f708406";
    const encrypted = "bst_018f0e7e2a0b7cc09f3b4d5e6f708407";
    createSealedStage(staging, source, plaintext);
    staging.create(encrypted);
    const sealed = encryptBundleEnvelope({
      staging, plaintextStageRef: source, plaintextSizeBytes: 5n,
      plaintextSha256: digest(plaintext), outputStageRef: encrypted, recipient, keys,
    });
    const encryptedBytes = staging.read(encrypted, 0n, Number(sealed.sizeBytes));

    const wrongOutput = "bst_018f0e7e2a0b7cc09f3b4d5e6f708408";
    staging.create(wrongOutput);
    expect(() => decryptBundleEnvelope({
      staging, encryptedStageRef: encrypted, encryptedSizeBytes: sealed.sizeBytes,
      encryptedSha256: sealed.sha256, plaintextOutputStageRef: wrongOutput,
      maxPlaintextBytes: 1_000n, keys,
      resolveRecipientPrivateKey: () => ({ ...descriptor, handle: wrong.handle }),
    })).toThrow("authentication failed");
    expect(staging.exists(wrongOutput)).toBe(false);

    const tampered = new Uint8Array(encryptedBytes);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 1;
    const tamperedStage = "bst_018f0e7e2a0b7cc09f3b4d5e6f708409";
    const tamperedOutput = "bst_018f0e7e2a0b7cc09f3b4d5e6f70840a";
    createSealedStage(staging, tamperedStage, tampered);
    staging.create(tamperedOutput);
    expect(() => decryptBundleEnvelope({
      staging, encryptedStageRef: tamperedStage, encryptedSizeBytes: BigInt(tampered.length),
      encryptedSha256: digest(tampered), plaintextOutputStageRef: tamperedOutput,
      maxPlaintextBytes: 1_000n, keys,
      resolveRecipientPrivateKey: () => descriptor,
    })).toThrow("authentication failed");
    expect(staging.exists(tamperedOutput)).toBe(false);

    const canonicalHeaderLength = decodeVarint(encryptedBytes, 5);
    const encodedHeaderLength = encryptedBytes.subarray(5, canonicalHeaderLength.next);
    const nonMinimalHeaderLength = new Uint8Array(encodedHeaderLength.byteLength + 1);
    nonMinimalHeaderLength.set(encodedHeaderLength);
    const terminalHeaderLengthByte = encodedHeaderLength.byteLength - 1;
    nonMinimalHeaderLength[terminalHeaderLengthByte] =
      nonMinimalHeaderLength[terminalHeaderLengthByte]! | 0x80;
    const nonMinimal = Buffer.concat([
      encryptedBytes.subarray(0, 5),
      nonMinimalHeaderLength,
      encryptedBytes.subarray(canonicalHeaderLength.next),
    ]);
    const nonMinimalStage = "bst_018f0e7e2a0b7cc09f3b4d5e6f70840b";
    const nonMinimalOutput = "bst_018f0e7e2a0b7cc09f3b4d5e6f70840c";
    createSealedStage(staging, nonMinimalStage, nonMinimal);
    staging.create(nonMinimalOutput);
    expect(() => decryptBundleEnvelope({
      staging, encryptedStageRef: nonMinimalStage, encryptedSizeBytes: BigInt(nonMinimal.length),
      encryptedSha256: digest(nonMinimal), plaintextOutputStageRef: nonMinimalOutput,
      maxPlaintextBytes: 1_000n, keys,
      resolveRecipientPrivateKey: () => descriptor,
    })).toThrow("minimally encoded");
    expect(staging.exists(nonMinimalOutput)).toBe(false);
    expect(keys.contentKeyCount()).toBe(0);
  });

  test("rejects recipient mismatch and reserved suite before allocating a content key", () => {
    const staging = setup();
    const keys = new NodeBundleEnvelopeKeyProvider();
    const descriptor = keys.create(BASELINE_BUNDLE_HPKE_SUITE);
    const plaintext = Uint8Array.of(1);
    const source = "bst_018f0e7e2a0b7cc09f3b4d5e6f70840d";
    createSealedStage(staging, source, plaintext);
    const badFingerprint = create(BundleRecipientSchema, {
      hpkeSuiteRef: BASELINE_BUNDLE_HPKE_SUITE,
      recipientPublicKey: descriptor.publicKey,
      recipientKeyFingerprintSha256: new Uint8Array(32),
    });
    const output = "bst_018f0e7e2a0b7cc09f3b4d5e6f70840e";
    staging.create(output);
    expect(() => encryptBundleEnvelope({
      staging, plaintextStageRef: source, plaintextSizeBytes: 1n,
      plaintextSha256: digest(plaintext), outputStageRef: output,
      recipient: badFingerprint, keys,
    })).toThrow("fingerprint");
    expect(keys.contentKeyCount()).toBe(0);
    expect(staging.exists(output)).toBe(false);

    const reservedSuite = create(BundleRecipientSchema, {
      ...badFingerprint,
      hpkeSuiteRef: "spaces.hpke-reserved/1",
    });
    const reservedOutput = "bst_018f0e7e2a0b7cc09f3b4d5e6f70840f";
    staging.create(reservedOutput);
    expect(() => encryptBundleEnvelope({
      staging, plaintextStageRef: source, plaintextSizeBytes: 1n,
      plaintextSha256: digest(plaintext), outputStageRef: reservedOutput,
      recipient: reservedSuite, keys,
    })).toThrow("unsupported Bundle HPKE suite");
    expect(keys.contentKeyCount()).toBe(0);
    expect(staging.exists(reservedOutput)).toBe(false);
  });

  test("fails closed before unwrap for a mismatched resolved descriptor", () => {
    const staging = setup();
    const keys = new NodeBundleEnvelopeKeyProvider();
    const descriptor = keys.create(BASELINE_BUNDLE_HPKE_SUITE);
    const recipient = create(BundleRecipientSchema, {
      hpkeSuiteRef: descriptor.suiteRef,
      recipientPublicKey: descriptor.publicKey,
      recipientKeyFingerprintSha256: bundleRecipientFingerprint(descriptor.suiteRef, descriptor.publicKey),
    });
    const plaintext = Uint8Array.of(1, 2, 3);
    const source = "bst_018f0e7e2a0b7cc09f3b4d5e6f708420";
    const encrypted = "bst_018f0e7e2a0b7cc09f3b4d5e6f708421";
    const output = "bst_018f0e7e2a0b7cc09f3b4d5e6f708422";
    createSealedStage(staging, source, plaintext);
    staging.create(encrypted);
    const sealed = encryptBundleEnvelope({
      staging, plaintextStageRef: source, plaintextSizeBytes: 3n,
      plaintextSha256: digest(plaintext), outputStageRef: encrypted, recipient, keys,
    });
    staging.create(output);
    expect(() => decryptBundleEnvelope({
      staging, encryptedStageRef: encrypted, encryptedSizeBytes: sealed.sizeBytes,
      encryptedSha256: sealed.sha256, plaintextOutputStageRef: output,
      maxPlaintextBytes: 1_000n, keys,
      resolveRecipientPrivateKey: () => ({ ...descriptor, publicKey: new Uint8Array(32) }),
    })).toThrow("does not match the header");
    expect(staging.exists(output)).toBe(false);
    expect(keys.contentKeyCount()).toBe(0);
  });
});

class DeterministicFixtureKeyProvider extends NodeBundleEnvelopeKeyProvider {
  #handleCounter = 0;
  protected override randomBytes(length: number): Buffer {
    if (length === 4) return Buffer.from([0xa0, 0xa1, 0xa2, 0xa3]);
    if (length === 32) return createHash("sha256").update(fixture.content_key_derivation_label).digest();
    this.#handleCounter += 1;
    return Buffer.alloc(length, this.#handleCounter);
  }
  protected override generateRecipientKeyPair() { return pairFromLabel(fixture.recipient_private_key_derivation_label); }
  protected override generateEphemeralKeyPair() { return pairFromLabel(fixture.ephemeral_private_key_derivation_label); }
}

function pairFromLabel(label: string): { privateKey: KeyObject; publicKey: KeyObject } {
  const raw = createHash("sha256").update(label).digest();
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), raw]),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = createPublicKey({ key: privateKey.export({ format: "jwk" }), format: "jwk" });
  return { privateKey, publicKey };
}

function decodeVarint(bytes: Uint8Array, offset: number): { value: number; next: number } {
  let value = 0;
  let scale = 1;
  while (true) {
    const byte = bytes[offset++]!;
    value += (byte & 0x7f) * scale;
    if ((byte & 0x80) === 0) return { value, next: offset };
    scale *= 128;
  }
}
