import { describe, expect, test } from "bun:test";
import {
  createHash,
} from "node:crypto";
import {
  create,
} from "@bufbuild/protobuf";
import {
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  AnnotationChangedSchema,
  AnnotationKind,
  AnnotationSchema,
  SpaceLedgerEventSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateDispatchResponseSchema,
  ListAnnotationsRequestSchema,
  ListAnnotationsResponseSchema,
  ListDispatchesRequestSchema,
  ListDispatchesResponseSchema,
  ListTurnsRequest_ListOrder,
  ListTurnsRequestSchema,
  ListTurnsResponseSchema,
  OpenConversationSnapshotRequestSchema,
  OpenConversationSnapshotResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  AbortTransferRequestSchema,
  AbortTransferResponseSchema,
  ArchiveArtifactRequestSchema,
  ArchiveArtifactResponseSchema,
  BeginArtifactDownloadRequestSchema,
  BeginArtifactDownloadResponseSchema,
  BeginArtifactUploadRequestSchema,
  BeginArtifactUploadResponseSchema,
  CommitTransferRequestSchema,
  CommitTransferResponseSchema,
  CreateArtifactRequestSchema,
  CreateArtifactResponseSchema,
  GetArtifactRequestSchema,
  GetArtifactResponseSchema,
  GetStoreStatusRequestSchema,
  GetStoreStatusResponseSchema,
  GetTransferRequestSchema,
  GetTransferResponseSchema,
  ListArtifactsRequestSchema,
  ListArtifactsResponseSchema,
  SendChunkRequestSchema,
  SendChunkResponseSchema,
  GetMemoryEntryResponseSchema,
  WriteMemoryEntryResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";
import {
  ArtifactKind,
  ContentEvictedSchema,
  IntegrityViolationSchema,
  MemoryEntryArchived_ArchiveReason,
  QuotaExceededSchema,
  TransferState,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  StreamRefSchema,
  StreamSelectorSchema,
  SubscribeRequestSchema,
  SubscribeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import type {
  HostRouterConfiguration,
} from "./host-router.ts";
import {
  FIXED_DATE,
  admitHostedAgent,
  archiveMemoryRequest,
  authenticate,
  createDispatchRequest,
  createSpaceRequest,
  databasePath,
  fixture,
  getMemoryRequest,
  request,
  successPayload,
  timestamp,
  uid,
  updateSpaceRequest,
  writeMemoryRequest,
} from "./host-router-helpers.ts";

describe("DurableHostRouter", () => {
test("streams Memory events through TTL and the Space archive boundary", () => {
    let now = FIXED_DATE;
    const values = fixture(databasePath(), 1, () => now);
    const configuration = { ...values.configuration, clock: () => now };
    try {
      const connection = authenticate(configuration, values.pair.privateKey).connection;
      const events: Array<Parameters<Parameters<typeof connection.attachEventSink>[0]>[0]> = [];
      connection.attachEventSink((event) => {
        events.push(event);
        return true;
      });
      const space = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 520), "memory-stream", "Memory stream"),
      )), CreateSpaceResponseSchema)!.space!;
      const subscribe = connection.handleRequest(request(
        uid("req", 521),
        "spaces.v1.StreamControlService.Subscribe",
        SubscribeRequestSchema,
        create(SubscribeRequestSchema, {
          streams: [create(StreamSelectorSchema, {
            stream: create(StreamRefSchema, {
              kind: StreamKind.MEMORY_EVENTS,
              scopeUid: space.spaceUid,
            }),
            start: { case: "fromEarliest", value: true },
          })],
        }),
      ));
      const ack = anyUnpack(successPayload(subscribe), SubscribeResponseSchema)!.streams[0]!;
      expect(ack.lastSeq).toBe(0n);
      subscribe.afterResponse?.();
      expect(events).toEqual([]);

      const written = anyUnpack(successPayload(connection.handleRequest(writeMemoryRequest(
        uid("req", 522),
        space.spaceUid,
        "expires",
        "expiring-memory",
        { expiresAt: timestamp(2n) },
      ))), WriteMemoryEntryResponseSchema)!.entry!;
      expect(events).toEqual([]);
      connection.pumpSubscriptions();
      expect(events).toHaveLength(1);
      expect(events[0]?.event.case === "memory"
        ? events[0].event.value.event.case
        : undefined).toBe("entryCreated");

      now = new Date(FIXED_DATE.getTime() + 3_000);
      const replayed = anyUnpack(successPayload(connection.handleRequest(writeMemoryRequest(
        uid("req", 526),
        space.spaceUid,
        "expires",
        "expiring-memory",
        { expiresAt: timestamp(2n) },
      ))), WriteMemoryEntryResponseSchema)!.entry!;
      expect(replayed).toEqual(written);
      expect(values.repository.memoryStreamBoundary(space.spaceUid).lastSequence).toBe(1n);
      const expired = anyUnpack(successPayload(connection.handleRequest(getMemoryRequest(
        uid("req", 523),
        written.memoryEntryUid,
      ))), GetMemoryEntryResponseSchema)!.entry!;
      expect(expired.archivedAt).toBeDefined();
      connection.pumpSubscriptions();
      expect(events).toHaveLength(2);
      const expiry = events[1];
      expect(expiry?.participantUid).toBeUndefined();
      expect(
        expiry?.event.case === "memory" &&
          expiry.event.value.event.case === "entryArchived"
          ? expiry.event.value.event.value.reason
          : undefined,
      ).toBe(MemoryEntryArchived_ArchiveReason.EXPIRED);

      const archived = connection.handleRequest(updateSpaceRequest(
        uid("req", 524),
        space.spaceUid,
        { status: SpaceStatus.ARCHIVED },
      ));
      expect(archived.response.result.case).toBe("payload");
      connection.pumpSubscriptions();
      expect(events).toHaveLength(3);
      expect(events[2]?.event.case).toBe("end");
      expect(events[2]?.event.case === "end" ? events[2].event.value.reason : undefined)
        .toBe("space_archived");
      expect(events.map((event) => event.seq)).toEqual([1n, 2n, 3n]);
      expect(connection.subscriptionNextSequence(create(StreamRefSchema, {
        kind: StreamKind.MEMORY_EVENTS,
        scopeUid: space.spaceUid,
      }))).toBeUndefined();

      const noOp = connection.handleRequest(archiveMemoryRequest(
        uid("req", 525),
        written.memoryEntryUid,
        "archive-expired-after-space-archive",
      ));
      expect(noOp.response.result.case).toBe("payload");
      expect(values.repository.memoryStreamBoundary(space.spaceUid).lastSequence).toBe(3n);
    } finally {
      values.repository.close();
    }
  });

