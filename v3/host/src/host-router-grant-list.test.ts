import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { create } from "@bufbuild/protobuf";
import { anyUnpack, TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  GrantDecision, GrantDenialSchema, GrantLevel, GrantScopeSchema, EvaluateGrantResponse_DenyCause,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { CreateGrantRequestSchema, ListGrantsRequestSchema, ListGrantsResponseSchema, RevokeGrantRequestSchema, type ListGrantsRequest } from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { grantAuthorityFixture, grantAuthorityClosers } from "./host-router-grant-authority-helpers.ts";
import { request, successPayload, uid } from "./host-router-helpers.ts";

afterEach(() => { for (const close of grantAuthorityClosers.splice(0).reverse()) close(); });

test.each(["missingExpiryOwner", "mismatchedCoordinator"] as const)(
  "ListGrants rejects %s despite a permissive generic authorization callback", (failure) => {
    const f = grantAuthorityFixture(false, failure === "mismatchedCoordinator",
      failure === "missingExpiryOwner" ? undefined : {
        adoptGrantExpiry() {}, async deliverGrantExpiry() { return []; },
      });
    const before = f.rows();
    const result = f.connection.handleRequest(request(uid("req", 34_990),
      "spaces.v1.GrantService.ListGrants", ListGrantsRequestSchema, create(ListGrantsRequestSchema)));
    expect(result.response.result.case === "error" && result.response.result.value.code)
      .toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
    expect(f.rows()).toBe(before);
    expect(result.afterResponse).toBeUndefined();
  },
);

function fixture(asHosted = false) {
  const effects: string[] = [];
  const f = grantAuthorityFixture(asHosted, false, {
    adoptGrantExpiry: () => { effects.push("adopt"); },
    deliverGrantExpiry: async () => { effects.push("deliver"); return []; },
  });
  let nextUid = 34_000;
  const target = (decision = GrantDecision.ALLOW, expiresAt?: Date, reason = "list target") => {
    const created = f.coordinator.createGrant(create(CreateGrantRequestSchema, {
      ...f.actor, capability: "profile.work/1", level: GrantLevel.EXECUTE, decision,
      scope: create(GrantScopeSchema, { scope: { case: "spaceUid", value: f.spaceUid } }),
      reason, idempotencyKey: uid("idem", nextUid++),
      ...(expiresAt === undefined ? {} : { expiresAt: create(TimestampSchema, { seconds: BigInt(expiresAt.getTime() / 1_000) }) }),
    }), f.ownerActor, () => uid("grt", nextUid++));
    if (created.case !== "created") throw new Error("fixture target refused");
    return created.result.response.grant!;
  };
  const permission = (decision = GrantDecision.ALLOW, expiresAt?: Date, spaceUid?: string) => {
    const result = f.coordinator.createGrant(create(CreateGrantRequestSchema, {
      ...f.actor, capability: "core.grants/1", level: GrantLevel.READ, decision,
      scope: create(GrantScopeSchema, { scope: spaceUid === undefined
        ? { case: "hostWide", value: true } : { case: "spaceUid", value: spaceUid } }),
      reason: "list caller", idempotencyKey: uid("idem", nextUid++),
      ...(expiresAt === undefined ? {} : { expiresAt: create(TimestampSchema, { seconds: BigInt(expiresAt.getTime() / 1_000) }) }),
    }), f.ownerActor, () => uid("grt", nextUid++));
    if (result.case !== "created") throw new Error("fixture caller authority refused");
    return result.result.response.grant!;
  };
  const list = (input: Partial<Omit<ListGrantsRequest, "$typeName">> = {}) => f.connection.handleRequest(request(
    uid("req", nextUid++), "spaces.v1.GrantService.ListGrants", ListGrantsRequestSchema,
    create(ListGrantsRequestSchema, input),
  ));
  return { ...f, list, target, permission, effects };
}

test("ListGrants uses current source-backed caller authority and audits refusal", () => {
  const f = fixture(true);
  f.target();
  const before = f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence;
  const result = f.list({ principalUid: f.ownerActor.principalUid, participantUid: f.ownerActor.participantUid });
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("unprivileged list admitted");
  expect(result.response.result.value.code).toBe(ErrorCode.PERMISSION_DENIED);
  expect(anyUnpack(result.response.result.value.details[0]!, GrantDenialSchema))
    .toMatchObject({ capability: "core.grants/1", requestedLevel: GrantLevel.READ,
      decision: GrantDecision.DENY, denyCause: EvaluateGrantResponse_DenyCause.DEFAULT });
  expect(f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence).toBe(before + 1n);
  expect(f.effects).toEqual(["adopt"]);
});

test("ListGrants coordinator catches up a disabled Principal source before authorizing", () => {
  const f = fixture(true);
  f.permission();
  const previousHead = f.repository.principalAuthorizationMirrorHead();
  f.security.disablePrincipal(f.actor.principalUid, { authorizationReference: "approved" });
  expect(f.security.principalAuthorizationHead()).not.toEqual(previousHead);
  const result = f.coordinator.listGrants({
    decisions: [GrantDecision.ALLOW, GrantDecision.PROMPT, GrantDecision.DENY],
    includeRevoked: false, limit: 10,
  }, f.actor);
  expect(result.case).toBe("denied");
  expect(f.repository.principalAuthorizationMirrorHead()).toEqual(f.security.principalAuthorizationHead());
  expect(result.grantAuditEnvelopes).toHaveLength(1);
  const audit = result.grantAuditEnvelopes[0]!;
  if (audit.event.case !== "grantAudit" || audit.event.value.kind.case !== "evaluationDenied") {
    throw new Error("missing caller refusal audit");
  }
  expect(audit.event.value.kind.value.context).toMatchObject({
    ...f.actor, capability: "core.grants/1", level: GrantLevel.READ,
  });
});

test("ListGrants rejects an actor Participant owned by a different Principal before expiry", () => {
  const f = fixture();
  const due = new Date(f.clock().getTime() + 2_000);
  f.target(GrantDecision.ALLOW, due);
  f.setClock(due);
  const before = f.rows();
  expect(() => f.repository.listGrantsEnforced({
    decisions: [GrantDecision.ALLOW], includeRevoked: false, limit: 10,
  }, { ...f.ownerActor, participantUid: f.actor.participantUid })).toThrow("ownership is invalid");
  expect(f.rows()).toBe(before);
});

test("ListGrants PROMPT is refused before missing Space lookup and creates no Ask", () => {
  const f = fixture(true);
  f.permission(GrantDecision.PROMPT);
  const beforeAsks = (JSON.parse(f.rows()) as { asks: unknown[] }).asks;
  const result = f.list({ spaceUid: uid("spc", 34_900) });
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("prompted list admitted");
  expect(result.response.result.value.code).toBe(ErrorCode.PERMISSION_DENIED);
  const denial = anyUnpack(result.response.result.value.details[0]!, GrantDenialSchema)!;
  expect(denial.decision).toBe(GrantDecision.PROMPT);
  expect(denial.denyCause).toBe(EvaluateGrantResponse_DenyCause.UNSPECIFIED);
  expect(denial.askUid).toBeUndefined();
  expect((JSON.parse(f.rows()) as { asks: unknown[] }).asks).toEqual(beforeAsks);
});

test("ListGrants rolls back preceding expiry when refusal audit fails, with no adoption or delivery", () => {
  const f = fixture(true);
  const due = new Date(f.clock().getTime() + 2_000);
  f.target(GrantDecision.ALLOW, due);
  f.setClock(due);
  const db = new Database(f.ledgerPath, { strict: true });
  try {
    db.exec(`CREATE TRIGGER list_refusal_failure BEFORE INSERT ON grant_audit_records
      WHEN NEW.actor_principal_uid IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'injected refusal audit failure'); END`);
    const before = f.rows();
    const publications: unknown[] = [];
    const unsubscribe = f.repository.observeGrantAuditCommits((commit) => publications.push(commit));
    try {
      const result = f.list();
      expect(result.response.result.case).toBe("error");
      expect(f.rows()).toBe(before);
      expect(publications).toEqual([]);
      expect(f.effects).toEqual([]);
      expect(result.afterResponse).toBeUndefined();
    } finally { unsubscribe(); }
  } finally { db.close(false); }
});

test("ListGrants first-page high-water includes expiry and delivery follows response handoff", async () => {
  const f = fixture();
  const due = new Date(f.clock().getTime() + 2_000);
  const target = f.target(GrantDecision.ALLOW, due);
  const before = f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence;
  f.setClock(due);
  const result = f.list();
  const page = anyUnpack(successPayload(result), ListGrantsResponseSchema)!;
  expect(page.grants.map((grant) => grant.grantUid)).toEqual([target.grantUid]);
  expect(page.asOfSeq).toBe(before + 1n);
  expect(f.effects).toEqual(["adopt"]);
  await result.afterResponse?.();
  expect(f.effects).toEqual(["adopt", "deliver"]);
});

test("ListGrants historical continuation cannot retain expired caller access", () => {
  const f = fixture(true);
  const due = new Date(f.clock().getTime() + 2_000);
  f.permission(GrantDecision.ALLOW, due);
  f.target(GrantDecision.ALLOW);
  f.target(GrantDecision.PROMPT);
  const first = anyUnpack(successPayload(f.list({ limit: 1 })), ListGrantsResponseSchema)!;
  expect(first.nextCursor).toBeDefined();
  f.setClock(due);
  const result = f.list({ limit: 1, cursor: first.nextCursor! });
  expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.PERMISSION_DENIED);
});

