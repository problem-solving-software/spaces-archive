import { create, toBinary } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { createHash } from "node:crypto";

import {
  ExportSpaceRequestSchema,
  type ExportSpaceRequest,
  type ImportSpaceRequest,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";
import {
  TransferDirection,
  TransferSchema,
  TransferState,
  type Transfer,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import type { PublicSigningKey } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  bundleSignerCandidate,
  encodeSignedBundleToSink,
  parseAndVerifySignedBundleFromSource,
  planBundleImportAfterSignerTrust,
} from "../../shared/ts/bundle-container.ts";
import { prepareCanonicalBundleExport } from "../../shared/ts/bundle-export-records.ts";
import {
  BundleEnvelopeError,
  decryptBundleEnvelope,
  encryptBundleEnvelope,
} from "./bundle-envelope.ts";
import type { BundleEnvelopeKeyProvider } from "./bundle-envelope-key-provider.ts";
import type { BundleStagingStore } from "./bundle-staging.ts";
import {
  bundleConfirmationReferenceDigest,
  bundlePlaintextExportRequestDigest,
  bundlePlaintextImportRequestDigest,
  BundleSecurityInvariantError,
  BundleSecurityUnsupportedVersionError,
  type BundleSessionOrigin,
  DurableBundleSecurityStore,
} from "./durable-bundle-security.ts";
import {
  DurableSpaceLedgerRepository,
  DurableArtifactQuotaError,
  DurableBundleSpaceCollisionError,
  type DurableIdempotencyKey,
} from "./durable-space-ledger.ts";

const SPCB = new TextEncoder().encode("SPCB");
const SPCE = new TextEncoder().encode("SPCE");

export interface BundleHostSigningIdentity {
  identity(): { readonly hostUid: string; readonly activeSigningKey: PublicSigningKey };
  signWithHostIdentity(payload: Uint8Array): Uint8Array;
}

export interface BundleProducerBarrier {
  run<T>(body: () => T): T;
}

export interface HostBundleCoordinatorConfiguration {
  readonly repository: DurableSpaceLedgerRepository;
  readonly security: DurableBundleSecurityStore;
  readonly staging: BundleStagingStore;
  readonly envelopeKeys: BundleEnvelopeKeyProvider;
  readonly hostIdentity: BundleHostSigningIdentity;
  readonly producerBarrier: BundleProducerBarrier;
  readonly uid: (prefix: "trf") => string;
  readonly stageRef: () => string;
  readonly clock?: () => Date;
  readonly maxBundleBytes: bigint;
  readonly maxArtifactBytes: bigint;
  readonly quotaBytes?: bigint;
  readonly chunkSizeBytes: bigint;
  readonly transferLifetimeMilliseconds: number;
}

export interface BundleRequestContext {
  readonly principalUid: string;
  readonly sessionUid: string;
  readonly origin: BundleSessionOrigin;
  readonly now: Date;
}

export class BundleCoordinatorError extends Error {
  constructor(
    readonly kind:
      | "invalid"
      | "unsupported-version"
      | "failed-precondition"
      | "untrusted-signer"
      | "already-exists"
      | "resource-exhausted",
    message: string,
    readonly untrusted?: {
      readonly signingKeyFingerprintSha256: Uint8Array;
      readonly spaceUid: string;
      readonly recordCount: bigint;
    },
  ) {
    super(message);
    this.name = "BundleCoordinatorError";
  }
}

export class HostBundleCoordinator {
  constructor(readonly configuration: HostBundleCoordinatorConfiguration) {
    if (
      configuration.maxBundleBytes < 1n || configuration.maxArtifactBytes < 1n ||
      configuration.chunkSizeBytes < 1n ||
      !Number.isSafeInteger(configuration.transferLifetimeMilliseconds) ||
      configuration.transferLifetimeMilliseconds < 1
    ) throw new TypeError("Bundle coordinator policy is invalid");
  }

  exportSpace(
    request: ExportSpaceRequest,
    context: BundleRequestContext,
  ): { transfer: Transfer; replayed: boolean } {
    const target = request.exportTarget;
    if (target.case === undefined) throw new BundleCoordinatorError("invalid", "export_target is required");
    const requestBytes = target.case === "localPlaintextBackup"
      ? bundlePlaintextExportRequestDigest(request)
      : toBinary(ExportSpaceRequestSchema, request, { writeUnknownFields: false });
    const idempotency = this.#idempotency(
      context.principalUid,
      "spaces.v1.BundleService.ExportSpace",
      request.idempotencyKey,
      requestBytes,
    );
    const replay = this.configuration.repository.replayBundleExport(idempotency);
    if (replay !== undefined) return { transfer: replay, replayed: true };

    if (target.case === "recipient") {
      this.configuration.security.requireTrustedExportRecipient(target.value);
    } else {
      if (context.origin !== "loopback") {
        throw new BundleCoordinatorError("failed-precondition", "plaintext export requires loopback origin");
      }
      this.configuration.security.consumePlaintextConfirmation({
        reference: target.value.confirmationRef,
        operation: "plaintext-export",
        requestDigestSha256: bundlePlaintextExportRequestDigest(request),
        binding: context,
      });
    }

    const plaintextStageRef = this.configuration.stageRef();
    let finalStageRef = plaintextStageRef;
    this.configuration.staging.create(plaintextStageRef);
    try {
      const signed = this.configuration.producerBarrier.run(() =>
        this.configuration.repository.withBundleExportSnapshot(request.spaceUid, (snapshot) => {
          const identity = this.configuration.hostIdentity.identity();
          const prepared = prepareCanonicalBundleExport(
            snapshot,
            identity.hostUid,
            identity.activeSigningKey,
            timestamp(context.now),
          );
          let offset = 0n;
          const result = encodeSignedBundleToSink(
            prepared.manifest,
            prepared.records,
            {
              append: (bytes) => {
                offset = this.configuration.staging.append(plaintextStageRef, offset, bytes);
              },
            },
            (_key, payload) => this.configuration.hostIdentity.signWithHostIdentity(payload),
          );
          this.configuration.staging.seal(plaintextStageRef, result.sizeBytes, result.sha256);
          return result;
        })
      );
      let final = signed;
      if (target.case === "recipient") {
        finalStageRef = this.configuration.stageRef();
        this.configuration.staging.create(finalStageRef);
        final = encryptBundleEnvelope({
          staging: this.configuration.staging,
          plaintextStageRef,
          plaintextSizeBytes: signed.sizeBytes,
          plaintextSha256: signed.sha256,
          outputStageRef: finalStageRef,
          recipient: target.value,
          keys: this.configuration.envelopeKeys,
        });
        this.configuration.staging.destroy(plaintextStageRef);
      }
      if (final.sizeBytes > this.configuration.maxBundleBytes) {
        throw new BundleCoordinatorError("resource-exhausted", "Bundle exceeds Host policy");
      }
      const transfer = this.#transfer(
        TransferDirection.DOWNLOAD,
        TransferState.COMPLETE,
        final.sizeBytes,
        final.sha256,
        context.now,
      );
      const result = this.configuration.repository.beginBundleExportDownloadIdempotent({
        transfer,
        principalUid: context.principalUid,
        spaceUid: request.spaceUid,
        stageRef: finalStageRef,
      }, idempotency);
      return result;
    } catch (error) {
      this.configuration.staging.destroy(plaintextStageRef);
      if (finalStageRef !== plaintextStageRef) this.configuration.staging.destroy(finalStageRef);
      throw normalizeCoordinatorError(error);
    }
  }

  importSpace(
    request: ImportSpaceRequest,
    context: BundleRequestContext,
  ): { transfer: Transfer; replayed: boolean } {
    if (
      request.sizeBytes < 1n || request.sizeBytes > this.configuration.maxBundleBytes ||
      request.contentSha256.byteLength !== 32
    ) throw new BundleCoordinatorError("resource-exhausted", "Bundle upload exceeds Host policy");
    const confirmationDigest = request.localPlaintextConfirmationRef === undefined
      ? undefined
      : bundleConfirmationReferenceDigest(request.localPlaintextConfirmationRef);
    const requestDigest = bundlePlaintextImportRequestDigest(request);
    const idempotency = this.#idempotency(
      context.principalUid,
      "spaces.v1.BundleService.ImportSpace",
      request.idempotencyKey,
      digestParts(requestDigest, confirmationDigest ?? new Uint8Array(32)),
    );
    const stageRef = this.configuration.stageRef();
    this.configuration.staging.create(stageRef);
    const transfer = this.#transfer(
      TransferDirection.UPLOAD,
      TransferState.OPEN,
      request.sizeBytes,
      request.contentSha256,
      context.now,
    );
    try {
      return this.configuration.repository.beginBundleImportUploadIdempotent({
        transfer,
        principalUid: context.principalUid,
        stageRef,
        initiatingSessionUid: context.sessionUid,
        initiatingOrigin: context.origin,
        ...(confirmationDigest === undefined ? {} : {
          plaintextConfirmationDigest: confirmationDigest,
          plaintextConfirmationRequestDigest: requestDigest,
        }),
      }, idempotency);
    } catch (error) {
      this.configuration.staging.destroy(stageRef);
      throw normalizeCoordinatorError(error);
    }
  }

  commitTransfer(
    transferUid: string,
    idempotencyKey: string,
    requestBytes: Uint8Array,
    context: BundleRequestContext,
  ): { transfer: Transfer; replayed: boolean } {
    const idempotency = this.#idempotency(
      context.principalUid,
      "spaces.v1.TransferService.CommitTransfer",
      idempotencyKey,
      requestBytes,
    );
    const preflight = this.configuration.repository.preflightBundleImportCommit(
      transferUid,
      context.principalUid,
      context.now,
      idempotency,
    );
    if (preflight.replayed) return preflight;
    const { context: transferContext } = preflight;
    let plaintextStageRef = transferContext.stageRef;
    let decryptedStageRef: string | undefined;
    try {
      this.configuration.staging.seal(
        transferContext.stageRef,
        transferContext.transfer.sizeBytes,
        transferContext.transfer.contentSha256,
      );
      const magic = this.configuration.staging.read(transferContext.stageRef, 0n, 4);
      if (equal(magic, SPCE)) {
        if (transferContext.plaintextConfirmationDigest !== undefined) {
          throw new BundleCoordinatorError(
            "invalid",
            "encrypted Bundle import must not include a plaintext confirmation",
          );
        }
        decryptedStageRef = this.configuration.stageRef();
        plaintextStageRef = decryptedStageRef;
        this.configuration.staging.create(decryptedStageRef);
        const decrypted = decryptBundleEnvelope({
          staging: this.configuration.staging,
          encryptedStageRef: transferContext.stageRef,
          encryptedSizeBytes: transferContext.transfer.sizeBytes,
          encryptedSha256: transferContext.transfer.contentSha256,
          plaintextOutputStageRef: decryptedStageRef,
          maxPlaintextBytes: this.configuration.maxBundleBytes,
          keys: this.configuration.envelopeKeys,
          resolveRecipientPrivateKey: (suite, fingerprint) =>
            this.configuration.security.localRecipientKey(suite, fingerprint),
        });
        return this.#commitPlaintextStage(
          transferUid,
          plaintextStageRef,
          decrypted.sizeBytes,
          decrypted.sha256,
          idempotency,
          context,
        );
      }
      if (!equal(magic, SPCB)) {
        throw new BundleCoordinatorError("invalid", "Bundle container magic is invalid");
      }
      if (
        transferContext.plaintextConfirmationDigest === undefined ||
        transferContext.plaintextConfirmationRequestDigest === undefined ||
        transferContext.initiatingOrigin !== "loopback"
      ) throw new BundleCoordinatorError("failed-precondition", "plaintext Bundle confirmation is required");
      this.configuration.security.consumePlaintextConfirmationDigest({
        referenceDigestSha256: transferContext.plaintextConfirmationDigest,
        operation: "plaintext-import",
        requestDigestSha256: transferContext.plaintextConfirmationRequestDigest,
        binding: {
          sessionUid: transferContext.initiatingSessionUid,
          principalUid: context.principalUid,
          origin: transferContext.initiatingOrigin,
        },
      });
      return this.#commitPlaintextStage(
        transferUid,
        plaintextStageRef,
        transferContext.transfer.sizeBytes,
        transferContext.transfer.contentSha256,
        idempotency,
        context,
      );
    } catch (error) {
      try {
        this.configuration.repository.failBundleImportTransfer(
          transferUid,
          context.principalUid,
          "bundle_validation_failed",
          context.now,
        );
      } catch {
        // The atomic commit path may already have finalized and cleaned the Transfer.
      }
      throw normalizeCoordinatorError(error);
    } finally {
      if (decryptedStageRef !== undefined) this.configuration.staging.destroy(decryptedStageRef);
    }
  }

  #commitPlaintextStage(
    transferUid: string,
    stageRef: string,
    sizeBytes: bigint,
    sha256: Uint8Array,
    idempotency: DurableIdempotencyKey,
    context: BundleRequestContext,
  ): { transfer: Transfer; replayed: boolean } {
    return this.configuration.staging.withSealedReader(stageRef, sizeBytes, sha256, (source) => {
      const parsed = parseAndVerifySignedBundleFromSource(source);
      const candidate = bundleSignerCandidate(parsed);
      if (!this.configuration.security.isTrustedSigner(candidate)) {
        this.configuration.security.rememberUntrustedSigner(candidate);
        throw new BundleCoordinatorError("untrusted-signer", "Bundle signer is not trusted", {
          signingKeyFingerprintSha256: parsed.signingKeyFingerprint,
          spaceUid: parsed.manifest.spaceUid,
          recordCount: BigInt(parsed.recordCount),
        });
      }
      const plan = planBundleImportAfterSignerTrust(parsed, timestamp(context.now));
      return this.configuration.repository.commitBundleImportIdempotent(
        transferUid,
        context.principalUid,
        context.now,
        plan,
        {
          maxArtifactBytes: this.configuration.maxArtifactBytes,
          ...(this.configuration.quotaBytes === undefined
            ? {}
            : { quotaBytes: this.configuration.quotaBytes }),
        },
        idempotency,
      );
    });
  }

  #transfer(
    direction: TransferDirection,
    state: TransferState,
    sizeBytes: bigint,
    contentSha256: Uint8Array,
    at: Date,
  ): Transfer {
    const chunkSize = this.configuration.chunkSizeBytes;
    return create(TransferSchema, {
      transferUid: this.configuration.uid("trf"),
      direction,
      state,
      sizeBytes,
      contentSha256,
      chunkSizeBytes: chunkSize,
      chunkCount: sizeBytes === 0n ? 0n : (sizeBytes + chunkSize - 1n) / chunkSize,
      committedChunkCount: 0n,
      expiresAt: timestamp(new Date(at.getTime() + this.configuration.transferLifetimeMilliseconds)),
    });
  }

  #idempotency(
    principalUid: string,
    method: string,
    key: string,
    requestBytes: Uint8Array,
  ): DurableIdempotencyKey {
    return { principalUid, method, key, requestBytes };
  }
}

