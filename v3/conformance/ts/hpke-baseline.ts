import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  type KeyObject,
} from "node:crypto";
import { create, toBinary } from "@bufbuild/protobuf";

import { SigningAlgorithm } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  BundleEncryptionHeaderSchema,
  BundleSignatureSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";

// RFC 9180 Base mode, specialized to the immutable Spec 11 baseline suite.
// Labels below derive test-process-only key bytes; no private bytes are persisted.
export const hpkeSuiteRef =
  "spaces.hpke-x25519-hkdf-sha256-aes-gcm-256/1";
export const reservedHpkeSuiteRef =
  "spaces.hpke-xwing-mlkem768-x25519-hkdf-sha256-aes-gcm-256/1";
export const recipientDerivationLabel =
  "spaceskit-test-only/hpke-recipient/1";
export const ephemeralDerivationLabel =
  "spaceskit-test-only/hpke-ephemeral/1";
export const contentKeyDerivationLabel =
  "spaceskit-test-only/bundle-content-key/1";

type InnerBundleInput = {
  signingKeyFingerprintSha256: Uint8Array;
  signature: Uint8Array;
  signedPrefixThroughBody: Uint8Array;
};

export type HpkeBaselineVector = {
  recipientPublicKey: Uint8Array;
  recipientKeyFingerprintSha256: Uint8Array;
  encapsulatedKey: Uint8Array;
  wrappedContentKey: Uint8Array;
  hpkeInfo: Uint8Array;
  encryptionHeaderCanonical: Uint8Array;
  encryptionHeaderClearedCanonical: Uint8Array;
  encryptionHeaderCanonicalSha256: Uint8Array;
  completeSignedPlaintext: Uint8Array;
  chunkAad: Uint8Array;
  chunkCiphertext: Uint8Array;
};

export function validateBundleRecipient(
  suiteRef: string,
  recipientPublicKey: Uint8Array,
  suppliedFingerprint: Uint8Array,
): void {
  if (suiteRef !== hpkeSuiteRef) {
    throw new Error("UNSUPPORTED_VERSION");
  }
  const expected = sha256(
    Buffer.concat([
      Buffer.from("spaces.v1/bundle-recipient-key\0"),
      Buffer.from(suiteRef),
      Buffer.from([0]),
      recipientPublicKey,
    ]),
  );
  if (!Buffer.from(expected).equals(Buffer.from(suppliedFingerprint))) {
    throw new Error("INVALID_ARGUMENT:RECIPIENT_KEY_FINGERPRINT");
  }
}

const KEM_ID = 0x20;
const KDF_ID = 0x01;
const AEAD_ID = 0x02;
const HASH_LENGTH = 32;

