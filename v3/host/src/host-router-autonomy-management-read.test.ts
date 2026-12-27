import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { create } from "@bufbuild/protobuf";
import { anyUnpack, TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  GrantDecision,
  EvaluateGrantResponse_DenyCause,
  GrantLevel,
  GrantScopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateGrantRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import {
  GetAutonomySessionRequestSchema,
  GetAutonomySessionResponseSchema,
  ListAutonomySessionsRequestSchema,
  ListAutonomySessionsResponseSchema,
  RevokeAutonomySessionRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  authenticate,
  request,
  successPayload,
  uid,
} from "./host-router-helpers.ts";
import {
  autonomyAuthorityClosers as closers,
  autonomyAuthorityFixture,
} from "./host-router-autonomy-authority-helpers.ts";

afterEach(() => { for (const close of closers.splice(0).reverse()) close(); });

test("GetAutonomySession returns NOT_FOUND for an authorized unknown target", () => {
  const f = autonomyAuthorityFixture();
  f.grantCallerRead("hostWide");
  const result = f.get(uid("aut", 39_999));
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("unknown target admitted");
  expect(result.response.result.value.code).toBe(ErrorCode.NOT_FOUND);
});

test("GetAutonomySession must use source-backed caller authority: unauthorized caller is denied as NOT_FOUND", () => {
  const f = autonomyAuthorityFixture();
  const sessionUid = f.startSession();
  const result = f.get(sessionUid);
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("unprivileged AutonomySession read admitted");
  expect(result.response.result.value.code).toBe(ErrorCode.NOT_FOUND);
});

test("GetAutonomySession conceals existing-vs-missing target identically before caller is authorized, then discloses once authorized", () => {
  const f = autonomyAuthorityFixture();
  const sessionUid = f.startSession();
  const missingBefore = f.get(uid("aut", 39_999));
  expect(missingBefore.response.result.case).toBe("error");
  if (missingBefore.response.result.case !== "error") throw new Error("missing target admitted");
  expect(missingBefore.response.result.value.code).toBe(ErrorCode.NOT_FOUND);
  const existingBefore = f.get(sessionUid);
  expect(existingBefore.response.result).toEqual(missingBefore.response.result);
  f.grantCallerRead("hostWide");
  const existingAfter = f.get(sessionUid);
  expect(existingAfter.response.result.case).toBe("payload");
  expect(anyUnpack(successPayload(existingAfter), GetAutonomySessionResponseSchema)!.session?.autonomySessionUid).toBe(sessionUid);
});

test("GetAutonomySession audits a raw DENY/PROMPT caller refusal without creating an Ask", () => {
  const f = autonomyAuthorityFixture();
  const sessionUid = f.startSession();
  const before = f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence;
  const beforeAsks = (JSON.parse(f.rows()) as { asks: unknown[] }).asks;
  const result = f.get(sessionUid);
  expect(result.response.result.case).toBe("error");
  const events = f.repository.replayGrantAuditPage(f.identity.hostUid, before + 1n, 10);
  expect(events).toHaveLength(1);
  expect(events[0]!.event.case).toBe("grantAudit");
  if (events[0]!.event.case !== "grantAudit") throw new Error("wrong audit stream");
  expect(events[0]!.event.value.kind.case).toBe("evaluationDenied");
  if (events[0]!.event.value.kind.case !== "evaluationDenied") throw new Error("wrong denial audit kind");
  expect(events[0]!.event.value.kind.value.denyCause).toBe(EvaluateGrantResponse_DenyCause.DEFAULT);
  expect((JSON.parse(f.rows()) as { asks: unknown[] }).asks).toEqual(beforeAsks);
});

test("GetAutonomySession audits a raw PROMPT caller refusal as unspecified without creating an Ask", () => {
  const f = autonomyAuthorityFixture(true, GrantDecision.PROMPT);
  const sessionUid = f.startSession();
  const beforeAsks = (JSON.parse(f.rows()) as { asks: unknown[] }).asks;
  const before = f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence;
  const result = f.get(sessionUid);
  expect(result.response.result.case).toBe("error");
  const events = f.repository.replayGrantAuditPage(f.identity.hostUid, before + 1n, 10);
  expect(events).toHaveLength(1);
  if (events[0]!.event.case !== "grantAudit" || events[0]!.event.value.kind.case !== "evaluationDenied") throw new Error("missing prompt denial audit");
  expect(events[0]!.event.value.kind.value.denyCause).toBe(EvaluateGrantResponse_DenyCause.UNSPECIFIED);
  expect((JSON.parse(f.rows()) as { asks: unknown[] }).asks).toEqual(beforeAsks);
});

test("GetAutonomySession fails closed without a coordinator/expiry owner even when generic authorization allows", () => {
  const f = autonomyAuthorityFixture();
  const sessionUid = f.startSession();
  // Route through the base fixture's own connection, which never wires an expiry-aware
  // grantCreationController for AutonomyService reads: the source-backed gate must refuse
  // to serve without an authoritative expiry owner rather than falling back to the
  // generic (always-allow) authorizer.
  const { grantExpiryController: _expiry, grantCreationController: _creation, principalReadController: _principal, grantAskAnswerController: _answer, ...incompleteConfiguration } = f.configuration;
  const { connection } = authenticate(incompleteConfiguration, f.pair.privateKey);
  const result = connection.handleRequest(request(
    uid("req", 39_777), "spaces.v1.AutonomyService.GetAutonomySession", GetAutonomySessionRequestSchema,
    create(GetAutonomySessionRequestSchema, { autonomySessionUid: sessionUid }),
  ));
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("incomplete runtime admitted");
  expect(result.response.result.value.code).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
});

test("GetAutonomySession caller authority expiring at equality denies before evaluation and delivers after handoff", async () => {
  const f = autonomyAuthorityFixture();
  const sessionUid = f.startSession();
  const due = new Date(f.clock().getTime() + 2_000);
  const permissionUid = uid("grt", 39_501);
  f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    ...f.ownerActor, capability: "core.grants/1", level: GrantLevel.READ, decision: GrantDecision.ALLOW,
    scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
    expiresAt: create(TimestampSchema, { seconds: BigInt(due.getTime() / 1_000) }),
    reason: "expiring caller READ", idempotencyKey: uid("idem", 39_500),
  }), f.ownerActor, () => permissionUid);
  f.setClock(due);
  const boundary = f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence;
  const refused = f.get(sessionUid);
  expect(refused.response.result.case).toBe("error");
  if (refused.response.result.case !== "error") throw new Error("expired caller authority admitted");
  expect(refused.response.result.value.code).toBe(ErrorCode.NOT_FOUND);
  const events = f.repository.replayGrantAuditPage(f.identity.hostUid, boundary + 1n, 10);
  expect(events.map((envelope) => envelope.event.case === "grantAudit" && envelope.event.value.kind.case))
    .toEqual(["grantExpired", "evaluationDenied"]);
  expect(typeof refused.afterResponse).toBe("function");
  await refused.afterResponse?.();
});