function timestamp(value: Date) {
  const milliseconds = value.getTime();
  return create(TimestampSchema, {
    seconds: BigInt(Math.floor(milliseconds / 1000)),
    nanos: (milliseconds % 1000) * 1_000_000,
  });
}

function digestParts(...parts: readonly Uint8Array[]): Uint8Array {
  const hash = createHash("sha256");
  hash.update("spaces.v1/bundle-idempotency\0");
  for (const part of parts) hash.update(part);
  return new Uint8Array(hash.digest());
}

function equal(left: Uint8Array, right: Uint8Array): boolean {
  return Buffer.from(left).equals(Buffer.from(right));
}

function normalizeCoordinatorError(error: unknown): Error {
  if (error instanceof BundleCoordinatorError) return error;
  if (error instanceof BundleSecurityUnsupportedVersionError) {
    return new BundleCoordinatorError("unsupported-version", error.message);
  }
  if (error instanceof DurableBundleSpaceCollisionError) {
    return new BundleCoordinatorError("already-exists", error.message);
  }
  if (error instanceof DurableArtifactQuotaError) {
    return new BundleCoordinatorError("resource-exhausted", error.message);
  }
  if (error instanceof BundleEnvelopeError) {
    return new BundleCoordinatorError("invalid", error.message);
  }
  if (error instanceof BundleSecurityInvariantError) {
    const kind = error.message.includes("confirmation") || error.message.includes("not trusted")
      ? "failed-precondition"
      : "invalid";
    return new BundleCoordinatorError(kind, error.message);
  }
  const message = error instanceof Error ? error.message : "Bundle operation failed";
  // Shared canonical-codec errors carry their protocol class in the stable prefix.
  if (message.includes("UNSUPPORTED_VERSION")) {
    return new BundleCoordinatorError("unsupported-version", message);
  }
  if (message.includes("RESOURCE_EXHAUSTED")) {
    return new BundleCoordinatorError("resource-exhausted", message);
  }
  if (message.includes("already exists")) {
    return new BundleCoordinatorError("already-exists", message);
  }
  if (message.includes("quota") || message.includes("exceeds") || message.includes("policy")) {
    return new BundleCoordinatorError("resource-exhausted", message);
  }
  if (message.includes("confirmation") || message.includes("quiescent") || message.includes("not trusted")) {
    return new BundleCoordinatorError("failed-precondition", message);
  }
  return new BundleCoordinatorError("invalid", message);
}
