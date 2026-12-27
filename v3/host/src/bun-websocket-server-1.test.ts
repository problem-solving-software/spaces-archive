import { describe, expect, test } from "bun:test";
import {
  createHash,
} from "node:crypto";
import {
  create,
} from "@bufbuild/protobuf";
import {
  anyPack,
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  ContentPartSchema,
  TextPartSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateSpaceRequestSchema,
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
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
  WriteMemoryEntryRequestSchema,
  WriteMemoryEntryResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";
import {
  ArtifactKind,
  MemoryEntryKind,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  RequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  BinaryFrameHeaderSchema,
  StreamRefSchema,
  StreamSelectorSchema,
  SubscribeRequestSchema,
  SubscribeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import {
  serveSpacesWebSocket,
} from "./bun-websocket-server.ts";
import {
  encodeBinaryFrame,
} from "./binary-frame.ts";
import {
  createTransportTestFixture,
  signedTransportClientHello,
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  FrameInbox,
  closed,
  encodeInbound,
  opened,
  websocketUrl,
} from "./bun-websocket-server-helpers.ts";

describe("serveSpacesWebSocket", () => {
test("shares typed Memory writes, lossless events, and pinned queries across clients", async () => {
    const fixture = createTransportTestFixture();
    let nextFrame = 2_900;
    const server = serveSpacesWebSocket({
      router: fixture.router,
      frameUid: () => transportTestUid("frm", nextFrame++),
      reconciliationIntervalMilliseconds: 60_000,
    });
    try {
      const writerSocket = new WebSocket(websocketUrl(server), "spaces.v1");
      const readerSocket = new WebSocket(websocketUrl(server), "spaces.v1");
      const writer = new FrameInbox(writerSocket);
      const reader = new FrameInbox(readerSocket);
      await Promise.all([opened(writerSocket), opened(readerSocket)]);
      const [writerHello, readerHello] = await Promise.all([writer.next(), reader.next()]);
      if (
        writerHello.kind.case !== "serverHello" ||
        readerHello.kind.case !== "serverHello"
      ) throw new Error("ServerHello was not first");
      writerSocket.send(encodeInbound(70, {
        case: "clientHello",
        value: signedTransportClientHello(writerHello.kind.value, fixture.privateKey),
      }));
      readerSocket.send(encodeInbound(70, {
        case: "clientHello",
        value: signedTransportClientHello(readerHello.kind.value, fixture.privateKey),
      }));
      expect((await writer.next()).kind.case).toBe("welcome");
      expect((await reader.next()).kind.case).toBe("welcome");

      writerSocket.send(encodeInbound(71, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 71),
          method: "spaces.v1.SpaceService.CreateSpace",
          payload: anyPack(CreateSpaceRequestSchema, create(CreateSpaceRequestSchema, {
            name: "Shared Memory Space",
            idempotencyKey: "shared-memory-space",
          })),
        }),
      }));
      const createdFrame = await writer.next();
      if (
        createdFrame.kind.case !== "response" ||
        createdFrame.kind.value.result.case !== "payload"
      ) throw new Error("CreateSpace did not return a payload");
      const space = anyUnpack(
        createdFrame.kind.value.result.value,
        CreateSpaceResponseSchema,
      )!.space!;

      readerSocket.send(encodeInbound(72, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 72),
          method: "spaces.v1.StreamControlService.Subscribe",
          payload: anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
            streams: [create(StreamSelectorSchema, {
              stream: create(StreamRefSchema, {
                kind: StreamKind.MEMORY_EVENTS,
                scopeUid: space.spaceUid,
              }),
              start: { case: "fromNow", value: true },
            })],
          })),
        }),
      }));
      const subscribed = await reader.next();
      if (
        subscribed.kind.case !== "response" ||
        subscribed.kind.value.result.case !== "payload"
      ) throw new Error("Memory Subscribe did not return a payload");
      expect(anyUnpack(
        subscribed.kind.value.result.value,
        SubscribeResponseSchema,
      )?.streams[0]?.lastSeq).toBe(0n);

      const writeRequestUid = transportTestUid("req", 73);
      writerSocket.send(encodeInbound(73, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: writeRequestUid,
          method: "spaces.v1.MemoryService.WriteMemoryEntry",
          payload: anyPack(WriteMemoryEntryRequestSchema, create(WriteMemoryEntryRequestSchema, {
            spaceUid: space.spaceUid,
            kind: MemoryEntryKind.NOTE,
            parts: [create(ContentPartSchema, {
              part: {
                case: "text",
                value: create(TextPartSchema, { text: "visible from both clients" }),
              },
            })],
            tags: ["shared"],
            key: "current-status",
            idempotencyKey: "shared-memory-write",
          })),
        }),
      }));
      const writeFrame = await writer.next();
      if (
        writeFrame.kind.case !== "response" ||
        writeFrame.kind.value.result.case !== "payload"
      ) throw new Error("WriteMemoryEntry did not return a payload");
      expect(writeFrame.kind.value.requestUid).toBe(writeRequestUid);
      const written = anyUnpack(
        writeFrame.kind.value.result.value,
        WriteMemoryEntryResponseSchema,
      )!.entry!;

      const live = await reader.next();
      if (
        live.kind.case !== "streamEvent" ||
        live.kind.value.event.case !== "memory" ||
        live.kind.value.event.value.event.case !== "entryCreated"
      ) throw new Error("MemoryEntryCreated was not delivered losslessly");
      expect(live.kind.value.seq).toBe(1n);
      expect(live.kind.value.participantUid).toBe(transportTestUid("prt", 2));
      expect(live.kind.value.event.value.event.value).toEqual(written);

      readerSocket.send(encodeInbound(74, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 74),
          method: "spaces.v1.MemoryService.QueryMemory",
          payload: anyPack(QueryMemoryRequestSchema, create(QueryMemoryRequestSchema, {
            spaceUid: space.spaceUid,
            tags: ["shared"],
            limit: 10,
          })),
        }),
      }));
      const queryFrame = await reader.next();
      if (
        queryFrame.kind.case !== "response" ||
        queryFrame.kind.value.result.case !== "payload"
      ) throw new Error("QueryMemory did not return a payload");
      const query = anyUnpack(
        queryFrame.kind.value.result.value,
        QueryMemoryResponseSchema,
      )!;
      expect(query.asOfSeq).toBe(1n);
      expect(query.entries).toEqual([written]);

      const writerClosed = closed(writerSocket);
      const readerClosed = closed(readerSocket);
      writerSocket.close(1000, "test complete");
      readerSocket.close(1000, "test complete");
      await Promise.all([writerClosed, readerClosed]);
    } finally {
      await server.stop(true);
      fixture.cleanup();
    }
  });