test("routes durable Artifacts and resumable principal-bound Transfers", () => {
    const values = fixture();
    const configuration: HostRouterConfiguration = {
      ...values.configuration,
      artifactPolicy: {
        maxArtifactBytes: 8n,
        quotaBytes: 8n,
        chunkSizeBytes: 2n,
        transferLifetimeMilliseconds: 900_000,
      },
    };
    try {
      const connection = authenticate(configuration, values.pair.privateKey).connection;
      const space = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 540), "artifact-space", "Artifacts"),
      )), CreateSpaceResponseSchema)!.space!;
      const createArtifact = (number: number, name: string, key: string) => anyUnpack(
        successPayload(connection.handleRequest(request(
          uid("req", number),
          "spaces.v1.ArtifactService.CreateArtifact",
          CreateArtifactRequestSchema,
          create(CreateArtifactRequestSchema, {
            spaceUid: space.spaceUid,
            kind: ArtifactKind.FILE,
            name,
            idempotencyKey: key,
          }),
        ))),
        CreateArtifactResponseSchema,
      )!.artifact!;
      const artifact = createArtifact(541, "alpha.txt", "artifact-alpha");
      expect(artifact.latestVersion).toBe(0);
      const secondArtifact = createArtifact(542, "beta.txt", "artifact-beta");
      const firstPage = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 543),
        "spaces.v1.ArtifactService.ListArtifacts",
        ListArtifactsRequestSchema,
        create(ListArtifactsRequestSchema, { spaceUid: space.spaceUid, limit: 1 }),
      ))), ListArtifactsResponseSchema)!;
      expect(firstPage.artifacts).toHaveLength(1);
      expect(firstPage.nextCursor).toBeDefined();
      createArtifact(544, "later.txt", "artifact-later");
      const secondPage = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 545),
        "spaces.v1.ArtifactService.ListArtifacts",
        ListArtifactsRequestSchema,
        create(ListArtifactsRequestSchema, {
          spaceUid: space.spaceUid,
          limit: 1,
          cursor: firstPage.nextCursor,
        }),
      ))), ListArtifactsResponseSchema)!;
      expect(secondPage.asOfSeq).toBe(firstPage.asOfSeq);
      expect(secondPage.artifacts.map((value) => value.artifactUid)).toEqual([
        firstPage.artifacts[0]?.artifactUid === artifact.artifactUid
          ? secondArtifact.artifactUid
          : artifact.artifactUid,
      ]);

      const bytes = new TextEncoder().encode("abcd");
      const digest = new Uint8Array(createHash("sha256").update(bytes).digest());
      const upload = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 546),
        "spaces.v1.ArtifactService.BeginArtifactUpload",
        BeginArtifactUploadRequestSchema,
        create(BeginArtifactUploadRequestSchema, {
          artifactUid: artifact.artifactUid,
          mediaType: "text/plain",
          sizeBytes: 4n,
          contentSha256: digest,
          idempotencyKey: "upload-alpha",
        }),
      ))), BeginArtifactUploadResponseSchema)!.transfer!;
      expect(upload.chunkCount).toBe(2n);
      for (const [index, data] of [[0n, bytes.slice(0, 2)], [1n, bytes.slice(2)]] as const) {
        const sent = anyUnpack(successPayload(connection.handleRequest(request(
          uid("req", 547 + Number(index)),
          "spaces.v1.TransferService.SendChunk",
          SendChunkRequestSchema,
          create(SendChunkRequestSchema, { transferUid: upload.transferUid, chunkIndex: index, data }),
        ))), SendChunkResponseSchema)!.transfer!;
        expect(sent.committedChunkCount).toBe(index + 1n);
      }
      const committed = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 549),
        "spaces.v1.TransferService.CommitTransfer",
        CommitTransferRequestSchema,
        create(CommitTransferRequestSchema, {
          transferUid: upload.transferUid,
          idempotencyKey: "commit-alpha",
        }),
      ))), CommitTransferResponseSchema)!;
      expect(committed.createdVersion?.version).toBe(1);
      expect(committed.createdVersion?.contentSha256).toEqual(digest);
      const fetched = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 550),
        "spaces.v1.ArtifactService.GetArtifact",
        GetArtifactRequestSchema,
        create(GetArtifactRequestSchema, { artifactUid: artifact.artifactUid }),
      ))), GetArtifactResponseSchema)!;
      expect(fetched.artifact?.latestVersion).toBe(1);
      expect(fetched.versions).toEqual([committed.createdVersion!]);
      const status = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 554),
        "spaces.v1.ArtifactService.GetStoreStatus",
        GetStoreStatusRequestSchema,
        create(GetStoreStatusRequestSchema, { spaceUid: space.spaceUid }),
      ))), GetStoreStatusResponseSchema)!.status!;
      expect(status.usedBytes).toBe(4n);
      expect(status.quotaBytes).toBe(8n);

      const download = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 551),
        "spaces.v1.ArtifactService.BeginArtifactDownload",
        BeginArtifactDownloadRequestSchema,
        create(BeginArtifactDownloadRequestSchema, {
          artifactUid: artifact.artifactUid,
          idempotencyKey: "download-alpha",
        }),
      ))), BeginArtifactDownloadResponseSchema)!.transfer!;
      expect(download.state).toBe(TransferState.COMPLETE);
      const events: EventEnvelope[] = [];
      connection.attachEventSink((event) => { events.push(event); return true; });
      const subscribed = connection.handleRequest(request(
        uid("req", 552),
        "spaces.v1.StreamControlService.Subscribe",
        SubscribeRequestSchema,
        create(SubscribeRequestSchema, { streams: [create(StreamSelectorSchema, {
          stream: create(StreamRefSchema, { kind: StreamKind.TRANSFER, scopeUid: download.transferUid }),
          start: { case: "fromEarliest", value: true },
        })] }),
      ));
      subscribed.afterResponse?.();
      expect(events.map((event) => event.seq)).toEqual([1n, 2n, 3n]);
      expect(events.slice(0, 2).flatMap((event) =>
        event.event.case === "transfer" ? [...event.event.value.data] : [])).toEqual([...bytes]);
      expect(events[2]?.event.case).toBe("end");

      const transfer = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 553),
        "spaces.v1.TransferService.GetTransfer",
        GetTransferRequestSchema,
        create(GetTransferRequestSchema, { transferUid: download.transferUid }),
      ))), GetTransferResponseSchema)!.transfer!;
      expect(transfer.contentSha256).toEqual(digest);

      const abandonedBytes = new TextEncoder().encode("x");
      const abandoned = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 555),
        "spaces.v1.ArtifactService.BeginArtifactUpload",
        BeginArtifactUploadRequestSchema,
        create(BeginArtifactUploadRequestSchema, {
          artifactUid: artifact.artifactUid,
          mediaType: "text/plain",
          sizeBytes: 1n,
          contentSha256: new Uint8Array(createHash("sha256").update(abandonedBytes).digest()),
          idempotencyKey: "abandoned-upload",
        }),
      ))), BeginArtifactUploadResponseSchema)!.transfer!;
      const aborted = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 556),
        "spaces.v1.TransferService.AbortTransfer",
        AbortTransferRequestSchema,
        create(AbortTransferRequestSchema, {
          transferUid: abandoned.transferUid,
          idempotencyKey: "abort-abandoned",
        }),
      ))), AbortTransferResponseSchema)!.transfer!;
      expect(aborted.state).toBe(TransferState.FAILED);

      const archived = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 557),
        "spaces.v1.ArtifactService.ArchiveArtifact",
        ArchiveArtifactRequestSchema,
        create(ArchiveArtifactRequestSchema, {
          artifactUid: artifact.artifactUid,
          idempotencyKey: "archive-alpha",
        }),
      ))), ArchiveArtifactResponseSchema)!.artifact!;
      expect(archived.archivedAt).toBeDefined();
      values.repository.evictArtifactContent(artifact.artifactUid, 1, FIXED_DATE);
      const evictedDownload = connection.handleRequest(request(
        uid("req", 558),
        "spaces.v1.ArtifactService.BeginArtifactDownload",
        BeginArtifactDownloadRequestSchema,
        create(BeginArtifactDownloadRequestSchema, {
          artifactUid: artifact.artifactUid,
          version: 1,
          idempotencyKey: "evicted-download",
        }),
      ));
      if (evictedDownload.response.result.case !== "error") {
        throw new Error("evicted ArtifactVersion unexpectedly downloaded");
      }
      expect(evictedDownload.response.result.value.code).toBe(ErrorCode.FAILED_PRECONDITION);
      expect(anyUnpack(
        evictedDownload.response.result.value.details[0]!, ContentEvictedSchema,
      )).toMatchObject({ artifactUid: artifact.artifactUid, version: 1 });
    } finally {
      values.repository.close();
    }
  });

