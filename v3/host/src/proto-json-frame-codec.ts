import {
  create,
  createRegistry,
  toJsonString,
} from "@bufbuild/protobuf";
import type {
  DescMessage,
  MessageShape,
} from "@bufbuild/protobuf";
import { anyPack, TimestampSchema } from "@bufbuild/protobuf/wkt";

import { spacesV1FileDescriptors } from "../../sdk/ts/src/descriptor-registry.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import type { Frame } from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
import { FrameSchema } from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
import type { Response } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { ResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";

export const spacesProtoJsonRegistry = createRegistry(
  ...spacesV1FileDescriptors,
);

const encoder = new TextEncoder();
const MAXIMUM_RENDERED_TIMESTAMP = create(TimestampSchema, {
  seconds: 253_402_300_799n,
  nanos: 999_999_999,
});
const FIXED_WIDTH_FRAME_UID = "frm_018f0000000070008000000000000000";
const FIXED_WIDTH_REQUEST_UID = "req_018f0000000070008000000000000000";

export function encodeProtoJsonFrame(frame: Frame): string {
  return toJsonString(FrameSchema, frame, {
    registry: spacesProtoJsonRegistry,
    alwaysEmitImplicit: false,
    enumAsInteger: false,
    useProtoFieldName: false,
    prettySpaces: 0,
  });
}

export function protoJsonFrameByteLength(frame: Frame): number {
  return encoder.encode(encodeProtoJsonFrame(frame)).byteLength;
}

/**
 * Returns a conservative exact-codec size for a retained text stream event.
 *
 * Delivery assigns a new fixed-width frame uid and send timestamp. The maximum protobuf
 * Timestamp renders with nine fractional digits, so this wrapper is never smaller than a legal
 * runtime wrapper produced for the same EventEnvelope.
 */
export function protoJsonStreamEventFrameByteLength(
  event: EventEnvelope,
): number {
  return protoJsonFrameByteLength(create(FrameSchema, {
    frameUid: FIXED_WIDTH_FRAME_UID,
    sentAt: MAXIMUM_RENDERED_TIMESTAMP,
    kind: { case: "streamEvent", value: event },
  }));
}

/**
 * Returns a conservative exact-codec size for a correlated response.
 *
 * Runtime delivery supplies a fixed-width frame uid and request uid. The maximum protobuf
 * Timestamp renders with nine fractional digits, so the synthesized wrapper is never smaller
 * than a legal runtime wrapper around the same response result.
 */
export function protoJsonResponseFrameByteLength(
  response: Response,
): number {
  const candidate = create(ResponseSchema, {
    requestUid: FIXED_WIDTH_REQUEST_UID,
    result: response.result,
  });
  return protoJsonFrameByteLength(create(FrameSchema, {
    frameUid: FIXED_WIDTH_FRAME_UID,
    sentAt: MAXIMUM_RENDERED_TIMESTAMP,
    kind: { case: "response", value: candidate },
  }));
}

export function protoJsonSuccessResponseFrameByteLength<
  Desc extends DescMessage,
>(
  schema: Desc,
  payload: MessageShape<Desc>,
): number {
  return protoJsonResponseFrameByteLength(create(ResponseSchema, {
    requestUid: FIXED_WIDTH_REQUEST_UID,
    result: { case: "payload", value: anyPack(schema, payload) },
  }));
}
