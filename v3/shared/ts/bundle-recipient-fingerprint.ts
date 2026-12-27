import { createHash } from "node:crypto";

export const BASELINE_BUNDLE_HPKE_SUITE =
  "spaces.hpke-x25519-hkdf-sha256-aes-gcm-256/1";
const RECIPIENT_FINGERPRINT_DOMAIN = new TextEncoder().encode(
  "spaces.v1/bundle-recipient-key\0",
);

/** Pure baseline-suite recipient fingerprint; callers may translate TypeError to domain errors. */
export function bundleRecipientFingerprintBytes(
  suiteRef: string,
  publicKey: Uint8Array,
): Uint8Array {
  if (suiteRef !== BASELINE_BUNDLE_HPKE_SUITE) throw new TypeError("unsupported Bundle HPKE suite");
  if (publicKey.byteLength !== 32) throw new TypeError("Bundle recipient public key must be 32 bytes");
  return new Uint8Array(createHash("sha256").update(Buffer.concat([
    RECIPIENT_FINGERPRINT_DOMAIN,
    new TextEncoder().encode(suiteRef),
    Uint8Array.of(0),
    publicKey,
  ])).digest());
}
