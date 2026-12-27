import { afterEach, expect, test } from "bun:test";
import { clone, create } from "@bufbuild/protobuf";
import { anyUnpack, TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  EvaluateGrantResponse_DenyCause,
  GrantDecision,
  GrantDenialSchema,
  GrantLevel,
  GrantScopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateGrantRequestSchema,
  RevokeGrantRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  StreamRefSchema,
  StreamSelectorSchema,
  SubscribeRequestSchema,
  SubscribeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import { StreamKind } from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import { ServerHelloSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  grantAuthorityClosers,
  grantAuthorityFixture,
} from "./host-router-grant-authority-helpers.ts";
import { authenticate, request, successPayload, uid } from "./host-router-helpers.ts";

afterEach(() => {
  for (const close of grantAuthorityClosers.splice(0).reverse()) close();
});

function fixture() {
  const effects: string[] = [];
  const f = grantAuthorityFixture(true, false, {
    adoptGrantExpiry: () => effects.push("adopt"),
    async deliverGrantExpiry() {
      effects.push("deliver");
      return [];
    },
  });
  let counter = 40_000;
  const grant = (
    decision: GrantDecision,
    expiresAt?: Date,
    capability = "core.grants/1",
  ) => {
    const outcome = f.coordinator.createGrant(
      create(CreateGrantRequestSchema, {
        ...f.actor,
        capability,
        level: capability === "core.grants/1" ? GrantLevel.READ : GrantLevel.EXECUTE,
        decision,
        scope: create(GrantScopeSchema, {
          scope: capability === "core.grants/1"
            ? { case: "hostWide", value: true }
            : { case: "spaceUid", value: f.spaceUid },
        }),
        reason: "Grant-audit subscription test",
        idempotencyKey: uid("idem", counter++),
        ...(expiresAt === undefined
          ? {}
          : {
              expiresAt: create(TimestampSchema, {
                seconds: BigInt(Math.floor(expiresAt.getTime() / 1_000)),
              }),
            }),
      }),
      f.ownerActor,
      () => uid("grt", counter++),
    );
    if (outcome.case !== "created") throw new Error("subscription grant setup failed");
    return outcome.result.response.grant!;
  };
  const subscribe = (
    scopeUid = f.identity.hostUid,
    start: "fromEarliest" | "fromNow" | bigint = "fromEarliest",
  ) => f.connection.handleRequest(
    request(
      uid("req", counter++),
      "spaces.v1.StreamControlService.Subscribe",
      SubscribeRequestSchema,
      create(SubscribeRequestSchema, {
        streams: [create(StreamSelectorSchema, {
          stream: create(StreamRefSchema, {
            kind: StreamKind.GRANT_AUDIT,
            scopeUid,
          }),
          start: typeof start === "bigint"
            ? { case: "resumeFromSeq", value: start }
            : { case: start, value: true },
        })],
      }),
    ),
  );
  return { ...f, effects, grant, subscribe, next: () => counter++ };
}

function ack(result: ReturnType<ReturnType<typeof fixture>["subscribe"]>) {
  return anyUnpack(successPayload(result), SubscribeResponseSchema)!.streams[0]!;
}

test("source-backed Grant-audit subscription preserves backpressure and replay order", () => {
  const f = fixture();
  f.grant(GrantDecision.ALLOW);
  const boundary = f.repository.grantAuditStreamBoundary(f.identity.hostUid);
  const events: EventEnvelope[] = [];
  let accepting = false;
  f.connection.attachEventSink((event) => {
    if (accepting) events.push(event);
    return accepting;
  });
  const result = f.subscribe();
  const streamAck = ack(result);
  expect(streamAck).toMatchObject({
    accepted: true,
    lastSeq: boundary.lastSequence,
    retentionFloorSeq: boundary.retentionFloorSequence,
  });
  expect(events).toEqual([]);
  result.afterResponse?.();
  expect(events).toEqual([]);
  expect(f.connection.subscriptionNextSequence(streamAck.stream!)).toBe(1n);
  accepting = true;
  f.connection.pumpSubscriptions();
  expect(events.map((event) => event.seq)).toEqual(
    Array.from({ length: Number(boundary.lastSequence) }, (_, index) => BigInt(index + 1)),
  );
  expect(events.every((event) => event.stream?.kind === StreamKind.GRANT_AUDIT &&
    event.stream.scopeUid === f.identity.hostUid)).toBe(true);
  expect(f.connection.subscriptionNextSequence(streamAck.stream!))
    .toBe(boundary.lastSequence + 1n);
  f.connection.pumpSubscriptions();
  expect(events).toHaveLength(Number(boundary.lastSequence));
});

test.each([GrantDecision.DENY, GrantDecision.PROMPT])(
  "Grant-audit subscription refuses raw %s without an Ask or activation",
  async (decision) => {
    const f = fixture();
    if (decision === GrantDecision.PROMPT) f.grant(decision);
    const before = f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence;
    const asks = (JSON.parse(f.rows()) as { asks: unknown[] }).asks;
    const events: EventEnvelope[] = [];
    f.connection.attachEventSink((event) => { events.push(event); return true; });
    const result = f.subscribe();
    const error = ack(result).error;
    expect(error?.code).toBe(ErrorCode.PERMISSION_DENIED);
    const denial = error?.details[0] === undefined
      ? undefined
      : anyUnpack(error.details[0], GrantDenialSchema);
    expect(denial).toMatchObject({
      decision,
      capability: "core.grants/1",
      requestedLevel: GrantLevel.READ,
      denyCause: decision === GrantDecision.PROMPT
        ? EvaluateGrantResponse_DenyCause.UNSPECIFIED
        : EvaluateGrantResponse_DenyCause.DEFAULT,
    });
    expect((JSON.parse(f.rows()) as { asks: unknown[] }).asks).toEqual(asks);
    expect(f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence)
      .toBe(before + 1n);
    expect(events).toEqual([]);
    expect(f.effects).toEqual(["adopt"]);
    await result.afterResponse?.();
    expect(f.effects).toEqual(["adopt", "deliver"]);
  },
);

test("Grant-audit subscription gives explicit DENY precedence over ALLOW", () => {
  const f = fixture();
  f.grant(GrantDecision.ALLOW);
  f.grant(GrantDecision.DENY);
  const result = f.subscribe();
  const error = ack(result).error;
  expect(error?.code).toBe(ErrorCode.PERMISSION_DENIED);
  expect(error?.details[0] === undefined ? undefined : anyUnpack(
    error.details[0], GrantDenialSchema,
  )).toMatchObject({
    decision: GrantDecision.DENY,
    denyCause: EvaluateGrantResponse_DenyCause.EXPLICIT,
  });
});

test("allowed fromEarliest captures expiry in the ack boundary and delivers after response", async () => {
  const f = fixture();
  const due = new Date(f.clock().getTime() + 2_000);
  f.grant(GrantDecision.ALLOW, due, "profile.work/1");
  f.grant(GrantDecision.ALLOW);
  f.setClock(due);
  const events: EventEnvelope[] = [];
  f.connection.attachEventSink((event) => { events.push(event); return true; });
  const result = f.subscribe();
  const accepted = ack(result);
  expect(accepted.accepted).toBe(true);
  expect(accepted.lastSeq).toBe(3n);
  expect(events).toEqual([]);
  expect(f.effects).toEqual(["adopt"]);
  await result.afterResponse?.();
  expect(events.map((event) => event.seq)).toEqual([1n, 2n, 3n]);
  expect(events[2]?.event.case).toBe("grantAudit");
  expect(events[2]?.event.case === "grantAudit" && events[2].event.value.kind.case)
    .toBe("grantExpired");
  expect(f.effects).toEqual(["adopt", "deliver"]);
});

test.each(["expired", "revoked", "disabled"] as const)(
  "fresh Grant-audit resume reauthorizes current %s authority",
  (change) => {
    const f = fixture();
    const due = new Date(f.clock().getTime() + 2_000);
    const permission = f.grant(
      GrantDecision.ALLOW,
      change === "expired" ? due : undefined,
    );
    const first = f.subscribe(f.identity.hostUid, "fromNow");
    const firstAck = ack(first);
    expect(firstAck.accepted).toBe(true);
    first.afterResponse?.();
    if (change === "expired") {
      f.setClock(due);
      f.grant(GrantDecision.ALLOW, undefined, "profile.work/1");
    } else if (change === "disabled") {
      f.security.disablePrincipal(f.actor.principalUid, {
        authorizationReference: "approved",
      });
    } else {
      f.repository.revokeGrantIdempotent(
        create(RevokeGrantRequestSchema, {
          grantUid: permission.grantUid,
          idempotencyKey: uid("idem", f.next()),
        }),
        f.ownerActor,
        create(TimestampSchema, { seconds: BigInt(Math.floor(due.getTime() / 1_000)) }),
        f.clock(),
      );
    }
    let resumed;
    try {
      resumed = authenticate(f.configuration, f.pair.privateKey).connection;
    } catch (error) {
      if (change !== "disabled") throw error;
      expect(String(error)).toContain(`authentication failed: ${ErrorCode.UNAUTHENTICATED}`);
      return;
    }
    const result = resumed.handleRequest(
      request(
        uid("req", f.next()),
        "spaces.v1.StreamControlService.Subscribe",
        SubscribeRequestSchema,
        create(SubscribeRequestSchema, {
          streams: [create(StreamSelectorSchema, {
            stream: create(StreamRefSchema, {
              kind: StreamKind.GRANT_AUDIT,
              scopeUid: f.identity.hostUid,
            }),
            start: { case: "resumeFromSeq", value: firstAck.lastSeq + 1n },
          })],
        }),
      ),
    );
    expect(ack(result).error?.code).toBe(
      change === "disabled" ? ErrorCode.UNAUTHENTICATED : ErrorCode.PERMISSION_DENIED,
    );
    resumed.close();
  },
);

test.each(["missing-expiry", "mismatched-coordinator"] as const)(
  "Grant-audit subscription fails closed for %s without ledger changes",
  (failure) => {
    const f = failure === "missing-expiry"
      ? grantAuthorityFixture(false, false)
      : grantAuthorityFixture(false, true, {
          adoptGrantExpiry() {},
          async deliverGrantExpiry() { return []; },
        });
    const before = f.rows();
    const result = f.connection.handleRequest(request(
      uid("req", 41_000),
      "spaces.v1.StreamControlService.Subscribe",
      SubscribeRequestSchema,
      create(SubscribeRequestSchema, { streams: [create(StreamSelectorSchema, {
        stream: create(StreamRefSchema, {
          kind: StreamKind.GRANT_AUDIT,
          scopeUid: f.identity.hostUid,
        }),
      })] }),
    ));
    const stream = anyUnpack(successPayload(result), SubscribeResponseSchema)!.streams[0]!;
    expect(stream.error?.code).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
    expect(f.rows()).toBe(before);
  },
);

test("mixed selectors keep valid Grant-audit stream independent of wrong Host scope", () => {
  const f = fixture();
  f.grant(GrantDecision.ALLOW);
  const events: EventEnvelope[] = [];
  f.connection.attachEventSink((event) => { events.push(event); return true; });
  const result = f.connection.handleRequest(request(
    uid("req", f.next()),
    "spaces.v1.StreamControlService.Subscribe",
    SubscribeRequestSchema,
    create(SubscribeRequestSchema, {
      streams: [
        create(StreamSelectorSchema, {
          stream: create(StreamRefSchema, {
            kind: StreamKind.GRANT_AUDIT,
            scopeUid: f.identity.hostUid,
          }),
          start: { case: "fromEarliest", value: true },
        }),
        create(StreamSelectorSchema, {
          stream: create(StreamRefSchema, {
            kind: StreamKind.GRANT_AUDIT,
            scopeUid: uid("host", 41_001),
          }),
          start: { case: "fromEarliest", value: true },
        }),
      ],
    }),
  ));
  const streams = anyUnpack(successPayload(result), SubscribeResponseSchema)!.streams;
  expect(streams[0]?.accepted).toBe(true);
  expect(streams[1]?.error?.code).toBe(ErrorCode.NOT_FOUND);
  expect(events).toEqual([]);
  result.afterResponse?.();
  expect(events).toHaveLength(1);
});

test("malformed, duplicate, zero-resume, and over-capacity selectors are side-effect free", () => {
  const f = fixture();
  const serverHello = clone(ServerHelloSchema, f.configuration.serverHello);
  serverHello.limits!.maxSubscriptions = 1;
  const limited = authenticate(
    { ...f.configuration, serverHello },
    f.pair.privateKey,
  ).connection;
  const before = f.rows();
  const malformed = limited.handleRequest(request(
    uid("req", f.next()),
    "spaces.v1.StreamControlService.Subscribe",
    SubscribeRequestSchema,
    create(SubscribeRequestSchema, {
      streams: [create(StreamSelectorSchema, {
        stream: create(StreamRefSchema, {
          kind: StreamKind.GRANT_AUDIT,
          scopeUid: f.identity.hostUid,
        }),
        start: { case: "resumeFromSeq", value: 0n },
      })],
    }),
  ));
  expect(malformed.response.result.case).toBe("error");
  expect(f.rows()).toBe(before);
  const duplicate = limited.handleRequest(request(
    uid("req", f.next()),
    "spaces.v1.StreamControlService.Subscribe",
    SubscribeRequestSchema,
    create(SubscribeRequestSchema, {
      streams: [
        create(StreamSelectorSchema, {
          stream: create(StreamRefSchema, {
            kind: StreamKind.GRANT_AUDIT,
            scopeUid: f.identity.hostUid,
          }),
        }),
        create(StreamSelectorSchema, {
          stream: create(StreamRefSchema, {
            kind: StreamKind.GRANT_AUDIT,
            scopeUid: f.identity.hostUid,
          }),
        }),
      ],
    }),
  ));
  expect(duplicate.response.result.case).toBe("error");
  expect(f.rows()).toBe(before);
  const over = limited.handleRequest(request(
    uid("req", f.next()),
    "spaces.v1.StreamControlService.Subscribe",
    SubscribeRequestSchema,
    create(SubscribeRequestSchema, {
      streams: Array.from({ length: 9 }, (_, index) => create(StreamSelectorSchema, {
        stream: create(StreamRefSchema, {
          kind: index === 0 ? StreamKind.GRANT_AUDIT : StreamKind.TRANSFER,
          scopeUid: index === 0 ? f.identity.hostUid : uid("trf", 41_100 + index),
        }),
      })),
    }),
  ));
  const overStreams = anyUnpack(successPayload(over), SubscribeResponseSchema)!.streams;
  expect(overStreams.some((stream) => stream.error?.code === ErrorCode.RESOURCE_EXHAUSTED)).toBe(true);
  expect(f.rows()).toBe(before);
  limited.close();
});

test("subscription boundary failure is returned without losing committed expiry delivery", async () => {
  const f = fixture();
  const due = new Date(f.clock().getTime() + 2_000);
  f.grant(GrantDecision.ALLOW, due, "profile.work/1");
  f.grant(GrantDecision.ALLOW);
  f.setClock(due);
  f.repository.grantAuditStreamBoundary = () => {
    throw new Error("injected boundary read failure");
  };
  const result = f.connection.handleRequest(request(
    uid("req", f.next()),
    "spaces.v1.StreamControlService.Subscribe",
    SubscribeRequestSchema,
    create(SubscribeRequestSchema, { streams: [create(StreamSelectorSchema, {
      stream: create(StreamRefSchema, {
        kind: StreamKind.GRANT_AUDIT,
        scopeUid: f.identity.hostUid,
      }),
    })] }),
  ));
  const stream = anyUnpack(successPayload(result), SubscribeResponseSchema)!.streams[0]!;
  expect(stream.error?.code).toBe(ErrorCode.FAILED_PRECONDITION);
  expect(f.effects).toEqual(["adopt"]);
  await result.afterResponse?.();
  expect(f.effects).toEqual(["adopt", "deliver"]);
});

test("an accepted subscription remains active after later caller authority loss", () => {
  const f = fixture();
  const due = new Date(f.clock().getTime() + 2_000);
  f.grant(GrantDecision.ALLOW, due);
  const events: EventEnvelope[] = [];
  f.connection.attachEventSink((event) => { events.push(event); return true; });
  const subscribed = f.subscribe(f.identity.hostUid, "fromNow");
  expect(ack(subscribed).accepted).toBe(true);
  subscribed.afterResponse?.();
  f.setClock(due);
  f.grant(GrantDecision.ALLOW, undefined, "profile.work/1");
  f.connection.pumpSubscriptions();
  expect(events.length).toBeGreaterThan(0);
});
