import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ThreadSchema, ThreadStatus } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  TransferDirection,
  TransferSchema,
  TransferState,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import { ProtectedBundleStagingStore } from "./bundle-staging.ts";
import { DurableSpaceLedgerRepository, type DurableIdempotencyKey } from "./durable-space-ledger.ts";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
const now = new Date("2026-07-15T00:00:00Z");
const at = create(TimestampSchema, { seconds: BigInt(now.getTime() / 1_000) });

function setup() {
  const root = mkdtempSync(join(tmpdir(), "spaceskit-bundle-transfer-"));
  roots.push(root);
  const databasePath = join(root, "ledger.sqlite3");
  const staging = new ProtectedBundleStagingStore(join(root, "protected"));
  const open = () => new DurableSpaceLedgerRepository(databasePath, () => now, { bundleStaging: staging });
  return { staging, open, databasePath };
}

function transfer(uid: string, direction: TransferDirection, bytes: Uint8Array) {
  const chunkSizeBytes = 2n;
  return create(TransferSchema, {
    transferUid: uid,
    direction,
    state: direction === TransferDirection.UPLOAD ? TransferState.OPEN : TransferState.COMPLETE,
    sizeBytes: BigInt(bytes.length),
    contentSha256: createHash("sha256").update(bytes).digest(),
    chunkSizeBytes,
    chunkCount: (BigInt(bytes.length) + chunkSizeBytes - 1n) / chunkSizeBytes,
    expiresAt: create(TimestampSchema, { seconds: at.seconds + 900n }),
  });
}

function idempotency(method: string, key: string): DurableIdempotencyKey {
  return {
    principalUid: "pri_bundle_owner",
    method,
    key,
    requestBytes: new TextEncoder().encode(`${method}:${key}`),
  };
}

function createSpace(store: DurableSpaceLedgerRepository): void {
  const creator = create(ParticipantSchema, {
    participantUid: "prt_bundle_owner",
    kind: ParticipantKind.HUMAN,
    displayName: "Bundle Owner",
    principalUid: "pri_bundle_owner",
    createdAt: at,
  });
  const space = create(SpaceSchema, {
    spaceUid: "spc_bundle_source",
    name: "Bundle source",
    status: SpaceStatus.ACTIVE,
    defaultThreadUid: "thr_bundle_main",
    createdByParticipantUid: creator.participantUid,
    createdAt: at,
    updatedAt: at,
  });
  store.createSpace({
    space,
    creator,
    defaultThread: create(ThreadSchema, {
      threadUid: space.defaultThreadUid,
      spaceUid: space.spaceUid,
      title: "Main",
      status: ThreadStatus.ACTIVE,
      createdByParticipantUid: creator.participantUid,
      createdAt: at,
      updatedAt: at,
    }),
  });
}

