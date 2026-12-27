
import {
  create,
  fromBinary,
  toBinary,
} from "@bufbuild/protobuf";
import {
  createHash,
  timingSafeEqual,
} from "node:crypto";
import {
  BundleRecipientSchema,
  type BundleRecipient,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  PublicSigningKeySchema,
  type PublicSigningKey,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  publicSigningKeyFingerprint,
} from "../../sdk/ts/src/session-auth.ts";
import {
  materializeBundleSignerCandidate,
} from "../../shared/ts/bundle-container.ts";

import {
  BASELINE_BUNDLE_HPKE_SUITE,
  BundleSecurityInvariantError,
  bundleRecipientFingerprint,
  type BundleKeyProtection,
  type BundlePlaintextOperation,
  type BundleSecurityAuthorization,
  type BundleSessionBinding,
  type BundleSessionOrigin,
  type LocalBundleRecipientKeyDescriptor,
} from "./x-durable-bundle-security-group0.ts";

export const CONFIRMATION_REFERENCE_DOMAIN = new TextEncoder().encode(
  "spaces.v1/bundle-confirmation-ref\0",
);

export const RECIPIENT_FINGERPRINT_DOMAIN = new TextEncoder().encode(
  "spaces.v1/bundle-recipient-key\0",
);

export interface MintPlaintextConfirmationInput {
  readonly operation: BundlePlaintextOperation;
  readonly requestDigestSha256: Uint8Array;
  readonly displayedSubjectDigestSha256: Uint8Array;
  readonly binding: BundleSessionBinding;
  readonly expiresAt: Date;
}

export interface ConsumePlaintextConfirmationInput {
  readonly reference: string;
  readonly operation: BundlePlaintextOperation;
  readonly requestDigestSha256: Uint8Array;
  readonly binding: BundleSessionBinding;
}

export interface ConsumePlaintextConfirmationDigestInput {
  readonly referenceDigestSha256: Uint8Array;
  readonly operation: BundlePlaintextOperation;
  readonly requestDigestSha256: Uint8Array;
  readonly binding: BundleSessionBinding;
}

export function validateRecipient(recipient: BundleRecipient): void {
  const expected = bundleRecipientFingerprint(recipient.hpkeSuiteRef, recipient.recipientPublicKey);
  validateDigest(recipient.recipientKeyFingerprintSha256, "recipient fingerprint");
  if (!safeEqual(expected, recipient.recipientKeyFingerprintSha256)) {
    throw new BundleSecurityInvariantError("Bundle recipient fingerprint is invalid");
  }
}

export function recipientFromDescriptor(descriptor: LocalBundleRecipientKeyDescriptor): BundleRecipient {
  return create(BundleRecipientSchema, {
    hpkeSuiteRef: descriptor.suiteRef,
    recipientPublicKey: new Uint8Array(descriptor.publicKey),
    recipientKeyFingerprintSha256: bundleRecipientFingerprint(descriptor.suiteRef, descriptor.publicKey),
  });
}

export function canonicalRecipientBytes(recipient: BundleRecipient): Uint8Array {
  return toBinary(BundleRecipientSchema, recipient, { writeUnknownFields: false });
}

export function canonicalSigningKeyBytes(key: PublicSigningKey): Uint8Array {
  return toBinary(PublicSigningKeySchema, key, { writeUnknownFields: false });
}

export function parseSigningKey(bytes: Uint8Array): PublicSigningKey {
  try {
    return fromBinary(PublicSigningKeySchema, bytes, { readUnknownFields: false });
  } catch {
    throw new BundleSecurityInvariantError("stored Bundle signer key is invalid");
  }
}

export function validateDescriptor(descriptor: LocalBundleRecipientKeyDescriptor): void {
  if (
    descriptor.handle.trim().length === 0 || descriptor.suiteRef !== BASELINE_BUNDLE_HPKE_SUITE ||
    descriptor.publicKey.byteLength !== 32 ||
    (descriptor.protection !== "keychain" && descriptor.protection !== "test-only-memory")
  ) throw new BundleSecurityInvariantError("local Bundle recipient key descriptor is invalid");
}

export function validateBinding(binding: BundleSessionBinding): void {
  if (
    binding.sessionUid.trim().length === 0 || binding.principalUid.trim().length === 0 ||
    (binding.origin !== "loopback" && binding.origin !== "non-loopback")
  ) throw new BundleSecurityInvariantError("Bundle session binding is invalid");
}

export function validateCandidate(value: ReturnType<typeof materializeBundleSignerCandidate>): void {
  if (
    !/^spc_[0-9a-f]{32}$/.test(value.spaceUid) ||
    !/^host_[0-9a-f]{32}$/.test(value.exportingHostUid) ||
    !Number.isSafeInteger(value.recordCount) || value.recordCount < 0 || value.recordCount > 1_000_000 ||
    !safeEqual(publicSigningKeyFingerprint(value.publicKey), value.fingerprint)
  ) throw new BundleSecurityInvariantError("signature-verified Bundle signer candidate is invalid");
  if (
    value.exportedAt !== undefined &&
    (
      value.exportedAt.seconds < -62_135_596_800n ||
      value.exportedAt.seconds > 253_402_300_799n ||
      value.exportedAt.nanos < 0 || value.exportedAt.nanos > 999_999_999
    )
  ) throw new BundleSecurityInvariantError("signature-verified Bundle signer timestamp is invalid");
}

export function validateDigest(value: Uint8Array, label: string): void {
  if (value.byteLength !== 32) throw new BundleSecurityInvariantError(`${label} must be 32 bytes`);
}

export function boundedPositiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new BundleSecurityInvariantError(`${label} must be a positive safe integer`);
  }
  return value;
}

export function digestFields(domain: string, fields: readonly Uint8Array[]): Uint8Array {
  const parts: Uint8Array[] = [text(`${domain}\0`)];
  for (const field of fields) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(field.byteLength);
    parts.push(length, field);
  }
  return sha256(Buffer.concat(parts));
}

export function authorizationDigest(authorization: BundleSecurityAuthorization): Uint8Array {
  return digestFields("spaces.v1/bundle-authorization-ref", [text(authorization.authorizationReference)]);
}

export function safeEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

export function sha256(value: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(value).digest());
}

export function text(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

export function hex(value: Uint8Array): string {
  return Buffer.from(value).toString("hex");
}

export function copyDescriptor(value: LocalBundleRecipientKeyDescriptor): LocalBundleRecipientKeyDescriptor {
  return { ...value, publicKey: new Uint8Array(value.publicKey) };
}

export type ConfirmationRow = {
  operation_ref: BundlePlaintextOperation;
  request_digest: Uint8Array;
  session_uid: string;
  principal_uid: string;
  origin_ref: BundleSessionOrigin;
  expires_at_ms: number;
  consumed_at_ms: number | null;
};

export type TrustedRecipientRow = {
  suite_ref: string;
  public_key: Uint8Array;
  expires_at_ms: number | null;
  revoked_at_ms: number | null;
};

export type LocalRecipientRow = {
  suite_ref: string;
  public_key: Uint8Array;
  key_handle: string;
  protection_ref: BundleKeyProtection;
};

export type TrustedSignerRow = {
  public_key_message: Uint8Array;
  expires_at_ms: number | null;
  revoked_at_ms: number | null;
};
