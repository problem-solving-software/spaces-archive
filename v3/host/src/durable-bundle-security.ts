/**
 * Re-export barrel: durable-bundle-security.ts split by domain.
 * Every declaration is re-exported so consumer imports are unchanged.
 */

export {
  BASELINE_BUNDLE_HPKE_SUITE,
  BundleSecurityInvariantError,
  BundleSecurityUnsupportedVersionError,
  DurableBundleSecurityStore,
  bundleConfirmationReferenceDigest,
  bundlePlaintextExportRequestDigest,
  bundlePlaintextImportRequestDigest,
  bundleRecipientFingerprint,
  normalizeBundleSecurityError,
  type BundleKeyProtection,
  type BundlePlaintextOperation,
  type BundleRecipientKeyProvider,
  type BundleSecurityAction,
  type BundleSecurityAuthorization,
  type BundleSessionBinding,
  type BundleSessionOrigin,
  type DurableBundleSecurityConfiguration,
  type LocalBundleRecipientKeyDescriptor,
} from "./x-durable-bundle-security-group0.ts";
export {
  CONFIRMATION_REFERENCE_DOMAIN,
  RECIPIENT_FINGERPRINT_DOMAIN,
  authorizationDigest,
  boundedPositiveInteger,
  canonicalRecipientBytes,
  canonicalSigningKeyBytes,
  copyDescriptor,
  digestFields,
  hex,
  parseSigningKey,
  recipientFromDescriptor,
  safeEqual,
  sha256,
  text,
  type ConfirmationRow,
  type ConsumePlaintextConfirmationDigestInput,
  type ConsumePlaintextConfirmationInput,
  type LocalRecipientRow,
  type MintPlaintextConfirmationInput,
  type TrustedRecipientRow,
  type TrustedSignerRow,
  validateBinding,
  validateCandidate,
  validateDescriptor,
  validateDigest,
  validateRecipient,
} from "./x-durable-bundle-security-group1.ts";

export {
  Database,
} from "bun:sqlite";
export {
  clone,
  create,
  fromBinary,
  toBinary,
} from "@bufbuild/protobuf";
export {
  createHash,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
export {
  BundleRecipientSchema,
  type BundleRecipient,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
export {
  ExportSpaceRequestSchema,
  ImportSpaceRequestSchema,
  type ExportSpaceRequest,
  type ImportSpaceRequest,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";
export {
  PublicSigningKeySchema,
  type PublicSigningKey,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
export {
  publicSigningKeyFingerprint,
} from "../../sdk/ts/src/session-auth.ts";
export {
  materializeBundleSignerCandidate,
  type VerifiedBundleSignerCandidate,
} from "../../shared/ts/bundle-container.ts";
export {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