test("uploads negotiated binary chunks and downloads text chunks to a text-only peer", async () => {
    const fixture = createTransportTestFixture();
    let nextFrame = 3_000;
    const server = serveSpacesWebSocket({
      router: fixture.router,
      frameUid: () => transportTestUid("frm", nextFrame++),
      reconciliationIntervalMilliseconds: 60_000,
    });
    try {
      const writerSocket = new WebSocket(websocketUrl(server), "spaces.v1");
      const readerSocket = new WebSocket(websocketUrl(server), "spaces.v1");
      const writer = new FrameInbox(writerSocket);
      const reader = new FrameInbox(readerSocket);
      await Promise.all([opened(writerSocket), opened(readerSocket)]);
      const [writerHello, readerHello] = await Promise.all([writer.next(), reader.next()]);
      if (writerHello.kind.case !== "serverHello" || readerHello.kind.case !== "serverHello") {
        throw new Error("ServerHello was not first");
      }
      writerSocket.send(encodeInbound(80, {
        case: "clientHello",
        value: signedTransportClientHello(writerHello.kind.value, fixture.privateKey),
      }));
      readerSocket.send(encodeInbound(80, {
        case: "clientHello",
        value: signedTransportClientHello(
          readerHello.kind.value, fixture.privateKey, undefined, { includeBinary: false },
        ),
      }));
      const writerWelcome = await writer.next();
      const readerWelcome = await reader.next();
      expect(writerWelcome.kind.case).toBe("welcome");
      expect(readerWelcome.kind.case).toBe("welcome");
      expect(readerWelcome.kind.case === "welcome"
        ? readerWelcome.kind.value.grantedCapabilities.some((capability) =>
          capability.name === "transport.binary"
        )
        : true).toBe(false);

      writerSocket.send(encodeInbound(81, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 81),
          method: "spaces.v1.SpaceService.CreateSpace",
          payload: anyPack(CreateSpaceRequestSchema, create(CreateSpaceRequestSchema, {
            name: "Binary Artifact Space",
            idempotencyKey: "binary-artifact-space",
          })),
        }),
      }));
      const spaceFrame = await writer.next();
      if (spaceFrame.kind.case !== "response" || spaceFrame.kind.value.result.case !== "payload") {
        throw new Error("CreateSpace did not return a payload");
      }
      const space = anyUnpack(spaceFrame.kind.value.result.value, CreateSpaceResponseSchema)!.space!;

      writerSocket.send(encodeInbound(82, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 82),
          method: "spaces.v1.ArtifactService.CreateArtifact",
          payload: anyPack(CreateArtifactRequestSchema, create(CreateArtifactRequestSchema, {
            spaceUid: space.spaceUid,
            kind: ArtifactKind.FILE,
            name: "binary.txt",
            idempotencyKey: "binary-artifact",
          })),
        }),
      }));
      const artifactFrame = await writer.next();
      if (
        artifactFrame.kind.case !== "response" ||
        artifactFrame.kind.value.result.case !== "payload"
      ) throw new Error("CreateArtifact did not return a payload");
      const artifact = anyUnpack(
        artifactFrame.kind.value.result.value, CreateArtifactResponseSchema,
      )!.artifact!;

      const bytes = new TextEncoder().encode("binary transfer proof");
      const digest = new Uint8Array(createHash("sha256").update(bytes).digest());
      writerSocket.send(encodeInbound(83, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 83),
          method: "spaces.v1.ArtifactService.BeginArtifactUpload",
          payload: anyPack(BeginArtifactUploadRequestSchema, create(BeginArtifactUploadRequestSchema, {
            artifactUid: artifact.artifactUid,
            mediaType: "text/plain",
            sizeBytes: BigInt(bytes.byteLength),
            contentSha256: digest,
            idempotencyKey: "binary-upload",
          })),
        }),
      }));
      const uploadFrame = await writer.next();
      if (uploadFrame.kind.case !== "response" || uploadFrame.kind.value.result.case !== "payload") {
        throw new Error("BeginArtifactUpload did not return a payload");
      }
      const upload = anyUnpack(
        uploadFrame.kind.value.result.value, BeginArtifactUploadResponseSchema,
      )!.transfer!;
      for (let index = 0n; index < upload.chunkCount; index += 1n) {
        const start = Number(index * upload.chunkSizeBytes);
        const end = Math.min(start + Number(upload.chunkSizeBytes), bytes.byteLength);
        writerSocket.send(encodeBinaryFrame(create(BinaryFrameHeaderSchema, {
          stream: create(StreamRefSchema, {
            kind: StreamKind.TRANSFER,
            scopeUid: upload.transferUid,
          }),
          seq: index + 1n,
          contentType: "application/octet-stream",
        }), bytes.slice(start, end), 1_048_576));
      }
      writerSocket.send(encodeInbound(84, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 84),
          method: "spaces.v1.TransferService.CommitTransfer",
          payload: anyPack(CommitTransferRequestSchema, create(CommitTransferRequestSchema, {
            transferUid: upload.transferUid,
            idempotencyKey: "binary-commit",
          })),
        }),
      }));
      const commitFrame = await writer.next();
      if (commitFrame.kind.case !== "response" || commitFrame.kind.value.result.case !== "payload") {
        throw new Error("CommitTransfer did not return a payload");
      }
      expect(anyUnpack(
        commitFrame.kind.value.result.value, CommitTransferResponseSchema,
      )?.createdVersion?.contentSha256).toEqual(digest);

      readerSocket.send(encodeInbound(85, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 85),
          method: "spaces.v1.ArtifactService.BeginArtifactDownload",
          payload: anyPack(BeginArtifactDownloadRequestSchema, create(BeginArtifactDownloadRequestSchema, {
            artifactUid: artifact.artifactUid,
            idempotencyKey: "text-download",
          })),
        }),
      }));
      const downloadFrame = await reader.next();
      if (
        downloadFrame.kind.case !== "response" ||
        downloadFrame.kind.value.result.case !== "payload"
      ) throw new Error("BeginArtifactDownload did not return a payload");
      const download = anyUnpack(
        downloadFrame.kind.value.result.value, BeginArtifactDownloadResponseSchema,
      )!.transfer!;

      readerSocket.send(encodeInbound(86, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 86),
          method: "spaces.v1.StreamControlService.Subscribe",
          payload: anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
            streams: [create(StreamSelectorSchema, {
              stream: create(StreamRefSchema, {
                kind: StreamKind.TRANSFER,
                scopeUid: download.transferUid,
              }),
              start: { case: "fromEarliest", value: true },
            })],
          })),
        }),
      }));
      const subscribeFrame = await reader.next();
      expect(subscribeFrame.kind.case).toBe("response");
      const downloaded: number[] = [];
      for (let sequence = 1n; sequence <= download.chunkCount; sequence += 1n) {
        const chunkFrame = await reader.next();
        if (
          chunkFrame.kind.case !== "streamEvent" ||
          chunkFrame.kind.value.event.case !== "transfer"
        ) throw new Error("text TransferChunk was not delivered");
        expect(chunkFrame.kind.value.seq).toBe(sequence);
        downloaded.push(...chunkFrame.kind.value.event.value.data);
      }
      const endFrame = await reader.next();
      expect(endFrame.kind.case === "streamEvent" ? endFrame.kind.value.event.case : undefined)
        .toBe("end");
      expect(downloaded).toEqual([...bytes]);

      const writerClosed = closed(writerSocket);
      const readerClosed = closed(readerSocket);
      writerSocket.close(1000, "test complete");
      readerSocket.close(1000, "test complete");
      await Promise.all([writerClosed, readerClosed]);
    } finally {
      await server.stop(true);
      fixture.cleanup();
    }
  });

test("rejects malformed binary input with the protocol close code", async () => {
    const fixture = createTransportTestFixture();
    let nextFrame = 3_000;
    const server = serveSpacesWebSocket({
      router: fixture.router,
      frameUid: () => transportTestUid("frm", nextFrame++),
      reconciliationIntervalMilliseconds: 60_000,
    });
    try {
      const socket = new WebSocket(websocketUrl(server), "spaces.v1");
      const inbox = new FrameInbox(socket);
      await opened(socket);
      expect((await inbox.next()).kind.case).toBe("serverHello");
      const closePromise = closed(socket);
      socket.send(new Uint8Array([1, 2, 3]));
      const error = await inbox.next();
      expect(error.kind.case).toBe("error");
      expect((await closePromise).code).toBe(4000);
    } finally {
      // Bun 1.3.14 never resolves stop(true) after this protocol-close path,
      // even though the client close event has fired and the listener closes
      // synchronously. Do not await that known-runtime promise here.
      void server.stop(true);
      fixture.cleanup();
    }
  });
});
