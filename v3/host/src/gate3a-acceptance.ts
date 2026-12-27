/**
 * Re-export barrel: gate3a-acceptance.ts split by domain.
 * Every declaration is re-exported so consumer imports are unchanged.
 */

export {
  main,
  startHost,
  stopHost,
  type RunningHost,
} from "./x-gate3a-acceptance-misc.ts";
export {
  canonicalAskRecord,
  canonicalTurnRecord,
} from "./x-gate3a-acceptance-group1.ts";

export {
  create,
} from "@bufbuild/protobuf";
export {
  anyPack,
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
export {
  mkdtempSync,
  rmSync,
} from "node:fs";
export {
  createHash,
} from "node:crypto";
export {
  tmpdir,
} from "node:os";
export {
  join,
} from "node:path";
export {
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
  ListAsksRequestSchema,
  ListAsksResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
export {
  AnnotationKind,
  AskState,
  ContentPartSchema,
  TextPartSchema,
  ThreadStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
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
export {
  CreateSpaceRequestSchema,
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
export {
  StreamRefSchema,
  StreamSelectorSchema,
  SubscribeRequestSchema,
  SubscribeResponseSchema,
  UnsubscribeRequestSchema,
  UnsubscribeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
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
  SendChunkRequestSchema,
  SendChunkResponseSchema,
  WriteMemoryEntryRequestSchema,
  WriteMemoryEntryResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";
export {
  ArtifactKind,
  MemoryEntryKind,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
export {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
export {
  ListParticipantsRequestSchema,
  ListParticipantsResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
export {
  ParticipantKind,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
export {
  type Ask,
  type Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  AskSchema,
  TurnSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
export {
  close,
  connect,
  request,
} from "./gate3a-client.ts";
export {
  GATE3A_ECHO_PROFILE,
  GATE3A_SECOND_ECHO_PROFILE,
} from "./gate3a-hosted-echo.ts";
