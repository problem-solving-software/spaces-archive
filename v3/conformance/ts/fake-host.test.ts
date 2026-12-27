import { describe, expect, test } from "bun:test";
import { clone, create, equals } from "@bufbuild/protobuf";
import { AnySchema, anyPack, anyUnpack } from "@bufbuild/protobuf/wkt";
import {
  AnswerCommitMode,
  AskKind,
  AskOptionSchema,
  SpaceLedgerEventSchema,
  ThreadSchema,
  ThreadUpdatedSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
  RaiseAskRequestSchema,
  RaiseAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  CreateSpaceRequestSchema,
  CreateSpaceResponseSchema,
  GetSpaceRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  CapabilityRequestSchema,
  ClientHelloSchema,
  RequestSchema,
  WelcomeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  StreamGap_GapReason,
  StreamSelectorSchema,
  SubscribeRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import { FakeHost } from "./fake-host.ts";
import {
  caseSpec04D3DispatchReplay,
  caseSpec04D10,
  caseSpec04D11,
  ConformanceRpcError,
  rpc,
} from "./coordination-surface-conformance.ts";
import { runScopedCoordinationCases } from "./scoped-coordination-conformance.ts";

const CREATE_SPACE_METHOD = "spaces.v1.SpaceService.CreateSpace";

function createSpaceRpc(
  requestUid: string,
  name = "Alpha",
  idempotencyKey = "rpc-create-space-1",
) {
  return create(RequestSchema, {
    requestUid,
    method: CREATE_SPACE_METHOD,
    payload: anyPack(
      CreateSpaceRequestSchema,
      create(CreateSpaceRequestSchema, { name, idempotencyKey }),
    ),
  });
}

function createSpace(host: FakeHost, key = "create-space-1") {
  const result = host.createSpace(
    create(CreateSpaceRequestSchema, {
      name: "Alpha",
      idempotencyKey: key,
    }),
  );
  expect(result.$typeName).toBe("spaces.v1.CreateSpaceResponse");
  if (result.$typeName !== "spaces.v1.CreateSpaceResponse") {
    throw new Error(`unexpected ${result.$typeName}`);
  }
  return result;
}

function appendThreadUpdate(host: FakeHost, spaceUid: string, title: string) {
  const space = host.readSpace(spaceUid);
  expect(space).toBeDefined();
  const thread = host.readThread(space!.defaultThreadUid);
  expect(thread).toBeDefined();
  const updated = clone(ThreadSchema, thread!);
  updated.title = title;
  const result = host.appendSpaceLedgerEvent(
    spaceUid,
    create(SpaceLedgerEventSchema, {
      event: {
        case: "threadUpdated",
        value: create(ThreadUpdatedSchema, { thread: updated }),
      },
    }),
  );
  expect(result.$typeName).toBe("spaces.v1.EventEnvelope");
  return result;
}

function subscribe(
  host: FakeHost,
  spaceUid: string,
  start:
    | { case: "fromNow"; value: boolean }
    | { case: "fromEarliest"; value: boolean }
    | { case: "resumeFromSeq"; value: bigint },
) {
  return host.subscribe(
    create(SubscribeRequestSchema, {
      streams: [
        create(StreamSelectorSchema, {
          stream: host.spaceLedgerRef(spaceUid),
          start,
        }),
      ],
    }),
  );
}

describe("FakeHost generated contract", () => {
  test("runs every scoped coordination case through the FakeHost endpoint", async () => {
    const host = new FakeHost();
    const results = await runScopedCoordinationCases({
      request: (request) => host.handleRequest(request),
    });
    expect(results.size).toBe(56);
    expect([...results].filter(([, result]) => result.status === "pass")
      .map(([id]) => id).sort()).toEqual([
        "06-C7", "10-U14",
      ].sort());
    expect([...results.values()].filter((result) => result.status === "finding"))
      .toHaveLength(54);
  });

  test("spec 04 D10 endpoint conformance: annotations and Thread resolution", async () => {
    const host = new FakeHost();
    await caseSpec04D10({ request: (request) => host.handleRequest(request) });
  });

  test("spec 04 D3 endpoint conformance: CreateDispatch idempotent replay", async () => {
    const host = new FakeHost();
    await caseSpec04D3DispatchReplay({ request: (request) => host.handleRequest(request) });
  });

  test("spec 04 D11 endpoint conformance: read cursor clamp and future rejection", async () => {
    const host = new FakeHost();
    await caseSpec04D11({ request: (request) => host.handleRequest(request) });
  });

  test("AnswerAsk rejects changed canonical input under a retained key", async () => {
    const host = new FakeHost();
    const endpoint = { request: (request: Parameters<FakeHost["handleRequest"]>[0]) =>
      host.handleRequest(request) };
    const space = createSpace(host, "answer-conflict-space").space!;
    const raised = await rpc(endpoint, "spaces.v1.AskService.RaiseAsk",
      RaiseAskRequestSchema, RaiseAskResponseSchema,
      create(RaiseAskRequestSchema, {
        spaceUid: space.spaceUid,
        threadUid: space.defaultThreadUid,
        kind: AskKind.QUESTION,
        prompt: "Choose",
        options: [
          create(AskOptionSchema, { optionKey: "yes", label: "Yes" }),
          create(AskOptionSchema, { optionKey: "no", label: "No" }),
        ],
        commitMode: AnswerCommitMode.FORK_RESUME,
        idempotencyKey: "answer-conflict-raise",
      }));
    const askUid = raised.ask!.askUid;
    await rpc(endpoint, "spaces.v1.AskService.AnswerAsk",
      AnswerAskRequestSchema, AnswerAskResponseSchema,
      create(AnswerAskRequestSchema, {
        askUid,
        selectedOptionKey: "yes",
        idempotencyKey: "answer-conflict",
      }));

    await expect(rpc(endpoint, "spaces.v1.AskService.AnswerAsk",
      AnswerAskRequestSchema, AnswerAskResponseSchema,
      create(AnswerAskRequestSchema, {
        askUid,
        selectedOptionKey: "no",
        idempotencyKey: "answer-conflict",
      }))).rejects.toEqual(expect.objectContaining({
        code: ErrorCode.INVALID_ARGUMENT,
      } satisfies Partial<ConformanceRpcError>));
  });

  test("routes generated CreateSpace Request/Response with idempotent replay", () => {
    const host = new FakeHost();
    const first = host.handleRequest(createSpaceRpc("req-first"));
    expect(first.requestUid).toBe("req-first");
    expect(first.result.case).toBe("payload");
    if (first.result.case !== "payload") {
      throw new Error(`unexpected ${first.result.case}`);
    }
    expect(first.result.value.typeUrl).toBe(
      "type.googleapis.com/spaces.v1.CreateSpaceResponse",
    );
    const firstPayload = anyUnpack(
      first.result.value,
      CreateSpaceResponseSchema,
    );
    expect(firstPayload?.space?.name).toBe("Alpha");

    const replay = host.handleRequest(createSpaceRpc("req-replay"));
    expect(replay.requestUid).toBe("req-replay");
    expect(replay.result.case).toBe("payload");
    if (replay.result.case !== "payload") {
      throw new Error(`unexpected ${replay.result.case}`);
    }
    const replayPayload = anyUnpack(
      replay.result.value,
      CreateSpaceResponseSchema,
    );
    expect(replayPayload).toBeDefined();
    expect(firstPayload).toBeDefined();
    expect(equals(CreateSpaceResponseSchema, firstPayload!, replayPayload!)).toBe(
      true,
    );
    expect(host.readSpaceLedger(firstPayload!.space!.spaceUid)).toHaveLength(1);

    const conflict = host.handleRequest(
      createSpaceRpc("req-conflict", "Different"),
    );
    expect(conflict.result.case).toBe("error");
    if (conflict.result.case !== "error") {
      throw new Error(`unexpected ${conflict.result.case}`);
    }
    expect(conflict.result.value.code).toBe(ErrorCode.INVALID_ARGUMENT);
  });

  test("rejects wrong Any type and malformed CreateSpace bytes", () => {
    const host = new FakeHost();
    const wrongType = host.handleRequest(
      create(RequestSchema, {
        requestUid: "req-wrong-type",
        method: CREATE_SPACE_METHOD,
        payload: anyPack(
          GetSpaceRequestSchema,
          create(GetSpaceRequestSchema, {
            spaceUid: "spc_018f0000000070008000000000000001",
          }),
        ),
      }),
    );
    expect(wrongType.result.case).toBe("error");
    if (wrongType.result.case !== "error") {
      throw new Error(`unexpected ${wrongType.result.case}`);
    }
    expect(wrongType.result.value.code).toBe(ErrorCode.INVALID_ARGUMENT);

    const malformed = host.handleRequest(
      create(RequestSchema, {
        requestUid: "req-malformed",
        method: CREATE_SPACE_METHOD,
        payload: create(AnySchema, {
          typeUrl: "type.googleapis.com/spaces.v1.CreateSpaceRequest",
          value: Uint8Array.of(0x0a),
        }),
      }),
    );
    expect(malformed.result.case).toBe("error");
    if (malformed.result.case !== "error") {
      throw new Error(`unexpected ${malformed.result.case}`);
    }
    expect(malformed.result.value.code).toBe(ErrorCode.INVALID_ARGUMENT);
  });

  test("returns generated capability-unavailable Error for unsupported method", () => {
    const host = new FakeHost();
    const response = host.handleRequest(
      create(RequestSchema, {
        requestUid: "req-unsupported",
        method: "spaces.v1.SpaceService.GetSpace",
        payload: anyPack(
          GetSpaceRequestSchema,
          create(GetSpaceRequestSchema, {
            spaceUid: "spc_018f0000000070008000000000000001",
          }),
        ),
      }),
    );

    expect(response.requestUid).toBe("req-unsupported");
    expect(response.result.case).toBe("error");
    if (response.result.case !== "error") {
      throw new Error(`unexpected ${response.result.case}`);
    }
    expect(response.result.value.code).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
    expect(response.result.value.retryable).toBe(false);
  });

  test("copies offered capability contracts into Welcome", () => {
    const host = new FakeHost();
    const offer = host.serverHello();
    const requested = offer.capabilities.map((capability) =>
      create(CapabilityRequestSchema, {
        name: capability.name,
        version: capability.version,
      })
    );

    const result = host.acceptClientHello(
      create(ClientHelloSchema, {
        revision: offer.maxRevision,
        requestedCapabilities: requested,
      }),
    );

    expect(result.$typeName).toBe("spaces.v1.Welcome");
    if (result.$typeName !== "spaces.v1.Welcome") {
      throw new Error(`unexpected ${result.$typeName}`);
    }
    expect(
      equals(
        WelcomeSchema,
        result,
        create(WelcomeSchema, {
          sessionUid: result.sessionUid,
          revision: offer.maxRevision,
          principal: result.principal,
          grantedCapabilities: offer.capabilities,
          limits: offer.limits,
        }),
      ),
    ).toBe(true);
  });

  test("returns the generated unsupported-revision Error", () => {
    const host = new FakeHost();
    const result = host.acceptClientHello(
      create(ClientHelloSchema, {
        revision: 2,
        requestedCapabilities: [],
      }),
    );

    expect(result.$typeName).toBe("spaces.v1.Error");
    if (result.$typeName !== "spaces.v1.Error") {
      throw new Error(`unexpected ${result.$typeName}`);
    }
    expect(equals(ErrorSchema, result, create(ErrorSchema, {
      code: ErrorCode.UNSUPPORTED_VERSION,
      message: "revision 2 is outside 1..1",
      retryable: false,
    }))).toBe(true);
  });

  test("creates Space, Main Thread, creator Participant, and ledger atomically with idempotency", () => {
    const host = new FakeHost();
    const first = createSpace(host);
    expect(first.$typeName).toBe("spaces.v1.CreateSpaceResponse");
    const space = first.space!;
    const thread = host.readThread(space.defaultThreadUid);
    const participants = host.readParticipants(space.spaceUid);
    const ledger = host.readSpaceLedger(space.spaceUid);

    expect(space.spaceUid).toMatch(/^spc_[0-9a-f]{32}$/);
    expect(space.defaultThreadUid).toMatch(/^thr_[0-9a-f]{32}$/);
    expect(thread?.spaceUid).toBe(space.spaceUid);
    expect(thread?.title).toBe("Main");
    expect(participants).toHaveLength(1);
    expect(participants[0]?.participantUid).toBe(space.createdByParticipantUid);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.seq).toBe(1n);
    expect(ledger[0]?.event.case).toBe("ledger");
    if (ledger[0]?.event.case === "ledger") {
      expect(ledger[0].event.value.event.case).toBe("threadCreated");
    }

    const same = createSpace(host);
    expect(same.$typeName).toBe("spaces.v1.CreateSpaceResponse");
    expect(equals(CreateSpaceResponseSchema, first, same)).toBe(true);
    expect(host.readSpaceLedger(space.spaceUid)).toHaveLength(1);

    const changed = host.createSpace(
      create(CreateSpaceRequestSchema, {
        name: "Different",
        idempotencyKey: "create-space-1",
      }),
    );
    expect(changed.$typeName).toBe("spaces.v1.Error");
    if (changed.$typeName !== "spaces.v1.Error") {
      throw new Error(`unexpected ${changed.$typeName}`);
    }
    expect(changed.code).toBe(ErrorCode.INVALID_ARGUMENT);
    expect(host.readSpaceLedger(space.spaceUid)).toHaveLength(1);
  });

  test("accepts from-now with atomic high-water and retention floor", () => {
    const host = new FakeHost();
    const created = createSpace(host);
    const spaceUid = created.space!.spaceUid;
    appendThreadUpdate(host, spaceUid, "Second");

    const [ack, replay] = subscribe(host, spaceUid, {
      case: "fromNow",
      value: true,
    });

    expect(ack.streams).toHaveLength(1);
    expect(ack.streams[0]?.accepted).toBe(true);
    expect(ack.streams[0]?.lastSeq).toBe(2n);
    expect(ack.streams[0]?.retentionFloorSeq).toBe(1n);
    expect(replay).toEqual([]);
  });

  test("emits one exact RETENTION gap before contiguous replay", () => {
    const host = new FakeHost();
    const created = createSpace(host);
    const spaceUid = created.space!.spaceUid;
    appendThreadUpdate(host, spaceUid, "Second");
    appendThreadUpdate(host, spaceUid, "Third");
    appendThreadUpdate(host, spaceUid, "Fourth");
    appendThreadUpdate(host, spaceUid, "Fifth");
    host.compactSpaceLedgerBefore(spaceUid, 3n);

    const [ack, replay] = subscribe(host, spaceUid, {
      case: "resumeFromSeq",
      value: 1n,
    });

    expect(ack.streams[0]?.lastSeq).toBe(5n);
    expect(ack.streams[0]?.retentionFloorSeq).toBe(3n);
    expect(replay.map((event) => event.seq)).toEqual([2n, 3n, 4n, 5n]);
    expect(replay[0]?.event.case).toBe("gap");
    if (replay[0]?.event.case === "gap") {
      expect(replay[0].event.value.fromSeq).toBe(1n);
      expect(replay[0].event.value.toSeq).toBe(2n);
      expect(replay[0].event.value.reason).toBe(
        StreamGap_GapReason.RETENTION,
      );
    }
    expect(replay.slice(1).every((event) => event.event.case === "ledger")).toBe(
      true,
    );
  });

  test("reconnects from cursor plus one without duplicates", () => {
    const host = new FakeHost();
    const created = createSpace(host);
    const spaceUid = created.space!.spaceUid;
    appendThreadUpdate(host, spaceUid, "Second");
    appendThreadUpdate(host, spaceUid, "Third");

    const [, initial] = subscribe(host, spaceUid, {
      case: "fromEarliest",
      value: true,
    });
    const cursor = initial.at(-1)!.seq;
    appendThreadUpdate(host, spaceUid, "Fourth");
    appendThreadUpdate(host, spaceUid, "Fifth");

    const [, resumed] = subscribe(host, spaceUid, {
      case: "resumeFromSeq",
      value: cursor + 1n,
    });

    expect(initial.map((event) => event.seq)).toEqual([1n, 2n, 3n]);
    expect(resumed.map((event) => event.seq)).toEqual([4n, 5n]);
    expect(
      new Set([...initial, ...resumed].map((event) => event.seq)).size,
    ).toBe(5);
  });
});
