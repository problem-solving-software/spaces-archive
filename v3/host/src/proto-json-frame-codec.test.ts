import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { anyPack, TimestampSchema } from "@bufbuild/protobuf/wkt";

import { EventEnvelopeSchema } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import { FrameSchema } from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
import { StreamEndSchema } from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import { StreamKind } from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import { ResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { CreateWorkItemResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import { WorkItemSchema } from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  encodeProtoJsonFrame,
  protoJsonFrameByteLength,
  protoJsonResponseFrameByteLength,
  protoJsonStreamEventFrameByteLength,
  protoJsonSuccessResponseFrameByteLength,
} from "./proto-json-frame-codec.ts";

test("retained stream sizing uses the exact codec and worst legal wrapper width", () => {
  const event = create(EventEnvelopeSchema, {
    stream: {
      kind: StreamKind.BOARD_EVENTS,
      scopeUid: "spc_018f0000000070008000000000000000",
    },
    seq: (1n << 64n) - 2n,
    emittedAt: create(TimestampSchema, {
      seconds: 253_402_300_799n,
      nanos: 999_999_999,
    }),
    participantUid: "prt_018f0000000070008000000000000000",
    event: {
      case: "end",
      value: create(StreamEndSchema, {
        reason: "<>&\"\\\n🙂",
      }),
    },
  });
  const retainedMaximum = protoJsonStreamEventFrameByteLength(event);
  const maximumWrapper = create(FrameSchema, {
    frameUid: "frm_018f0000000070008000000000000000",
    sentAt: create(TimestampSchema, {
      seconds: 253_402_300_799n,
      nanos: 999_999_999,
    }),
    kind: { case: "streamEvent", value: event },
  });
  expect(protoJsonFrameByteLength(maximumWrapper)).toBe(retainedMaximum);
  expect(new TextEncoder().encode(encodeProtoJsonFrame(maximumWrapper)).byteLength)
    .toBe(retainedMaximum);

  for (const sentAt of [
    create(TimestampSchema, { seconds: -62_135_596_800n }),
    create(TimestampSchema, { seconds: 1_752_494_400n }),
    create(TimestampSchema, {
      seconds: 253_402_300_799n,
      nanos: 1_000_000,
    }),
  ]) {
    expect(protoJsonFrameByteLength(create(FrameSchema, {
      frameUid: "frm_ffffffffffff7fffafffffffffffffff",
      sentAt,
      kind: { case: "streamEvent", value: event },
    }))).toBeLessThanOrEqual(retainedMaximum);
  }
});

test("proto-JSON frame sizing counts escaped UTF-8 bytes rather than characters", () => {
  const frame = create(FrameSchema, {
    frameUid: "frm_018f0000000070008000000000000000",
    sentAt: create(TimestampSchema, { seconds: 1_752_494_400n }),
    kind: {
      case: "streamEvent",
      value: create(EventEnvelopeSchema, {
        stream: {
          kind: StreamKind.BOARD_EVENTS,
          scopeUid: "spc_018f0000000070008000000000000000",
        },
        seq: 1n,
        emittedAt: create(TimestampSchema, {
          seconds: 1_752_494_400n,
        }),
        event: {
          case: "end",
          value: create(StreamEndSchema, {
            reason: "🙂\n\"",
          }),
        },
      }),
    },
  });
  const json = encodeProtoJsonFrame(frame);
  expect(protoJsonFrameByteLength(frame))
    .toBe(new TextEncoder().encode(json).byteLength);
  expect(protoJsonFrameByteLength(frame)).toBeGreaterThan(json.length);
});

test("response sizing includes the expanded Any payload and worst legal wrapper", () => {
  const payload = create(CreateWorkItemResponseSchema, {
    workItem: create(WorkItemSchema, {
      workItemUid: "wrk_018f0000000070008000000000000000",
      title: "<>&\"\\\n🙂",
      revisionCount: (1n << 64n) - 1n,
    }),
  });
  const response = create(ResponseSchema, {
    requestUid: "req_ffffffffffff7fffafffffffffffffff",
    result: {
      case: "payload",
      value: anyPack(CreateWorkItemResponseSchema, payload),
    },
  });
  const sized = protoJsonSuccessResponseFrameByteLength(
    CreateWorkItemResponseSchema,
    payload,
  );
  expect(protoJsonResponseFrameByteLength(response)).toBe(sized);

  const maximumWrapper = create(FrameSchema, {
    frameUid: "frm_018f0000000070008000000000000000",
    sentAt: create(TimestampSchema, {
      seconds: 253_402_300_799n,
      nanos: 999_999_999,
    }),
    kind: { case: "response", value: response },
  });
  expect(protoJsonFrameByteLength(maximumWrapper)).toBe(sized);
  expect(encodeProtoJsonFrame(maximumWrapper)).toContain(
    "type.googleapis.com/spaces.v1.CreateWorkItemResponse",
  );
});
