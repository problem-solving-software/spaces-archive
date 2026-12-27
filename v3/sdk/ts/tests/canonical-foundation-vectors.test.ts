import { describe, expect, test } from "bun:test";
import { create, equals, fromBinary, toBinary } from "@bufbuild/protobuf";
import { DurationSchema, TimestampSchema } from "@bufbuild/protobuf/wkt";

import {
  ErrorCode,
  ErrorSchema,
} from "../src/gen/spaces/v1/error_pb.ts";
import {
  SpaceSchema,
  SpaceStatus,
} from "../src/gen/spaces/v1/identity_pb.ts";
import {
  StreamCapabilitySchema,
  StreamDeliveryClass,
  StreamKind,
  StreamRetentionFloorSchema,
  StreamRetentionMode,
} from "../src/gen/spaces/v1/stream_metadata_pb.ts";

type FixtureVector = {
  name: string;
  type: string;
  message: unknown;
  canonical_binary_hex: string;
};

type FoundationFixture = {
  encoding: string;
  vectors: FixtureVector[];
};

const fixture = (await Bun.file(
  new URL("../../../conformance/fixtures/v1/foundation.json", import.meta.url),
).json()) as FoundationFixture;

function vector(name: string): FixtureVector {
  const match = fixture.vectors.find((candidate) => candidate.name === name);
  if (match === undefined) {
    throw new Error(`Missing canonical fixture vector: ${name}`);
  }
  return match;
}

function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function fromHex(hex: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})+$/.test(hex)) {
    throw new Error(`Invalid canonical lowercase hex: ${hex}`);
  }
  return Uint8Array.fromHex(hex);
}

describe("spaces canonical proto foundation vectors", () => {
  test("declares exactly the v1 foundation vector set", () => {
    expect(fixture.encoding).toBe("spaces.canonical-proto.v1");
    expect(fixture.vectors.map(({ name, type }) => ({ name, type }))).toEqual([
      { name: "error-retryable-duration", type: "spaces.v1.Error" },
      { name: "space-all-fields", type: "spaces.v1.Space" },
      {
        name: "stream-capability-bounded",
        type: "spaces.v1.StreamCapability",
      },
    ]);
  });

  test("matches and round-trips spaces.v1.Error", () => {
    const expected = create(ErrorSchema, {
      code: ErrorCode.RESOURCE_EXHAUSTED,
      message: "retry later",
      retryable: true,
      retryAfter: create(DurationSchema, {
        seconds: 12n,
        nanos: 345_000_000,
      }),
    });
    const canonical = vector("error-retryable-duration");

    expect(canonical.message).toEqual({
      code: "ERROR_CODE_RESOURCE_EXHAUSTED",
      message: "retry later",
      retryable: true,
      retry_after: { seconds: "12", nanos: 345_000_000 },
      details: [],
    });
    expect(canonical.type).toBe("spaces.v1.Error");
    expect(ErrorSchema.typeName).toBe("spaces.v1.Error");
    expect(expected.$typeName).toBe("spaces.v1.Error");
    expect(
      toHex(toBinary(ErrorSchema, expected, { writeUnknownFields: false })),
    ).toBe(canonical.canonical_binary_hex);

    const decoded = fromBinary(
      ErrorSchema,
      fromHex(canonical.canonical_binary_hex),
      { readUnknownFields: false },
    );
    expect(decoded.$typeName).toBe("spaces.v1.Error");
    expect(equals(ErrorSchema, decoded, expected)).toBe(true);
  });

  test("matches and round-trips spaces.v1.Space", () => {
    const expected = create(SpaceSchema, {
      spaceUid: "spc_018f0e7e2a0b7cc09f3b4d5e6f708192",
      name: "Foundation α",
      status: SpaceStatus.ARCHIVED,
      defaultThreadUid: "thr_018f0e7e2a0b7cc09f3b4d5e6f708193",
      createdByParticipantUid: "prt_018f0e7e2a0b7cc09f3b4d5e6f708194",
      createdAt: create(TimestampSchema, {
        seconds: 1_700_000_000n,
        nanos: 123_456_789,
      }),
      updatedAt: create(TimestampSchema, {
        seconds: 1_700_000_123n,
      }),
      archivedAt: create(TimestampSchema, {
        seconds: 1_700_000_456n,
        nanos: 987_654_321,
      }),
    });
    const canonical = vector("space-all-fields");

    expect(canonical.message).toEqual({
      space_uid: "spc_018f0e7e2a0b7cc09f3b4d5e6f708192",
      name: "Foundation α",
      status: "SPACE_STATUS_ARCHIVED",
      default_thread_uid: "thr_018f0e7e2a0b7cc09f3b4d5e6f708193",
      created_by_participant_uid: "prt_018f0e7e2a0b7cc09f3b4d5e6f708194",
      created_at: { seconds: "1700000000", nanos: 123_456_789 },
      updated_at: { seconds: "1700000123", nanos: 0 },
      archived_at: { seconds: "1700000456", nanos: 987_654_321 },
    });
    expect(canonical.type).toBe("spaces.v1.Space");
    expect(SpaceSchema.typeName).toBe("spaces.v1.Space");
    expect(expected.$typeName).toBe("spaces.v1.Space");
    expect(
      toHex(toBinary(SpaceSchema, expected, { writeUnknownFields: false })),
    ).toBe(canonical.canonical_binary_hex);

    const decoded = fromBinary(
      SpaceSchema,
      fromHex(canonical.canonical_binary_hex),
      { readUnknownFields: false },
    );
    expect(decoded.$typeName).toBe("spaces.v1.Space");
    expect(equals(SpaceSchema, decoded, expected)).toBe(true);
  });

  test("matches and round-trips spaces.v1.StreamCapability", () => {
    const expected = create(StreamCapabilitySchema, {
      kind: StreamKind.TERMINAL_OUTPUT,
      deliveryClass: StreamDeliveryClass.LOSSY,
      retentionFloor: create(StreamRetentionFloorSchema, {
        mode: StreamRetentionMode.BOUNDED,
        minimumEvents: 2_048n,
        minimumBytes: 2_097_152n,
        minimumAge: create(DurationSchema, {
          seconds: 30n,
          nanos: 250_000_000,
        }),
      }),
      maxQueueEvents: 64,
      maxQueueBytes: 1_048_576n,
    });
    const canonical = vector("stream-capability-bounded");

    expect(canonical.message).toEqual({
      kind: "STREAM_KIND_TERMINAL_OUTPUT",
      delivery_class: "STREAM_DELIVERY_CLASS_LOSSY",
      retention_floor: {
        mode: "STREAM_RETENTION_MODE_BOUNDED",
        minimum_events: "2048",
        minimum_bytes: "2097152",
        minimum_age: { seconds: "30", nanos: 250_000_000 },
      },
      max_queue_events: 64,
      max_queue_bytes: "1048576",
    });
    expect(canonical.type).toBe("spaces.v1.StreamCapability");
    expect(StreamCapabilitySchema.typeName).toBe(
      "spaces.v1.StreamCapability",
    );
    expect(expected.$typeName).toBe("spaces.v1.StreamCapability");
    expect(
      toHex(
        toBinary(StreamCapabilitySchema, expected, {
          writeUnknownFields: false,
        }),
      ),
    ).toBe(canonical.canonical_binary_hex);

    const decoded = fromBinary(
      StreamCapabilitySchema,
      fromHex(canonical.canonical_binary_hex),
      { readUnknownFields: false },
    );
    expect(decoded.$typeName).toBe("spaces.v1.StreamCapability");
    expect(equals(StreamCapabilitySchema, decoded, expected)).toBe(true);
  });
});
