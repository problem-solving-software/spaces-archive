import {
  create,
} from "@bufbuild/protobuf";
import {
  anyPack,
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  mkdtempSync,
  rmSync,
} from "node:fs";
import {
  createHash,
} from "node:crypto";
import {
  tmpdir,
} from "node:os";
import {
  join,
} from "node:path";
import {
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
  ListAsksRequestSchema,
  ListAsksResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  AnnotationKind,
  AskState,
  ContentPartSchema,
  TextPartSchema,
  ThreadStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateDispatchRequestSchema,
  CreateDispatchResponseSchema,
  ListThreadsRequestSchema,
  ListThreadsResponseSchema,
  ListTurnsRequest_ListOrder,
  ListTurnsRequestSchema,
  ListTurnsResponseSchema,
  OpenConversationSnapshotRequestSchema,
  OpenConversationSnapshotResponseSchema,
  SetAnnotationRequestSchema,
  SetAnnotationResponseSchema,
  SetReadCursorRequestSchema,
  SetReadCursorResponseSchema,
  UpdateThreadRequestSchema,
  UpdateThreadResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  CreateSpaceRequestSchema,
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  StreamRefSchema,
  StreamSelectorSchema,
  SubscribeRequestSchema,
  SubscribeResponseSchema,
  UnsubscribeRequestSchema,
  UnsubscribeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  BeginArtifactDownloadRequestSchema,
  BeginArtifactDownloadResponseSchema,
  BeginArtifactUploadRequestSchema,
  BeginArtifactUploadResponseSchema,
  CommitTransferRequestSchema,
  CommitTransferResponseSchema,
  CreateArtifactRequestSchema,
  CreateArtifactResponseSchema,
  QueryMemoryRequestSchema,
  QueryMemoryResponseSchema,
  SendChunkRequestSchema,
  SendChunkResponseSchema,
  WriteMemoryEntryRequestSchema,
  WriteMemoryEntryResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";
import {
  ArtifactKind,
  MemoryEntryKind,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import {
  ListParticipantsRequestSchema,
  ListParticipantsResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  ParticipantKind,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";

import {
  close,
  connect,
  request,
} from "./gate3a-client.ts";
import {
  GATE3A_ECHO_PROFILE,
  GATE3A_SECOND_ECHO_PROFILE,
} from "./gate3a-hosted-echo.ts";

import {
  canonicalAskRecord,
  canonicalTurnRecord,
} from "./x-gate3a-acceptance-group1.ts";

export interface RunningHost {
  readonly process: Bun.Subprocess;
  readonly url: string;
}

export async function startHost(databasePath: string): Promise<RunningHost> {
  const child = Bun.spawn([
    process.execPath,
    join(import.meta.dir, "gate3a-listener.ts"),
    "--database",
    databasePath,
    "--port",
    "0",
    // The canonical scenario is served by the two development hosted agents.
    "--enable-hosted-echo",
  ], { stdout: "pipe", stderr: "inherit" });
  const reader = child.stdout.getReader();
  let output = "";
  while (!output.includes("\n")) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error("Host exited before readiness");
    output += new TextDecoder().decode(chunk.value);
  }
  const match = /^READY (\d+)$/m.exec(output);
  if (match === null) throw new Error("Host emitted malformed readiness");
  return { process: child, url: `ws://127.0.0.1:${match[1]}/` };
}

export async function stopHost(host: RunningHost): Promise<void> {
  host.process.kill("SIGTERM");
  const code = await host.process.exited;
  if (code !== 0) throw new Error(`Host exited with ${code}`);
}

export async function main(): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-gate3a-"));
  const databasePath = join(directory, "host.sqlite3");
  let host: RunningHost | undefined;
  try {
    host = await startHost(databasePath);
    const first = await connect(host.url);
    const created = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.SpaceService.CreateSpace",
      anyPack(CreateSpaceRequestSchema, create(CreateSpaceRequestSchema, {
        name: "Gate 3A Acceptance",
        idempotencyKey: "gate3a-space",
      })),
    ), CreateSpaceResponseSchema);
    if (created?.space === undefined) throw new Error("CreateSpace omitted Space");
    const space = created.space;

    const subscribed = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.StreamControlService.Subscribe",
      anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
        streams: [create(StreamSelectorSchema, {
          stream: create(StreamRefSchema, {
            scopeUid: space.spaceUid,
            kind: StreamKind.SPACE_LEDGER,
          }),
          start: { case: "fromNow", value: true },
        })],
      })),
    ), SubscribeResponseSchema);
    if (subscribed?.streams[0]?.accepted !== true) throw new Error("subscription rejected");

    const text = "durable Gate 3A message";
    const dispatched = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.ConversationService.CreateDispatch",
      anyPack(CreateDispatchRequestSchema, create(CreateDispatchRequestSchema, {
        spaceUid: space.spaceUid,
        threadUid: space.defaultThreadUid,
        parts: [create(ContentPartSchema, {
          part: { case: "text", value: create(TextPartSchema, { text }) },
        })],
        idempotencyKey: "gate3a-dispatch",
      })),
    ), CreateDispatchResponseSchema);
    if (dispatched?.dispatch === undefined) throw new Error("CreateDispatch omitted Dispatch");
    const live = await first.inbox.next("live DispatchCreated");
    if (
      live.kind.case !== "streamEvent" ||
      live.kind.value.event.case !== "ledger" ||
      live.kind.value.event.value.event.case !== "dispatchCreated"
    ) throw new Error("live DispatchCreated was not delivered");
    const liveDispatchUID = live.kind.value.event.value.event.value.dispatch?.dispatchUid;
    if (liveDispatchUID !== dispatched.dispatch.dispatchUid) {
      throw new Error("live Dispatch did not match response");
    }
    const raised = await first.inbox.next("development ask.raised");
    if (
      raised.kind.case !== "streamEvent" ||
      raised.kind.value.event.case !== "ledger" ||
      raised.kind.value.event.value.event.case !== "askRaised"
    ) throw new Error("development synthetic Ask was not raised on the Space ledger");
    const raisedAsk = raised.kind.value.event.value.event.value.ask;
    if (
      raisedAsk === undefined ||
      raisedAsk.state !== AskState.PENDING ||
      raisedAsk.options.map((option) => option.optionKey).join(",") !==
        "cold_snapshot,retry_resume"
    ) throw new Error("synthetic Ask omitted its renderable kind/prompt/options contract");
    const pending = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.AskService.ListAsks",
      anyPack(ListAsksRequestSchema, create(ListAsksRequestSchema, {
        spaceUids: [space.spaceUid],
        limit: 100,
      })),
    ), ListAsksResponseSchema);
    if (pending?.asks[0]?.askUid !== raisedAsk.askUid) {
      throw new Error("ListAsks did not expose the synthetic Ask for app rendering");
    }
    const answered = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.AskService.AnswerAsk",
      anyPack(AnswerAskRequestSchema, create(AnswerAskRequestSchema, {
        askUid: raisedAsk.askUid,
        selectedOptionKey: "cold_snapshot",
        text: "Recover without duplicates",
        idempotencyKey: "gate3a-answer",
      })),
    ), AnswerAskResponseSchema);
    if (
      answered?.ask?.state !== AskState.ANSWERED ||
      answered.ask.resolution?.outcome.case !== "answer" ||
      answered.ask.resolution.outcome.value.selectedOptionKey !== "cold_snapshot"
    ) throw new Error("AnswerAsk did not return final attributed Ask truth");
    const resolved = await first.inbox.next("live ask.resolved");
    if (
      resolved.kind.case !== "streamEvent" ||
      resolved.kind.value.event.case !== "ledger" ||
      resolved.kind.value.event.value.event.case !== "askResolved" ||
      resolved.kind.value.event.value.event.value.askUid !== raisedAsk.askUid
    ) throw new Error("live Ask resolution was not delivered");
    const resolvedSequence = resolved.kind.value.seq;
    const inputTurnUID = live.kind.value.event.value.event.value.inputTurn?.turnUid;
    if (inputTurnUID === undefined) throw new Error("DispatchCreated omitted input Turn");
    const annotated = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.ConversationService.SetAnnotation",
      anyPack(SetAnnotationRequestSchema, create(SetAnnotationRequestSchema, {
        turnUid: inputTurnUID,
        kind: AnnotationKind.PIN,
        active: true,
      })),
    ), SetAnnotationResponseSchema);
    if (
      annotated?.annotations.length !== 1 ||
      annotated.annotations[0]?.turnUid !== inputTurnUID ||
      annotated.annotations[0]?.kind !== AnnotationKind.PIN
    ) throw new Error("SetAnnotation did not return renderable attributed pin truth");
    const annotationEvent = await first.inbox.next("live annotation.changed");
    if (
      annotationEvent.kind.case !== "streamEvent" ||
      annotationEvent.kind.value.event.case !== "ledger" ||
      annotationEvent.kind.value.event.value.event.case !== "annotationChanged" ||
      annotationEvent.kind.value.event.value.event.value.annotation?.turnUid !== inputTurnUID
    ) throw new Error("live AnnotationChanged was not delivered");
    const renderable = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.ConversationService.ListTurns",
      anyPack(ListTurnsRequestSchema, create(ListTurnsRequestSchema, {
        spaceUid: space.spaceUid,
        threadUid: space.defaultThreadUid,
        order: ListTurnsRequest_ListOrder.ASC,
        limit: 100,
      })),
    ), ListTurnsResponseSchema);
    if (renderable?.turns[0]?.annotations[0]?.kind !== AnnotationKind.PIN) {
      throw new Error("ListTurns TurnView did not expose the pin for app rendering");
    }
    const updated = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.ConversationService.UpdateThread",
      anyPack(UpdateThreadRequestSchema, create(UpdateThreadRequestSchema, {
        threadUid: space.defaultThreadUid,
        status: ThreadStatus.RESOLVED,
      })),
    ), UpdateThreadResponseSchema);
    if (updated?.thread?.status !== ThreadStatus.RESOLVED) {
      throw new Error("UpdateThread did not return resolved Thread truth");
    }
    const threadEvent = await first.inbox.next("live thread.updated");
    if (
      threadEvent.kind.case !== "streamEvent" ||
      threadEvent.kind.value.event.case !== "ledger" ||
      threadEvent.kind.value.event.value.event.case !== "threadUpdated" ||
      threadEvent.kind.value.event.value.event.value.thread?.status !== ThreadStatus.RESOLVED
    ) throw new Error("live ThreadUpdated resolution was not delivered");

    const memorySubscription = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.StreamControlService.Subscribe",
      anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
        streams: [create(StreamSelectorSchema, {
          stream: create(StreamRefSchema, {
            scopeUid: space.spaceUid,
            kind: StreamKind.MEMORY_EVENTS,
          }),
          start: { case: "fromNow", value: true },
        })],
      })),
    ), SubscribeResponseSchema);
    if (memorySubscription?.streams[0]?.accepted !== true) {
      throw new Error("Memory subscription was rejected");
    }
    const memoryText = "Agent A leaves durable shared context";
    const writtenMemory = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.MemoryService.WriteMemoryEntry",
      anyPack(WriteMemoryEntryRequestSchema, create(WriteMemoryEntryRequestSchema, {
        spaceUid: space.spaceUid,
        kind: MemoryEntryKind.NOTE,
        parts: [create(ContentPartSchema, {
          part: { case: "text", value: create(TextPartSchema, { text: memoryText }) },
        })],
        tags: ["gate3a", "render"],
        key: "gate3a-note",
        idempotencyKey: "gate3a-memory-write",
      })),
    ), WriteMemoryEntryResponseSchema)?.entry;
    if (writtenMemory === undefined) throw new Error("WriteMemoryEntry omitted MemoryEntry");
    const memoryEvent = await first.inbox.next("live memory entry.created");
    if (
      memoryEvent.kind.case !== "streamEvent" ||
      memoryEvent.kind.value.event.case !== "memory" ||
      memoryEvent.kind.value.event.value.event.case !== "entryCreated" ||
      memoryEvent.kind.value.event.value.event.value.memoryEntryUid !==
        writtenMemory.memoryEntryUid
    ) throw new Error("memory write was not delivered for live app projection");
    const queriedMemory = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.MemoryService.QueryMemory",
      anyPack(QueryMemoryRequestSchema, create(QueryMemoryRequestSchema, {
        spaceUid: space.spaceUid,
        keys: ["gate3a-note"],
        limit: 100,
      })),
    ), QueryMemoryResponseSchema);
    const renderedMemoryPart = queriedMemory?.entries[0]?.parts[0]?.part;
    if (
      renderedMemoryPart?.case !== "text" ||
      renderedMemoryPart.value.text !== memoryText ||
      queriedMemory?.entries[0]?.createdByParticipantUid.length === 0
    ) throw new Error("QueryMemory omitted renderable content or attribution");

    // ---- Canonical two-agent scenario -------------------------------------
    // Exactly the owner human plus the two named development hosted agents.
    // One Dispatch targets both; each must complete with its own distinct
    // participant / principal / AgentSession / ExecutionLease attribution.
    // A dedicated Space so the roster is exactly the owner plus the two hosted
    // agents, uncontaminated by the earlier synthetic-Ask proof above.
    const canonicalCreated = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.SpaceService.CreateSpace",
      anyPack(CreateSpaceRequestSchema, create(CreateSpaceRequestSchema, {
        name: "Gate 3A Canonical Two Agent",
        idempotencyKey: "gate3a-canonical-space",
      })),
    ), CreateSpaceResponseSchema);
    const canonicalSpace = canonicalCreated?.space;
    if (canonicalSpace === undefined) {
      throw new Error("canonical CreateSpace omitted Space");
    }
    const canonicalSubscription = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.StreamControlService.Subscribe",
      anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
        streams: [create(StreamSelectorSchema, {
          stream: create(StreamRefSchema, {
            scopeUid: canonicalSpace.spaceUid,
            kind: StreamKind.SPACE_LEDGER,
          }),
          start: { case: "fromNow", value: true },
        })],
      })),
    ), SubscribeResponseSchema);
    if (canonicalSubscription?.streams[0]?.accepted !== true) {
      throw new Error("canonical Space subscription was rejected");
    }
    // The artifact round trip below lives in this Space, so its storage
    // projection must be live on this socket as well.
    const canonicalMemorySubscription = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.StreamControlService.Subscribe",
      anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
        streams: [create(StreamSelectorSchema, {
          stream: create(StreamRefSchema, {
            scopeUid: canonicalSpace.spaceUid,
            kind: StreamKind.MEMORY_EVENTS,
          }),
          start: { case: "fromNow", value: true },
        })],
      })),
    ), SubscribeResponseSchema);
    if (canonicalMemorySubscription?.streams[0]?.accepted !== true) {
      throw new Error("canonical Space memory subscription was rejected");
    }
    const rosterResponse = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.SpaceService.ListParticipants",
      anyPack(ListParticipantsRequestSchema, create(ListParticipantsRequestSchema, {
        spaceUid: canonicalSpace.spaceUid,
        limit: 100,
      })),
    ), ListParticipantsResponseSchema);
    const roster = rosterResponse?.participants ?? [];
    const humans = roster.filter((participant) =>
      participant.kind === ParticipantKind.HUMAN
    );
    const namedHostedUids = new Set([
      GATE3A_ECHO_PROFILE.participantUid,
      GATE3A_SECOND_ECHO_PROFILE.participantUid,
    ]);
    const hostedAgents = roster.filter((participant) =>
      participant.kind === ParticipantKind.HOSTED_AGENT &&
      namedHostedUids.has(participant.participantUid)
    );
    if (humans.length !== 1) {
      throw new Error(
        `canonical scenario requires exactly the owner human, saw ${humans.length}`,
      );
    }
    const hostedUids = hostedAgents.map((participant) => participant.participantUid).sort();
    const expectedHostedUids = [
      GATE3A_ECHO_PROFILE.participantUid,
      GATE3A_SECOND_ECHO_PROFILE.participantUid,
    ].sort();
    if (hostedUids.join(",") !== expectedHostedUids.join(",")) {
      throw new Error("canonical scenario roster is not the two named hosted agents");
    }

    // The artifact belongs to the canonical two-agent Space/Thread, so its
    // durability proof is about the Space under test rather than a synthetic one.
    const artifactBytes = new TextEncoder().encode("Gate 3A artifact round trip\n");
    const artifactHash = createHash("sha256").update(artifactBytes).digest();
    const createdArtifact = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.ArtifactService.CreateArtifact",
      anyPack(CreateArtifactRequestSchema, create(CreateArtifactRequestSchema, {
        spaceUid: canonicalSpace.spaceUid,
        kind: ArtifactKind.DOCUMENT,
        name: "gate3a-proof.txt",
        description: "Renderable Gate 3A artifact",
        idempotencyKey: "gate3a-artifact-create",
      })),
    ), CreateArtifactResponseSchema)?.artifact;
    if (createdArtifact === undefined) throw new Error("CreateArtifact omitted Artifact");
    // Selected by identity: the canonical Space ledger is live on this socket
    // too, so artifact delivery must not depend on relative event order.
    await first.inbox.nextMatching(
      (frame) =>
        frame.kind.case === "streamEvent" &&
        frame.kind.value.event.case === "memory" &&
        frame.kind.value.event.value.event.case === "artifactCreated" &&
        frame.kind.value.event.value.event.value.artifactUid ===
          createdArtifact.artifactUid,
      "live artifact.created",
      20_000,
    );
    const upload = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.ArtifactService.BeginArtifactUpload",
      anyPack(BeginArtifactUploadRequestSchema, create(BeginArtifactUploadRequestSchema, {
        artifactUid: createdArtifact.artifactUid,
        mediaType: "text/plain",
        sizeBytes: BigInt(artifactBytes.byteLength),
        contentSha256: artifactHash,
        idempotencyKey: "gate3a-artifact-upload",
      })),
    ), BeginArtifactUploadResponseSchema)?.transfer;
    if (upload === undefined) throw new Error("BeginArtifactUpload omitted Transfer");
    const uploadChunkSize = Number(upload.chunkSizeBytes);
    for (let offset = 0, index = 0; offset < artifactBytes.byteLength; index += 1) {
      const end = Math.min(offset + uploadChunkSize, artifactBytes.byteLength);
      await request(
        first.socket,
        first.inbox,
        "spaces.v1.TransferService.SendChunk",
        anyPack(SendChunkRequestSchema, create(SendChunkRequestSchema, {
          transferUid: upload.transferUid,
          chunkIndex: BigInt(index),
          data: artifactBytes.slice(offset, end),
        })),
      ).then((payload) => anyUnpack(payload, SendChunkResponseSchema));
      offset = end;
    }
    const committed = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.TransferService.CommitTransfer",
      anyPack(CommitTransferRequestSchema, create(CommitTransferRequestSchema, {
        transferUid: upload.transferUid,
        idempotencyKey: "gate3a-artifact-commit",
      })),
    ), CommitTransferResponseSchema);
    if (committed?.createdVersion?.version !== 1) {
      throw new Error("artifact upload did not atomically create version 1");
    }
    const versionEvent = await first.inbox.next("live artifact.version_added");
    if (
      versionEvent.kind.case !== "streamEvent" ||
      versionEvent.kind.value.event.case !== "memory" ||
      versionEvent.kind.value.event.value.event.case !== "artifactVersionAdded" ||
      versionEvent.kind.value.event.value.event.value.version !== 1
    ) throw new Error("artifact version was not delivered to the app projection");
    const download = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.ArtifactService.BeginArtifactDownload",
      anyPack(BeginArtifactDownloadRequestSchema, create(BeginArtifactDownloadRequestSchema, {
        artifactUid: createdArtifact.artifactUid,
        version: 1,
        idempotencyKey: "gate3a-artifact-download",
      })),
    ), BeginArtifactDownloadResponseSchema)?.transfer;
    if (download === undefined) throw new Error("BeginArtifactDownload omitted Transfer");
    const downloadSubscription = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.StreamControlService.Subscribe",
      anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
        streams: [create(StreamSelectorSchema, {
          stream: create(StreamRefSchema, {
            scopeUid: download.transferUid,
            kind: StreamKind.TRANSFER,
          }),
          start: { case: "resumeFromSeq", value: 1n },
        })],
      })),
    ), SubscribeResponseSchema);
    if (downloadSubscription?.streams[0]?.accepted !== true) {
      throw new Error("download transfer subscription was rejected");
    }
    const downloadedChunks: Uint8Array[] = [];
    for (let index = 0n; index < download.chunkCount; index += 1n) {
      const chunk = await first.inbox.next("artifact download chunk");
      if (
        chunk.kind.case !== "streamEvent" ||
        chunk.kind.value.event.case !== "transfer" ||
        chunk.kind.value.event.value.chunkIndex !== index
      ) throw new Error("artifact download chunk ordering was not contiguous");
      downloadedChunks.push(chunk.kind.value.event.value.data);
    }
    const downloadEnd = await first.inbox.next("artifact download end");
    if (
      downloadEnd.kind.case !== "streamEvent" ||
      downloadEnd.kind.value.event.case !== "end"
    ) throw new Error("artifact download omitted its terminal stream event");
    const downloadedBytes = new Uint8Array(
      downloadedChunks.reduce((total, chunk) => total + chunk.byteLength, 0),
    );
    let downloadedOffset = 0;
    for (const chunk of downloadedChunks) {
      downloadedBytes.set(chunk, downloadedOffset);
      downloadedOffset += chunk.byteLength;
    }
    if (!Buffer.from(downloadedBytes).equals(Buffer.from(artifactBytes))) {
      throw new Error("artifact upload/download round trip changed bytes");
    }

    const peer = await connect(host.url);
    for (const session of [first, peer]) {
      const attention = anyUnpack(await request(
        session.socket,
        session.inbox,
        "spaces.v1.StreamControlService.Subscribe",
        anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
          streams: [create(StreamSelectorSchema, {
            stream: create(StreamRefSchema, {
              scopeUid: session.hostUID,
              kind: StreamKind.ATTENTION,
            }),
            start: { case: "fromNow", value: true },
          })],
        })),
      ), SubscribeResponseSchema);
      if (attention?.streams[0]?.accepted !== true) {
        throw new Error("Attention subscription was rejected");
      }
      const initialAttention = await session.inbox.next("initial Attention snapshot");
      if (
        initialAttention.kind.case !== "streamEvent" ||
        initialAttention.kind.value.event.case !== "attention"
      ) throw new Error("initial Attention snapshot was not delivered");
    }

    const seenSequence = threadEvent.kind.value.seq;
    const advancedCursor = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.ConversationService.SetReadCursor",
      anyPack(SetReadCursorRequestSchema, create(SetReadCursorRequestSchema, {
        spaceUid: space.spaceUid,
        threadUid: space.defaultThreadUid,
        seenSeq: seenSequence,
      })),
    ), SetReadCursorResponseSchema)?.cursor;
    if (advancedCursor?.seenSeq !== seenSequence) {
      throw new Error("first session did not advance the participant cursor");
    }
    for (const session of [first, peer]) {
      const agreement = await session.inbox.next("cross-client Attention cursor update");
      if (
        agreement.kind.case !== "streamEvent" ||
        agreement.kind.value.event.case !== "attention" ||
        agreement.kind.value.event.value.readCursors.find(
          (cursor) => cursor.threadUid === space.defaultThreadUid,
        )?.seenSeq !== seenSequence ||
        agreement.kind.value.event.value.threads.find(
          (thread) => thread.threadUid === space.defaultThreadUid,
        )?.unreadEventCount !== 0
      ) throw new Error("concurrent sessions disagreed on cursor or unread projection");
    }
    const clampedCursor = anyUnpack(await request(
      peer.socket,
      peer.inbox,
      "spaces.v1.ConversationService.SetReadCursor",
      anyPack(SetReadCursorRequestSchema, create(SetReadCursorRequestSchema, {
        spaceUid: space.spaceUid,
        threadUid: space.defaultThreadUid,
        seenSeq: 0n,
      })),
    ), SetReadCursorResponseSchema)?.cursor;
    if (clampedCursor?.seenSeq !== seenSequence) {
      throw new Error("second session regressed the shared participant cursor");
    }
    // Persist enough Dispatches that a restarted Host replaying a reset uid
    // counter would re-mint every uid the collision retry budget can cover.
    for (let index = 0; index < 3; index += 1) {
      const filler = anyUnpack(await request(
        first.socket,
        first.inbox,
        "spaces.v1.ConversationService.CreateDispatch",
        anyPack(CreateDispatchRequestSchema, create(CreateDispatchRequestSchema, {
          spaceUid: space.spaceUid,
          threadUid: space.defaultThreadUid,
          parts: [create(ContentPartSchema, {
            part: {
              case: "text",
              value: create(TextPartSchema, { text: `gate3a uid pressure ${index}` }),
            },
          })],
          idempotencyKey: `gate3a-uid-pressure-${index}`,
        })),
      ), CreateDispatchResponseSchema);
      if (filler?.dispatch === undefined) {
        throw new Error("uid pressure CreateDispatch omitted Dispatch");
      }
      await first.inbox.next("uid pressure DispatchCreated");
    }

    const fanoutText = "canonical two agent fanout";
    const fanout = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.ConversationService.CreateDispatch",
      anyPack(CreateDispatchRequestSchema, create(CreateDispatchRequestSchema, {
        spaceUid: canonicalSpace.spaceUid,
        threadUid: canonicalSpace.defaultThreadUid,
        targetParticipantUids: [
          GATE3A_ECHO_PROFILE.participantUid,
          GATE3A_SECOND_ECHO_PROFILE.participantUid,
        ],
        parts: [create(ContentPartSchema, {
          part: { case: "text", value: create(TextPartSchema, { text: fanoutText }) },
        })],
        idempotencyKey: "gate3a-canonical-fanout",
      })),
    ), CreateDispatchResponseSchema);
    if (fanout?.dispatch?.targets.length !== 2) {
      throw new Error("canonical Dispatch did not target both hosted agents");
    }
    const fanoutTurnUidByParticipant = new Map(
      fanout.dispatch.targets.map((target) => [target.participantUid, target.turnUid]),
    );

    // Both agents complete and one hosted-attributed Ask is answered. Neither
    // completion order nor Ask timing may be assumed, so select by identity.
    const expectedReplies = new Map([
      [
        GATE3A_ECHO_PROFILE.participantUid,
        `${GATE3A_ECHO_PROFILE.replyPrefix}${fanoutText}`,
      ],
      [
        GATE3A_SECOND_ECHO_PROFILE.participantUid,
        `${GATE3A_SECOND_ECHO_PROFILE.replyPrefix}${fanoutText}`,
      ],
    ]);
    const expectedTargetTurnUids = new Set(fanoutTurnUidByParticipant.values());

    // The Ask-raising agent blocks its own Turn until a human answers, so the
    // Ask must be observed and answered before either Turn can complete.
    const askRaisedEvent = await first.inbox.nextMatching(
      (frame) =>
        frame.kind.case === "streamEvent" &&
        frame.kind.value.event.case === "ledger" &&
        frame.kind.value.event.value.event.case === "askRaised" &&
        expectedReplies.has(
          frame.kind.value.event.value.event.value.ask?.askingParticipantUid ?? "",
        ),
      "canonical hosted-attributed AskRaised",
      20_000,
    );
    if (
      askRaisedEvent.kind.case !== "streamEvent" ||
      askRaisedEvent.kind.value.event.case !== "ledger" ||
      askRaisedEvent.kind.value.event.value.event.case !== "askRaised"
    ) throw new Error("canonical AskRaised frame was malformed");
    const canonicalRaisedAsk = askRaisedEvent.kind.value.event.value.event.value.ask;
    if (canonicalRaisedAsk === undefined) {
      throw new Error("canonical scenario never observed a hosted-attributed Ask");
    }
    // Attribution proof: the Ask belongs to a hosted Echo, not a human.
    const hostedAskUid = canonicalRaisedAsk.askUid;
    if (canonicalRaisedAsk.state !== AskState.PENDING) {
      throw new Error("hosted-attributed Ask was not raised pending");
    }
    if (!expectedTargetTurnUids.has(canonicalRaisedAsk.turnUid ?? "")) {
      throw new Error("hosted Ask was not bound to a canonical target Turn");
    }

    // The authenticated human answers over the public AskService route. Nothing
    // in the Host answers on the owner's behalf.
    const canonicalAnswer = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.AskService.AnswerAsk",
      anyPack(AnswerAskRequestSchema, create(AnswerAskRequestSchema, {
        askUid: hostedAskUid,
        selectedOptionKey: "cold_snapshot",
        text: "Recover without duplicates",
        idempotencyKey: "gate3a-canonical-answer",
      })),
    ), AnswerAskResponseSchema);
    if (
      canonicalAnswer?.ask?.askUid !== hostedAskUid ||
      canonicalAnswer.ask.state !== AskState.ANSWERED
    ) {
      throw new Error("public AnswerAsk did not resolve the hosted agent Ask");
    }
    const canonicalOutcome = canonicalAnswer.ask.resolution?.outcome;
    if (canonicalOutcome?.case !== "answer") {
      throw new Error("public AnswerAsk returned no answer outcome");
    }
    if (expectedReplies.has(canonicalOutcome.value.answeringParticipantUid)) {
      throw new Error("hosted agent Ask was answered by an agent, not a human");
    }
    if (canonicalOutcome.value.answeringParticipantUid !==
        canonicalSpace.createdByParticipantUid) {
      throw new Error("AnswerAsk was not attributed to the authenticated owner");
    }
    if (canonicalOutcome.value.selectedOptionKey !== "cold_snapshot") {
      throw new Error("AnswerAsk did not commit the selected option");
    }

    // Only now may the Turns complete, plus the durable AskResolved event.
    const completedTurnUids = new Set<string>();
    let askResolved = false;
    while (completedTurnUids.size < 2 || !askResolved) {
      const event = await first.inbox.next("canonical two-agent ledger event", 20_000);
      if (event.kind.case !== "streamEvent" || event.kind.value.event.case !== "ledger") {
        continue;
      }
      const ledger = event.kind.value.event.value.event;
      if (ledger.case === "askResolved" && ledger.value.askUid === hostedAskUid) {
        if (ledger.value.state !== AskState.ANSWERED) {
          throw new Error("hosted Ask resolved in a non-answered state");
        }
        if (ledger.value.resolution?.outcome.case !== "answer") {
          throw new Error("hosted Ask resolved without an answer outcome");
        }
        askResolved = true;
        continue;
      }
      if (ledger.case === "turnCompleted") {
        if (expectedTargetTurnUids.has(ledger.value.turnUid)) {
          completedTurnUids.add(ledger.value.turnUid);
        }
      }
    }

    const fanoutTurns = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.ConversationService.ListTurns",
      anyPack(ListTurnsRequestSchema, create(ListTurnsRequestSchema, {
        spaceUid: canonicalSpace.spaceUid,
        threadUid: canonicalSpace.defaultThreadUid,
        order: ListTurnsRequest_ListOrder.ASC,
        limit: 100,
      })),
    ), ListTurnsResponseSchema);
    const canonicalTurnsBeforeRestart = new Map<string, string>();
    const attribution = new Map<string, { participantUid: string; text: string }>();
    for (const [participantUid, expectedText] of expectedReplies) {
      const turnUid = fanoutTurnUidByParticipant.get(participantUid);
      const view = fanoutTurns?.turns.find((candidate) => candidate.turn?.turnUid === turnUid);
      const turn = view?.turn;
      if (turn === undefined) throw new Error("canonical target Turn was not durable");
      const part = turn.parts[0]?.part;
      if (part?.case !== "text" || part.value.text !== expectedText) {
        throw new Error(`canonical agent Turn text was not exact for ${participantUid}`);
      }
      attribution.set(participantUid, { participantUid: turn.participantUid, text: part.value.text });
      canonicalTurnsBeforeRestart.set(turn.turnUid, canonicalTurnRecord(turn));
    }
    if (attribution.size !== 2) throw new Error("canonical attribution was incomplete");

    // The human input Turn is part of the conversation and must survive restart
    // byte-for-byte too; proving only the agent replies would miss the Turn the
    // whole Dispatch hangs off.
    const canonicalInputTurnUid = fanout.dispatch.inputTurnUid;
    const inputTurnView = fanoutTurns?.turns.find(
      (candidate) => candidate.turn?.turnUid === canonicalInputTurnUid,
    );
    const inputTurn = inputTurnView?.turn;
    if (inputTurn === undefined) {
      throw new Error("canonical human input Turn was not durable");
    }
    const inputPart = inputTurn.parts[0]?.part;
    if (inputPart?.case !== "text" || inputPart.value.text !== fanoutText) {
      throw new Error("canonical human input Turn text was not exact");
    }
    if (expectedReplies.has(inputTurn.participantUid)) {
      throw new Error("canonical input Turn was attributed to a hosted agent");
    }
    canonicalTurnsBeforeRestart.set(
      inputTurn.turnUid,
      canonicalTurnRecord(inputTurn),
    );

    // The exact Turn set for this Thread: one human input plus one reply per
    // hosted agent, and nothing else.
    const canonicalTurnUidsBeforeRestart = (fanoutTurns?.turns ?? [])
      .map((candidate) => candidate.turn?.turnUid ?? "")
      .sort();
    const expectedCanonicalTurnUids = [...canonicalTurnsBeforeRestart.keys()].sort();
    if (canonicalTurnsBeforeRestart.size !== 3) {
      throw new Error(
        `canonical Thread must hold exactly 3 Turns, captured ${canonicalTurnsBeforeRestart.size}`,
      );
    }
    if (
      canonicalTurnUidsBeforeRestart.length !== expectedCanonicalTurnUids.length ||
      canonicalTurnUidsBeforeRestart.join(",") !== expectedCanonicalTurnUids.join(",")
    ) {
      throw new Error("canonical Thread Turn uid set was not exactly the expected Turns");
    }

    // Capture the durable Ask record itself, so restart equivalence covers the
    // answered Ask and not merely its state enum.
    const canonicalAskBeforeRestart = anyUnpack(await request(
      first.socket,
      first.inbox,
      "spaces.v1.AskService.ListAsks",
      anyPack(ListAsksRequestSchema, create(ListAsksRequestSchema, {
        spaceUids: [canonicalSpace.spaceUid],
        states: [AskState.ANSWERED],
        limit: 100,
      })),
    ), ListAsksResponseSchema)?.asks.find((ask) => ask.askUid === hostedAskUid);
    if (canonicalAskBeforeRestart === undefined) {
      throw new Error("hosted-attributed Ask was not durably answered before restart");
    }
    const canonicalAskRecordBeforeRestart = canonicalAskRecord(
      canonicalAskBeforeRestart,
    );

    await close(peer.socket);
    await close(first.socket);
    await stopHost(host);
    host = undefined;

    host = await startHost(databasePath);
    const second = await connect(host.url);

    // A restarted Host must mint globally unique uids against the uids the
    // pre-restart session already persisted, not replay a reset counter.
    const postRestartText = "post-restart Gate 3A message";
    const postRestartDispatch = anyUnpack(await request(
      second.socket,
      second.inbox,
      "spaces.v1.ConversationService.CreateDispatch",
      anyPack(CreateDispatchRequestSchema, create(CreateDispatchRequestSchema, {
        spaceUid: space.spaceUid,
        threadUid: space.defaultThreadUid,
        parts: [create(ContentPartSchema, {
          part: { case: "text", value: create(TextPartSchema, { text: postRestartText }) },
        })],
        idempotencyKey: "gate3a-post-restart-dispatch",
      })),
    ), CreateDispatchResponseSchema);
    if (postRestartDispatch?.dispatch === undefined) {
      throw new Error("post-restart CreateDispatch omitted Dispatch");
    }

    await request(
      second.socket,
      second.inbox,
      "spaces.v1.StreamControlService.Subscribe",
      anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
        streams: [create(StreamSelectorSchema, {
          stream: create(StreamRefSchema, {
            scopeUid: space.spaceUid,
            kind: StreamKind.SPACE_LEDGER,
          }),
          start: { case: "resumeFromSeq", value: resolvedSequence },
        })],
      })),
    );
    const replay = await second.inbox.next("restart ask.resolved replay");
    if (
      replay.kind.case !== "streamEvent" ||
      replay.kind.value.seq !== resolvedSequence ||
      replay.kind.value.event.case !== "ledger" ||
      replay.kind.value.event.value.event.case !== "askResolved" ||
      replay.kind.value.event.value.event.value.askUid !== raisedAsk.askUid
    ) throw new Error("restart Ask replay was not identity equivalent");
    const replayedAnnotation = await second.inbox.next("restart annotation.changed replay");
    if (
      replayedAnnotation.kind.case !== "streamEvent" ||
      replayedAnnotation.kind.value.event.case !== "ledger" ||
      replayedAnnotation.kind.value.event.value.event.case !== "annotationChanged"
    ) throw new Error("restart AnnotationChanged replay was not delivered");
    const replayedThread = await second.inbox.next("restart thread.updated replay");
    if (
      replayedThread.kind.case !== "streamEvent" ||
      replayedThread.kind.value.event.case !== "ledger" ||
      replayedThread.kind.value.event.value.event.case !== "threadUpdated"
    ) throw new Error("restart ThreadUpdated replay was not delivered");

    // The three pre-restart pressure Dispatches and the first post-restart
    // mutation are all later than `resolvedSequence`, so the resumed stream
    // must replay them before a subsequent request response can be observed.
    for (let index = 0; index < 4; index += 1) {
      const replayedDispatch = await second.inbox.next(
        "restart uid-allocation DispatchCreated replay",
      );
      if (
        replayedDispatch.kind.case !== "streamEvent" ||
        replayedDispatch.kind.value.event.case !== "ledger" ||
        replayedDispatch.kind.value.event.value.event.case !== "dispatchCreated"
      ) throw new Error("restart uid-allocation DispatchCreated replay was not delivered");
    }

    const listed = anyUnpack(await request(
      second.socket,
      second.inbox,
      "spaces.v1.ConversationService.ListTurns",
      anyPack(ListTurnsRequestSchema, create(ListTurnsRequestSchema, {
        spaceUid: space.spaceUid,
        threadUid: space.defaultThreadUid,
        order: ListTurnsRequest_ListOrder.ASC,
        limit: 100,
      })),
    ), ListTurnsResponseSchema);
    const replayedText = listed?.turns[0]?.turn?.parts[0]?.part;
    if (replayedText?.case !== "text" || replayedText.value.text !== text) {
      throw new Error("durable H2 Turn text did not survive restart");
    }
    if (listed?.turns[0]?.annotations[0]?.kind !== AnnotationKind.PIN) {
      throw new Error("durable pin rendering truth did not survive restart");
    }
    const listedThreads = anyUnpack(await request(
      second.socket,
      second.inbox,
      "spaces.v1.ConversationService.ListThreads",
      anyPack(ListThreadsRequestSchema, create(ListThreadsRequestSchema, {
        spaceUid: space.spaceUid,
        limit: 100,
      })),
    ), ListThreadsResponseSchema);
    if (listedThreads?.threads[0]?.status !== ThreadStatus.RESOLVED) {
      throw new Error("durable Thread resolution did not survive restart");
    }

    // ---- Restart equivalence for the canonical two-agent scenario ---------
    // Compare the complete durable canonical Turn records keyed by Turn UID.
    const restartedTurns = anyUnpack(await request(
      second.socket,
      second.inbox,
      "spaces.v1.ConversationService.ListTurns",
      anyPack(ListTurnsRequestSchema, create(ListTurnsRequestSchema, {
        spaceUid: canonicalSpace.spaceUid,
        threadUid: canonicalSpace.defaultThreadUid,
        order: ListTurnsRequest_ListOrder.ASC,
        limit: 100,
      })),
    ), ListTurnsResponseSchema);
    for (const [turnUid, canonical] of canonicalTurnsBeforeRestart) {
      const view = restartedTurns?.turns.find(
        (candidate) => candidate.turn?.turnUid === turnUid,
      );
      if (view?.turn === undefined) {
        throw new Error(`canonical Turn ${turnUid} did not survive restart`);
      }
      if (canonicalTurnRecord(view.turn) !== canonical) {
        throw new Error(
          `canonical durable Turn record changed across restart for ${turnUid}`,
        );
      }
    }
    // Equivalence is two-sided: restart must neither lose a Turn nor invent one.
    const restartedTurnUids = (restartedTurns?.turns ?? [])
      .map((candidate) => candidate.turn?.turnUid ?? "")
      .sort();
    if (
      restartedTurnUids.length !== canonicalTurnUidsBeforeRestart.length ||
      restartedTurnUids.join(",") !== canonicalTurnUidsBeforeRestart.join(",")
    ) {
      throw new Error("canonical Thread Turn uid set changed across restart");
    }
    // The Ask raised by the hosted agent must still be durably answered truth.
    const restartedAsk = anyUnpack(await request(
      second.socket,
      second.inbox,
      "spaces.v1.AskService.ListAsks",
      anyPack(ListAsksRequestSchema, create(ListAsksRequestSchema, {
        spaceUids: [canonicalSpace.spaceUid],
        states: [AskState.ANSWERED],
        limit: 100,
      })),
    ), ListAsksResponseSchema)?.asks.find((ask) => ask.askUid === hostedAskUid);
    if (restartedAsk === undefined || restartedAsk.state !== AskState.ANSWERED) {
      throw new Error("hosted-attributed Ask did not survive restart as answered");
    }
    if (!expectedReplies.has(restartedAsk.askingParticipantUid)) {
      throw new Error("hosted Ask attribution changed across restart");
    }
    // The whole durable Ask record, including its resolution and answering
    // attribution, must be byte-identical across the restart.
    if (canonicalAskRecord(restartedAsk) !== canonicalAskRecordBeforeRestart) {
      throw new Error("canonical durable Ask record changed across Host restart");
    }

    // Re-download the artifact after restart and compare exact payload bytes.
    const restartDownload = anyUnpack(await request(
      second.socket,
      second.inbox,
      "spaces.v1.ArtifactService.BeginArtifactDownload",
      anyPack(BeginArtifactDownloadRequestSchema, create(BeginArtifactDownloadRequestSchema, {
        artifactUid: createdArtifact.artifactUid,
        version: 1,
        idempotencyKey: "gate3a-artifact-download-restart",
      })),
    ), BeginArtifactDownloadResponseSchema)?.transfer;
    if (restartDownload === undefined) {
      throw new Error("post-restart BeginArtifactDownload omitted Transfer");
    }
    const restartDownloadSubscription = anyUnpack(await request(
      second.socket,
      second.inbox,
      "spaces.v1.StreamControlService.Subscribe",
      anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
        streams: [create(StreamSelectorSchema, {
          stream: create(StreamRefSchema, {
            scopeUid: restartDownload.transferUid,
            kind: StreamKind.TRANSFER,
          }),
          start: { case: "resumeFromSeq", value: 1n },
        })],
      })),
    ), SubscribeResponseSchema);
    if (restartDownloadSubscription?.streams[0]?.accepted !== true) {
      throw new Error("post-restart download subscription was rejected");
    }
    const restartChunks = new Map<bigint, Uint8Array>();
    while (BigInt(restartChunks.size) < restartDownload.chunkCount) {
      const chunk = await second.inbox.nextMatching(
        (frame) =>
          frame.kind.case === "streamEvent" &&
          frame.kind.value.event.case === "transfer",
        "post-restart artifact chunk",
        20_000,
      );
      if (
        chunk.kind.case !== "streamEvent" ||
        chunk.kind.value.event.case !== "transfer"
      ) throw new Error("post-restart artifact chunk was malformed");
      restartChunks.set(
        chunk.kind.value.event.value.chunkIndex,
        chunk.kind.value.event.value.data,
      );
    }
    const restartBytes = new Uint8Array(artifactBytes.byteLength);
    let restartOffset = 0;
    for (let index = 0n; index < restartDownload.chunkCount; index += 1n) {
      const chunk = restartChunks.get(index);
      if (chunk === undefined) {
        throw new Error("post-restart artifact download was missing a chunk");
      }
      restartBytes.set(chunk, restartOffset);
      restartOffset += chunk.byteLength;
    }
    if (!Buffer.from(restartBytes).equals(Buffer.from(artifactBytes))) {
      throw new Error("artifact payload bytes changed across Host restart");
    }

    await request(
      second.socket,
      second.inbox,
      "spaces.v1.StreamControlService.Unsubscribe",
      anyPack(UnsubscribeRequestSchema, create(UnsubscribeRequestSchema, {
        streams: [create(StreamRefSchema, {
          scopeUid: space.spaceUid,
          kind: StreamKind.SPACE_LEDGER,
        })],
      })),
    ).then((payload) => anyUnpack(payload, UnsubscribeResponseSchema));
    const recoverySubscription = anyUnpack(await request(
      second.socket,
      second.inbox,
      "spaces.v1.StreamControlService.Subscribe",
      anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
        streams: [create(StreamSelectorSchema, {
          stream: create(StreamRefSchema, {
            scopeUid: space.spaceUid,
            kind: StreamKind.SPACE_LEDGER,
          }),
          start: { case: "fromNow", value: true },
        })],
      })),
    ), SubscribeResponseSchema);
    const recoveryLastSequence = recoverySubscription?.streams[0]?.lastSeq;
    const boundary = anyUnpack(await request(
      second.socket,
      second.inbox,
      "spaces.v1.ConversationService.OpenConversationSnapshot",
      anyPack(
        OpenConversationSnapshotRequestSchema,
        create(OpenConversationSnapshotRequestSchema, { spaceUid: space.spaceUid }),
      ),
    ), OpenConversationSnapshotResponseSchema);
    if (
      boundary === undefined ||
      recoveryLastSequence === undefined ||
      boundary.asOfSeq < recoveryLastSequence
    ) throw new Error("real Host H2 recovery boundary was behind its subscription");
    const recoveredAsks = anyUnpack(await request(
      second.socket,
      second.inbox,
      "spaces.v1.AskService.ListAsks",
      anyPack(ListAsksRequestSchema, create(ListAsksRequestSchema, {
        spaceUids: [space.spaceUid],
        states: [AskState.ANSWERED],
        snapshotCursor: boundary.snapshotCursor,
        limit: 100,
      })),
    ), ListAsksResponseSchema);
    if (
      recoveredAsks?.asOfSeqBySpaceUid[space.spaceUid] !== boundary.asOfSeq ||
      recoveredAsks.asks[0]?.askUid !== raisedAsk.askUid ||
      recoveredAsks.asks[0]?.state !== AskState.ANSWERED
    ) throw new Error("H2 cold recovery did not reconstruct resolved Ask truth");
    await close(second.socket);
    await stopHost(host);
    host = undefined;
    process.stdout.write(
      "gate3a real-host memory/artifact round trips, Ask, annotation, resolution, "
      + "cursor agreement, two-agent canonical attribution with a hosted-attributed "
      + "Ask answered over the public AskService route, restart equivalence of the "
      + "canonical Turn set, durable Ask record and artifact bytes, and H2 recovery "
      + "replay passed\n",
    );
  } finally {
    if (host !== undefined) {
      host.process.kill("SIGKILL");
      await host.process.exited;
    }
    rmSync(directory, { recursive: true, force: true });
  }
}
