import { create, toBinary } from "@bufbuild/protobuf";
import { describe, expect, test } from "bun:test";

import {
  BinaryFrameHeaderSchema,
  StreamRefSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import { StreamKind } from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import {
  BinaryFrameCodecError,
  encodeBinaryFrame,
  parseBinaryFrame,
} from "./binary-frame.ts";
import type { BinaryFrameErrorCode } from "./binary-frame.ts";

const transferUid = "trf_00000000000070008000000000000001";
const maxFrameBytes = 8_192;

function header(overrides: {
  scopeUid?: string;
  kind?: StreamKind;
  seq?: bigint;
  contentType?: string;
} = {}) {
  return create(BinaryFrameHeaderSchema, {
    stream: create(StreamRefSchema, {
      scopeUid: overrides.scopeUid ?? transferUid,
      kind: overrides.kind ?? StreamKind.TRANSFER,
    }),
    seq: overrides.seq ?? 1n,
    contentType: overrides.contentType ?? "x",
  });
}

function frameWithHeaderBytes(headerBytes: Uint8Array, payload = new Uint8Array()): Uint8Array {
  const frame = new Uint8Array(5 + headerBytes.byteLength + payload.byteLength);
  frame[0] = 1;
  new DataView(frame.buffer).setUint32(1, headerBytes.byteLength, false);
  frame.set(headerBytes, 5);
  frame.set(payload, 5 + headerBytes.byteLength);
  return frame;
}

function expectCodecError(
  operation: () => unknown,
  category: "framing" | "domain",
  code: BinaryFrameErrorCode,
): void {
  try {
    operation();
    throw new Error("expected BinaryFrameCodecError");
  } catch (error) {
    expect(error).toBeInstanceOf(BinaryFrameCodecError);
    expect((error as BinaryFrameCodecError).category).toBe(category);
    expect((error as BinaryFrameCodecError).code).toBe(code);
  }
}

describe("spec 01 negotiated binary frame codec", () => {
  test("encodes the exact big-endian layout and round-trips opaque payload bytes", () => {
    const payload = Uint8Array.of(0xde, 0xad);
    const encoded = encodeBinaryFrame(header(), payload, maxFrameBytes);

    expect(Buffer.from(encoded).toString("hex")).toBe(
      "010000002f0a280a247472665f3030303030303030303030303730303038303030303030303030303030303031100810011a0178dead",
    );
    const parsed = parseBinaryFrame(encoded, maxFrameBytes);
    expect(parsed.header.stream?.scopeUid).toBe(transferUid);
    expect(parsed.header.stream?.kind).toBe(StreamKind.TRANSFER);
    expect(parsed.header.seq).toBe(1n);
    expect(parsed.header.contentType).toBe("x");
    expect(parsed.payload).toEqual(payload);
  });

  test("rejects truncated prefixes and headers", () => {
    expectCodecError(
      () => parseBinaryFrame(Uint8Array.of(1, 0, 0, 0), maxFrameBytes),
      "framing",
      "TRUNCATED_PREFIX",
    );
    expectCodecError(
      () => parseBinaryFrame(Uint8Array.of(1, 0, 0, 0, 1), maxFrameBytes),
      "framing",
      "TRUNCATED_HEADER",
    );
  });

  test("rejects unsupported versions and malformed protobuf", () => {
    expectCodecError(
      () => parseBinaryFrame(Uint8Array.of(2, 0, 0, 0, 0), maxFrameBytes),
      "framing",
      "UNSUPPORTED_VERSION",
    );
    expectCodecError(
      () => parseBinaryFrame(frameWithHeaderBytes(Uint8Array.of(0x0a, 0x02, 0x01)), maxFrameBytes),
      "framing",
      "INVALID_HEADER_PROTOBUF",
    );
  });

  test("enforces the 4 KiB header cap before reading the body", () => {
    const oversized = Uint8Array.of(1, 0, 0, 0x10, 0x01);
    expectCodecError(
      () => parseBinaryFrame(oversized, maxFrameBytes),
      "framing",
      "HEADER_TOO_LARGE",
    );

    expectCodecError(
      () => encodeBinaryFrame(header({ contentType: "x".repeat(4_096) }), new Uint8Array(), 10_000),
      "framing",
      "HEADER_TOO_LARGE",
    );
  });

  test("enforces the negotiated full-frame cap on encode and parse", () => {
    const encoded = encodeBinaryFrame(header(), Uint8Array.of(1, 2, 3), maxFrameBytes);
    expectCodecError(
      () => parseBinaryFrame(encoded, encoded.byteLength - 1),
      "framing",
      "FRAME_TOO_LARGE",
    );
    expectCodecError(
      () => encodeBinaryFrame(header(), Uint8Array.of(1, 2, 3), encoded.byteLength - 1),
      "framing",
      "FRAME_TOO_LARGE",
    );
  });

  test("rejects unknown fields but accepts valid protobuf field reordering", () => {
    const canonical = toBinary(BinaryFrameHeaderSchema, header(), {
      writeUnknownFields: false,
    });
    expectCodecError(
      () => parseBinaryFrame(frameWithHeaderBytes(Uint8Array.from([...canonical, 0x20, 0x01])), maxFrameBytes),
      "framing",
      "UNKNOWN_HEADER_FIELD",
    );
    const value = header();
    const reordered = Uint8Array.from([
      ...toBinary(BinaryFrameHeaderSchema, create(BinaryFrameHeaderSchema, {
        contentType: value.contentType,
      }), { writeUnknownFields: false }),
      ...toBinary(BinaryFrameHeaderSchema, create(BinaryFrameHeaderSchema, {
        seq: value.seq,
      }), { writeUnknownFields: false }),
      ...toBinary(BinaryFrameHeaderSchema, create(BinaryFrameHeaderSchema, {
        stream: value.stream,
      }), { writeUnknownFields: false }),
    ]);
    expect(parseBinaryFrame(frameWithHeaderBytes(reordered), maxFrameBytes).header)
      .toEqual(value);
  });

  test("separates invalid stream, sequence, and content domain errors", () => {
    expectCodecError(
      () => parseBinaryFrame(frameWithHeaderBytes(new Uint8Array()), maxFrameBytes),
      "domain",
      "MISSING_STREAM",
    );
    expectCodecError(
      () => parseBinaryFrame(frameWithHeaderBytes(toBinary(
        BinaryFrameHeaderSchema,
        header({ scopeUid: transferUid, kind: StreamKind.SPACE_LEDGER }),
        { writeUnknownFields: false },
      )), maxFrameBytes),
      "domain",
      "INVALID_STREAM",
    );
    expectCodecError(
      () => parseBinaryFrame(frameWithHeaderBytes(toBinary(
        BinaryFrameHeaderSchema,
        header({ seq: 0n }),
        { writeUnknownFields: false },
      )), maxFrameBytes),
      "domain",
      "ZERO_SEQUENCE",
    );
    expectCodecError(
      () => parseBinaryFrame(frameWithHeaderBytes(toBinary(
        BinaryFrameHeaderSchema,
        header({ contentType: "" }),
        { writeUnknownFields: false },
      )), maxFrameBytes),
      "domain",
      "MISSING_CONTENT_TYPE",
    );
  });
});