test("ListGrants owner continuation retains historical target versions after a Grant update", () => {
  const f = fixture();
  f.target(GrantDecision.ALLOW);
  const original = f.target(GrantDecision.PROMPT);
  const first = anyUnpack(successPayload(f.list({ limit: 1 })), ListGrantsResponseSchema)!;
  expect(first.nextCursor).toBeDefined();
  f.target(GrantDecision.PROMPT, new Date(f.clock().getTime() + 5_000));
  const second = anyUnpack(successPayload(f.list({ limit: 1, cursor: first.nextCursor! })), ListGrantsResponseSchema)!;
  expect(second.asOfSeq).toBe(first.asOfSeq);
  expect(second.grants).toEqual([original]);
});

test.each(["revoked", "disabled"] as const)("ListGrants historical cursor does not preserve %s caller authority", (change) => {
  const f = fixture(true);
  const permission = f.permission();
  f.target(GrantDecision.ALLOW);
  f.target(GrantDecision.PROMPT);
  const first = anyUnpack(successPayload(f.list({ limit: 1 })), ListGrantsResponseSchema)!;
  expect(first.nextCursor).toBeDefined();
  if (change === "disabled") f.security.disablePrincipal(f.actor.principalUid, { authorizationReference: "approved" });
  else f.repository.revokeGrantIdempotent(create(RevokeGrantRequestSchema, {
    grantUid: permission.grantUid, idempotencyKey: uid("idem", 34_950),
  }), f.ownerActor, create(TimestampSchema, { seconds: BigInt(f.clock().getTime() / 1_000) + 1n }), f.clock());
  const result = f.list({ limit: 1, cursor: first.nextCursor! });
  expect(result.response.result.case === "error" && result.response.result.value.code)
    .toBe(change === "disabled" ? ErrorCode.UNAUTHENTICATED : ErrorCode.PERMISSION_DENIED);
});

