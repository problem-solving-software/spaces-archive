import { describe, expect, test } from "bun:test";
import type { DescMessage, MessageShape } from "@bufbuild/protobuf";
import { create, equals, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  AnySchema,
  DurationSchema,
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import {
  ErrorCode,
  ErrorSchema,
} from "../src/gen/spaces/v1/error_pb.ts";
import {
  EventEnvelopeSchema,
  ExtensionEventSchema,
} from "../src/gen/spaces/v1/event_envelope_pb.ts";
import {
  SpaceSchema,
  SpaceStatus,
} from "../src/gen/spaces/v1/identity_pb.ts";
import {
  GetSpaceRequestSchema,
  GetSpaceResponseSchema,
} from "../src/gen/spaces/v1/resources_pb.ts";
import {
  AuthCredentialSchema,
  CapabilityRequestSchema,
  CapabilitySchema,
  ClientHelloSchema,
  ClientInfoSchema,
  KeyProofSchema,
  LimitsSchema,
  PrincipalKind,
  PrincipalSchema,
  PublicSigningKeySchema,
  RequestSchema,
  ResponseSchema,
  ServerHelloSchema,
  SigningAlgorithm,
  WelcomeSchema,
} from "../src/gen/spaces/v1/session_pb.ts";
import {
  StreamGap_GapReason,
  StreamGapSchema,
  StreamRefSchema,
  StreamSelectorSchema,
  SubscribeAck_StreamAckSchema,
  SubscribeAckSchema,
  SubscribeRequestSchema,
  SubscribeResponseSchema,
  UnsubscribeRequestSchema,
  UnsubscribeResponseSchema,
} from "../src/gen/spaces/v1/stream_control_pb.ts";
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

type UnknownFieldFixture = {
  name: string;
  type: string;
  base_vector: string;
  field_number: number;
  wire_type: string;
  wire_hex: string;
  binary_hex_with_unknown: string;
};

type TransportFixture = {
  encoding: string;
  vectors: FixtureVector[];
  unknown_field_case: UnknownFieldFixture;
};

const fixture = (await Bun.file(
  new URL("../../../conformance/fixtures/v1/transport.json", import.meta.url),
).json()) as TransportFixture;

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

function hexBytes(hex: string): Uint8Array {
  return fromHex(hex);
}

const streamRef = create(StreamRefSchema, {
  scopeUid: "spc_018f0e7e2a0b7cc09f3b4d5e6f708205",
  kind: StreamKind.SPACE_LEDGER,
});

const spaceLedgerCapability = create(StreamCapabilitySchema, {
  kind: StreamKind.SPACE_LEDGER,
  deliveryClass: StreamDeliveryClass.LOSSLESS,
  retentionFloor: create(StreamRetentionFloorSchema, {
    mode: StreamRetentionMode.COMPLETE_HISTORY,
  }),
  maxQueueEvents: 128,
  maxQueueBytes: 1_048_576n,
});

const coreCapability = create(CapabilitySchema, {
  name: "spaces.core",
  version: 1,
  streams: [spaceLedgerCapability],
  limits: { max_page_size: 100n },
});

const limits = create(LimitsSchema, {
  maxFrameBytes: 1_048_576,
  pingInterval: create(DurationSchema, { seconds: 20n }),
  handshakeDeadline: create(DurationSchema, { seconds: 5n }),
  maxInflightRequests: 32,
  maxSubscriptions: 8,
});

const serverHello = create(ServerHelloSchema, {
  hostUid: "host_018f0e7e2a0b7cc09f3b4d5e6f708201",
  hostDisplayName: "Atlas",
  maxRevision: 1,
  minRevision: 1,
  capabilities: [coreCapability],
  authChallenge: hexBytes(
    "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
  ),
  limits,
  authSigningAlgorithms: [
    SigningAlgorithm.ED25519,
    SigningAlgorithm.P256_SHA256,
  ],
  hostSigningKey: create(PublicSigningKeySchema, {
    algorithm: SigningAlgorithm.ED25519,
    publicKey: hexBytes(
      "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
    ),
  }),
});

const clientHello = create(ClientHelloSchema, {
  revision: 1,
  client: create(ClientInfoSchema, {
    clientType: "spaces-cli",
    clientVersion: "1.2.3",
  }),
  requestedCapabilities: [
    create(CapabilityRequestSchema, { name: "spaces.core", version: 1 }),
  ],
  auth: create(AuthCredentialSchema, {
    credential: {
      case: "keyProof",
      value: create(KeyProofSchema, {
        principalKey: create(PublicSigningKeySchema, {
          algorithm: SigningAlgorithm.ED25519,
          publicKey: hexBytes(
            "202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f",
          ),
        }),
        signature: hexBytes(
          "404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f",
        ),
      }),
    },
  }),
});

const welcome = create(WelcomeSchema, {
  sessionUid: "ses_018f0e7e2a0b7cc09f3b4d5e6f708202",
  revision: 1,
  principal: create(PrincipalSchema, {
    principalUid: "pri_018f0e7e2a0b7cc09f3b4d5e6f708203",
    kind: PrincipalKind.HUMAN,
    displayName: "Fixture Owner",
  }),
  grantedCapabilities: [coreCapability],
  limits,
});

const getSpaceRequestPayload = create(GetSpaceRequestSchema, {
  spaceUid: streamRef.scopeUid,
});

const request = create(RequestSchema, {
  requestUid: "req_018f0e7e2a0b7cc09f3b4d5e6f708204",
  method: "spaces.v1.SpaceService.GetSpace",
  payload: create(AnySchema, {
    typeUrl: "type.googleapis.com/spaces.v1.GetSpaceRequest",
    value: toBinary(GetSpaceRequestSchema, getSpaceRequestPayload, {
      writeUnknownFields: false,
    }),
  }),
  deadline: create(DurationSchema, {
    seconds: 3n,
    nanos: 250_000_000,
  }),
});

const getSpaceResponsePayload = create(GetSpaceResponseSchema, {
  space: create(SpaceSchema, {
    spaceUid: streamRef.scopeUid,
    name: "Replay Lab",
    status: SpaceStatus.ACTIVE,
    defaultThreadUid: "thr_018f0e7e2a0b7cc09f3b4d5e6f708207",
    createdByParticipantUid: "prt_018f0e7e2a0b7cc09f3b4d5e6f708206",
    createdAt: create(TimestampSchema, { seconds: 1_700_000_900n }),
    updatedAt: create(TimestampSchema, { seconds: 1_700_000_950n }),
  }),
});

const successResponse = create(ResponseSchema, {
  requestUid: request.requestUid,
  result: {
    case: "payload",
    value: create(AnySchema, {
      typeUrl: "type.googleapis.com/spaces.v1.GetSpaceResponse",
      value: toBinary(GetSpaceResponseSchema, getSpaceResponsePayload, {
        writeUnknownFields: false,
      }),
    }),
  },
});

const retryableErrorResponse = create(ResponseSchema, {
  requestUid: "req_018f0e7e2a0b7cc09f3b4d5e6f708208",
  result: {
    case: "error",
    value: create(ErrorSchema, {
      code: ErrorCode.UNAVAILABLE,
      message: "host restarting",
      retryable: true,
      retryAfter: create(DurationSchema, {
        seconds: 2n,
        nanos: 500_000_000,
      }),
    }),
  },
});

const subscribeRequestPayload = create(SubscribeRequestSchema, {
  streams: [
    create(StreamSelectorSchema, {
      stream: streamRef,
      start: { case: "fromEarliest", value: true },
    }),
  ],
});

const subscribeStreamAck = create(SubscribeAck_StreamAckSchema, {
  stream: streamRef,
  accepted: true,
  lastSeq: 43n,
  retentionFloorSeq: 42n,
});

const subscribeRequest = create(RequestSchema, {
  requestUid: "req_018f0e7e2a0b7cc09f3b4d5e6f708209",
  method: "spaces.v1.StreamControlService.Subscribe",
  payload: create(AnySchema, {
    typeUrl: "type.googleapis.com/spaces.v1.SubscribeRequest",
    value: toBinary(SubscribeRequestSchema, subscribeRequestPayload, {
      writeUnknownFields: false,
    }),
  }),
});

const subscribeResponse = create(ResponseSchema, {
  requestUid: subscribeRequest.requestUid,
  result: {
    case: "payload",
    value: create(AnySchema, {
      typeUrl: "type.googleapis.com/spaces.v1.SubscribeResponse",
      value: toBinary(
        SubscribeResponseSchema,
        create(SubscribeResponseSchema, { streams: [subscribeStreamAck] }),
        { writeUnknownFields: false },
      ),
    }),
  },
});

const unsubscribeRequestPayload = create(UnsubscribeRequestSchema, {
  streams: [streamRef],
});

const unsubscribeRequest = create(RequestSchema, {
  requestUid: "req_018f0e7e2a0b7cc09f3b4d5e6f70820a",
  method: "spaces.v1.StreamControlService.Unsubscribe",
  payload: create(AnySchema, {
    typeUrl: "type.googleapis.com/spaces.v1.UnsubscribeRequest",
    value: toBinary(UnsubscribeRequestSchema, unsubscribeRequestPayload, {
      writeUnknownFields: false,
    }),
  }),
});

const unsubscribeResponse = create(ResponseSchema, {
  requestUid: unsubscribeRequest.requestUid,
  result: {
    case: "payload",
    value: create(AnySchema, {
      typeUrl: "type.googleapis.com/spaces.v1.UnsubscribeResponse",
      value: toBinary(
        UnsubscribeResponseSchema,
        create(UnsubscribeResponseSchema),
        { writeUnknownFields: false },
      ),
    }),
  },
});

const subscribeAck = create(SubscribeAckSchema, {
  streams: [subscribeStreamAck],
});

const retentionGap = create(EventEnvelopeSchema, {
  stream: streamRef,
  seq: 41n,
  emittedAt: create(TimestampSchema, { seconds: 1_700_001_000n }),
  event: {
    case: "gap",
    value: create(StreamGapSchema, {
      fromSeq: 1n,
      toSeq: 41n,
      reason: StreamGap_GapReason.RETENTION,
    }),
  },
});

function replayEnvelope(seq: 42n | 43n, nanos: number) {
  return create(EventEnvelopeSchema, {
    stream: streamRef,
    seq,
    emittedAt: create(TimestampSchema, {
      seconds: 1_700_000_959n + seq,
      nanos,
    }),
    participantUid: "prt_018f0e7e2a0b7cc09f3b4d5e6f708206",
    event: {
      case: "extension",
      value: create(ExtensionEventSchema, {
        extensionUri: `dev.spaceskit.fixture/replay/${seq}`,
      }),
    },
  });
}

const replay42 = replayEnvelope(42n, 100_000_000);
const replay43 = replayEnvelope(43n, 200_000_000);

const semantics = {
  serverHello: vector("server-hello").message,
  clientHello: vector("client-hello").message,
  welcome: vector("welcome").message,
  request: vector("request-get-space").message,
  successResponse: vector("response-success").message,
  retryableErrorResponse: vector("response-retryable-error").message,
  subscribeRequest: vector("request-subscribe-space-ledger").message,
  subscribeResponse: vector("response-subscribe-space-ledger").message,
  unsubscribeRequest: vector("request-unsubscribe-space-ledger").message,
  unsubscribeResponse: vector("response-unsubscribe-space-ledger").message,
  subscribeAck: vector("subscribe-ack-cold-start-floor").message,
  retentionGap: vector("event-initial-retention-gap").message,
  replay42: vector("event-replay-seq-42").message,
  replay43: vector("event-replay-seq-43").message,
};

function canonicalCase<Desc extends DescMessage>(
  name: string,
  typeName: string,
  schema: Desc,
  expected: MessageShape<Desc>,
  semantic: unknown,
): void {
  test(`matches and round-trips ${name}`, () => {
    const canonical = vector(name);
    expect(canonical.message).toEqual(semantic);
    expect([canonical.type, schema.typeName, expected.$typeName]).toEqual([
      typeName,
      typeName,
      typeName,
    ]);
    expect(
      toHex(toBinary(schema, expected, { writeUnknownFields: false })),
    ).toBe(canonical.canonical_binary_hex);

    const decoded = fromBinary(
      schema,
      fromHex(canonical.canonical_binary_hex),
      { readUnknownFields: false },
    );
    expect(equals(schema, decoded, expected)).toBe(true);
  });
}

describe("spaces canonical proto transport vectors", () => {
  test("declares exactly the v1 transport vector set", () => {
    expect(fixture.encoding).toBe("spaces.canonical-proto.v1");
    expect(fixture.vectors.map(({ name, type }) => ({ name, type }))).toEqual([
      { name: "server-hello", type: "spaces.v1.ServerHello" },
      { name: "client-hello", type: "spaces.v1.ClientHello" },
      { name: "welcome", type: "spaces.v1.Welcome" },
      { name: "request-get-space", type: "spaces.v1.Request" },
      { name: "response-success", type: "spaces.v1.Response" },
      { name: "response-retryable-error", type: "spaces.v1.Response" },
      { name: "request-subscribe-space-ledger", type: "spaces.v1.Request" },
      { name: "response-subscribe-space-ledger", type: "spaces.v1.Response" },
      { name: "request-unsubscribe-space-ledger", type: "spaces.v1.Request" },
      { name: "response-unsubscribe-space-ledger", type: "spaces.v1.Response" },
      {
        name: "subscribe-ack-cold-start-floor",
        type: "spaces.v1.SubscribeAck",
      },
      {
        name: "event-initial-retention-gap",
        type: "spaces.v1.EventEnvelope",
      },
      { name: "event-replay-seq-42", type: "spaces.v1.EventEnvelope" },
      { name: "event-replay-seq-43", type: "spaces.v1.EventEnvelope" },
    ]);
  });

  canonicalCase(
    "server-hello",
    "spaces.v1.ServerHello",
    ServerHelloSchema,
    serverHello,
    semantics.serverHello,
  );
  canonicalCase(
    "client-hello",
    "spaces.v1.ClientHello",
    ClientHelloSchema,
    clientHello,
    semantics.clientHello,
  );
  canonicalCase(
    "welcome",
    "spaces.v1.Welcome",
    WelcomeSchema,
    welcome,
    semantics.welcome,
  );
  canonicalCase(
    "request-get-space",
    "spaces.v1.Request",
    RequestSchema,
    request,
    semantics.request,
  );
  canonicalCase(
    "response-success",
    "spaces.v1.Response",
    ResponseSchema,
    successResponse,
    semantics.successResponse,
  );
  canonicalCase(
    "response-retryable-error",
    "spaces.v1.Response",
    ResponseSchema,
    retryableErrorResponse,
    semantics.retryableErrorResponse,
  );
  canonicalCase(
    "request-subscribe-space-ledger",
    "spaces.v1.Request",
    RequestSchema,
    subscribeRequest,
    semantics.subscribeRequest,
  );
  canonicalCase(
    "response-subscribe-space-ledger",
    "spaces.v1.Response",
    ResponseSchema,
    subscribeResponse,
    semantics.subscribeResponse,
  );
  canonicalCase(
    "request-unsubscribe-space-ledger",
    "spaces.v1.Request",
    RequestSchema,
    unsubscribeRequest,
    semantics.unsubscribeRequest,
  );
  canonicalCase(
    "response-unsubscribe-space-ledger",
    "spaces.v1.Response",
    ResponseSchema,
    unsubscribeResponse,
    semantics.unsubscribeResponse,
  );
  canonicalCase(
    "subscribe-ack-cold-start-floor",
    "spaces.v1.SubscribeAck",
    SubscribeAckSchema,
    subscribeAck,
    semantics.subscribeAck,
  );
  canonicalCase(
    "event-initial-retention-gap",
    "spaces.v1.EventEnvelope",
    EventEnvelopeSchema,
    retentionGap,
    semantics.retentionGap,
  );
  canonicalCase(
    "event-replay-seq-42",
    "spaces.v1.EventEnvelope",
    EventEnvelopeSchema,
    replay42,
    semantics.replay42,
  );
  canonicalCase(
    "event-replay-seq-43",
    "spaces.v1.EventEnvelope",
    EventEnvelopeSchema,
    replay43,
    semantics.replay43,
  );

  test("correlates and types stream-control request and response payloads", () => {
    expect(serverHello.capabilities[0]?.limits["max_page_size"]).toBe(100n);
    expect(welcome.grantedCapabilities[0]?.limits["max_page_size"]).toBe(100n);

    expect(subscribeRequest.method).toBe("spaces.v1.StreamControlService.Subscribe");
    expect(subscribeResponse.requestUid).toBe(subscribeRequest.requestUid);
    expect(
      fromBinary(SubscribeRequestSchema, subscribeRequest.payload!.value)
        .streams[0]?.start,
    ).toEqual({ case: "fromEarliest", value: true });
    const subscribeResult = subscribeResponse.result;
    expect(subscribeResult.case).toBe("payload");
    if (subscribeResult.case !== "payload") throw new Error("missing subscribe payload");
    expect(
      fromBinary(SubscribeResponseSchema, subscribeResult.value.value).streams[0],
    ).toEqual(subscribeStreamAck);

    expect(unsubscribeRequest.method).toBe(
      "spaces.v1.StreamControlService.Unsubscribe",
    );
    expect(unsubscribeResponse.requestUid).toBe(unsubscribeRequest.requestUid);
    expect(
      fromBinary(UnsubscribeRequestSchema, unsubscribeRequest.payload!.value).streams,
    ).toEqual([streamRef]);
    const unsubscribeResult = unsubscribeResponse.result;
    expect(unsubscribeResult.case).toBe("payload");
    if (unsubscribeResult.case !== "payload") {
      throw new Error("missing unsubscribe payload");
    }
    expect(unsubscribeResult.value.value).toHaveLength(0);
    expect(
      fromBinary(UnsubscribeResponseSchema, unsubscribeResult.value.value).$typeName,
    ).toBe("spaces.v1.UnsubscribeResponse");
  });

  test("preserves or ignores an unknown field as explicitly requested", () => {
    const unknown = fixture.unknown_field_case;
    const base = vector(unknown.base_vector);
    expect({
      name: unknown.name,
      type: unknown.type,
      field_number: unknown.field_number,
      wire_type: unknown.wire_type,
    }).toEqual({
      name: "response-success-field-127-varint",
      type: "spaces.v1.Response",
      field_number: 127,
      wire_type: "varint",
    });
    expect(unknown.binary_hex_with_unknown).toBe(
      `${base.canonical_binary_hex}${unknown.wire_hex}`,
    );

    const wire = fromHex(unknown.binary_hex_with_unknown);
    const preserved = fromBinary(ResponseSchema, wire);
    expect(preserved.$unknown?.map(({ no }) => no)).toEqual([127]);
    expect(toHex(toBinary(ResponseSchema, preserved))).toBe(
      unknown.binary_hex_with_unknown,
    );
    expect(
      toHex(
        toBinary(ResponseSchema, preserved, { writeUnknownFields: false }),
      ),
    ).toBe(base.canonical_binary_hex);

    const ignored = fromBinary(ResponseSchema, wire, {
      readUnknownFields: false,
    });
    expect(ignored.$unknown ?? []).toEqual([]);
    expect(toHex(toBinary(ResponseSchema, ignored))).toBe(
      base.canonical_binary_hex,
    );
    expect(equals(ResponseSchema, ignored, successResponse)).toBe(true);
  });
});