test("returns typed quota and integrity failures without publishing an Artifact version", () => {
    const values = fixture();
    const configuration: HostRouterConfiguration = {
      ...values.configuration,
      artifactPolicy: {
        maxArtifactBytes: 16n,
        quotaBytes: 8n,
        chunkSizeBytes: 4n,
        transferLifetimeMilliseconds: 900_000,
      },
    };
    try {
      const connection = authenticate(configuration, values.pair.privateKey).connection;
      const space = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 560), "artifact-failures", "Artifact failures"),
      )), CreateSpaceResponseSchema)!.space!;
      const artifact = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 561),
        "spaces.v1.ArtifactService.CreateArtifact",
        CreateArtifactRequestSchema,
        create(CreateArtifactRequestSchema, {
          spaceUid: space.spaceUid,
          kind: ArtifactKind.FILE,
          name: "failure.txt",
          idempotencyKey: "artifact-failure",
        }),
      ))), CreateArtifactResponseSchema)!.artifact!;

      const maximumFailure = connection.handleRequest(request(
        uid("req", 568),
        "spaces.v1.ArtifactService.BeginArtifactUpload",
        BeginArtifactUploadRequestSchema,
        create(BeginArtifactUploadRequestSchema, {
          artifactUid: artifact.artifactUid,
          mediaType: "text/plain",
          sizeBytes: 17n,
          contentSha256: new Uint8Array(32),
          idempotencyKey: "over-maximum",
        }),
      ));
      if (maximumFailure.response.result.case !== "error") {
        throw new Error("over-maximum upload unexpectedly succeeded");
      }
      expect(maximumFailure.response.result.value.code).toBe(ErrorCode.RESOURCE_EXHAUSTED);
      expect(anyUnpack(
        maximumFailure.response.result.value.details[0]!, QuotaExceededSchema,
      )).toMatchObject({ quotaBytes: 16n, usedBytes: 0n, requestedBytes: 17n });

      const quotaFailure = connection.handleRequest(request(
        uid("req", 562),
        "spaces.v1.ArtifactService.BeginArtifactUpload",
        BeginArtifactUploadRequestSchema,
        create(BeginArtifactUploadRequestSchema, {
          artifactUid: artifact.artifactUid,
          mediaType: "text/plain",
          sizeBytes: 9n,
          contentSha256: new Uint8Array(32),
          idempotencyKey: "over-quota",
        }),
      ));
      if (quotaFailure.response.result.case !== "error") {
        throw new Error("over-quota upload unexpectedly succeeded");
      }
      expect(quotaFailure.response.result.value.code).toBe(ErrorCode.RESOURCE_EXHAUSTED);
      expect(anyUnpack(
        quotaFailure.response.result.value.details[0]!, QuotaExceededSchema,
      )).toMatchObject({ quotaBytes: 8n, usedBytes: 0n, requestedBytes: 9n });

      const bytes = new TextEncoder().encode("oops");
      const wrongDigest = new Uint8Array(32).fill(0xa5);
      const upload = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 563),
        "spaces.v1.ArtifactService.BeginArtifactUpload",
        BeginArtifactUploadRequestSchema,
        create(BeginArtifactUploadRequestSchema, {
          artifactUid: artifact.artifactUid,
          mediaType: "text/plain",
          sizeBytes: 4n,
          contentSha256: wrongDigest,
          idempotencyKey: "wrong-digest",
        }),
      ))), BeginArtifactUploadResponseSchema)!.transfer!;
      successPayload(connection.handleRequest(request(
        uid("req", 564),
        "spaces.v1.TransferService.SendChunk",
        SendChunkRequestSchema,
        create(SendChunkRequestSchema, {
          transferUid: upload.transferUid,
          chunkIndex: 0n,
          data: bytes,
        }),
      )));
      const commitFailure = connection.handleRequest(request(
        uid("req", 565),
        "spaces.v1.TransferService.CommitTransfer",
        CommitTransferRequestSchema,
        create(CommitTransferRequestSchema, {
          transferUid: upload.transferUid,
          idempotencyKey: "wrong-digest-commit",
        }),
      ));
      if (commitFailure.response.result.case !== "error") {
        throw new Error("integrity-invalid commit unexpectedly succeeded");
      }
      expect(commitFailure.response.result.value.code).toBe(ErrorCode.INVALID_ARGUMENT);
      const detail = anyUnpack(
        commitFailure.response.result.value.details[0]!, IntegrityViolationSchema,
      )!;
      expect(detail.expectedSha256).toEqual(wrongDigest);
      expect(detail.actualSha256).toEqual(
        new Uint8Array(createHash("sha256").update(bytes).digest()),
      );
      expect(detail.expectedSizeBytes).toBe(4n);
      expect(detail.actualSizeBytes).toBe(4n);

      const failedTransfer = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 566),
        "spaces.v1.TransferService.GetTransfer",
        GetTransferRequestSchema,
        create(GetTransferRequestSchema, { transferUid: upload.transferUid }),
      ))), GetTransferResponseSchema)!.transfer!;
      expect(failedTransfer.state).toBe(TransferState.FAILED);
      const fetched = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 567),
        "spaces.v1.ArtifactService.GetArtifact",
        GetArtifactRequestSchema,
        create(GetArtifactRequestSchema, { artifactUid: artifact.artifactUid }),
      ))), GetArtifactResponseSchema)!;
      expect(fetched.artifact?.latestVersion).toBe(0);
      expect(fetched.versions).toEqual([]);
      expect(values.repository.memoryStreamBoundary(space.spaceUid).lastSequence).toBe(1n);
    } finally {
      values.repository.close();
    }
  });