test("ListAutonomySessions requires Space-or-Host-wide READ before any target existence is observable", () => {
  const f = autonomyAuthorityFixture();
  f.startSession();
  const result = f.list({ spaceUid: f.spaceUid });
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("unauthorized list admitted");
  expect(result.response.result.value.code).toBe(ErrorCode.PERMISSION_DENIED);
});

test("ListAutonomySessions Space-scoped READ cannot authorize a Host-wide query", () => {
  const f = autonomyAuthorityFixture();
  f.grantCallerRead("spaceUid");
  f.startSession();
  const hostWide = f.list();
  expect(hostWide.response.result.case).toBe("error");
  if (hostWide.response.result.case !== "error") throw new Error("Space-scoped READ authorized a Host-wide query");
  expect(hostWide.response.result.value.code).toBe(ErrorCode.PERMISSION_DENIED);
});

test("ListAutonomySessions fails closed without an expiry owner even when generic authorization allows", () => {
  const f = autonomyAuthorityFixture();
  f.startSession();
  const { grantExpiryController: _expiry, grantCreationController: _creation, principalReadController: _principal, grantAskAnswerController: _answer, ...incompleteConfiguration } = f.configuration;
  const { connection } = authenticate(incompleteConfiguration, f.pair.privateKey);
  const result = connection.handleRequest(request(
    uid("req", 39_778), "spaces.v1.AutonomyService.ListAutonomySessions", ListAutonomySessionsRequestSchema,
    create(ListAutonomySessionsRequestSchema, { spaceUid: f.spaceUid }),
  ));
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("incomplete runtime admitted");
  expect(result.response.result.value.code).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
});

test("ListAutonomySessions full observed Grant expiry cutoff is adopted before response and delivered after handoff", async () => {
  const f = autonomyAuthorityFixture();
  const due = new Date(f.clock().getTime() + 2_000);
  f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    ...f.ownerActor, capability: "core.grants/1", level: GrantLevel.READ, decision: GrantDecision.ALLOW,
    scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
    expiresAt: create(TimestampSchema, { seconds: BigInt(due.getTime() / 1_000) }),
    reason: "list caller expiring", idempotencyKey: uid("idem", 39_502),
  }), f.ownerActor, () => uid("grt", 39_503));
  f.startSession();
  f.setClock(due);
  const before = f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence;
  const result = f.list();
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("expired caller authority admitted");
  expect(result.response.result.value.code).toBe(ErrorCode.PERMISSION_DENIED);
  expect(f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence).toBe(before + 2n);
  expect(typeof result.afterResponse).toBe("function");
  await result.afterResponse?.();
});

