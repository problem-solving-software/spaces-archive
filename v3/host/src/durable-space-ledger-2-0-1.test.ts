import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import {
  WorkItemState,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  CreateWorkItemRequestSchema,
  StartWorkItemRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  TransferDirection,
  TransferState,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  DurableArtifactQuotaError,
  DurableTransferIntegrityError,
} from "./durable-space-ledger.ts";
import {
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  FIXED_DATE,
  artifact,
  artifactIdempotency,
  createFoundation,
  createTypedWorkFoundation,
  databasePath,
  manualWorkRequest,
  memoryEntry,
  memoryIdempotency,
  open,
  sha256,
  transfer,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
test("publishes memory commits and freezes the stream with Space archive", () => {
    const repository = open();
    try {
      createFoundation(repository);
      const commits: Array<[bigint, bigint]> = [];
      const stop = repository.observeMemoryCommits((commit) => {
        commits.push([commit.firstSequence, commit.lastSequence]);
      });
      repository.writeMemoryEntryIdempotent(
        memoryEntry("mem_before_archive"),
        memoryIdempotency("before-archive"),
      );
      const archived = repository.updateSpace(
        "spc_alpha",
        { archive: true },
        "prt_owner",
        FIXED_DATE,
      );
      expect(archived.memoryEnvelopes).toHaveLength(1);
      expect(archived.memoryEnvelopes?.[0]?.event.case).toBe("end");
      expect(archived.memoryEnvelopes?.[0]?.event.case === "end"
        ? archived.memoryEnvelopes[0].event.value.reason
        : undefined).toBe("space_archived");
      expect(commits).toEqual([[1n, 1n], [2n, 2n]]);
      stop();
      expect(repository.memoryStreamBoundary("spc_alpha")).toEqual({
        lastSequence: 2n,
        retentionFloorSequence: 1n,
      });
      expect(repository.replayAcceptedMemorySubscriptionPage(
        "spc_alpha",
        2n,
        1,
      )[0]?.event.case).toBe("end");
      expect(() => repository.writeMemoryEntryIdempotent(
        memoryEntry("mem_after_archive"),
        memoryIdempotency("after-archive"),
      )).toThrow("Space is not active");
      expect(repository.materializeExpiredMemory("spc_alpha", FIXED_DATE)).toEqual([]);
    } finally {
      repository.close();
    }
  });

test("persists Artifact metadata, pinned projections, archive, and schema v9", () => {
    const path = databasePath();
    let repository = open(path);
    createFoundation(repository);
    const first = repository.createArtifactIdempotent(
      artifact("art_z", 20n),
      artifactIdempotency("spaces.v1.ArtifactService.CreateArtifact", "z"),
    );
    repository.createArtifactIdempotent(
      artifact("art_a", 20n),
      artifactIdempotency("spaces.v1.ArtifactService.CreateArtifact", "a"),
    );
    expect(first.envelope?.event.case).toBe("memory");
    const pinned = repository.listArtifacts("spc_alpha");
    expect(pinned.asOfSequence).toBe(2n);
    expect(pinned.artifacts.map((value) => value.artifactUid)).toEqual(["art_a", "art_z"]);
    const archived = repository.archiveArtifactIdempotent(
      "art_a",
      "prt_owner",
      FIXED_DATE,
      artifactIdempotency("spaces.v1.ArtifactService.ArchiveArtifact", "archive"),
    );
    expect(archived.envelope?.event.case).toBe("memory");
    expect(repository.listArtifacts("spc_alpha").artifacts.map((value) => value.artifactUid))
      .toEqual(["art_z"]);
    expect(repository.listArtifacts("spc_alpha", {}, pinned.asOfSequence).artifacts)
      .toHaveLength(2);
    repository.close();

    expect((new Database(path).query("PRAGMA user_version").get() as { user_version: number }).user_version)
      .toBe(87);
    repository = open(path);
    try {
      expect(repository.getArtifact("art_a").artifact.archivedAt).toBeDefined();
      expect(repository.replayMemoryPage("spc_alpha", 1n, 10)).toHaveLength(3);
    } finally {
      repository.close();
    }
  });

test("uploads gap-free, persists conflicting duplicate failure, and resumes after restart", () => {
    const path = databasePath();
    const bytes = new TextEncoder().encode("abcd");
    let repository = open(path);
    createFoundation(repository);
    repository.createArtifactIdempotent(
      artifact(),
      artifactIdempotency("spaces.v1.ArtifactService.CreateArtifact", "create"),
    );
    const upload = transfer("trf_upload", TransferDirection.UPLOAD, bytes);
    repository.beginArtifactUploadIdempotent({
      transfer: upload,
      artifactUid: "art_one",
      principalUid: "pri_00000000000070008000000000000001",
      mediaType: "text/plain",
      limits: { maxArtifactBytes: 100n, quotaBytes: 100n },
    }, artifactIdempotency("spaces.v1.ArtifactService.BeginArtifactUpload", "begin"));
    expect(repository.sendTransferChunk("trf_upload", "pri_00000000000070008000000000000001", 0n, bytes.slice(0, 2)).committedChunkCount)
      .toBe(1n);
    expect(() => repository.sendTransferChunk(
      "trf_upload",
      "pri_00000000000070008000000000000001",
      2n,
      bytes.slice(2),
    )).toThrow("next gap-free");
    expect(repository.getTransfer("trf_upload", "pri_00000000000070008000000000000001").state).toBe(TransferState.OPEN);
    expect(() => repository.sendTransferChunk(
      "trf_upload",
      "pri_00000000000070008000000000000001",
      0n,
      new TextEncoder().encode("zz"),
    )).toThrow("conflicts");
    expect(repository.getTransfer("trf_upload", "pri_00000000000070008000000000000001").state).toBe(TransferState.FAILED);
    repository.close();

    repository = open(path);
    try {
      expect(repository.getTransfer("trf_upload", "pri_00000000000070008000000000000001").state).toBe(TransferState.FAILED);
      expect(() => repository.getTransfer("trf_upload", "pri_00000000000070008000000000000005")).toThrow("another principal");
    } finally {
      repository.close();
    }
  });

test("persists integrity failure without a version or event", () => {
    const repository = open();
    try {
      createFoundation(repository);
      repository.createArtifactIdempotent(
        artifact(),
        artifactIdempotency("spaces.v1.ArtifactService.CreateArtifact", "create"),
      );
      const bytes = new TextEncoder().encode("abcd");
      const wrongHash = sha256(new TextEncoder().encode("wxyz"));
      repository.beginArtifactUploadIdempotent({
        transfer: transfer("trf_bad", TransferDirection.UPLOAD, bytes, wrongHash),
        artifactUid: "art_one",
        principalUid: "pri_00000000000070008000000000000001",
        mediaType: "text/plain",
        limits: { maxArtifactBytes: 100n, quotaBytes: 100n },
      }, artifactIdempotency("spaces.v1.ArtifactService.BeginArtifactUpload", "bad-begin"));
      repository.sendTransferChunk("trf_bad", "pri_00000000000070008000000000000001", 0n, bytes.slice(0, 2));
      repository.sendTransferChunk("trf_bad", "pri_00000000000070008000000000000001", 1n, bytes.slice(2));
      const before = repository.memoryStreamBoundary("spc_alpha").lastSequence;
      expect(() => repository.commitArtifactUploadIdempotent(
        "trf_bad",
        "pri_00000000000070008000000000000001",
        "prt_owner",
        FIXED_DATE,
        { maxArtifactBytes: 100n, quotaBytes: 100n },
        artifactIdempotency("spaces.v1.TransferService.CommitTransfer", "bad-commit"),
      )).toThrow(DurableTransferIntegrityError);
      expect(repository.getTransfer("trf_bad", "pri_00000000000070008000000000000001").state).toBe(TransferState.FAILED);
      expect(repository.getArtifact("art_one").versions).toHaveLength(0);
      expect(repository.memoryStreamBoundary("spc_alpha").lastSequence).toBe(before);
    } finally {
      repository.close();
    }
  });

test("commits versions atomically, deduplicates quota bytes, downloads, and evicts safely", () => {
    const repository = open();
    try {
      createFoundation(repository);
      repository.createArtifactIdempotent(
        artifact(),
        artifactIdempotency("spaces.v1.ArtifactService.CreateArtifact", "create"),
      );
      const bytes = new TextEncoder().encode("abcdef");
      for (const suffix of ["one", "two"] as const) {
        const uid = `trf_${suffix}`;
        repository.beginArtifactUploadIdempotent({
          transfer: transfer(uid, TransferDirection.UPLOAD, bytes),
          artifactUid: "art_one",
          principalUid: "pri_00000000000070008000000000000001",
          mediaType: "text/plain",
          limits: { maxArtifactBytes: 6n, quotaBytes: 6n },
        }, artifactIdempotency("spaces.v1.ArtifactService.BeginArtifactUpload", `begin-${suffix}`));
        repository.sendTransferChunk(uid, "pri_00000000000070008000000000000001", 0n, bytes.slice(0, 2));
        repository.sendTransferChunk(uid, "pri_00000000000070008000000000000001", 1n, bytes.slice(2, 4));
        repository.sendTransferChunk(uid, "pri_00000000000070008000000000000001", 2n, bytes.slice(4));
        const committed = repository.commitArtifactUploadIdempotent(
          uid,
          "pri_00000000000070008000000000000001",
          "prt_owner",
          FIXED_DATE,
          { maxArtifactBytes: 6n, quotaBytes: 6n },
          artifactIdempotency("spaces.v1.TransferService.CommitTransfer", `commit-${suffix}`),
        );
        expect(committed.createdVersion?.version).toBe(suffix === "one" ? 1 : 2);
      }
      expect(repository.artifactStoreUsage("spc_alpha")).toBe(6n);
      expect(repository.getArtifact("art_one").versions.map((value) => value.version)).toEqual([1, 2]);

      const download = transfer("trf_download", TransferDirection.DOWNLOAD, bytes);
      repository.beginArtifactDownloadIdempotent({
        transfer: download,
        artifactUid: "art_one",
        version: 2,
        principalUid: "pri_00000000000070008000000000000001",
      }, artifactIdempotency("spaces.v1.ArtifactService.BeginArtifactDownload", "download"));
      expect(repository.transferStreamBoundary("trf_download", "pri_00000000000070008000000000000001").lastSequence).toBe(4n);
      const replay = repository.replayTransferPage("trf_download", "pri_00000000000070008000000000000001", 2n, 10);
      expect(replay.map((value) => value.seq)).toEqual([2n, 3n, 4n]);
      expect(replay.at(-1)?.event.case).toBe("end");
      expect(repository.replayTransferPage(
        "trf_download",
        "pri_00000000000070008000000000000001",
        2n,
        10,
        undefined,
        new Date(FIXED_DATE.getTime() + 1_000),
      )).toEqual(replay);

      expect(() => repository.evictArtifactContent("art_one", 2)).toThrow("latest version");
      expect(repository.evictArtifactContent("art_one", 1).version.contentEvicted).toBe(true);
      expect(repository.artifactStoreUsage("spc_alpha")).toBe(6n);
      repository.archiveArtifactIdempotent(
        "art_one",
        "prt_owner",
        FIXED_DATE,
        artifactIdempotency("spaces.v1.ArtifactService.ArchiveArtifact", "archive-artifact"),
      );
      repository.evictArtifactContent("art_one", 2);
      expect(repository.artifactStoreUsage("spc_alpha")).toBe(0n);
      expect(repository.replayTransferPage("trf_download", "pri_00000000000070008000000000000001", 1n, 10))
        .toEqual(repository.replayTransferPage(
          "trf_download",
          "pri_00000000000070008000000000000001",
          1n,
          10,
          undefined,
          new Date(FIXED_DATE.getTime() + 1_000),
        ));
    } finally {
      repository.close();
    }
  });

test("migrates prepared v6 downloads into immutable Transfer payloads", () => {
    const path = databasePath();
    const bytes = new TextEncoder().encode("v6");
    let repository = open(path);
    createFoundation(repository);
    repository.createArtifactIdempotent(
      artifact(),
      artifactIdempotency("spaces.v1.ArtifactService.CreateArtifact", "create"),
    );
    repository.beginArtifactUploadIdempotent({
      transfer: transfer("trf_v6_upload", TransferDirection.UPLOAD, bytes),
      artifactUid: "art_one",
      principalUid: "pri_00000000000070008000000000000001",
      mediaType: "text/plain",
      limits: { maxArtifactBytes: 100n, quotaBytes: 100n },
    }, artifactIdempotency("spaces.v1.ArtifactService.BeginArtifactUpload", "v6-upload"));
    repository.sendTransferChunk("trf_v6_upload", "pri_00000000000070008000000000000001", 0n, bytes);
    repository.commitArtifactUploadIdempotent(
      "trf_v6_upload",
      "pri_00000000000070008000000000000001",
      "prt_owner",
      FIXED_DATE,
      { maxArtifactBytes: 100n, quotaBytes: 100n },
      artifactIdempotency("spaces.v1.TransferService.CommitTransfer", "v6-commit"),
    );
    repository.beginArtifactDownloadIdempotent({
      transfer: transfer("trf_v6_download", TransferDirection.DOWNLOAD, bytes),
      artifactUid: "art_one",
      version: 1,
      principalUid: "pri_00000000000070008000000000000001",
    }, artifactIdempotency("spaces.v1.ArtifactService.BeginArtifactDownload", "v6-download"));
    const expected = repository.replayTransferPage("trf_v6_download", "pri_00000000000070008000000000000001", 1n, 10);
    repository.close();

    const database = new Database(path, { strict: true });
    database.exec(`
      DROP TRIGGER pending_ask_capacity_update;
      DROP TABLE pending_ask_capacity;
      DROP TRIGGER work_dispatch_state_transitions_update;
      DROP TRIGGER work_dispatch_state_transitions_delete;
      DROP TABLE work_dispatch_state_transitions;
      DROP TRIGGER work_dispatch_state_floors_update;
      DROP TRIGGER work_dispatch_state_floors_delete;
      DROP TABLE work_dispatch_state_floors;
      DROP TABLE work_dispatch_bindings;
      DROP TABLE work_attempts;
      DROP TABLE work_items;
      DROP TABLE board_events;
      DROP TABLE board_stream_heads;
      DROP TABLE budget_preconsume_generation_teardown_receipts;
      DROP TABLE budget_preconsume_generation_teardown_requests;
      DROP TABLE execution_lease_usage_reports;
      DROP TABLE execution_lease_usage_state;
      DROP TABLE usage_attribution_revisions;
      DROP TABLE recovery_successor_cancellations;
      DROP TABLE recovery_successor_cleanup_proofs;
      DROP TABLE native_worker_absence_receipts;
      DROP TABLE agent_turn_provider_terminal_receipts;
      DROP TABLE agent_turn_provider_bindings;
      DROP TABLE budget_consumed_lease_supersession_finalizations;
      DROP TABLE budget_consumed_lease_supersessions;
      DROP TABLE execution_lease_worker_generations;
      DROP TABLE execution_lease_interruption_finalizations;
      DROP TABLE execution_lease_interruptions;
      DROP TABLE execution_lease_completions;
      DROP TABLE agent_turn_progress;
      DROP TABLE agent_session_provider_bindings;
      DROP TABLE agent_turn_executions;
      DROP TABLE transfer_payloads;
      DROP INDEX transfers_space_v8;
      DROP INDEX transfers_bundle_stage;
      PRAGMA user_version = 6;
    `);
    database.close(false);

    repository = open(path);
    try {
      expect(repository.replayTransferPage("trf_v6_download", "pri_00000000000070008000000000000001", 1n, 10))
        .toEqual(expected);
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });

test("persists upload expiry across failed SendChunk and CommitTransfer calls", () => {
    const path = databasePath();
    const bytes = new TextEncoder().encode("abcd");
    let repository = open(path);
    createFoundation(repository);
    repository.createArtifactIdempotent(
      artifact(),
      artifactIdempotency("spaces.v1.ArtifactService.CreateArtifact", "create"),
    );
    for (const transferUid of [
      "trf_expired_send", "trf_expired_commit", "trf_expired_complete",
    ] as const) {
      repository.beginArtifactUploadIdempotent({
        transfer: transfer(transferUid, TransferDirection.UPLOAD, bytes),
        artifactUid: "art_one",
        principalUid: "pri_00000000000070008000000000000001",
        mediaType: "text/plain",
        limits: { maxArtifactBytes: 100n, quotaBytes: 100n },
      }, artifactIdempotency(
        "spaces.v1.ArtifactService.BeginArtifactUpload",
        `begin-${transferUid}`,
      ));
    }
    repository.sendTransferChunk("trf_expired_commit", "pri_00000000000070008000000000000001", 0n, bytes.slice(0, 2));
    repository.sendTransferChunk("trf_expired_commit", "pri_00000000000070008000000000000001", 1n, bytes.slice(2));
    repository.sendTransferChunk("trf_expired_complete", "pri_00000000000070008000000000000001", 0n, bytes.slice(0, 2));
    repository.sendTransferChunk("trf_expired_complete", "pri_00000000000070008000000000000001", 1n, bytes.slice(2));
    repository.commitArtifactUploadIdempotent(
      "trf_expired_complete",
      "pri_00000000000070008000000000000001",
      "prt_owner",
      FIXED_DATE,
      { maxArtifactBytes: 100n, quotaBytes: 100n },
      artifactIdempotency("spaces.v1.TransferService.CommitTransfer", "complete-before-expiry"),
    );
    const expiredAt = new Date(FIXED_DATE.getTime() + 901_000);
    expect(() => repository.sendTransferChunk(
      "trf_expired_send", "pri_00000000000070008000000000000001", 0n, bytes.slice(0, 2), expiredAt,
    )).toThrow("not open");
    expect(() => repository.commitArtifactUploadIdempotent(
      "trf_expired_commit",
      "pri_00000000000070008000000000000001",
      "prt_owner",
      expiredAt,
      { maxArtifactBytes: 100n, quotaBytes: 100n },
      artifactIdempotency("spaces.v1.TransferService.CommitTransfer", "expired-commit"),
    )).toThrow("failed Transfer");
    expect(() => repository.getTransfer(
      "trf_expired_complete", "pri_00000000000070008000000000000001", expiredAt,
    )).toThrow("expired");
    repository.close();

    repository = open(path);
    try {
      expect(repository.getTransfer("trf_expired_send", "pri_00000000000070008000000000000001", FIXED_DATE).state)
        .toBe(TransferState.FAILED);
      expect(repository.getTransfer("trf_expired_commit", "pri_00000000000070008000000000000001", FIXED_DATE).state)
        .toBe(TransferState.FAILED);
    } finally {
      repository.close();
    }
  });

test("blocks Artifact archive and eviction after the Space terminal event", () => {
    const repository = open();
    try {
      createFoundation(repository);
      repository.createArtifactIdempotent(
        artifact(),
        artifactIdempotency("spaces.v1.ArtifactService.CreateArtifact", "create"),
      );
      repository.updateSpace("spc_alpha", { archive: true }, "prt_owner", FIXED_DATE);
      const boundary = repository.memoryStreamBoundary("spc_alpha");
      expect(() => repository.archiveArtifactIdempotent(
        "art_one",
        "prt_owner",
        FIXED_DATE,
        artifactIdempotency("spaces.v1.ArtifactService.ArchiveArtifact", "late-archive"),
      )).toThrow("Space is not active");
      expect(() => repository.evictArtifactContent("art_one", 1, FIXED_DATE))
        .toThrow("Space is not active");
      expect(repository.memoryStreamBoundary("spc_alpha")).toEqual(boundary);
    } finally {
      repository.close();
    }
  });

test("rejects quota overflow before transfer creation", () => {
    const repository = open();
    try {
      createFoundation(repository);
      repository.createArtifactIdempotent(
        artifact(),
        artifactIdempotency("spaces.v1.ArtifactService.CreateArtifact", "create"),
      );
      const bytes = new TextEncoder().encode("too-large");
      expect(() => repository.beginArtifactUploadIdempotent({
        transfer: transfer("trf_quota", TransferDirection.UPLOAD, bytes),
        artifactUid: "art_one",
        principalUid: "pri_00000000000070008000000000000001",
        mediaType: "text/plain",
        limits: { maxArtifactBytes: 4n, quotaBytes: 4n },
      }, artifactIdempotency("spaces.v1.ArtifactService.BeginArtifactUpload", "quota")))
        .toThrow(DurableArtifactQuotaError);
      expect(() => repository.getTransfer("trf_quota", "pri_00000000000070008000000000000001")).toThrow("does not exist");
    } finally {
      repository.close();
    }
  });

test("persists manual Work ownership and exact Board order across restart", () => {
    const path = databasePath();
    let repository = open(path);
    const foundation = createTypedWorkFoundation(repository);
    const actor = {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    };
    const request = manualWorkRequest(foundation);
    const created = repository.createWorkItemFoundationIdempotent(
      request,
      transportTestUid("wrk", 711),
      actor,
      actor,
      FIXED_DATE,
    );
    expect(created.replayed).toBe(false);
    expect(created.response.workItem?.state).toBe(WorkItemState.ACTIVE);
    expect(created.response.workItem?.revisionCount).toBe(1n);
    expect(repository.boardStreamBoundary(foundation.spaceUid).lastSequence)
      .toBe(1n);

    const replayed = repository.createWorkItemFoundationIdempotent(
      request,
      transportTestUid("wrk", 712),
      actor,
      actor,
      new Date(FIXED_DATE.getTime() + 1_000),
    );
    expect(replayed.replayed).toBe(true);
    expect(replayed.response).toEqual(created.response);
    expect(repository.boardStreamBoundary(foundation.spaceUid).lastSequence)
      .toBe(1n);
    const conflictingRequest = clone(CreateWorkItemRequestSchema, request);
    conflictingRequest.workItem!.title = "Changed";
    expect(() =>
      repository.createWorkItemFoundationIdempotent(
        conflictingRequest,
        transportTestUid("wrk", 715),
        actor,
        actor,
        FIXED_DATE,
      )
    ).toThrow("idempotency key conflicts");
    expect(repository.boardStreamBoundary(foundation.spaceUid).lastSequence)
      .toBe(1n);

    const started = repository.beginInitialWorkAttemptFoundationIdempotent(
      create(StartWorkItemRequestSchema, {
        workItemUid: created.response.workItem!.workItemUid,
        idempotencyKey: transportTestUid("idem", 713),
        expectedRevisionCount: 1n,
      }),
      transportTestUid("run", 714),
      actor,
      new Date(FIXED_DATE.getTime() + 2_000),
    );
    expect(started.workItem.state).toBe(WorkItemState.RUNNING);
    expect(started.workItem.revisionCount).toBe(2n);
    expect(started.workItem.lastAttemptUid).toBe(
      started.response.workAttempt?.workAttemptUid,
    );
    expect(
      repository.replayBoardPage(foundation.spaceUid, 1n, 10)
        .map((envelope) =>
          envelope.event.case === "board"
            ? envelope.event.value.event.case
            : envelope.event.case
        ),
    ).toEqual([
      "workItemCreated",
      "workAttemptCreated",
      "workItemUpdated",
    ]);
    repository.close();

    repository = open(path);
    try {
      expect(
        repository.findWorkItem(created.response.workItem!.workItemUid),
      ).toEqual(started.workItem);
      expect(
        repository.findWorkAttempt(
          started.response.workAttempt!.workAttemptUid,
        ),
      ).toEqual(started.response.workAttempt);
      expect(repository.boardStreamBoundary(foundation.spaceUid).lastSequence)
        .toBe(3n);
    } finally {
      repository.close();
    }
  });
});
