import {
  Database,
} from "bun:sqlite";
import {
  clone,
} from "@bufbuild/protobuf";
import {
  randomBytes,
} from "node:crypto";
import {
  type BundleRecipient,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  ExportSpaceRequestSchema,
  ImportSpaceRequestSchema,
  type ExportSpaceRequest,
  type ImportSpaceRequest,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";
import {
  publicSigningKeyFingerprint,
} from "../../sdk/ts/src/session-auth.ts";
import {
  materializeBundleSignerCandidate,
  type VerifiedBundleSignerCandidate,
} from "../../shared/ts/bundle-container.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  BASELINE_BUNDLE_HPKE_SUITE as SHARED_BASELINE_BUNDLE_HPKE_SUITE,
  bundleRecipientFingerprintBytes,
} from "../../shared/ts/bundle-recipient-fingerprint.ts";

import {
  CONFIRMATION_REFERENCE_DOMAIN,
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

export const BASELINE_BUNDLE_HPKE_SUITE = SHARED_BASELINE_BUNDLE_HPKE_SUITE;

export type BundleKeyProtection = "keychain" | "test-only-memory";

export type BundlePlaintextOperation = "plaintext-export" | "plaintext-import";

export type BundleSessionOrigin = "loopback" | "non-loopback";

export type BundleSecurityAction =
  | "mint-plaintext-confirmation"
  | "trust-bundle-recipient"
  | "revoke-bundle-recipient"
  | "provision-local-bundle-recipient-key"
  | "retire-local-bundle-recipient-key"
  | "approve-bundle-signer"
  | "revoke-bundle-signer";

export interface BundleSecurityAuthorization {
  readonly authorizationReference: string;
}

export interface BundleSessionBinding {
  readonly sessionUid: string;
  readonly principalUid: string;
  readonly origin: BundleSessionOrigin;
}

export interface LocalBundleRecipientKeyDescriptor {
  readonly handle: string;
  readonly suiteRef: string;
  readonly publicKey: Uint8Array;
  readonly protection: BundleKeyProtection;
}

export interface BundleRecipientKeyProvider {
  create(suiteRef: string): LocalBundleRecipientKeyDescriptor;
  descriptor(handle: string): LocalBundleRecipientKeyDescriptor | undefined;
  /** Must remove the handle when present; recovery also tolerates an already-missing handle. */
  destroy(handle: string): void;
}

export interface DurableBundleSecurityConfiguration {
  readonly path: string;
  readonly recipientKeyProvider: BundleRecipientKeyProvider;
  readonly authorizeMutation: (
    action: BundleSecurityAction,
    subjectDigestSha256: Uint8Array,
    authorization: BundleSecurityAuthorization,
  ) => boolean;
  readonly clock?: () => Date;
  readonly randomReferenceBytes?: () => Uint8Array;
  readonly maxPendingSignerCandidates?: number;
  readonly pendingSignerTtlMs?: number;
  readonly maxConfirmationTtlMs?: number;
}

export class DurableBundleSecurityStore {
  readonly #database: Database;
  readonly #configuration: DurableBundleSecurityConfiguration;
  readonly #clock: () => Date;
  readonly #maxCandidates: number;
  readonly #candidateTtlMs: number;
  readonly #maxConfirmationTtlMs: number;
  #closed = false;

  constructor(configuration: DurableBundleSecurityConfiguration) {
    if (configuration.path.length === 0) {
      throw new BundleSecurityInvariantError("Bundle security database path must not be empty");
    }
    this.#configuration = configuration;
    this.#clock = configuration.clock ?? (() => new Date());
    this.#maxCandidates = boundedPositiveInteger(
      configuration.maxPendingSignerCandidates ?? 64,
      "pending signer candidate cap",
    );
    this.#candidateTtlMs = boundedPositiveInteger(
      configuration.pendingSignerTtlMs ?? 15 * 60_000,
      "pending signer candidate TTL",
    );
    this.#maxConfirmationTtlMs = boundedPositiveInteger(
      configuration.maxConfirmationTtlMs ?? 5 * 60_000,
      "plaintext confirmation TTL",
    );
    this.#database = new Database(configuration.path, { create: true, strict: true });
    this.#database.exec("PRAGMA foreign_keys = ON");
    this.#database.exec("PRAGMA journal_mode = WAL");
    this.#database.exec("PRAGMA synchronous = FULL");
    this.#database.exec("PRAGMA busy_timeout = 5000");
    try {
      this.#migrate();
      this.#reconcileRecipientKeys();
    } catch (error) {
      this.#database.close(false);
      throw error;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#database.close(false);
  }

  integrityCheck(): string {
    this.#requireOpen();
    const row = this.#database.query("PRAGMA integrity_check").get() as Record<string, unknown>;
    return String(Object.values(row)[0]);
  }

  mintPlaintextConfirmation(
    input: MintPlaintextConfirmationInput,
    authorization: BundleSecurityAuthorization,
  ): string {
    this.#requireOpen();
    validateDigest(input.requestDigestSha256, "confirmation request digest");
    validateDigest(input.displayedSubjectDigestSha256, "displayed subject digest");
    validateBinding(input.binding);
    if (input.binding.origin !== "loopback") {
      throw new BundleSecurityInvariantError("plaintext confirmation requires loopback origin");
    }
    const now = this.#now();
    const ttl = input.expiresAt.getTime() - now.getTime();
    if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > this.#maxConfirmationTtlMs) {
      throw new BundleSecurityInvariantError("plaintext confirmation expiry is invalid");
    }
    const subject = digestFields("spaces.v1/bundle-plaintext-approval", [
      text(input.operation),
      input.requestDigestSha256,
      input.displayedSubjectDigestSha256,
      text(input.binding.sessionUid),
      text(input.binding.principalUid),
      text(input.binding.origin),
      text(String(input.expiresAt.getTime())),
    ]);
    this.#authorize("mint-plaintext-confirmation", subject, authorization);
    const referenceBytes = this.#configuration.randomReferenceBytes?.() ?? randomBytes(32);
    if (referenceBytes.byteLength !== 32) {
      throw new BundleSecurityInvariantError("confirmation reference generator must return 32 bytes");
    }
    const reference = `bpc_${Buffer.from(referenceBytes).toString("base64url")}`;
    const referenceDigest = bundleConfirmationReferenceDigest(reference);
    this.#database.query(
      `INSERT INTO bundle_plaintext_confirmations(
         reference_digest, operation_ref, request_digest, displayed_subject_digest,
         session_uid, principal_uid, origin_ref, authorization_digest,
         issued_at_ms, expires_at_ms, consumed_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, 'loopback', ?, ?, ?, NULL)`,
    ).run(
      referenceDigest,
      input.operation,
      input.requestDigestSha256,
      input.displayedSubjectDigestSha256,
      input.binding.sessionUid,
      input.binding.principalUid,
      authorizationDigest(authorization),
      now.getTime(),
      input.expiresAt.getTime(),
    );
    return reference;
  }

  consumePlaintextConfirmation(input: ConsumePlaintextConfirmationInput): void {
    this.consumePlaintextConfirmationDigest({
      referenceDigestSha256: bundleConfirmationReferenceDigest(input.reference),
      operation: input.operation,
      requestDigestSha256: input.requestDigestSha256,
      binding: input.binding,
    });
  }

  /** Internal commit path after ImportSpace has discarded the raw bearer reference. */
  consumePlaintextConfirmationDigest(input: ConsumePlaintextConfirmationDigestInput): void {
    this.#requireOpen();
    validateDigest(input.referenceDigestSha256, "confirmation reference digest");
    validateDigest(input.requestDigestSha256, "confirmation request digest");
    validateBinding(input.binding);
    if (input.binding.origin !== "loopback") {
      throw new BundleSecurityInvariantError("plaintext confirmation requires loopback origin");
    }
    const at = this.#now();
    const transaction = this.#database.transaction(() => {
      const row = this.#database.query(
        `SELECT operation_ref, request_digest, session_uid, principal_uid, origin_ref,
                expires_at_ms, consumed_at_ms
         FROM bundle_plaintext_confirmations WHERE reference_digest = ?`,
      ).get(input.referenceDigestSha256) as ConfirmationRow | null;
      if (
        row === null || row.consumed_at_ms !== null || row.expires_at_ms <= at.getTime() ||
        row.operation_ref !== input.operation ||
        !safeEqual(row.request_digest, input.requestDigestSha256) ||
        row.session_uid !== input.binding.sessionUid ||
        row.principal_uid !== input.binding.principalUid ||
        row.origin_ref !== input.binding.origin
      ) throw new BundleSecurityInvariantError("plaintext confirmation is invalid or unavailable");
      const changed = this.#database.query(
        "UPDATE bundle_plaintext_confirmations SET consumed_at_ms = ? WHERE reference_digest = ? AND consumed_at_ms IS NULL",
      ).run(at.getTime(), input.referenceDigestSha256).changes;
      if (changed !== 1) throw new BundleSecurityInvariantError("plaintext confirmation was already consumed");
    });
    try {
      transaction.immediate();
    } catch (error) {
      throw normalizeBundleSecurityError(error);
    }
  }

  trustExportRecipient(
    recipient: BundleRecipient,
    ceremonyDigestSha256: Uint8Array,
    expiresAt: Date | undefined,
    authorization: BundleSecurityAuthorization,
  ): void {
    this.#requireOpen();
    validateRecipient(recipient);
    validateDigest(ceremonyDigestSha256, "recipient ceremony digest");
    const now = this.#now();
    if (expiresAt !== undefined && expiresAt.getTime() <= now.getTime()) {
      throw new BundleSecurityInvariantError("recipient trust expiry is invalid");
    }
    const subject = digestFields("spaces.v1/bundle-recipient-approval", [
      canonicalRecipientBytes(recipient),
      ceremonyDigestSha256,
      text(expiresAt === undefined ? "" : String(expiresAt.getTime())),
    ]);
    this.#authorize("trust-bundle-recipient", subject, authorization);
    this.#database.query(
      `INSERT INTO trusted_bundle_recipients(
         fingerprint_hex, suite_ref, public_key, ceremony_digest, authorization_digest,
         trusted_at_ms, expires_at_ms, revoked_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(fingerprint_hex) DO UPDATE SET
         suite_ref = excluded.suite_ref, public_key = excluded.public_key,
         ceremony_digest = excluded.ceremony_digest,
         authorization_digest = excluded.authorization_digest,
         trusted_at_ms = excluded.trusted_at_ms, expires_at_ms = excluded.expires_at_ms,
         revoked_at_ms = NULL`,
    ).run(
      hex(recipient.recipientKeyFingerprintSha256), recipient.hpkeSuiteRef,
      recipient.recipientPublicKey, ceremonyDigestSha256,
      authorizationDigest(authorization), now.getTime(), expiresAt?.getTime() ?? null,
    );
  }

  requireTrustedExportRecipient(recipient: BundleRecipient): void {
    this.#requireOpen();
    validateRecipient(recipient);
    const row = this.#database.query(
      `SELECT suite_ref, public_key, expires_at_ms, revoked_at_ms
       FROM trusted_bundle_recipients WHERE fingerprint_hex = ?`,
    ).get(hex(recipient.recipientKeyFingerprintSha256)) as TrustedRecipientRow | null;
    if (
      row === null || row.revoked_at_ms !== null ||
      (row.expires_at_ms !== null && row.expires_at_ms <= this.#now().getTime()) ||
      row.suite_ref !== recipient.hpkeSuiteRef ||
      !safeEqual(row.public_key, recipient.recipientPublicKey)
    ) throw new BundleSecurityInvariantError("Bundle recipient is not trusted");
  }

  revokeExportRecipient(
    fingerprintSha256: Uint8Array,
    authorization: BundleSecurityAuthorization,
  ): void {
    this.#requireOpen();
    validateDigest(fingerprintSha256, "recipient fingerprint");
    const row = this.#database.query(
      "SELECT suite_ref, public_key FROM trusted_bundle_recipients WHERE fingerprint_hex = ?",
    ).get(hex(fingerprintSha256)) as { suite_ref: string; public_key: Uint8Array } | null;
    if (row === null) throw new BundleSecurityInvariantError("Bundle recipient trust does not exist");
    const subject = digestFields("spaces.v1/bundle-recipient-revocation", [
      fingerprintSha256, text(row.suite_ref), row.public_key,
    ]);
    this.#authorize("revoke-bundle-recipient", subject, authorization);
    this.#database.query(
      "UPDATE trusted_bundle_recipients SET revoked_at_ms = ? WHERE fingerprint_hex = ?",
    ).run(this.#now().getTime(), hex(fingerprintSha256));
  }

  provisionLocalRecipientKey(
    authorization: BundleSecurityAuthorization,
  ): BundleRecipient {
    this.#requireOpen();
    const descriptor = this.#configuration.recipientKeyProvider.create(BASELINE_BUNDLE_HPKE_SUITE);
    try {
      validateDescriptor(descriptor);
      const recipient = recipientFromDescriptor(descriptor);
      const subject = digestFields("spaces.v1/bundle-local-recipient-provision", [
        canonicalRecipientBytes(recipient), text(descriptor.protection),
      ]);
      this.#authorize("provision-local-bundle-recipient-key", subject, authorization);
      this.#database.query(
        `INSERT INTO local_bundle_recipient_keys(
           fingerprint_hex, suite_ref, public_key, key_handle, protection_ref,
           created_at_ms, retired_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      ).run(
        hex(recipient.recipientKeyFingerprintSha256), recipient.hpkeSuiteRef,
        recipient.recipientPublicKey, descriptor.handle, descriptor.protection,
        this.#now().getTime(),
      );
      return recipient;
    } catch (error) {
      this.#configuration.recipientKeyProvider.destroy(descriptor.handle);
      throw normalizeBundleSecurityError(error);
    }
  }

  localRecipientKey(
    suiteRef: string,
    fingerprintSha256: Uint8Array,
  ): LocalBundleRecipientKeyDescriptor | undefined {
    this.#requireOpen();
    validateDigest(fingerprintSha256, "recipient fingerprint");
    if (suiteRef !== BASELINE_BUNDLE_HPKE_SUITE) {
      throw new BundleSecurityUnsupportedVersionError("unsupported Bundle HPKE suite");
    }
    const row = this.#database.query(
      `SELECT suite_ref, public_key, key_handle, protection_ref
       FROM local_bundle_recipient_keys
       WHERE fingerprint_hex = ? AND retired_at_ms IS NULL AND retiring_at_ms IS NULL`,
    ).get(hex(fingerprintSha256)) as LocalRecipientRow | null;
    if (row === null || row.suite_ref !== suiteRef) return undefined;
    const descriptor = this.#configuration.recipientKeyProvider.descriptor(row.key_handle);
    if (descriptor === undefined) {
      throw new BundleSecurityInvariantError("local Bundle recipient key provider handle is missing");
    }
    validateDescriptor(descriptor);
    if (
      descriptor.handle !== row.key_handle || descriptor.suiteRef !== row.suite_ref ||
      descriptor.protection !== row.protection_ref || !safeEqual(descriptor.publicKey, row.public_key) ||
      !safeEqual(bundleRecipientFingerprint(descriptor.suiteRef, descriptor.publicKey), fingerprintSha256)
    ) throw new BundleSecurityInvariantError("local Bundle recipient key metadata is inconsistent");
    return copyDescriptor(descriptor);
  }

  retireLocalRecipientKey(
    fingerprintSha256: Uint8Array,
    authorization: BundleSecurityAuthorization,
  ): void {
    this.#requireOpen();
    validateDigest(fingerprintSha256, "recipient fingerprint");
    const row = this.#database.query(
      `SELECT suite_ref, public_key, key_handle FROM local_bundle_recipient_keys
       WHERE fingerprint_hex = ? AND retired_at_ms IS NULL AND retiring_at_ms IS NULL`,
    ).get(hex(fingerprintSha256)) as { suite_ref: string; public_key: Uint8Array; key_handle: string } | null;
    if (row === null) throw new BundleSecurityInvariantError("local Bundle recipient key does not exist");
    const subject = digestFields("spaces.v1/bundle-local-recipient-retire", [
      fingerprintSha256, text(row.suite_ref), row.public_key,
    ]);
    this.#authorize("retire-local-bundle-recipient-key", subject, authorization);
    const now = this.#now().getTime();
    this.#database.query(
      "UPDATE local_bundle_recipient_keys SET retiring_at_ms = ? WHERE fingerprint_hex = ?",
    ).run(now, hex(fingerprintSha256));
    try {
      this.#configuration.recipientKeyProvider.destroy(row.key_handle);
      this.#database.query(
        `UPDATE local_bundle_recipient_keys
         SET retired_at_ms = ?, retiring_at_ms = NULL WHERE fingerprint_hex = ?`,
      ).run(now, hex(fingerprintSha256));
    } catch (error) {
      throw normalizeBundleSecurityError(error);
    }
  }

  isTrustedSigner(candidate: VerifiedBundleSignerCandidate): boolean {
    this.#requireOpen();
    const value = materializeBundleSignerCandidate(candidate);
    const row = this.#database.query(
      `SELECT public_key_message, expires_at_ms, revoked_at_ms FROM trusted_bundle_signers
       WHERE fingerprint_hex = ?`,
    ).get(hex(value.fingerprint)) as TrustedSignerRow | null;
    if (
      row === null || row.revoked_at_ms !== null ||
      (row.expires_at_ms !== null && row.expires_at_ms <= this.#now().getTime())
    ) return false;
    return safeEqual(row.public_key_message, canonicalSigningKeyBytes(value.publicKey));
  }

  rememberUntrustedSigner(candidate: VerifiedBundleSignerCandidate): void {
    this.#requireOpen();
    const value = materializeBundleSignerCandidate(candidate);
    validateCandidate(value);
    const at = this.#now();
    const keyBytes = canonicalSigningKeyBytes(value.publicKey);
    const fingerprintHex = hex(value.fingerprint);
    const transaction = this.#database.transaction(() => {
      this.#database.query("DELETE FROM pending_bundle_signers WHERE expires_at_ms <= ?")
        .run(at.getTime());
      const existing = this.#database.query(
        "SELECT public_key_message, seen_count FROM pending_bundle_signers WHERE fingerprint_hex = ?",
      ).get(fingerprintHex) as { public_key_message: Uint8Array; seen_count: number } | null;
      if (existing !== null) {
        if (!safeEqual(existing.public_key_message, keyBytes)) {
          throw new BundleSecurityInvariantError("pending signer fingerprint collision");
        }
        this.#database.query(
          `UPDATE pending_bundle_signers SET last_seen_at_ms = ?, expires_at_ms = ?,
             seen_count = seen_count + 1 WHERE fingerprint_hex = ?`,
        ).run(at.getTime(), at.getTime() + this.#candidateTtlMs, fingerprintHex);
        return;
      }
      const count = Number((this.#database.query(
        "SELECT COUNT(*) AS count FROM pending_bundle_signers",
      ).get() as { count: number }).count);
      if (count >= this.#maxCandidates) {
        this.#database.query(
          `DELETE FROM pending_bundle_signers WHERE fingerprint_hex IN (
             SELECT fingerprint_hex FROM pending_bundle_signers
             ORDER BY last_seen_at_ms, fingerprint_hex LIMIT ?
           )`,
        ).run(count - this.#maxCandidates + 1);
      }
      this.#database.query(
        `INSERT INTO pending_bundle_signers(
           fingerprint_hex, public_key_message, space_uid, exporting_host_uid, record_count,
           exported_at_seconds, exported_at_nanos, first_seen_at_ms, last_seen_at_ms,
           expires_at_ms, seen_count
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      ).run(
        fingerprintHex, keyBytes, value.spaceUid, value.exportingHostUid, value.recordCount,
        value.exportedAt === undefined ? null : Number(value.exportedAt.seconds),
        value.exportedAt?.nanos ?? null, at.getTime(), at.getTime(),
        at.getTime() + this.#candidateTtlMs,
      );
    });
    transaction.immediate();
  }

  approvePendingSigner(
    fingerprintSha256: Uint8Array,
    expiresAt: Date | undefined,
    authorization: BundleSecurityAuthorization,
  ): void {
    this.#requireOpen();
    validateDigest(fingerprintSha256, "signer fingerprint");
    const now = this.#now();
    const snapshot = this.#database.query(
      `SELECT public_key_message, expires_at_ms FROM pending_bundle_signers
       WHERE fingerprint_hex = ?`,
    ).get(hex(fingerprintSha256)) as { public_key_message: Uint8Array; expires_at_ms: number } | null;
    if (snapshot === null || snapshot.expires_at_ms <= now.getTime()) {
      throw new BundleSecurityInvariantError("pending Bundle signer is unavailable");
    }
    if (expiresAt !== undefined && expiresAt.getTime() <= now.getTime()) {
      throw new BundleSecurityInvariantError("Bundle signer trust expiry is invalid");
    }
    const key = parseSigningKey(snapshot.public_key_message);
    if (!safeEqual(publicSigningKeyFingerprint(key), fingerprintSha256)) {
      throw new BundleSecurityInvariantError("pending Bundle signer fingerprint is inconsistent");
    }
    this.#authorize(
      "approve-bundle-signer",
      digestFields("spaces.v1/bundle-signer-approval", [
        snapshot.public_key_message,
        text(expiresAt === undefined ? "" : String(expiresAt.getTime())),
      ]),
      authorization,
    );
    const commitNow = this.#now();
    if (expiresAt !== undefined && expiresAt.getTime() <= commitNow.getTime()) {
      throw new BundleSecurityInvariantError("Bundle signer trust expiry is invalid");
    }
    const transaction = this.#database.transaction(() => {
      const row = this.#database.query(
        `SELECT public_key_message, expires_at_ms FROM pending_bundle_signers
         WHERE fingerprint_hex = ?`,
      ).get(hex(fingerprintSha256)) as { public_key_message: Uint8Array; expires_at_ms: number } | null;
      if (
        row === null || row.expires_at_ms <= commitNow.getTime() ||
        !safeEqual(row.public_key_message, snapshot.public_key_message)
      ) throw new BundleSecurityInvariantError("pending Bundle signer changed during approval");
      this.#database.query(
        `INSERT INTO trusted_bundle_signers(
           fingerprint_hex, public_key_message, trust_source_ref, authorization_digest,
           trusted_at_ms, expires_at_ms, revoked_at_ms
         ) VALUES (?, ?, 'operator-approval', ?, ?, ?, NULL)
         ON CONFLICT(fingerprint_hex) DO UPDATE SET
           public_key_message = excluded.public_key_message,
           trust_source_ref = excluded.trust_source_ref,
           authorization_digest = excluded.authorization_digest,
           trusted_at_ms = excluded.trusted_at_ms,
           expires_at_ms = excluded.expires_at_ms,
           revoked_at_ms = NULL`,
      ).run(
        hex(fingerprintSha256), row.public_key_message, authorizationDigest(authorization),
        commitNow.getTime(), expiresAt?.getTime() ?? null,
      );
      this.#database.query("DELETE FROM pending_bundle_signers WHERE fingerprint_hex = ?")
        .run(hex(fingerprintSha256));
    });
    try {
      transaction.immediate();
    } catch (error) {
      throw normalizeBundleSecurityError(error);
    }
  }

  revokeTrustedSigner(
    fingerprintSha256: Uint8Array,
    authorization: BundleSecurityAuthorization,
  ): void {
    this.#requireOpen();
    validateDigest(fingerprintSha256, "signer fingerprint");
    const row = this.#database.query(
      "SELECT public_key_message FROM trusted_bundle_signers WHERE fingerprint_hex = ? AND revoked_at_ms IS NULL",
    ).get(hex(fingerprintSha256)) as { public_key_message: Uint8Array } | null;
    if (row === null) throw new BundleSecurityInvariantError("trusted Bundle signer does not exist");
    this.#authorize(
      "revoke-bundle-signer",
      digestFields("spaces.v1/bundle-signer-revocation", [row.public_key_message]),
      authorization,
    );
    this.#database.query(
      "UPDATE trusted_bundle_signers SET revoked_at_ms = ? WHERE fingerprint_hex = ?",
    ).run(this.#now().getTime(), hex(fingerprintSha256));
  }

  pendingSignerCount(): number {
    this.#requireOpen();
    const at = this.#now();
    this.#database.query("DELETE FROM pending_bundle_signers WHERE expires_at_ms <= ?").run(at.getTime());
    return Number((this.#database.query(
      "SELECT COUNT(*) AS count FROM pending_bundle_signers",
    ).get() as { count: number }).count);
  }

  #reconcileRecipientKeys(): void {
    const rows = this.#database.query(
      `SELECT fingerprint_hex, suite_ref, public_key, key_handle, protection_ref, retiring_at_ms
       FROM local_bundle_recipient_keys WHERE retired_at_ms IS NULL`,
    ).all() as Array<LocalRecipientRow & { fingerprint_hex: string; retiring_at_ms: number | null }>;
    for (const row of rows) {
      if (row.retiring_at_ms !== null) {
        if (this.#configuration.recipientKeyProvider.descriptor(row.key_handle) !== undefined) {
          this.#configuration.recipientKeyProvider.destroy(row.key_handle);
        }
        this.#database.query(
          `UPDATE local_bundle_recipient_keys SET retired_at_ms = ?, retiring_at_ms = NULL
           WHERE fingerprint_hex = ? AND retiring_at_ms IS NOT NULL`,
        ).run(this.#now().getTime(), row.fingerprint_hex);
        continue;
      }
      const descriptor = this.#configuration.recipientKeyProvider.descriptor(row.key_handle);
      if (descriptor === undefined) {
        throw new BundleSecurityInvariantError("live local Bundle recipient key handle is missing");
      }
      validateDescriptor(descriptor);
      if (
        descriptor.suiteRef !== row.suite_ref || descriptor.protection !== row.protection_ref ||
        !safeEqual(descriptor.publicKey, row.public_key)
      ) throw new BundleSecurityInvariantError("live local Bundle recipient metadata is inconsistent");
    }
  }

  #authorize(
    action: BundleSecurityAction,
    subject: Uint8Array,
    authorization: BundleSecurityAuthorization,
  ): void {
    if (
      authorization.authorizationReference.trim().length === 0 ||
      !this.#configuration.authorizeMutation(action, subject, authorization)
    ) throw new BundleSecurityInvariantError(`Bundle security mutation was not authorized: ${action}`);
  }

  #now(): Date {
    const value = this.#clock();
    if (!Number.isFinite(value.getTime())) throw new BundleSecurityInvariantError("security clock is invalid");
    return value;
  }

  #requireOpen(): void {
    if (this.#closed) throw new BundleSecurityInvariantError("Bundle security store is closed");
  }

  #migrate(): void {
    const version = Number((this.#database.query("PRAGMA user_version").get() as { user_version: number }).user_version);
    if (version > 2) throw new BundleSecurityInvariantError(`Bundle security schema ${version} is newer than supported schema 2`);
    if (version === 2) return;
    if (version === 1) {
      const migrateV2 = this.#database.transaction(() => this.#database.exec(`
        ALTER TABLE local_bundle_recipient_keys ADD COLUMN retiring_at_ms INTEGER;
        PRAGMA user_version = 2;
      `));
      migrateV2.immediate();
      return;
    }
    const transaction = this.#database.transaction(() => this.#database.exec(`
      CREATE TABLE local_bundle_recipient_keys (
        fingerprint_hex TEXT PRIMARY KEY CHECK(length(fingerprint_hex) = 64),
        suite_ref TEXT NOT NULL,
        public_key BLOB NOT NULL CHECK(length(public_key) = 32),
        key_handle TEXT NOT NULL UNIQUE,
        protection_ref TEXT NOT NULL CHECK(protection_ref IN ('keychain', 'test-only-memory')),
        created_at_ms INTEGER NOT NULL,
        retiring_at_ms INTEGER,
        retired_at_ms INTEGER
      ) STRICT;
      CREATE TABLE trusted_bundle_recipients (
        fingerprint_hex TEXT PRIMARY KEY CHECK(length(fingerprint_hex) = 64),
        suite_ref TEXT NOT NULL,
        public_key BLOB NOT NULL CHECK(length(public_key) = 32),
        ceremony_digest BLOB NOT NULL CHECK(length(ceremony_digest) = 32),
        authorization_digest BLOB NOT NULL CHECK(length(authorization_digest) = 32),
        trusted_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER,
        revoked_at_ms INTEGER
      ) STRICT;
      CREATE TABLE bundle_plaintext_confirmations (
        reference_digest BLOB PRIMARY KEY CHECK(length(reference_digest) = 32),
        operation_ref TEXT NOT NULL CHECK(operation_ref IN ('plaintext-export', 'plaintext-import')),
        request_digest BLOB NOT NULL CHECK(length(request_digest) = 32),
        displayed_subject_digest BLOB NOT NULL CHECK(length(displayed_subject_digest) = 32),
        session_uid TEXT NOT NULL,
        principal_uid TEXT NOT NULL,
        origin_ref TEXT NOT NULL CHECK(origin_ref = 'loopback'),
        authorization_digest BLOB NOT NULL CHECK(length(authorization_digest) = 32),
        issued_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        consumed_at_ms INTEGER,
        CHECK(expires_at_ms > issued_at_ms)
      ) STRICT;
      CREATE TABLE trusted_bundle_signers (
        fingerprint_hex TEXT PRIMARY KEY CHECK(length(fingerprint_hex) = 64),
        public_key_message BLOB NOT NULL,
        trust_source_ref TEXT NOT NULL CHECK(trust_source_ref IN ('host-profile', 'operator-approval')),
        authorization_digest BLOB NOT NULL CHECK(length(authorization_digest) = 32),
        trusted_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER,
        revoked_at_ms INTEGER
      ) STRICT;
      CREATE TABLE pending_bundle_signers (
        fingerprint_hex TEXT PRIMARY KEY CHECK(length(fingerprint_hex) = 64),
        public_key_message BLOB NOT NULL,
        space_uid TEXT NOT NULL CHECK(length(space_uid) = 36),
        exporting_host_uid TEXT NOT NULL CHECK(length(exporting_host_uid) = 37),
        record_count INTEGER NOT NULL CHECK(record_count >= 0),
        exported_at_seconds INTEGER,
        exported_at_nanos INTEGER,
        first_seen_at_ms INTEGER NOT NULL,
        last_seen_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        seen_count INTEGER NOT NULL CHECK(seen_count > 0)
      ) STRICT;
      CREATE INDEX pending_bundle_signers_expiry
        ON pending_bundle_signers(expires_at_ms, last_seen_at_ms, fingerprint_hex);
      PRAGMA user_version = 2;
    `));
    try {
      transaction.immediate();
    } catch (error) {
      throw normalizeBundleSecurityError(error);
    }
  }
}

export class BundleSecurityInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BundleSecurityInvariantError";
  }
}

export class BundleSecurityUnsupportedVersionError extends BundleSecurityInvariantError {
  constructor(message: string) {
    super(message);
    this.name = "BundleSecurityUnsupportedVersionError";
  }
}

export function bundleRecipientFingerprint(suiteRef: string, publicKey: Uint8Array): Uint8Array {
  if (suiteRef !== BASELINE_BUNDLE_HPKE_SUITE) {
    throw new BundleSecurityUnsupportedVersionError("unsupported Bundle HPKE suite");
  }
  if (publicKey.byteLength !== 32) {
    throw new BundleSecurityInvariantError("Bundle recipient public key must be 32 bytes");
  }
  return bundleRecipientFingerprintBytes(suiteRef, publicKey);
}

export function bundleConfirmationReferenceDigest(reference: string): Uint8Array {
  if (!/^bpc_[A-Za-z0-9_-]{43}$/.test(reference)) {
    throw new BundleSecurityInvariantError("plaintext confirmation reference is malformed");
  }
  return sha256(Buffer.concat([CONFIRMATION_REFERENCE_DOMAIN, text(reference)]));
}

export function bundlePlaintextExportRequestDigest(request: ExportSpaceRequest): Uint8Array {
  const cleared = clone(ExportSpaceRequestSchema, request);
  if (cleared.exportTarget.case !== "localPlaintextBackup") {
    throw new BundleSecurityInvariantError("plaintext export request must select local backup");
  }
  cleared.exportTarget.value.confirmationRef = "";
  return digestFields("spaces.v1/bundle-plaintext-export-request", [
    canonicalProtoBytes(ExportSpaceRequestSchema, cleared),
  ]);
}

export function bundlePlaintextImportRequestDigest(request: ImportSpaceRequest): Uint8Array {
  const cleared = clone(ImportSpaceRequestSchema, request);
  cleared.localPlaintextConfirmationRef = undefined;
  return digestFields("spaces.v1/bundle-plaintext-import-request", [
    canonicalProtoBytes(ImportSpaceRequestSchema, cleared),
  ]);
}

export function normalizeBundleSecurityError(error: unknown): BundleSecurityInvariantError {
  return error instanceof BundleSecurityInvariantError
    ? error
    : new BundleSecurityInvariantError(
      error instanceof Error ? error.message : "durable Bundle security operation failed",
    );
}
