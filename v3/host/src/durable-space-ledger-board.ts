/**
 * Re-export barrel: durable-space-ledger-board.ts split by domain.
 * Every declaration is re-exported so consumer imports are unchanged.
 */

export {
  insertWorkDispatchStateFloorInsideTransaction,
  projectBoundWorkDispatchStateInsideTransaction,
  projectBoundWorkDispatchTerminalInsideTransaction,
} from "./x-durable-space-ledger-board-group0.ts";
export {
  appendBoardEnvelopeInsideTransaction,
  appendBoardEventInsideTransaction,
  appendBoardStreamEndInsideTransaction,
  projectAskTemporalMembershipsInsideTransaction,
  requireBoardEventFrameCapacity,
  requireGrantAuditQueryRecordFrameCapacity,
} from "./x-durable-space-ledger-board-group1.ts";

export {
  Database,
} from "bun:sqlite";
export {
  clone,
  create,
  equals,
} from "@bufbuild/protobuf";
export {
  type MessageShape,
} from "@bufbuild/protobuf";
export {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
export {
  type Dispatch,
  type GrantAuditRecord,
  type SpaceLedgerEvent,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  AnswerCommitMode,
  AskKind,
  AskSchema,
  AskState,
  DispatchStatus,
  DispatchSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  ListGrantAuditResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
export {
  type EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
export {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
export {
  BoardEventSchema,
  WorkAttemptSchema,
  WorkAttemptState,
  WorkAttemptUpdatedSchema,
  WorkCancelReason,
  WorkEventActorSchema,
  WorkItemSchema,
  WorkItemState,
  WorkItemUpdatedSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
export {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
export {
  StreamEndSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
export {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
export {
  protoJsonSuccessResponseFrameByteLength,
  protoJsonStreamEventFrameByteLength,
} from "./proto-json-frame-codec.ts";
export {
  MAXIMUM_GRANT_AUDIT_PAGE_CURSOR_TOKEN,
} from "./grant-audit-page-cursor.ts";
export {
  type WorkDispatchCancellationIntentRow,
  boardEventActor,
  bytesEqual,
  decodeSequence,
  encodeSequence,
  requireMessage,
  requireUID,
  sha256,
  terminalDispatch,
  terminalDispatchSnapshot,
  timestamp,
  timestampDate,
  workDispatchStateFloorRowSha256,
  workDispatchStateTransitionRowSha256,
  workDispatchTerminalBindingRowSha256,
} from "./durable-space-ledger-support.ts";
export {
  DurableLedgerInvariantError,
  DurableBoardEventFrameCapacityError,
} from "./durable-space-ledger-errors.ts";
export {
  readRequired,
  requireMutableSpace,
  requireParticipant,
} from "./durable-space-ledger-kernel.ts";
export {
  boardLastSequenceInsideTransaction,
  readLedgerEnvelopeAt,
  readWorkItemProjection,
  updateWorkItemProjectionInsideTransaction,
  updateWorkAttemptProjectionInsideTransaction,
  insertAskTemporalIntervalInsideTransaction,
} from "./durable-space-ledger-validators.ts";
export {
  MAX_ASSIGNABLE_SEQUENCE,
  MAX_UINT64,
  type SQLiteBlob,
  UINT64_CARDINALITY,
} from "./durable-space-ledger.ts";
