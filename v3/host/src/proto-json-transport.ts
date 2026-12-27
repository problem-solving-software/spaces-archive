/**
 * Re-export barrel: proto-json-transport.ts split by domain.
 * Every declaration is re-exported so consumer imports are unchanged.
 */

export {
  MAX_TIMER_MILLISECONDS,
  PROTOCOL,
  ProtoJsonHostSession,
  defaultTimers,
  durationMilliseconds,
  encodeFrame,
  encoder,
  errorResponse,
  protocolError,
  scheduleLongTimeout,
  streamKey,
  timestamp,
  type HostTextSocket,
  type InflightRequest,
  type LongTimeout,
  type OutboundItem,
  type ProtoJsonHostSessionConfiguration,
  type StreamDeliveryState,
  type TransportState,
  type TransportTimers,
} from "./x-proto-json-transport-misc.ts";
export {
  offeredSpacesV1Subprotocol,
  spacesV1UpgradeRequiredResponse,
  type RequestDispatcher,
} from "./x-proto-json-transport-group1.ts";

export {
  create,
  fromJsonString,
  toJsonString,
} from "@bufbuild/protobuf";
export {
  type MessageShape,
} from "@bufbuild/protobuf";
export {
  anyUnpack,
  DurationSchema,
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
export {
  type Error as ProtocolError,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
export {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
export {
  type EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
export {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
export {
  type Frame,
} from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
export {
  FrameSchema,
} from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
export {
  type Request,
  type Response as ProtocolResponse,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
export {
  GoAwaySchema,
  PongSchema,
  ResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
export {
  BinaryFrameHeaderSchema,
  SubscribeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
export {
  type StreamRef,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
export {
  StreamDeliveryClass,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
export {
  type ConnectionOrigin,
  type DurableHostConnection,
  type DurableHostRouter,
  type RoutedRequest,
} from "./host-router.ts";
export {
  validUid,
} from "./host-router.ts";
export {
  encodeBinaryFrame,
  parseBinaryFrame,
} from "./binary-frame.ts";
export {
  encodeProtoJsonFrame,
  spacesProtoJsonRegistry,
} from "./proto-json-frame-codec.ts";
