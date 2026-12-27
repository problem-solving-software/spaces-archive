import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { create } from "@bufbuild/protobuf";
import { anyUnpack, TimestampSchema } from "@bufbuild/protobuf/wkt";
import { GrantDecision, GrantLevel, GrantScopeSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { CreateGrantRequestSchema, GetGrantRequestSchema, GetGrantResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { grantAuthorityFixture, grantAuthorityClosers } from "./host-router-grant-authority-helpers.ts";
import { request, successPayload, uid } from "./host-router-helpers.ts";

afterEach(() => { for (const close of grantAuthorityClosers.splice(0).reverse()) close(); });

function fixture(asHosted = false, failAdoption = false) {
  const effects: string[] = [];
  const f = grantAuthorityFixture(asHosted, false, {
    adoptGrantExpiry: () => { effects.push("adopt"); if (failAdoption) throw new Error("injected adoption failure"); },
    deliverGrantExpiry: async () => { effects.push("deliver"); return []; },
  });
  const target = f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    ...f.actor, capability: "profile.work/1", level: GrantLevel.EXECUTE, decision: GrantDecision.ALLOW,
    scope: create(GrantScopeSchema, { scope: { case: "spaceUid", value: f.spaceUid } }),
    reason: "point read target", idempotencyKey: uid("idem", 32_001),
  }), f.ownerActor, () => uid("grt", 32_002));
  if (target.case !== "created") throw new Error("fixture target denied");
  let nextRequest = 32_100;
  const get = (grantUid = uid("grt", 32_002)) => f.connection.handleRequest(request(
    uid("req", nextRequest++), "spaces.v1.GrantService.GetGrant", GetGrantRequestSchema,
    create(GetGrantRequestSchema, { grantUid }),
  ));
  return { ...f, get, effects, grant: target.result.response.grant! };
}

test("GetGrant owner read uses authoritative coordinator and response-fenced expiry ownership", async () => {
  const f = fixture();
  const result = f.get();
  expect(anyUnpack(successPayload(result), GetGrantResponseSchema)!.grant).toEqual(f.grant);
  expect(f.effects).toEqual(["adopt"]);
  await result.afterResponse?.();
  expect(f.effects).toEqual(["adopt", "deliver"]);
});

test("GetGrant conceals an unauthorized existing target and audits the source-backed refusal", () => {
  const f = fixture(true);
  const before = f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence;
  const result = f.get();
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("unprivileged target read");
  expect(result.response.result.value.code).toBe(ErrorCode.NOT_FOUND);
  const events = f.repository.replayGrantAuditPage(f.identity.hostUid, before + 1n, 10);
  expect(events).toHaveLength(1);
  expect(events[0]!.event.case).toBe("grantAudit");
  if (events[0]!.event.case !== "grantAudit") throw new Error("wrong audit stream");
  expect(events[0]!.event.value.kind.case).toBe("evaluationDenied");
  const missing = f.get(uid("grt", 32_999));
  expect(missing.response.result).toEqual(result.response.result);
});

test("GetGrant fails closed without an expiry owner even when generic authorization allows", () => {
  const f = grantAuthorityFixture();
  const result = f.connection.handleRequest(request(uid("req", 32_300),
    "spaces.v1.GrantService.GetGrant", GetGrantRequestSchema,
    create(GetGrantRequestSchema, { grantUid: uid("grt", 32_301) })));
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("incomplete runtime admitted");
  expect(result.response.result.value.code).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
});

test("GetGrant does not decode a corrupt full target before caller authorization", () => {
  const f = fixture(true);
  // Corrupt only the full target projection; its minimal scope metadata remains readable.
  const db = new Database(f.ledgerPath);
  try {
    db.exec("DROP TRIGGER grants_update");
    db.query("UPDATE grants SET message_sha256 = zeroblob(32) WHERE grant_uid = ?").run(f.grant.grantUid);
  } finally { db.close(); }
  const result = f.get();
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("corrupt target disclosed");
  expect(result.response.result.value.code).toBe(ErrorCode.NOT_FOUND);
});

test("GetGrant derives Space scope from the target and refuses a Host-wide target", () => {
  const f = fixture(true);
  f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    ...f.actor, capability: "core.grants/1", level: GrantLevel.READ, decision: GrantDecision.ALLOW,
    scope: create(GrantScopeSchema, { scope: { case: "spaceUid", value: f.spaceUid } }),
    reason: "Space-only permission reads", idempotencyKey: uid("idem", 32_400),
  }), f.ownerActor, () => uid("grt", 32_401));
  expect(anyUnpack(successPayload(f.get()), GetGrantResponseSchema)!.grant?.grantUid).toBe(f.grant.grantUid);
  const hostWideUid = uid("grt", 32_403);
  f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    ...f.ownerActor, capability: "core.grants/1", level: GrantLevel.WRITE, decision: GrantDecision.ALLOW,
    scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
    reason: "Host-wide target", idempotencyKey: uid("idem", 32_402),
  }), f.ownerActor, () => hostWideUid);
  const denied = f.get(hostWideUid);
  expect(denied.response.result.case === "error" && denied.response.result.value.code).toBe(ErrorCode.NOT_FOUND);
});

