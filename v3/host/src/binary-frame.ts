import { fromBinary, toBinary } from "@bufbuild/protobuf";

import type {
  BinaryFrameHeader,
  StreamRef,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  BinaryFrameHeaderSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import { StreamKind } from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";

export const BINARY_FRAME_FORMAT_VERSION = 0x01;
export const BINARY_FRAME_PREFIX_BYTES = 5;
export const MAX_BINARY_FRAME_HEADER_BYTES = 4_096;

export type BinaryFrameErrorCategory = "framing" | "domain";

export type BinaryFrameErrorCode =
  | "FRAME_TOO_LARGE"
  | "TRUNCATED_PREFIX"
  | "UNSUPPORTED_VERSION"
  | "HEADER_TOO_LARGE"
  | "TRUNCATED_HEADER"
  | "INVALID_HEADER_PROTOBUF"
  | "UNKNOWN_HEADER_FIELD"
  | "MISSING_STREAM"
  | "INVALID_STREAM"
  | "ZERO_SEQUENCE"
  | "MISSING_CONTENT_TYPE";

export class BinaryFrameCodecError extends Error {
  override readonly name = "BinaryFrameCodecError";

  constructor(
    readonly category: BinaryFrameErrorCategory,
    readonly code: BinaryFrameErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export interface ParsedBinaryFrame {
  readonly header: BinaryFrameHeader;
  readonly payload: Uint8Array;
}

/** Encode the exact negotiated spec-01 binary-frame representation. */
export function encodeBinaryFrame(
  header: BinaryFrameHeader,
  payload: Uint8Array,
  maxFrameBytes: number,
): Uint8Array {
  requireMaxFrameBytes(maxFrameBytes);
  validateHeader(header);
  rejectUnknownFields(header);

  const headerBytes = toBinary(BinaryFrameHeaderSchema, header, {
    writeUnknownFields: false,
  });
  if (headerBytes.byteLength > MAX_BINARY_FRAME_HEADER_BYTES) {
    throw framingError(
      "HEADER_TOO_LARGE",
      `binary header is ${headerBytes.byteLength} bytes; maximum is ${MAX_BINARY_FRAME_HEADER_BYTES}`,
    );
  }

  const frameLength = BINARY_FRAME_PREFIX_BYTES + headerBytes.byteLength + payload.byteLength;
  if (frameLength > maxFrameBytes) {
    throw framingError(
      "FRAME_TOO_LARGE",
      `binary frame is ${frameLength} bytes; negotiated maximum is ${maxFrameBytes}`,
    );
  }

  const frame = new Uint8Array(frameLength);
  frame[0] = BINARY_FRAME_FORMAT_VERSION;
  new DataView(frame.buffer, frame.byteOffset, frame.byteLength).setUint32(
    1,
    headerBytes.byteLength,
    false,
  );
  frame.set(headerBytes, BINARY_FRAME_PREFIX_BYTES);
  frame.set(payload, BINARY_FRAME_PREFIX_BYTES + headerBytes.byteLength);
  return frame;
}

/** Parse and validate a complete negotiated spec-01 binary frame. */
export function parseBinaryFrame(
  frame: Uint8Array,
  maxFrameBytes: number,
): ParsedBinaryFrame {
  requireMaxFrameBytes(maxFrameBytes);
  if (frame.byteLength > maxFrameBytes) {
    throw framingError(
      "FRAME_TOO_LARGE",
      `binary frame is ${frame.byteLength} bytes; negotiated maximum is ${maxFrameBytes}`,
    );
  }
  if (frame.byteLength < BINARY_FRAME_PREFIX_BYTES) {
    throw framingError("TRUNCATED_PREFIX", "binary frame prefix is truncated");
  }
  if (frame[0] !== BINARY_FRAME_FORMAT_VERSION) {
    throw framingError(
      "UNSUPPORTED_VERSION",
      `unsupported binary frame version ${frame[0]}`,
    );
  }

  const headerLength = new DataView(
    frame.buffer,
    frame.byteOffset,
    frame.byteLength,
  ).getUint32(1, false);
  if (headerLength > MAX_BINARY_FRAME_HEADER_BYTES) {
    throw framingError(
      "HEADER_TOO_LARGE",
      `binary header is ${headerLength} bytes; maximum is ${MAX_BINARY_FRAME_HEADER_BYTES}`,
    );
  }
  const payloadOffset = BINARY_FRAME_PREFIX_BYTES + headerLength;
  if (payloadOffset > frame.byteLength) {
    throw framingError("TRUNCATED_HEADER", "binary frame header is truncated");
  }

  const headerBytes = frame.subarray(BINARY_FRAME_PREFIX_BYTES, payloadOffset);
  let header: BinaryFrameHeader;
  try {
    header = fromBinary(BinaryFrameHeaderSchema, headerBytes, {
      readUnknownFields: true,
    });
  } catch (cause) {
    throw framingError(
      "INVALID_HEADER_PROTOBUF",
      "binary frame header is not valid protobuf",
      cause,
    );
  }
  rejectUnknownFields(header);

  validateHeader(header);

  return {
    header,
    payload: frame.slice(payloadOffset),
  };
}

function validateHeader(header: BinaryFrameHeader): void {
  if (header.stream === undefined) {
    throw domainError("MISSING_STREAM", "binary frame header requires a stream");
  }
  if (!validStreamRef(header.stream)) {
    throw domainError("INVALID_STREAM", "binary frame header stream is invalid");
  }
  if (header.seq === 0n) {
    throw domainError("ZERO_SEQUENCE", "binary frame sequence must be nonzero");
  }
  if (header.contentType.length === 0) {
    throw domainError(
      "MISSING_CONTENT_TYPE",
      "binary frame content_type must be nonempty",
    );
  }
}

function rejectUnknownFields(header: BinaryFrameHeader): void {
  if ((header.$unknown?.length ?? 0) !== 0 || (header.stream?.$unknown?.length ?? 0) !== 0) {
    throw framingError(
      "UNKNOWN_HEADER_FIELD",
      "binary frame header contains unknown protobuf fields",
    );
  }
}

function validStreamRef(stream: StreamRef): boolean {
  const prefix = streamPrefix(stream.kind);
  return prefix !== undefined && validUid(stream.scopeUid, prefix);
}

function streamPrefix(kind: StreamKind): string | undefined {
  switch (kind) {
    case StreamKind.SPACE_LEDGER:
    case StreamKind.BOARD_EVENTS:
    case StreamKind.MEMORY_EVENTS:
      return "spc";
    case StreamKind.GRANT_AUDIT:
    case StreamKind.ATTENTION:
      return "host";
    case StreamKind.TERMINAL_OUTPUT:
      return "trm";
    case StreamKind.VOICE_AUDIO:
      return "call";
    case StreamKind.TRANSFER:
      return "trf";
    case StreamKind.PROVIDER_CLIENT:
      return "ags";
    case StreamKind.UNSPECIFIED:
      return undefined;
  }
}

function validUid(value: string, prefix: string): boolean {
  const match = new RegExp(`^${prefix}_([0-9a-f]{32})$`).exec(value);
  if (match === null) return false;
  const tail = match[1]!;
  return tail[12] === "7" && ["8", "9", "a", "b"].includes(tail[16]!);
}

function requireMaxFrameBytes(value: number): void {
  if (!Number.isSafeInteger(value) || value < BINARY_FRAME_PREFIX_BYTES) {
    throw new TypeError("maxFrameBytes must be a safe integer large enough for the frame prefix");
  }
}

function framingError(
  code: BinaryFrameErrorCode,
  message: string,
  cause?: unknown,
): BinaryFrameCodecError {
  return new BinaryFrameCodecError(
    "framing",
    code,
    message,
    cause === undefined ? undefined : { cause },
  );
}

function domainError(
  code: BinaryFrameErrorCode,
  message: string,
): BinaryFrameCodecError {
  return new BinaryFrameCodecError("domain", code, message);
}