test("ListGrants Space-scoped READ cannot authorize a Host-wide query", () => {
  const f = fixture(true);
  const authority = f.permission(GrantDecision.ALLOW, undefined, f.spaceUid);
  const target = f.target();
  const page = anyUnpack(successPayload(f.list({ spaceUid: f.spaceUid })), ListGrantsResponseSchema)!;
  expect(page.grants.map((grant) => grant.grantUid)).toEqual([authority.grantUid, target.grantUid]);
  const denied = f.list();
  expect(denied.response.result.case === "error" && denied.response.result.value.code).toBe(ErrorCode.PERMISSION_DENIED);
});

test("ListGrants frame shrinking retains the continuation and post-response expiry delivery", async () => {
  const f = fixture();
  const due = new Date(f.clock().getTime() + 2_000);
  f.target(GrantDecision.ALLOW, due, "a".repeat(530_000));
  f.target(GrantDecision.PROMPT, undefined, "b".repeat(530_000));
  f.setClock(due);
  const result = f.list();
  const page = anyUnpack(successPayload(result), ListGrantsResponseSchema)!;
  expect(page.grants).toHaveLength(1);
  expect(page.nextCursor).toBeDefined();
  expect(f.effects).toEqual(["adopt"]);
  await result.afterResponse?.();
  expect(f.effects).toEqual(["adopt", "deliver"]);
});

test("ListGrants authorized missing Space still returns and delivers complete observed expiry", async () => {
  const f = fixture();
  const due = new Date(f.clock().getTime() + 2_000);
  f.target(GrantDecision.ALLOW, due);
  f.setClock(due);
  const before = f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence;
  const result = f.list({ spaceUid: uid("spc", 34_999) });
  expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.NOT_FOUND);
  expect(f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence).toBe(before + 1n);
  expect(f.effects).toEqual(["adopt"]);
  await result.afterResponse?.();
  expect(f.effects).toEqual(["adopt", "deliver"]);
});

test.each(["oversizedRow", "brokenCursorOrder"] as const)(
  "ListGrants delivers committed expiry after %s response-shaping failure", async (failure) => {
    const f = fixture();
    const due = new Date(f.clock().getTime() + 2_000);
    const target = f.target(GrantDecision.ALLOW, due);
    f.target(GrantDecision.PROMPT);
    const before = f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence;
    const listGrants = f.coordinator.listGrants.bind(f.coordinator);
    // Only corrupt presentation data AFTER the real source-backed transaction commits.
    // Authority, expiry, and durable page selection still execute unchanged.
    f.coordinator.listGrants = (query, actor) => {
      const outcome = listGrants(query, actor);
      if (outcome.case !== "page") return outcome;
      return { ...outcome, page: { ...outcome.page,
        ...(failure === "brokenCursorOrder" ? { orders: [] }
          : { grants: outcome.page.grants.map((grant) => ({ ...grant, reason: "x".repeat(1_100_000) })) }),
      } };
    };
    f.setClock(due);
    const result = f.list({ limit: 1 });
    expect(result.response.result.case === "error" && result.response.result.value.code)
      .toBe(failure === "oversizedRow" ? ErrorCode.RESOURCE_EXHAUSTED : ErrorCode.FAILED_PRECONDITION);
    expect(f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence).toBe(before + 1n);
    expect(f.repository.findGrant(target.grantUid)).toBeDefined();
    expect(f.effects).toEqual(["adopt"]);
    await result.afterResponse?.();
    expect(f.effects).toEqual(["adopt", "deliver"]);
  },
);