export function buildHpkeBaselineVector(
  input: InnerBundleInput,
): HpkeBaselineVector {
  const recipientPrivateKey = x25519PrivateKey(recipientDerivationLabel);
  const ephemeralPrivateKey = x25519PrivateKey(ephemeralDerivationLabel);
  const recipientPublicKey = x25519PublicBytes(recipientPrivateKey);
  const encapsulatedKey = x25519PublicBytes(ephemeralPrivateKey);
  const recipientKeyFingerprintSha256 = sha256(
    Buffer.concat([
      Buffer.from("spaces.v1/bundle-recipient-key\0"),
      Buffer.from(hpkeSuiteRef),
      Buffer.from([0]),
      recipientPublicKey,
    ]),
  );
  const hpkeInfo = Buffer.concat([
    Buffer.from("spaces.v1/bundle-content-key\0"),
    recipientKeyFingerprintSha256,
  ]);

  const bundleSignature = create(BundleSignatureSchema, {
    algorithm: SigningAlgorithm.ED25519,
    signingKeyFingerprintSha256: input.signingKeyFingerprintSha256,
    signature: input.signature,
  });
  const bundleSignatureBytes = toBinary(BundleSignatureSchema, bundleSignature, {
    writeUnknownFields: false,
  });
  const completeSignedPlaintext = Buffer.concat([
    input.signedPrefixThroughBody,
    encodeVarint(bundleSignatureBytes.length),
    bundleSignatureBytes,
  ]);

  const noncePrefix = Buffer.from([0xa0, 0xa1, 0xa2, 0xa3]);
  const headerBase = {
    envelopeVersion: 1,
    hpkeSuiteRef,
    recipientKeyFingerprintSha256,
    noncePrefix,
    plaintextChunkSizeBytes: 65_536,
    plaintextSizeBytes: BigInt(completeSignedPlaintext.length),
  };
  const clearedHeader = create(BundleEncryptionHeaderSchema, headerBase);
  const encryptionHeaderClearedCanonical = toBinary(
    BundleEncryptionHeaderSchema,
    clearedHeader,
    { writeUnknownFields: false },
  );

  const hpkeContext = setupBaseSender(
    ephemeralPrivateKey,
    encapsulatedKey,
    recipientPrivateKey,
    recipientPublicKey,
    hpkeInfo,
  );
  const contentKey = sha256(Buffer.from(contentKeyDerivationLabel));
  const wrappedContentKey = aesGcmSeal(
    hpkeContext.key,
    hpkeContext.baseNonce,
    encryptionHeaderClearedCanonical,
    contentKey,
  );
  const header = create(BundleEncryptionHeaderSchema, {
    ...headerBase,
    encapsulatedKey,
    wrappedContentKey,
  });
  const encryptionHeaderCanonical = toBinary(
    BundleEncryptionHeaderSchema,
    header,
    { writeUnknownFields: false },
  );
  const encryptionHeaderCanonicalSha256 = sha256(encryptionHeaderCanonical);
  const chunkIndex = uint64BigEndian(0n);
  const chunkAad = Buffer.concat([
    Buffer.from("spaces.v1/bundle-chunk\0"),
    encryptionHeaderCanonicalSha256,
    chunkIndex,
  ]);
  const chunkCiphertext = aesGcmSeal(
    contentKey,
    Buffer.concat([noncePrefix, chunkIndex]),
    chunkAad,
    completeSignedPlaintext,
  );

  return {
    recipientPublicKey,
    recipientKeyFingerprintSha256,
    encapsulatedKey,
    wrappedContentKey,
    hpkeInfo,
    encryptionHeaderCanonical,
    encryptionHeaderClearedCanonical,
    encryptionHeaderCanonicalSha256,
    completeSignedPlaintext,
    chunkAad,
    chunkCiphertext,
  };
}

export function decryptHpkeBaselineVector(
  vector: HpkeBaselineVector,
  recipientLabel = recipientDerivationLabel,
): Uint8Array {
  const recipientPrivateKey = x25519PrivateKey(recipientLabel);
  const context = setupBaseRecipient(
    recipientPrivateKey,
    vector.encapsulatedKey,
    vector.hpkeInfo,
  );
  const contentKey = aesGcmOpen(
    context.key,
    context.baseNonce,
    vector.encryptionHeaderClearedCanonical,
    vector.wrappedContentKey,
  );
  return aesGcmOpen(
    contentKey,
    Buffer.concat([Buffer.from([0xa0, 0xa1, 0xa2, 0xa3]), uint64BigEndian(0n)]),
    vector.chunkAad,
    vector.chunkCiphertext,
  );
}

function setupBaseSender(
  ephemeralPrivateKey: KeyObject,
  encapsulatedKey: Uint8Array,
  recipientPrivateKey: KeyObject,
  recipientPublicKey: Uint8Array,
  info: Uint8Array,
): { key: Uint8Array; baseNonce: Uint8Array } {
  const dh = diffieHellman({
    privateKey: ephemeralPrivateKey,
    publicKey: publicKeyFromPrivate(recipientPrivateKey),
  });
  return keySchedule(
    dhkemSharedSecret(dh, encapsulatedKey, recipientPublicKey),
    info,
  );
}

function setupBaseRecipient(
  recipientPrivateKey: KeyObject,
  encapsulatedKey: Uint8Array,
  info: Uint8Array,
): { key: Uint8Array; baseNonce: Uint8Array } {
  const ephemeralPublicKey = x25519PublicKey(encapsulatedKey);
  const recipientPublicKey = x25519PublicBytes(recipientPrivateKey);
  const dh = diffieHellman({
    privateKey: recipientPrivateKey,
    publicKey: ephemeralPublicKey,
  });
  return keySchedule(
    dhkemSharedSecret(dh, encapsulatedKey, recipientPublicKey),
    info,
  );
}

function dhkemSharedSecret(
  dh: Uint8Array,
  encapsulatedKey: Uint8Array,
  recipientPublicKey: Uint8Array,
): Uint8Array {
  const suiteId = Buffer.concat([Buffer.from("KEM"), uint16BigEndian(KEM_ID)]);
  const eaePrk = labeledExtract(suiteId, new Uint8Array(), "eae_prk", dh);
  return labeledExpand(
    suiteId,
    eaePrk,
    "shared_secret",
    Buffer.concat([encapsulatedKey, recipientPublicKey]),
    HASH_LENGTH,
  );
}