describe("durable Bundle-aware Transfers", () => {
  test("stages resumable imports without placing payload bytes in SQLite", () => {
    const { staging, open, databasePath } = setup();
    const bytes = Uint8Array.of(1, 2, 3, 4);
    const stageRef = "bst_018f0e7e2a0b7cc09f3b4d5e6f708310";
    let store = open();
    staging.create(stageRef);
    store.beginBundleImportUploadIdempotent({
      transfer: transfer("trf_bundle_import", TransferDirection.UPLOAD, bytes),
      principalUid: "pri_bundle_owner",
      stageRef,
      initiatingSessionUid: "ses_bundle_local",
      initiatingOrigin: "loopback",
      plaintextConfirmationDigest: createHash("sha256").update("confirmation").digest(),
      plaintextConfirmationRequestDigest: createHash("sha256").update("request").digest(),
    }, idempotency("spaces.v1.BundleService.ImportSpace", "begin"));
    const replayStage = "bst_018f0e7e2a0b7cc09f3b4d5e6f708312";
    staging.create(replayStage);
    expect(store.beginBundleImportUploadIdempotent({
      transfer: transfer("trf_bundle_import", TransferDirection.UPLOAD, bytes),
      principalUid: "pri_bundle_owner",
      stageRef: replayStage,
      initiatingSessionUid: "ses_bundle_local",
      initiatingOrigin: "loopback",
      plaintextConfirmationDigest: createHash("sha256").update("confirmation").digest(),
      plaintextConfirmationRequestDigest: createHash("sha256").update("request").digest(),
    }, idempotency("spaces.v1.BundleService.ImportSpace", "begin")).replayed).toBe(true);
    expect(staging.exists(replayStage)).toBe(false);
    expect(staging.exists(stageRef)).toBe(true);
    expect(() => store.beginBundleImportUploadIdempotent({
      transfer: transfer("trf_bundle_import_alias", TransferDirection.UPLOAD, bytes),
      principalUid: "pri_bundle_owner",
      stageRef,
      initiatingSessionUid: "ses_bundle_local",
      initiatingOrigin: "loopback",
    }, idempotency("spaces.v1.BundleService.ImportSpace", "alias"))).toThrow();
    expect(staging.exists(stageRef)).toBe(true);
    staging.appendTransferChunk(stageRef, 0n, 2n, 4n, bytes.slice(0, 2));
    expect(store.sendTransferChunk("trf_bundle_import", "pri_bundle_owner", 0n, bytes.slice(0, 2)).committedChunkCount)
      .toBe(1n);
    store.close();
    const database = new Database(databasePath, { readonly: true, strict: true });
    const stagedMetadata = database.query(
      "SELECT data FROM transfer_chunks WHERE transfer_uid = ?",
    ).get("trf_bundle_import") as { data: Uint8Array };
    expect(stagedMetadata.data.byteLength).toBe(32);
    expect([...stagedMetadata.data]).not.toEqual([1, 2]);
    database.close(false);

    store = open();
    expect(store.sendTransferChunk("trf_bundle_import", "pri_bundle_owner", 0n, bytes.slice(0, 2)).committedChunkCount)
      .toBe(1n);
    expect(store.sendTransferChunk("trf_bundle_import", "pri_bundle_owner", 1n, bytes.slice(2)).committedChunkCount)
      .toBe(2n);
    const orphanStage = "bst_018f0e7e2a0b7cc09f3b4d5e6f708313";
    staging.create(orphanStage);
    expect(store.sweepBundleStages()).toEqual([orphanStage]);
    expect(staging.exists(stageRef)).toBe(true);
    expect(staging.seal(stageRef, 4n, createHash("sha256").update(bytes).digest()).sizeBytes).toBe(4n);
    expect(() => store.getTransfer("trf_bundle_import", "pri_other")).toThrow("another principal");
    store.abortTransferIdempotent(
      "trf_bundle_import", "pri_bundle_owner", now,
      idempotency("spaces.v1.TransferService.AbortTransfer", "abort"),
    );
    expect(staging.exists(stageRef)).toBe(false);
    store.close();
  });

  test("fails conflicting import duplicates and destroys protected plaintext", () => {
    const { staging, open } = setup();
    const bytes = Uint8Array.of(1, 2, 3, 4);
    const stageRef = "bst_018f0e7e2a0b7cc09f3b4d5e6f708314";
    const store = open();
    staging.create(stageRef);
    store.beginBundleImportUploadIdempotent({
      transfer: transfer("trf_bundle_conflict", TransferDirection.UPLOAD, bytes),
      principalUid: "pri_bundle_owner",
      stageRef,
      initiatingSessionUid: "ses_bundle_local",
      initiatingOrigin: "loopback",
    }, idempotency("spaces.v1.BundleService.ImportSpace", "conflict"));
    staging.appendTransferChunk(stageRef, 0n, 2n, 4n, Uint8Array.of(9, 9));

    expect(() => store.sendTransferChunk(
      "trf_bundle_conflict",
      "pri_bundle_owner",
      0n,
      bytes.slice(0, 2),
    )).toThrow("protected Bundle staging rejected");
    expect(staging.exists(stageRef)).toBe(false);
    expect(store.getTransfer("trf_bundle_conflict", "pri_bundle_owner").state).toBe(TransferState.FAILED);
    store.close();
  });

  test("migrates a legacy unbound plaintext import to a failed transfer", () => {
    const { staging, open, databasePath } = setup();
    const bytes = Uint8Array.of(1, 2, 3, 4);
    const stageRef = "bst_018f0e7e2a0b7cc09f3b4d5e6f708323";
    let store = open();
    staging.create(stageRef);
    store.beginBundleImportUploadIdempotent({
      transfer: transfer("trf_bundle_legacy_confirmation", TransferDirection.UPLOAD, bytes),
      principalUid: "pri_bundle_owner",
      stageRef,
      initiatingSessionUid: "ses_bundle_local",
      initiatingOrigin: "loopback",
      plaintextConfirmationDigest: createHash("sha256").update("legacy-confirmation").digest(),
      plaintextConfirmationRequestDigest: createHash("sha256").update("legacy-request").digest(),
    }, idempotency("spaces.v1.BundleService.ImportSpace", "legacy-confirmation"));
    store.close();

    const database = new Database(databasePath, { strict: true });
    database.exec(`
      DROP TRIGGER pending_ask_capacity_update;
      DROP TABLE pending_ask_capacity;
      DROP TABLE budget_preconsume_generation_teardown_receipts;
      DROP TABLE budget_preconsume_generation_teardown_requests;
      DROP TABLE execution_lease_usage_reports;
      DROP TABLE execution_lease_usage_state;
      DROP TABLE usage_attribution_revisions;
      DROP TABLE recovery_successor_cancellations;
      DROP TABLE recovery_successor_cleanup_proofs;
      DROP TABLE native_worker_absence_receipts;
      DROP TABLE budget_consumed_lease_supersession_finalizations;
      DROP TABLE budget_consumed_lease_supersessions;
      DROP TABLE execution_lease_interruption_finalizations;
      DROP TABLE execution_lease_interruptions;
      DROP TABLE execution_lease_completions;
      DROP TABLE agent_turn_progress;
      DROP TABLE agent_session_provider_bindings;
      DROP TABLE agent_turn_executions;
      DROP TABLE agent_turn_provider_terminal_receipts;
      DROP TABLE agent_turn_provider_bindings;
      DROP TABLE execution_lease_worker_generations;
      DROP TRIGGER transfers_confirmation_pair_insert;
      DROP TRIGGER transfers_confirmation_pair_update;
      ALTER TABLE transfers DROP COLUMN plaintext_confirmation_request_digest;
      PRAGMA user_version = 8;
    `);
    database.close(false);

    store = open();
    expect(store.getTransfer("trf_bundle_legacy_confirmation", "pri_bundle_owner").state)
      .toBe(TransferState.FAILED);
    expect(staging.exists(stageRef)).toBe(false);
    store.close();
    const migrated = new Database(databasePath, { readonly: true, strict: true });
    expect((migrated.query("PRAGMA user_version").get() as { user_version: number }).user_version)
      .toBe(87);
    expect((migrated.query(
      `SELECT plaintext_confirmation_digest, plaintext_confirmation_request_digest
       FROM transfers WHERE transfer_uid = 'trf_bundle_legacy_confirmation'`,
    ).get() as Record<string, Uint8Array | null>)).toEqual({
      plaintext_confirmation_digest: null,
      plaintext_confirmation_request_digest: null,
    });
    migrated.close(false);
  });

  test("persists wrong-length failure and deletes its protected stage", () => {
    const { staging, open } = setup();
    const bytes = Uint8Array.of(1, 2, 3, 4);
    const stageRef = "bst_018f0e7e2a0b7cc09f3b4d5e6f708315";
    let store = open();
    staging.create(stageRef);
    store.beginBundleImportUploadIdempotent({
      transfer: transfer("trf_bundle_wrong_length", TransferDirection.UPLOAD, bytes),
      principalUid: "pri_bundle_owner",
      stageRef,
      initiatingSessionUid: "ses_bundle_local",
      initiatingOrigin: "loopback",
    }, idempotency("spaces.v1.BundleService.ImportSpace", "wrong-length"));
    expect(() => store.sendTransferChunk(
      "trf_bundle_wrong_length", "pri_bundle_owner", 0n, Uint8Array.of(1),
    )).toThrow("wrong byte length");
    expect(staging.exists(stageRef)).toBe(false);
    store.close();
    store = open();
    expect(store.getTransfer("trf_bundle_wrong_length", "pri_bundle_owner").state).toBe(TransferState.FAILED);
    store.close();
  });

  test("reconciles startup orphans and fails a transfer whose live stage vanished", () => {
    const { staging, open } = setup();
    const orphan = "bst_018f0e7e2a0b7cc09f3b4d5e6f708316";
    staging.create(orphan);
    let store = open();
    expect(staging.exists(orphan)).toBe(false);

    const bytes = Uint8Array.of(1, 2, 3, 4);
    const stageRef = "bst_018f0e7e2a0b7cc09f3b4d5e6f708317";
    staging.create(stageRef);
    store.beginBundleImportUploadIdempotent({
      transfer: transfer("trf_bundle_missing_stage", TransferDirection.UPLOAD, bytes),
      principalUid: "pri_bundle_owner",
      stageRef,
      initiatingSessionUid: "ses_bundle_local",
      initiatingOrigin: "loopback",
    }, idempotency("spaces.v1.BundleService.ImportSpace", "missing-stage"));
    store.sendTransferChunk("trf_bundle_missing_stage", "pri_bundle_owner", 0n, bytes.slice(0, 2));
    store.close();
    staging.destroy(stageRef);

    store = open();
    expect(store.getTransfer("trf_bundle_missing_stage", "pri_bundle_owner").state).toBe(TransferState.FAILED);
    expect(staging.handles()).toEqual([]);
    store.close();
  });

  test("accepts the exact protected staging limit and rejects the next byte", () => {
    const { staging, open } = setup();
    const store = open();
    const max = BigInt(Number.MAX_SAFE_INTEGER);
    const makeBoundaryTransfer = (uid: string, sizeBytes: bigint) => create(TransferSchema, {
      transferUid: uid,
      direction: TransferDirection.UPLOAD,
      state: TransferState.OPEN,
      sizeBytes,
      contentSha256: new Uint8Array(32),
      chunkSizeBytes: max,
      chunkCount: sizeBytes === max ? 1n : 2n,
      expiresAt: create(TimestampSchema, { seconds: at.seconds + 900n }),
    });
    const acceptedStage = "bst_018f0e7e2a0b7cc09f3b4d5e6f708318";
    staging.create(acceptedStage);
    expect(store.beginBundleImportUploadIdempotent({
      transfer: makeBoundaryTransfer("trf_bundle_max_stage", max),
      principalUid: "pri_bundle_owner",
      stageRef: acceptedStage,
      initiatingSessionUid: "ses_bundle_local",
      initiatingOrigin: "loopback",
    }, idempotency("spaces.v1.BundleService.ImportSpace", "max-stage")).replayed).toBe(false);
    const rejectedStage = "bst_018f0e7e2a0b7cc09f3b4d5e6f708319";
    staging.create(rejectedStage);
    expect(() => store.beginBundleImportUploadIdempotent({
      transfer: makeBoundaryTransfer("trf_bundle_over_stage", max + 1n),
      principalUid: "pri_bundle_owner",
      stageRef: rejectedStage,
      initiatingSessionUid: "ses_bundle_local",
      initiatingOrigin: "loopback",
    }, idempotency("spaces.v1.BundleService.ImportSpace", "over-stage"))).toThrow("exceeds");
    expect(staging.exists(rejectedStage)).toBe(true);
    const sealedStage = "bst_018f0e7e2a0b7cc09f3b4d5e6f70831a";
    staging.create(sealedStage);
    staging.seal(sealedStage, 0n, createHash("sha256").update(new Uint8Array()).digest());
    expect(() => store.beginBundleImportUploadIdempotent({
      transfer: transfer("trf_bundle_sealed_import", TransferDirection.UPLOAD, new Uint8Array()),
      principalUid: "pri_bundle_owner",
      stageRef: sealedStage,
      initiatingSessionUid: "ses_bundle_local",
      initiatingOrigin: "loopback",
    }, idempotency("spaces.v1.BundleService.ImportSpace", "sealed-stage"))).toThrow("empty");
    expect(staging.exists(sealedStage)).toBe(false);
    store.abortTransferIdempotent(
      "trf_bundle_max_stage", "pri_bundle_owner", now,
      idempotency("spaces.v1.TransferService.AbortTransfer", "max-stage"),
    );
    staging.destroy(rejectedStage);
    store.close();
  });

  test("replays protected Bundle exports exactly across restart", () => {
    const { staging, open } = setup();
    const bytes = Uint8Array.of(10, 20, 30, 40, 50);
    const stageRef = "bst_018f0e7e2a0b7cc09f3b4d5e6f708311";
    let store = open();
    staging.create(stageRef);
    staging.append(stageRef, 0n, bytes);
    createSpace(store);
    store.beginBundleExportDownloadIdempotent({
      transfer: transfer("trf_bundle_export", TransferDirection.DOWNLOAD, bytes),
      principalUid: "pri_bundle_owner",
      spaceUid: "spc_bundle_source",
      stageRef,
    }, idempotency("spaces.v1.BundleService.ExportSpace", "export"));
    chmodSync(join(staging.root, stageRef), 0o600);
    expect(() => store.replayTransferPage("trf_bundle_export", "pri_bundle_owner", 1n, 10))
      .toThrow("not sealed");
    chmodSync(join(staging.root, stageRef), 0o400);
    const expected = store.replayTransferPage("trf_bundle_export", "pri_bundle_owner", 1n, 10);
    expect(expected.filter((event) => event.event.case === "transfer").map((event) =>
      event.event.case === "transfer" ? [...event.event.value.data] : []
    )).toEqual([[10, 20], [30, 40], [50]]);
    store.close();

    store = open();
    expect(store.replayTransferPage("trf_bundle_export", "pri_bundle_owner", 1n, 10)).toEqual(expected);
    expect(store.integrityCheck()).toBe("ok");
    expect(() => store.getTransfer(
      "trf_bundle_export",
      "pri_bundle_owner",
      new Date(now.getTime() + 901_000),
    )).toThrow("expired");
    expect(staging.exists(stageRef)).toBe(false);
    store.close();
  });
});
