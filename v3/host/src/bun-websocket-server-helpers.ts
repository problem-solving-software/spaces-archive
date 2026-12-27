
import {
  create,
  createRegistry,
  fromJsonString,
  toJsonString,
} from "@bufbuild/protobuf";
import type {
  Frame,
} from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
import {
  FrameSchema,
} from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";



import {
  spacesV1FileDescriptors,
} from "../../sdk/ts/src/descriptor-registry.ts";
import {
  serveSpacesWebSocket,
} from "./bun-websocket-server.ts";

import {
  transportTestTimestamp,
  transportTestUid,
} from "./transport-test-fixture.ts";

export const registry = createRegistry(...spacesV1FileDescriptors);

export class FrameInbox {
  readonly #queued: Frame[] = [];
  readonly #waiting: Array<(frame: Frame) => void> = [];

  constructor(socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") throw new Error("expected a text Frame");
      const frame = fromJsonString(FrameSchema, event.data, { registry });
      const waiter = this.#waiting.shift();
      if (waiter === undefined) this.#queued.push(frame);
      else waiter(frame);
    });
  }

  next(): Promise<Frame> {
    const frame = this.#queued.shift();
    return frame === undefined
      ? new Promise((resolve) => this.#waiting.push(resolve))
      : Promise.resolve(frame);
  }
}

export function encodeInbound(value: number, kind: Frame["kind"]): string {
  return toJsonString(FrameSchema, create(FrameSchema, {
    frameUid: transportTestUid("frm", value),
    sentAt: transportTestTimestamp(BigInt(value)),
    kind,
  }), { registry });
}

export function opened(socket: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("WebSocket open failed")), {
      once: true,
    });
  });
}

export function closed(socket: WebSocket): Promise<CloseEvent> {
  return new Promise((resolve) => {
    socket.addEventListener("close", (event) => resolve(event), { once: true });
  });
}

export function websocketUrl(server: ReturnType<typeof serveSpacesWebSocket>): string {
  const url = new URL(server.url);
  url.protocol = "ws:";
  return url.href;
}

// Re-export for split test files.
export {
  describe,
  expect,
  test,
} from "bun:test";
export {
  createHash,
} from "node:crypto";
export {
  create,
  createRegistry,
  fromJsonString,
  toJsonString,
} from "@bufbuild/protobuf";
export {
  anyPack,
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
export type {
  Frame,
} from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
export {
  FrameSchema,
} from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
export {
  AskState,
  AnnotationKind,
  ContentPartSchema,
  TextPartSchema,
  ThreadSchema,
  ThreadStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
export {
  CreateDispatchRequestSchema,
  CreateDispatchResponseSchema,
  RegenerateTurnRequestSchema,
  RegenerateTurnResponseSchema,
  SetAnnotationRequestSchema,
  SetAnnotationResponseSchema,
  SetReadCursorRequestSchema,
  SetReadCursorResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
export {
  ReportPresenceRequestSchema,
  ReportPresenceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/attention_service_pb.ts";
export {
  HumanAttention,
} from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
export {
  GetHealthRequestSchema,
  GetHealthResponseSchema,
  HealthState,
} from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
export {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
export {
  BeginPttRequestSchema,
  BeginPttResponseSchema,
  CommitPttRequestSchema,
  CommitPttResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
export {
  VoiceCaptureProvenanceSchema,
  VoiceCallState,
  VoiceRouteCandidateSchema,
  VoiceRouteKind,
  VoiceRouteSchema,
  VoiceSourceSurface,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
export {
  CreateSpaceRequestSchema,
  CreateSpaceResponseSchema,
  DeleteSpaceRequestSchema,
  DeleteSpaceResponseSchema,
  UpdateSpaceRequestSchema,
  UpdateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
export {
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
export {
  ArtifactKind,
  MemoryEntryKind,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
export {
  RequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
export {
  BinaryFrameHeaderSchema,
  StreamRefSchema,
  StreamSelectorSchema,
  SubscribeRequestSchema,
  SubscribeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
export {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
export {
  spacesV1FileDescriptors,
} from "../../sdk/ts/src/descriptor-registry.ts";
export {
  serveSpacesWebSocket,
} from "./bun-websocket-server.ts";
export {
  encodeBinaryFrame,
} from "./binary-frame.ts";
export {
  createTransportTestFixture,
  signedTransportClientHello,
  transportTestTimestamp,
  transportTestUid,
  VOICE_ROUTING_CONTROLLER_PARTICIPANT_UID,
} from "./transport-test-fixture.ts";
export {
  createIncompleteAskRouterForTesting,
} from "./host-router.ts";
export {
  voiceRouteCandidateDigest,
} from "../../shared/ts/voice-identity.ts";