function keySchedule(
  sharedSecret: Uint8Array,
  info: Uint8Array,
): { key: Uint8Array; baseNonce: Uint8Array } {
  const suiteId = Buffer.concat([
    Buffer.from("HPKE"),
    uint16BigEndian(KEM_ID),
    uint16BigEndian(KDF_ID),
    uint16BigEndian(AEAD_ID),
  ]);
  const pskIdHash = labeledExtract(
    suiteId,
    new Uint8Array(),
    "psk_id_hash",
    new Uint8Array(),
  );
  const infoHash = labeledExtract(
    suiteId,
    new Uint8Array(),
    "info_hash",
    info,
  );
  const context = Buffer.concat([Buffer.from([0]), pskIdHash, infoHash]);
  const secret = labeledExtract(
    suiteId,
    sharedSecret,
    "secret",
    new Uint8Array(),
  );
  return {
    key: labeledExpand(suiteId, secret, "key", context, 32),
    baseNonce: labeledExpand(suiteId, secret, "base_nonce", context, 12),
  };
}

function labeledExtract(
  suiteId: Uint8Array,
  salt: Uint8Array,
  label: string,
  ikm: Uint8Array,
): Uint8Array {
  return hkdfExtract(
    salt,
    Buffer.concat([
      Buffer.from("HPKE-v1"),
      suiteId,
      Buffer.from(label),
      ikm,
    ]),
  );
}

function labeledExpand(
  suiteId: Uint8Array,
  prk: Uint8Array,
  label: string,
  info: Uint8Array,
  length: number,
): Uint8Array {
  return hkdfExpand(
    prk,
    Buffer.concat([
      uint16BigEndian(length),
      Buffer.from("HPKE-v1"),
      suiteId,
      Buffer.from(label),
      info,
    ]),
    length,
  );
}

function hkdfExtract(salt: Uint8Array, ikm: Uint8Array): Uint8Array {
  return createHmac(
    "sha256",
    salt.length === 0 ? Buffer.alloc(HASH_LENGTH) : salt,
  )
    .update(ikm)
    .digest();
}

function hkdfExpand(
  prk: Uint8Array,
  info: Uint8Array,
  length: number,
): Uint8Array {
  const blocks: Buffer[] = [];
  let previous = Buffer.alloc(0);
  for (let index = 1; Buffer.concat(blocks).length < length; index += 1) {
    previous = createHmac("sha256", prk)
      .update(Buffer.concat([previous, info, Buffer.from([index])]))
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
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad, { plaintextLength: plaintext.length });
  return Buffer.concat([
    cipher.update(plaintext),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

function aesGcmOpen(
  key: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  ciphertext: Uint8Array,
): Uint8Array {
  const body = ciphertext.subarray(0, -16);
  const tag = ciphertext.subarray(-16);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(aad, { plaintextLength: body.length });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

function x25519PrivateKey(label: string): KeyObject {
  const raw = sha256(Buffer.from(label));
  return createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b656e04220420", "hex"),
      raw,
    ]),
    format: "der",
    type: "pkcs8",
  });
}

function x25519PublicKey(raw: Uint8Array): KeyObject {
  return createPublicKey({
    key: Buffer.concat([
      Buffer.from("302a300506032b656e032100", "hex"),
      raw,
    ]),
    format: "der",
    type: "spki",
  });
}

function x25519PublicBytes(privateKey: KeyObject): Uint8Array {
  return publicKeyFromPrivate(privateKey)
    .export({ format: "der", type: "spki" })
    .subarray(-32);
}

function publicKeyFromPrivate(privateKey: KeyObject): KeyObject {
  return createPublicKey({
    key: privateKey.export({ format: "jwk" }),
    format: "jwk",
  });
}

function sha256(value: Uint8Array): Uint8Array {
  return createHash("sha256").update(value).digest();
}

function uint16BigEndian(value: number): Uint8Array {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16BE(value);
  return bytes;
}

function uint64BigEndian(value: bigint): Uint8Array {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(value);
  return bytes;
}

function encodeVarint(value: number): Uint8Array {
  const bytes: number[] = [];
  do {
    let byte = value & 0x7f;
    value >>>= 7;
    if (value !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (value !== 0);
  return Uint8Array.from(bytes);
}