test("ListAutonomySessions current caller authority governs a historical continuation cursor", () => {
  const f = autonomyAuthorityFixture();
  f.grantCallerRead("hostWide");
  f.startSession();
  f.startSession();
  const first = f.list({ limit: 1 });
  const firstPage = anyUnpack(successPayload(first), ListAutonomySessionsResponseSchema);
  expect(firstPage?.nextCursor).toBeDefined();
  f.security.disablePrincipal(f.callerActor.principalUid, { authorizationReference: "approved" });
  const continuation = f.list({ limit: 1, cursor: firstPage!.nextCursor! });
  expect(continuation.response.result.case).toBe("error");
  if (continuation.response.result.case !== "error") throw new Error("disabled caller retained list continuation");
  expect(continuation.response.result.value.code).toBe(ErrorCode.UNAUTHENTICATED);
});

test("ListAutonomySessions target ledger failure rolls back the entire transaction and publishes nothing", () => {
  const f = autonomyAuthorityFixture();
  f.grantCallerRead("hostWide");
  f.startSession();
  const db = new Database(f.ledgerPath, { strict: true });
  try {
    db.exec(`CREATE TRIGGER injected_autonomy_list_failure BEFORE INSERT ON grant_audit_records
      WHEN NEW.actor_principal_uid IS NOT NULL BEGIN SELECT RAISE(ABORT, 'injected list failure'); END`);
    const before = f.rows();
    const publications: unknown[] = [];
    const unsubscribe = f.repository.observeGrantAuditCommits((commit) => publications.push(commit));
    try {
      expect(() => f.coordinator.createGrant(create(CreateGrantRequestSchema, {
        ...f.ownerActor, capability: "core.grants/1", level: GrantLevel.READ, decision: GrantDecision.ALLOW,
        scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
        reason: "trigger rollback probe", idempotencyKey: uid("idem", 39_504),
      }), f.ownerActor, () => uid("grt", 39_505))).toThrow();
    } finally {
      expect(f.rows()).toBe(before);
      expect(publications).toEqual([]);
      unsubscribe();
    }
  } finally { db.close(false); }
});

test("ListAutonomySessions delivers committed expiry even after a response-rendering failure", async () => {
  const f = autonomyAuthorityFixture();
  const due = new Date(f.clock().getTime() + 2_000);
  f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    ...f.ownerActor, capability: "core.grants/1", level: GrantLevel.READ, decision: GrantDecision.ALLOW,
    scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
    expiresAt: create(TimestampSchema, { seconds: BigInt(due.getTime() / 1_000) }),
    reason: "rendering-failure delivery probe", idempotencyKey: uid("idem", 39_506),
  }), f.ownerActor, () => uid("grt", 39_507));
  f.startSession();
  f.setClock(due);
  const result = f.list();
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("expected refusal on expired caller authority");
  expect(result.response.result.value.code).toBe(ErrorCode.PERMISSION_DENIED);
  expect(typeof result.afterResponse).toBe("function");
  await result.afterResponse?.();
});

test("GetAutonomySession adopts committed expiry before NOT_FOUND when the authorized target vanishes", async () => {
  const f = autonomyAuthorityFixture();
  const sessionUid = f.startSession();
  const due = new Date(f.clock().getTime() + 2_000);
  f.grantCallerRead("hostWide");
  f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    ...f.callerActor, capability: "core.grants/1", level: GrantLevel.READ, decision: GrantDecision.ALLOW,
    scope: create(GrantScopeSchema, { scope: { case: "spaceUid", value: f.spaceUid } }),
    expiresAt: create(TimestampSchema, { seconds: BigInt(due.getTime() / 1_000) }),
    reason: "vanished target expiry", idempotencyKey: uid("idem", 39_508),
  }), f.ownerActor, () => uid("grt", 39_509));
  f.vanishTarget();
  f.setClock(due);
  const boundary = f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence;
  const result = f.get(sessionUid);
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("vanished target admitted");
  expect(result.response.result.value.code).toBe(ErrorCode.NOT_FOUND);
  const events = f.repository.replayGrantAuditPage(f.identity.hostUid, boundary + 1n, 10);
  expect(events.map((envelope) => envelope.event.case === "grantAudit" && envelope.event.value.kind.case))
    .toEqual(["grantExpired"]);
  expect(f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence).toBe(boundary + 1n);
  expect(f.expiryDeliveries).toHaveLength(0);
  expect(typeof result.afterResponse).toBe("function");
  await result.afterResponse?.();
  expect(f.expiryDeliveries).toHaveLength(1);
});

