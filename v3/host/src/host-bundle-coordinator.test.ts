import { afterEach, describe, expect, test } from "bun:test";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { createHash, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BundleManifestSchema,
  BundleSignatureSchema,
  TransferState,
  BundleRecipientSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  CommitTransferRequestSchema,
  ExportSpaceRequestSchema,
  ImportSpaceRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";
import {
  CreateBudgetRequestSchema,
  BudgetDraftSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  BudgetScopeSchema,
  BudgetWindowKind,
  BudgetWindowSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import { UsageCapsSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { PublicSigningKeySchema, SigningAlgorithm } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { publicSigningKeyFingerprint } from "../../sdk/ts/src/session-auth.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  parseAndVerifySignedBundle,
  planBundleImportAfterSignerTrust,
} from "../../shared/ts/bundle-container.ts";
import {
  bundlePlaintextImportRequestDigest,
  DurableBundleSecurityStore,
} from "./durable-bundle-security.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import {
  HostBundleCoordinator,
  BundleCoordinatorError,
  type BundleHostSigningIdentity,
} from "./host-bundle-coordinator.ts";
import { NodeBundleEnvelopeKeyProvider } from "./node-bundle-envelope-key-provider.ts";
import { ProtectedBundleStagingStore } from "./bundle-staging.ts";

type Fixture = {
  manifest_canonical_hex: string;
  signed_prefix_through_body_hex: string;
  signature_hex: string;
};

const fixture = await Bun.file(new URL(
  "../../conformance/fixtures/v1/storage-bundle-records.json",
  import.meta.url,
)).json() as Fixture;
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

const now = new Date("2026-07-15T00:00:00Z");
const principalUid = "pri_bundle_owner";
const sessionUid = "ses_bundle_local";
const approved = { authorizationReference: "approved:test-only" } as const;

function setup(hostIdentity?: BundleHostSigningIdentity) {
  const root = mkdtempSync(join(tmpdir(), "spaceskit-bundle-coordinator-"));
  roots.push(root);
  const staging = new ProtectedBundleStagingStore(join(root, "staging"));
  const keys = new NodeBundleEnvelopeKeyProvider();
  const security = new DurableBundleSecurityStore({
    path: join(root, "security.sqlite3"),
    recipientKeyProvider: keys,
    authorizeMutation: (_action, _subject, authorization) =>
      authorization.authorizationReference === approved.authorizationReference,
    clock: () => now,
    randomReferenceBytes: (() => {
      let next = 0;
      return () => sha256(`confirmation-${next++}`);
    })(),
  });
  const repository = new DurableSpaceLedgerRepository(
    join(root, "ledger.sqlite3"),
    () => now,
    { bundleStaging: staging },
  );
  let uid = 0;
  const coordinator = new HostBundleCoordinator({
    repository,
    security,
    staging,
    envelopeKeys: keys,
    hostIdentity: hostIdentity ?? {
      identity: () => ({
        hostUid: "host_018f0e7e2a0b7cc09f3b4d5e6f708499",
        activeSigningKey: manifest().exportingHostKey!,
      }),
      signWithHostIdentity: () => { throw new Error("unused test signer"); },
    },
    producerBarrier: { run: (body) => body() },
    uid: () => `trf_bundle_${uid++}`,
    stageRef: () => `bst_${(uid++).toString(16).padStart(32, "0")}`,
    maxBundleBytes: 10_000_000n,
    maxArtifactBytes: 1_000_000n,
    quotaBytes: 10_000_000n,
    chunkSizeBytes: 65_536n,
    transferLifetimeMilliseconds: 900_000,
  });
  return { coordinator, repository, security, staging };
}

describe("HostBundleCoordinator plaintext import", () => {
  test("consumes confirmation, persists untrusted candidate, and atomically succeeds on a new Transfer", () => {
    const { coordinator, repository, security, staging } = setup();
    const bytes = signedFixture();
    const first = confirmedImport(security, bytes, "first");
    const firstTransfer = coordinator.importSpace(first, context()).transfer;
    upload(repository, firstTransfer.transferUid, bytes);
    const firstCommit = create(CommitTransferRequestSchema, {
      transferUid: firstTransfer.transferUid,
      idempotencyKey: "commit-first",
    });
    let untrusted: BundleCoordinatorError | undefined;
    try {
      coordinator.commitTransfer(
        firstCommit.transferUid,
        firstCommit.idempotencyKey,
        toBinary(CommitTransferRequestSchema, firstCommit),
        context(),
      );
    } catch (error) {
      if (error instanceof BundleCoordinatorError) untrusted = error;
    }
    expect(untrusted?.kind).toBe("untrusted-signer");
    expect(untrusted?.untrusted?.spaceUid).toBe(manifest().spaceUid);
    expect(repository.getTransfer(firstTransfer.transferUid, principalUid, now).state)
      .toBe(TransferState.FAILED);
    expect(staging.handles()).toHaveLength(0);

    security.approvePendingSigner(
      publicSigningKeyFingerprint(manifest().exportingHostKey!),
      undefined,
      approved,
    );
    const second = confirmedImport(security, bytes, "second");
    const secondTransfer = coordinator.importSpace(second, context()).transfer;
    upload(repository, secondTransfer.transferUid, bytes);
    const secondCommit = create(CommitTransferRequestSchema, {
      transferUid: secondTransfer.transferUid,
      idempotencyKey: "commit-second",
    });
    const committed = coordinator.commitTransfer(
      secondCommit.transferUid,
      secondCommit.idempotencyKey,
      toBinary(CommitTransferRequestSchema, secondCommit),
      context(),
    );
    expect(committed.transfer.state).toBe(TransferState.COMPLETE);
    expect(repository.findSpace(manifest().spaceUid)?.spaceUid).toBe(manifest().spaceUid);
    expect(staging.handles()).toHaveLength(0);
    repository.close();
    security.close();
  });

  test("exports SPCE and restores the same Bundle graph on a second Host", () => {
    const signer = testSigner();
    const source = setup(signer);
    const destination = setup();
    const parsed = parseAndVerifySignedBundle(signedFixture());
    const expected = planBundleImportAfterSignerTrust(parsed, timestampMessage(now));
    source.repository.importBundleAtomically(expected, {
      maxArtifactBytes: 1_000_000n,
      quotaBytes: 10_000_000n,
    });
    const excludedBudgetUid = "bgt_018f0e7e2a0b70008000000000000042";
    source.repository.createBudget(
      excludedBudgetUid,
      create(CreateBudgetRequestSchema, {
        budget: create(BudgetDraftSchema, {
          displayName: "Host-local bundle exclusion",
          scope: create(BudgetScopeSchema, {
            container: { case: "spaceUid", value: manifest().spaceUid },
          }),
          window: create(BudgetWindowSchema, {
            kind: BudgetWindowKind.LIFETIME,
          }),
          caps: create(UsageCapsSchema, { maximumTokenCount: 100n }),
        }),
        idempotencyKey: "bundle-excluded-budget",
      }),
      principalUid,
    );
    const recipient = destination.security.provisionLocalRecipientKey(approved);
    source.security.trustExportRecipient(recipient, sha256("recipient ceremony"), undefined, approved);
    const exportRequest = create(ExportSpaceRequestSchema, {
      spaceUid: manifest().spaceUid,
      exportTarget: { case: "recipient", value: create(BundleRecipientSchema, recipient) },
      idempotencyKey: "export-encrypted",
    });
    const exported = source.coordinator.exportSpace(exportRequest, context()).transfer;
    const envelope = download(source.repository, exported.transferUid);
    expect(new TextDecoder().decode(envelope.subarray(0, 4))).toBe("SPCE");

    const first = create(ImportSpaceRequestSchema, {
      sizeBytes: BigInt(envelope.byteLength),
      contentSha256: sha256(envelope),
      idempotencyKey: "encrypted-first",
    });
    const firstTransfer = destination.coordinator.importSpace(first, context()).transfer;
    upload(destination.repository, firstTransfer.transferUid, envelope);
    const firstCommit = create(CommitTransferRequestSchema, {
      transferUid: firstTransfer.transferUid,
      idempotencyKey: "encrypted-commit-first",
    });
    expect(() => destination.coordinator.commitTransfer(
      firstCommit.transferUid,
      firstCommit.idempotencyKey,
      toBinary(CommitTransferRequestSchema, firstCommit),
      context(),
    )).toThrow("not trusted");
    destination.security.approvePendingSigner(
      publicSigningKeyFingerprint(signer.identity().activeSigningKey),
      undefined,
      approved,
    );

    const second = create(ImportSpaceRequestSchema, {
      sizeBytes: BigInt(envelope.byteLength),
      contentSha256: sha256(envelope),
      idempotencyKey: "encrypted-second",
    });
    const secondTransfer = destination.coordinator.importSpace(second, context()).transfer;
    upload(destination.repository, secondTransfer.transferUid, envelope);
    const secondCommit = create(CommitTransferRequestSchema, {
      transferUid: secondTransfer.transferUid,
      idempotencyKey: "encrypted-commit-second",
    });
    destination.coordinator.commitTransfer(
      secondCommit.transferUid,
      secondCommit.idempotencyKey,
      toBinary(CommitTransferRequestSchema, secondCommit),
      context(),
    );
    expect(destination.repository.snapshot(manifest().spaceUid))
      .toEqual(source.repository.snapshot(manifest().spaceUid));
    expect(destination.repository.queryMemory(manifest().spaceUid, {
      includeArchived: true,
      includeSuperseded: true,
    }).entries).toEqual(source.repository.queryMemory(manifest().spaceUid, {
      includeArchived: true,
      includeSuperseded: true,
    }).entries);
    expect(source.repository.findBudget(excludedBudgetUid)).toBeDefined();
    expect(destination.repository.findBudget(excludedBudgetUid)).toBeUndefined();

    const collision = create(ImportSpaceRequestSchema, {
      sizeBytes: BigInt(envelope.byteLength),
      contentSha256: sha256(envelope),
      idempotencyKey: "encrypted-collision",
    });
    const collisionTransfer = destination.coordinator.importSpace(collision, context()).transfer;
    upload(destination.repository, collisionTransfer.transferUid, envelope);
    const collisionCommit = create(CommitTransferRequestSchema, {
      transferUid: collisionTransfer.transferUid,
      idempotencyKey: "encrypted-commit-collision",
    });
    let collisionError: BundleCoordinatorError | undefined;
    try {
      destination.coordinator.commitTransfer(
        collisionCommit.transferUid,
        collisionCommit.idempotencyKey,
        toBinary(CommitTransferRequestSchema, collisionCommit),
        context(),
      );
    } catch (error) {
      if (error instanceof BundleCoordinatorError) collisionError = error;
    }
    expect(collisionError?.kind).toBe("already-exists");
    expect(destination.repository.getTransfer(collisionTransfer.transferUid, principalUid, now).state)
      .toBe(TransferState.FAILED);

    const unsupportedBytes = new Uint8Array(envelope);
    unsupportedBytes[4] = 2;
    const unsupported = create(ImportSpaceRequestSchema, {
      sizeBytes: BigInt(unsupportedBytes.byteLength),
      contentSha256: sha256(unsupportedBytes),
      idempotencyKey: "encrypted-version",
    });
    const unsupportedTransfer = destination.coordinator.importSpace(unsupported, context()).transfer;
    upload(destination.repository, unsupportedTransfer.transferUid, unsupportedBytes);
    const unsupportedCommit = create(CommitTransferRequestSchema, {
      transferUid: unsupportedTransfer.transferUid,
      idempotencyKey: "encrypted-commit-version",
    });
    let unsupportedError: BundleCoordinatorError | undefined;
    try {
      destination.coordinator.commitTransfer(
        unsupportedCommit.transferUid,
        unsupportedCommit.idempotencyKey,
        toBinary(CommitTransferRequestSchema, unsupportedCommit),
        context(),
      );
    } catch (error) {
      if (error instanceof BundleCoordinatorError) unsupportedError = error;
    }
    expect(unsupportedError?.kind).toBe("unsupported-version");
    expect(destination.staging.handles()).toHaveLength(0);
    source.repository.close();
    source.security.close();
    destination.repository.close();
    destination.security.close();
  });
});

function confirmedImport(
  security: DurableBundleSecurityStore,
  bytes: Uint8Array,
  key: string,
) {
  const request = create(ImportSpaceRequestSchema, {
    sizeBytes: BigInt(bytes.byteLength),
    contentSha256: sha256(bytes),
    idempotencyKey: key,
  });
  request.localPlaintextConfirmationRef = security.mintPlaintextConfirmation({
    operation: "plaintext-import",
    requestDigestSha256: bundlePlaintextImportRequestDigest(request),
    displayedSubjectDigestSha256: sha256(`display:${key}`),
    binding: context(),
    expiresAt: new Date(now.getTime() + 60_000),
  }, approved);
  return request;
}

function upload(repository: DurableSpaceLedgerRepository, transferUid: string, bytes: Uint8Array) {
  const transfer = repository.getTransfer(transferUid, principalUid, now);
  for (let index = 0n, offset = 0; index < transfer.chunkCount; index += 1n) {
    const length = Number(
      transfer.sizeBytes - BigInt(offset) < transfer.chunkSizeBytes
        ? transfer.sizeBytes - BigInt(offset)
        : transfer.chunkSizeBytes,
    );
    repository.sendTransferChunk(
      transferUid,
      principalUid,
      index,
      bytes.subarray(offset, offset + length),
      now,
    );
    offset += length;
  }
}

function download(repository: DurableSpaceLedgerRepository, transferUid: string): Uint8Array {
  const transfer = repository.getTransfer(transferUid, principalUid, now);
  const events = repository.replayTransferPage(
    transferUid,
    principalUid,
    1n,
    Number(transfer.chunkCount) + 1,
    undefined,
    now,
  );
  return Buffer.concat(events.flatMap((event) =>
    event.event.case === "transfer" ? [event.event.value.data] : []
  ));
}

function context() {
  return { principalUid, sessionUid, origin: "loopback" as const, now };
}

function manifest() {
  return fromBinary(BundleManifestSchema, Uint8Array.fromHex(fixture.manifest_canonical_hex));
}

function signedFixture(): Uint8Array {
  const value = manifest();
  const signature = canonicalProtoBytes(BundleSignatureSchema, create(BundleSignatureSchema, {
    algorithm: value.exportingHostKey!.algorithm,
    signingKeyFingerprintSha256: publicSigningKeyFingerprint(value.exportingHostKey!),
    signature: Uint8Array.fromHex(fixture.signature_hex),
  }));
  return Buffer.concat([
    Uint8Array.fromHex(fixture.signed_prefix_through_body_hex),
    encodeVarint(signature.byteLength),
    signature,
  ]);
}

function testSigner() {
  const pair = generateKeyPairSync("ed25519");
  const der = pair.publicKey.export({ type: "spki", format: "der" });
  const publicKey = create(PublicSigningKeySchema, {
    algorithm: SigningAlgorithm.ED25519,
    publicKey: new Uint8Array(der.subarray(der.byteLength - 32)),
  });
  return {
    identity: () => ({
      hostUid: manifest().exportingHostUid,
      activeSigningKey: publicKey,
    }),
    signWithHostIdentity: (payload: Uint8Array) =>
      new Uint8Array(nodeSign(null, payload, pair.privateKey)),
  };
}

function timestampMessage(value: Date) {
  return create(TimestampSchema, {
    seconds: BigInt(value.getTime() / 1000),
  });
}

function sha256(value: string | Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(value).digest());
}

function encodeVarint(input: number): Uint8Array {
  const bytes: number[] = [];
  let value = input;
  do {
    let byte = value & 0x7f;
    value = Math.floor(value / 128);
    if (value !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (value !== 0);
  return Uint8Array.from(bytes);
}
