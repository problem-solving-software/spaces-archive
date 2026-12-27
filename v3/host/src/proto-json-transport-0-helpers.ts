// Re-export for split test files.
export {
  describe,
  expect,
  test,
} from "bun:test";
export {
  mkdtempSync,
  rmSync,
} from "node:fs";
export {
  tmpdir,
} from "node:os";
export {
  join,
} from "node:path";
export {
  clone,
  create,
  fromJsonString,
} from "@bufbuild/protobuf";
export {
  anyPack,
  anyUnpack,
  DurationSchema,
} from "@bufbuild/protobuf/wkt";
export {
  ContentPartSchema,
  DispatchStatus,
  SpaceLedgerEventSchema,
  TextPartSchema,
  ThreadSchema,
  ThreadUpdatedSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
export {
  CancelTurnRequestSchema,
  CancelTurnResponseSchema,
  CreateDispatchRequestSchema,
  CreateDispatchResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
export {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
export {
  FrameSchema,
} from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
export {
  ParticipantKind,
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
export {
  CreateSpaceResponseSchema,
  GetSpaceRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
export {
  RequestSchema,
  ResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
export {
  StreamRefSchema,
  StreamSelectorSchema,
  SubscribeRequestSchema,
  SubscribeResponseSchema,
  UnsubscribeRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
export {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
export {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
export {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
export type {
  RequestDispatcher,
} from "./proto-json-transport.ts";
export {
  offeredSpacesV1Subprotocol,
  ProtoJsonHostSession,
  spacesV1UpgradeRequiredResponse,
} from "./proto-json-transport.ts";
export {
  createTransportTestFixture,
  signedTransportClientHello,
  TRANSPORT_TEST_DATE,
  transportTestTimestamp,
  transportTestUid,
} from "./transport-test-fixture.ts";
export {
  DurableHostRouter,
} from "./host-router.ts";
export {
  HostWorkerExecutionCoordinator,
} from "./host-worker-execution-coordinator.ts";
export {
  HostWorkerTurnCancellationController,
} from "./host-worker-turn-cancellation.ts";
export {
  ManualTimers,
  ManualWorkerDeadlineScheduler,
  MemorySocket,
  RecoveryCancellationRelay,
  RunningCancellationRelay,
  attentionEnvelope,
  authenticate,
  authenticateSnapshotHarness,
  createSpaceRequest,
  encodeFrame,
  flushTasks,
  frameUid,
  inboundFrame,
  issueRunningCancellationLease,
  registry,
  requestUid,
  sessionHarness,
  snapshotSessionHarness,
  subscribeSnapshotHarness,
} from "./proto-json-transport-helpers.ts";
