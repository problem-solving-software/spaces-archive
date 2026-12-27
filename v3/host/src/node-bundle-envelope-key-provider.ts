import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";

import type {
  BundleContentKeyHandle,
  BundleEnvelopeKeyProvider,
} from "./bundle-envelope-key-provider.ts";
import {
  BASELINE_BUNDLE_HPKE_SUITE,
  BundleSecurityInvariantError,
  BundleSecurityUnsupportedVersionError,
  type LocalBundleRecipientKeyDescriptor,
} from "./durable-bundle-security.ts";

const KEM_ID = 0x0020;
const KDF_ID = 0x0001;
const AEAD_ID = 0x0002;
const HASH_LENGTH = 32;

/**
 * Functional in-memory RFC 9180 provider used by the reference Host and tests.
 * Apple production wiring replaces recipient persistence with a Keychain-backed adapter; callers
 * see only the same opaque handles.
 */
export class NodeBundleEnvelopeKeyProvider implements BundleEnvelopeKeyProvider {
  readonly #recipientKeys = new Map<string, { privateKey: KeyObject; descriptor: LocalBundleRecipientKeyDescriptor }>();
  readonly #contentKeys = new Map<BundleContentKeyHandle, Uint8Array>();

  create(suiteRef: string): LocalBundleRecipientKeyDescriptor {
    requireSuite(suiteRef);
    const pair = this.generateRecipientKeyPair();
    const descriptor: LocalBundleRecipientKeyDescriptor = {
      handle: `brk_${this.randomBytes(16).toString("hex")}`,
      suiteRef,
      publicKey: rawX25519PublicKey(pair.publicKey),
      protection: "test-only-memory",
    };
    this.#recipientKeys.set(descriptor.handle, {
      privateKey: pair.privateKey,
      descriptor: copyDescriptor(descriptor),
    });
    return copyDescriptor(descriptor);
  }

  descriptor(handle: string): LocalBundleRecipientKeyDescriptor | undefined {
    const value = this.#recipientKeys.get(handle)?.descriptor;
    return value === undefined ? undefined : copyDescriptor(value);
  }

  destroy(handle: string): void { this.#recipientKeys.delete(handle); }

  createContentKey(): BundleContentKeyHandle {
    const handle = `bck_${this.randomBytes(16).toString("hex")}` as BundleContentKeyHandle;
    this.#contentKeys.set(handle, new Uint8Array(this.randomBytes(32)));
    return handle;
  }

  randomNoncePrefix(): Uint8Array { return new Uint8Array(this.randomBytes(4)); }

  wrapContentKey(
    contentKey: BundleContentKeyHandle,
    recipientPublicKey: Uint8Array,
    info: Uint8Array,
    aad: Uint8Array,
  ): { encapsulatedKey: Uint8Array; wrappedContentKey: Uint8Array } {
    const content = this.#requireContentKey(contentKey);
    const recipient = x25519PublicKey(recipientPublicKey);
    const ephemeral = this.generateEphemeralKeyPair();
    const encapsulatedKey = rawX25519PublicKey(ephemeral.publicKey);
    const shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipient });
    rejectAllZeroDh(shared);
    const context = hpkeContext(shared, encapsulatedKey, recipientPublicKey, info);
    return {
      encapsulatedKey,
      wrappedContentKey: aesGcmSeal(context.key, context.baseNonce, aad, content),
    };
  }

  unwrapContentKey(
    recipientPrivateHandle: string,
    encapsulatedKey: Uint8Array,
    wrappedContentKey: Uint8Array,
    info: Uint8Array,
    aad: Uint8Array,
  ): BundleContentKeyHandle {
    const recipient = this.#recipientKeys.get(recipientPrivateHandle);
    if (recipient === undefined) throw new BundleSecurityInvariantError("recipient private-key handle is unavailable");
    const ephemeral = x25519PublicKey(encapsulatedKey);
    const shared = diffieHellman({ privateKey: recipient.privateKey, publicKey: ephemeral });
    rejectAllZeroDh(shared);
    const context = hpkeContext(
      shared,
      encapsulatedKey,
      recipient.descriptor.publicKey,
      info,
    );
    const content = aesGcmOpen(context.key, context.baseNonce, aad, wrappedContentKey);
    try {
      if (content.byteLength !== 32) throw new BundleSecurityInvariantError("unwrapped Bundle content key is invalid");
      const handle = `bck_${this.randomBytes(16).toString("hex")}` as BundleContentKeyHandle;
      this.#contentKeys.set(handle, new Uint8Array(content));
      return handle;
    } finally {
      content.fill(0);
    }
  }

  sealChunk(
    contentKey: BundleContentKeyHandle,
    nonce: Uint8Array,
    aad: Uint8Array,
    plaintext: Uint8Array,
  ): Uint8Array {
    return aesGcmSeal(this.#requireContentKey(contentKey), nonce, aad, plaintext);
  }

  openChunk(
    contentKey: BundleContentKeyHandle,
    nonce: Uint8Array,
    aad: Uint8Array,
    ciphertext: Uint8Array,
  ): Uint8Array {
    return aesGcmOpen(this.#requireContentKey(contentKey), nonce, aad, ciphertext);
  }

  destroyContentKey(handle: BundleContentKeyHandle): void {
    this.#contentKeys.get(handle)?.fill(0);
    this.#contentKeys.delete(handle);
  }

  contentKeyCount(): number { return this.#contentKeys.size; }

  protected randomBytes(length: number): Buffer { return randomBytes(length); }
  protected generateRecipientKeyPair(): { privateKey: KeyObject; publicKey: KeyObject } {
    return generateKeyPairSync("x25519");
  }
  protected generateEphemeralKeyPair(): { privateKey: KeyObject; publicKey: KeyObject } {
    return generateKeyPairSync("x25519");
  }

  #requireContentKey(handle: BundleContentKeyHandle): Uint8Array {
    const value = this.#contentKeys.get(handle);
    if (value === undefined) throw new BundleSecurityInvariantError("Bundle content-key handle is unavailable");
    return value;
  }
}

function requireSuite(value: string): void {
  if (value !== BASELINE_BUNDLE_HPKE_SUITE) {
    throw new BundleSecurityUnsupportedVersionError("unsupported Bundle HPKE suite");
  }
}

function hpkeContext(
  dh: Uint8Array,
  encapsulatedKey: Uint8Array,
  recipientPublicKey: Uint8Array,
  info: Uint8Array,
): { key: Uint8Array; baseNonce: Uint8Array } {
  const kemSuite = Buffer.concat([Buffer.from("KEM"), uint16(KEM_ID)]);
  const eaePrk = labeledExtract(kemSuite, new Uint8Array(), "eae_prk", dh);
  const sharedSecret = labeledExpand(
    kemSuite,
    eaePrk,
    "shared_secret",
    Buffer.concat([encapsulatedKey, recipientPublicKey]),
    HASH_LENGTH,
  );
  const suite = Buffer.concat([
    Buffer.from("HPKE"), uint16(KEM_ID), uint16(KDF_ID), uint16(AEAD_ID),
  ]);
  const pskIdHash = labeledExtract(suite, new Uint8Array(), "psk_id_hash", new Uint8Array());
  const infoHash = labeledExtract(suite, new Uint8Array(), "info_hash", info);
  const context = Buffer.concat([Buffer.from([0]), pskIdHash, infoHash]);
  const secret = labeledExtract(suite, sharedSecret, "secret", new Uint8Array());
  return {
    key: labeledExpand(suite, secret, "key", context, 32),
    baseNonce: labeledExpand(suite, secret, "base_nonce", context, 12),
  };
}

function labeledExtract(
  suite: Uint8Array,
  salt: Uint8Array,
  label: string,
  ikm: Uint8Array,
): Uint8Array {
  return createHmac("sha256", salt.byteLength === 0 ? Buffer.alloc(HASH_LENGTH) : salt)
    .update(Buffer.concat([Buffer.from("HPKE-v1"), suite, Buffer.from(label), ikm]))
    .digest();
}

function labeledExpand(
  suite: Uint8Array,
  prk: Uint8Array,
  label: string,
  info: Uint8Array,
  length: number,
): Uint8Array {
  const labeledInfo = Buffer.concat([
    uint16(length), Buffer.from("HPKE-v1"), suite, Buffer.from(label), info,
  ]);
  const blocks: Uint8Array[] = [];
  let previous = new Uint8Array();
  for (let index = 1; blocks.length * HASH_LENGTH < length; index += 1) {
    previous = createHmac("sha256", prk)
      .update(Buffer.concat([previous, labeledInfo, Buffer.from([index])]))
      .digest();
    blocks.push(previous);
  }
  return Buffer.concat(blocks).subarray(0, length);
}

function aesGcmSeal(
  key: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  plaintext: Uint8Array,
): Uint8Array {
  if (key.byteLength !== 32 || nonce.byteLength !== 12) {
    throw new BundleSecurityInvariantError("Bundle AEAD key or nonce is invalid");
  }
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad, { plaintextLength: plaintext.byteLength });
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

function aesGcmOpen(
  key: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  ciphertext: Uint8Array,
): Uint8Array {
  if (key.byteLength !== 32 || nonce.byteLength !== 12 || ciphertext.byteLength < 16) {
    throw new BundleSecurityInvariantError("Bundle AEAD input is invalid");
  }
  try {
    const body = ciphertext.subarray(0, ciphertext.byteLength - 16);
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(aad, { plaintextLength: body.byteLength });
    decipher.setAuthTag(ciphertext.subarray(ciphertext.byteLength - 16));
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    throw new BundleSecurityInvariantError("Bundle AEAD authentication failed");
  }
}

function x25519PublicKey(raw: Uint8Array): KeyObject {
  if (raw.byteLength !== 32) throw new BundleSecurityInvariantError("X25519 public key must be 32 bytes");
  try {
    return createPublicKey({
      key: Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), raw]),
      format: "der",
      type: "spki",
    });
  } catch {
    throw new BundleSecurityInvariantError("X25519 public key is invalid");
  }
}

function rawX25519PublicKey(publicKey: KeyObject): Uint8Array {
  const der = publicKey.export({ format: "der", type: "spki" });
  return new Uint8Array(der.subarray(der.byteLength - 32));
}

function rejectAllZeroDh(value: Uint8Array): void {
  if (value.every((byte) => byte === 0)) {
    throw new BundleSecurityInvariantError("X25519 produced the all-zero shared secret");
  }
}

function uint16(value: number): Uint8Array {
  const result = Buffer.alloc(2);
  result.writeUInt16BE(value);
  return result;
}

function copyDescriptor(value: LocalBundleRecipientKeyDescriptor): LocalBundleRecipientKeyDescriptor {
  return { ...value, publicKey: new Uint8Array(value.publicKey) };
}