test("pins Turn, Dispatch, and Annotation pages to one replay-derived H2 boundary", () => {
    const values = fixture();
    try {
      const connection = authenticate(values.configuration, values.pair.privateKey).connection;
      const space = anyUnpack(
        successPayload(connection.handleRequest(createSpaceRequest(uid("req", 150)))),
        CreateSpaceResponseSchema,
      )!.space!;
      const agent = admitHostedAgent(values.repository, space.spaceUid, 151);
      const first = anyUnpack(successPayload(connection.handleRequest(
        createDispatchRequest(
          uid("req", 151),
          space.spaceUid,
          space.defaultThreadUid,
          [agent.participantUid],
          "first",
        ),
      )), CreateDispatchResponseSchema)!.dispatch!;
      const annotation = create(AnnotationSchema, {
        turnUid: first.inputTurnUid,
        kind: AnnotationKind.PIN,
        participantUid: values.participant.participantUid,
        createdAt: timestamp(4n),
      });
      values.repository.append(space.spaceUid, {
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "annotationChanged",
            value: create(AnnotationChangedSchema, { annotation, active: true }),
          },
        }),
        participantUid: values.participant.participantUid,
      });
      const opened = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 152),
        "spaces.v1.ConversationService.OpenConversationSnapshot",
        OpenConversationSnapshotRequestSchema,
        create(OpenConversationSnapshotRequestSchema, { spaceUid: space.spaceUid }),
      ))), OpenConversationSnapshotResponseSchema)!;
      connection.handleRequest(createDispatchRequest(
        uid("req", 153),
        space.spaceUid,
        space.defaultThreadUid,
        [],
        "later",
      ));
      values.repository.append(space.spaceUid, {
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "annotationChanged",
            value: create(AnnotationChangedSchema, { annotation, active: false }),
          },
        }),
        participantUid: values.participant.participantUid,
      });

      const firstTurnPage = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 154),
        "spaces.v1.ConversationService.ListTurns",
        ListTurnsRequestSchema,
        create(ListTurnsRequestSchema, {
          spaceUid: space.spaceUid,
          limit: 1,
          order: ListTurnsRequest_ListOrder.ASC,
          snapshotCursor: opened.snapshotCursor,
        }),
      ))), ListTurnsResponseSchema)!;
      expect(firstTurnPage.asOfSeq).toBe(opened.asOfSeq);
      expect(firstTurnPage.turns[0]?.turn?.turnUid).toBe(first.inputTurnUid);
      expect(firstTurnPage.turns[0]?.annotations).toEqual([annotation]);
      const secondTurnPage = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 155),
        "spaces.v1.ConversationService.ListTurns",
        ListTurnsRequestSchema,
        create(ListTurnsRequestSchema, {
          spaceUid: space.spaceUid,
          limit: 1,
          order: ListTurnsRequest_ListOrder.ASC,
          snapshotCursor: opened.snapshotCursor,
          cursor: firstTurnPage.nextCursor,
        }),
      ))), ListTurnsResponseSchema)!;
      expect(secondTurnPage.asOfSeq).toBe(opened.asOfSeq);
      expect(secondTurnPage.turns[0]?.turn?.turnUid).toBe(first.targets[0]?.turnUid);
      expect(secondTurnPage.nextCursor).toBeUndefined();

      const dispatches = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 156),
        "spaces.v1.ConversationService.ListDispatches",
        ListDispatchesRequestSchema,
        create(ListDispatchesRequestSchema, {
          spaceUid: space.spaceUid,
          snapshotCursor: opened.snapshotCursor,
        }),
      ))), ListDispatchesResponseSchema)!;
      expect(dispatches.asOfSeq).toBe(opened.asOfSeq);
      expect(dispatches.dispatches.map((dispatch) => dispatch.dispatchUid)).toEqual([
        first.dispatchUid,
      ]);
      const annotations = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 157),
        "spaces.v1.ConversationService.ListAnnotations",
        ListAnnotationsRequestSchema,
        create(ListAnnotationsRequestSchema, {
          spaceUid: space.spaceUid,
          snapshotCursor: opened.snapshotCursor,
        }),
      ))), ListAnnotationsResponseSchema)!;
      expect(annotations.asOfSeq).toBe(opened.asOfSeq);
      expect(annotations.annotations).toEqual([annotation]);
    } finally {
      values.repository.close();
    }
  });
});