test("GetGrant caller authority expires at equality before evaluation and delivery waits for refusal handoff", async () => {
  const f = fixture(true);
  const due = new Date(f.clock().getTime() + 2_000);
  const permissionUid = uid("grt", 32_501);
  f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    ...f.actor, capability: "core.grants/1", level: GrantLevel.READ, decision: GrantDecision.ALLOW,
    scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
    expiresAt: create(TimestampSchema, { seconds: BigInt(due.getTime() / 1_000) }),
    reason: "expiring caller READ", idempotencyKey: uid("idem", 32_500),
  }), f.ownerActor, () => permissionUid);
  f.setClock(due);
  const boundary = f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence;
  const refused = f.get();
  expect(refused.response.result.case === "error" && refused.response.result.value.code).toBe(ErrorCode.NOT_FOUND);
  const events = f.repository.replayGrantAuditPage(f.identity.hostUid, boundary + 1n, 10);
  expect(events.map((envelope) => envelope.event.case === "grantAudit" && envelope.event.value.kind.case))
    .toEqual(["grantExpired", "evaluationDenied"]);
  expect(f.effects).toEqual(["adopt"]);
  await refused.afterResponse?.();
  expect(f.effects).toEqual(["adopt", "deliver"]);
  const again = f.get();
  expect(again.response.result.case === "error" && again.response.result.value.code).toBe(ErrorCode.NOT_FOUND);
  expect(f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence).toBe(boundary + 3n);
});

test.each([false, true])("GetGrant expiry maintenance failure cannot disclose an unauthorized target (unrelated=%s)", (unrelated) => {
  const f = fixture(true);
  const due = new Date(f.clock().getTime() + 2_000);
  const corrupted = f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    ...(unrelated ? f.ownerActor : f.actor),
    capability: "profile.work/1", level: GrantLevel.EXECUTE, decision: GrantDecision.ALLOW,
    scope: create(GrantScopeSchema, { scope: { case: "spaceUid", value: f.spaceUid } }),
    expiresAt: create(TimestampSchema, { seconds: BigInt(due.getTime() / 1_000) }),
    reason: "expiry privacy regression", idempotencyKey: uid("idem", 32_600),
  }), f.ownerActor, () => uid("grt", 32_601));
  if (corrupted.case !== "created") throw new Error("fixture expiry Grant denied");
  const db = new Database(f.ledgerPath);
  try {
    db.exec("DROP TRIGGER grants_update");
    db.query("UPDATE grants SET message_sha256 = zeroblob(32) WHERE grant_uid = ?")
      .run(corrupted.result.response.grant!.grantUid);
  } finally { db.close(); }
  f.setClock(due);
  const before = f.rows();
  const existing = f.get();
  const missing = f.get(uid("grt", 32_699));
  expect(existing.response.result).toEqual(missing.response.result);
  expect(existing.response.result.case === "error" && existing.response.result.value.code).toBe(ErrorCode.NOT_FOUND);
  expect(f.rows()).toBe(before);
  expect(f.effects).toEqual([]);
});

test("GetGrant authorized caller retains genuine expiry maintenance diagnostics", () => {
  const f = fixture();
  const due = new Date(f.clock().getTime() + 2_000);
  f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    ...f.actor, capability: "profile.work/1", level: GrantLevel.EXECUTE, decision: GrantDecision.ALLOW,
    scope: create(GrantScopeSchema, { scope: { case: "spaceUid", value: f.spaceUid } }),
    expiresAt: create(TimestampSchema, { seconds: BigInt(due.getTime() / 1_000) }),
    reason: "authorized diagnostic", idempotencyKey: uid("idem", 32_700),
  }), f.ownerActor, () => uid("grt", 32_701));
  const db = new Database(f.ledgerPath);
  try {
    db.exec("DROP TRIGGER grants_update");
    db.query("UPDATE grants SET message_sha256 = zeroblob(32) WHERE grant_uid = ?").run(f.grant.grantUid);
  } finally { db.close(); }
  f.setClock(due);
  const before = f.rows();
  const result = f.get();
  expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.FAILED_PRECONDITION);
  expect(f.rows()).toBe(before);
});

test("GetGrant does not conceal post-commit expiry adoption failures", () => {
  const f = fixture(true, true);
  const before = f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence;
  const result = f.get();
  expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.INTERNAL);
  expect(f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence).toBe(before + 1n);
  expect(f.effects).toEqual(["adopt"]);
});

test("GetGrant concealed refusal failure rolls back preceding expiry and publishes nothing", () => {
  const f = fixture(true);
  const due = new Date(f.clock().getTime() + 2_000);
  f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    ...f.actor, capability: "core.grants/1", level: GrantLevel.READ, decision: GrantDecision.ALLOW,
    scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
    expiresAt: create(TimestampSchema, { seconds: BigInt(due.getTime() / 1_000) }),
    reason: "partial expiry rollback", idempotencyKey: uid("idem", 32_800),
  }), f.ownerActor, () => uid("grt", 32_801));
  const db = new Database(f.ledgerPath);
  try {
    db.exec(`CREATE TRIGGER injected_grant_refusal_failure BEFORE INSERT ON grant_audit_records
      WHEN NEW.actor_principal_uid IS NOT NULL BEGIN SELECT RAISE(ABORT, 'injected refusal failure'); END`);
  } finally { db.close(); }
  f.setClock(due);
  const before = f.rows();
  const publications: unknown[] = [];
  const unsubscribe = f.repository.observeGrantAuditCommits((commit) => publications.push(commit));
  try {
    const result = f.get();
    expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.NOT_FOUND);
    expect(f.rows()).toBe(before);
    expect(publications).toEqual([]);
    expect(f.effects).toEqual([]);
  } finally { unsubscribe(); }
});