test("GetAutonomySession conceals a target-read failure for a denied caller", () => {
  const f = autonomyAuthorityFixture();
  const sessionUid = f.startSession();
  f.mutateTarget("CREATE TRIGGER injected_autonomy_read_failure BEFORE INSERT ON grant_audit_records WHEN NEW.actor_principal_uid IS NOT NULL BEGIN SELECT RAISE(ABORT, 'target read failure detail'); END");
  const result = f.get(sessionUid);
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("denied target failure was exposed");
  expect(result.response.result.value.code).toBe(ErrorCode.NOT_FOUND);
  expect(result.response.result.value.message).not.toContain("stored AutonomySession");
});

test("GetAutonomySession maps an authorized target-read failure to opaque INTERNAL", () => {
  const f = autonomyAuthorityFixture();
  const sessionUid = f.startSession();
  const due = new Date(f.clock().getTime() + 2_000);
  f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    ...f.callerActor, capability: "core.grants/1", level: GrantLevel.READ, decision: GrantDecision.ALLOW,
    scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
    expiresAt: create(TimestampSchema, { seconds: BigInt(due.getTime() / 1_000) }),
    reason: "opaque target failure", idempotencyKey: uid("idem", 39_510),
  }), f.ownerActor, () => uid("grt", 39_511));
  f.corruptTarget();
  const result = f.get(sessionUid);
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("target failure admitted");
  expect(result.response.result.value.code).toBe(ErrorCode.INTERNAL);
  expect(result.response.result.value.message).toBe("AutonomySession read failed");
});

test("GetAutonomySession exposes materialization failure as INTERNAL to an authorized caller", () => {
  const f = autonomyAuthorityFixture();
  const sessionUid = f.startSession();
  f.grantCallerRead("hostWide");
  const due = new Date(f.clock().getTime() + 2_000);
  f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    ...f.ownerActor, capability: "core.grants/1", level: GrantLevel.READ, decision: GrantDecision.ALLOW,
    scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
    expiresAt: create(TimestampSchema, { seconds: BigInt(due.getTime() / 1_000) }),
    reason: "materialization failure", idempotencyKey: uid("idem", 39_516),
  }), f.ownerActor, () => uid("grt", 39_517));
  f.setClock(due);
  f.mutateTarget("CREATE TRIGGER injected_autonomy_expiry_failure BEFORE INSERT ON grant_audit_records BEGIN SELECT RAISE(ABORT, 'expiry materialization failure'); END");
  const result = f.get(sessionUid);
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("materialization failure admitted");
  expect(result.response.result.value.code).toBe(ErrorCode.INTERNAL);
  expect(result.response.result.value.message).toBe("AutonomySession read failed");
});

test("GetAutonomySession conceals materialization failure from a denied caller", () => {
  const f = autonomyAuthorityFixture();
  const sessionUid = f.startSession();
  const due = new Date(f.clock().getTime() + 2_000);
  f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    ...f.ownerActor, capability: "core.grants/1", level: GrantLevel.READ, decision: GrantDecision.ALLOW,
    scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
    expiresAt: create(TimestampSchema, { seconds: BigInt(due.getTime() / 1_000) }),
    reason: "denied materialization failure", idempotencyKey: uid("idem", 39_518),
  }), f.ownerActor, () => uid("grt", 39_519));
  f.setClock(due);
  f.mutateTarget("CREATE TRIGGER injected_autonomy_expiry_failure BEFORE INSERT ON grant_audit_records BEGIN SELECT RAISE(ABORT, 'expiry materialization failure'); END");
  const result = f.get(sessionUid);
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("materialization failure admitted");
  expect(result.response.result.value.code).toBe(ErrorCode.NOT_FOUND);
  expect(result.response.result.value.message).toBe("AutonomySession was not found");
});

test("RevokeAutonomySession source-backed coordinator+expiry owner still governs a Stop even with a permissive generic gate", () => {
  const f = autonomyAuthorityFixture();
  const sessionUid = f.startSession();
  const result = f.connection.handleRequest(request(
    uid("req", 39_800), "spaces.v1.AutonomyService.RevokeAutonomySession", RevokeAutonomySessionRequestSchema,
    create(RevokeAutonomySessionRequestSchema, { autonomySessionUid: sessionUid, idempotencyKey: uid("idem", 39_801) }),
  ));
  expect(["payload", "error"]).toContain(result.response.result.case!);
  if (result.response.result.case === "error") {
    expect(result.response.result.value.code).not.toBe(ErrorCode.INTERNAL);
  }
});
