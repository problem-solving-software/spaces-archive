import { createHash, timingSafeEqual } from "node:crypto";
import {
  ClientKeyPurpose,
  PurposeBoundEncryptionKeySchema,
  type PurposeBoundEncryptionKey,
} from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { canonicalProtoBytes } from "./canonical-proto.ts";
import { bundleRecipientFingerprintBytes } from "./bundle-recipient-fingerprint.ts";

export const NOISE_PAIRING_SUITE = "Noise_XX_25519_ChaChaPoly_SHA256";

/** Declaration identity only. Noise/HPKE still own key agreement and possession checks. */
export function pairingEncryptionKeyFingerprint(key: PurposeBoundEncryptionKey): Uint8Array {
  canonicalProtoBytes(PurposeBoundEncryptionKeySchema, key); // Reject unknown fields.
  if (key.purpose === ClientKeyPurpose.BUNDLE_RECIPIENT) {
    return bundleRecipientFingerprintBytes(key.suiteRef, key.publicKey);
  }
  if (key.purpose !== ClientKeyPurpose.NOISE_STATIC || key.suiteRef !== NOISE_PAIRING_SUITE) {
    throw new TypeError("unsupported pairing encryption key purpose or suite");
  }
  if (key.publicKey.length !== 32) throw new TypeError("Noise static public key must be 32 bytes");
  return new Uint8Array(createHash("sha256").update(Buffer.concat([
    Buffer.from("spaces.v1/noise-static-key\0"),
    Buffer.from(key.suiteRef), Buffer.from([0]), key.publicKey,
  ])).digest());
}

export function validatePairingEncryptionKeys(keys: readonly PurposeBoundEncryptionKey[]): void {
  if (keys.length < 1 || keys.length > 2) throw new TypeError("invalid pairing encryption key count");
  const purposes = new Set<ClientKeyPurpose>();
  const publicKeys = new Set<string>();
  for (const key of keys) {
    const fingerprint = pairingEncryptionKeyFingerprint(key);
    if (key.fingerprintSha256.length !== 32 || !timingSafeEqual(fingerprint, key.fingerprintSha256)) {
      throw new TypeError("pairing encryption key fingerprint mismatch");
    }
    const bytes = Buffer.from(key.publicKey).toString("hex");
    if (purposes.has(key.purpose) || publicKeys.has(bytes)) {
      throw new TypeError("pairing encryption key purpose or public key reused");
    }
    purposes.add(key.purpose);
    publicKeys.add(bytes);
  }
  if (!purposes.has(ClientKeyPurpose.NOISE_STATIC)) throw new TypeError("missing Noise static key");
}
