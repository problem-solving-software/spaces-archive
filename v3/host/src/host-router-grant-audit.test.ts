import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { create } from "@bufbuild/protobuf";
import { anyUnpack, TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  GrantAuditKind, GrantDecision, GrantDenialSchema, GrantLevel, GrantScopeSchema,
  EvaluateGrantResponse_DenyCause,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateGrantRequestSchema, ListGrantAuditRequestSchema, ListGrantAuditResponseSchema,
  RevokeGrantRequestSchema, type ListGrantAuditRequest,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { grantAuthorityFixture, grantAuthorityClosers } from "./host-router-grant-authority-helpers.ts";
import { request, successPayload, uid } from "./host-router-helpers.ts";
import { decodeGrantAuditCursor, encodeGrantAuditCursor } from "./host-router-support.ts";

afterEach(() => { for (const close of grantAuthorityClosers.splice(0).reverse()) close(); });

function fixture(asHosted = false) {
  const effects: string[] = [];
  const f = grantAuthorityFixture(asHosted, false, {
    adoptGrantExpiry: () => { effects.push("adopt"); },
    deliverGrantExpiry: async () => { effects.push("deliver"); return []; },
  });
  let next = 36_000;
  const grant = (permission: boolean, decision = GrantDecision.ALLOW, expiresAt?: Date, reason = "audit target") => {
    const outcome = f.coordinator.createGrant(create(CreateGrantRequestSchema, {
      ...f.actor, capability: permission ? "core.grants/1" : "profile.work/1",
      level: permission ? GrantLevel.READ : GrantLevel.EXECUTE, decision,
      scope: create(GrantScopeSchema, { scope: permission
        ? { case: "hostWide", value: true } : { case: "spaceUid", value: f.spaceUid } }),
      reason, idempotencyKey: uid("idem", next++),
      ...(expiresAt === undefined ? {} : { expiresAt: create(TimestampSchema, { seconds: BigInt(expiresAt.getTime() / 1_000) }) }),
    }), f.ownerActor, () => uid("grt", next++));
    if (outcome.case !== "created") throw new Error("audit fixture grant refused");
    return outcome.result.response.grant!;
  };
  const audit = (input: Partial<Omit<ListGrantAuditRequest, "$typeName">> = {}) => f.connection.handleRequest(request(
    uid("req", next++), "spaces.v1.GrantService.ListGrantAudit", ListGrantAuditRequestSchema,
    create(ListGrantAuditRequestSchema, input),
  ));
  return { ...f, grant, audit, effects };
}

test.each([GrantDecision.DENY, GrantDecision.PROMPT])("ListGrantAudit audits raw caller refusal without an Ask (%s)", (decision) => {
  const f = fixture(true);
  if (decision === GrantDecision.PROMPT) f.grant(true, decision);
  const before = f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence;
  const asks = (JSON.parse(f.rows()) as { asks: unknown[] }).asks;
  const result = f.audit({ principalUid: f.ownerActor.principalUid });
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("unauthorized audit read admitted");
  expect(result.response.result.value.code).toBe(ErrorCode.PERMISSION_DENIED);
  expect(anyUnpack(result.response.result.value.details[0]!, GrantDenialSchema)).toMatchObject({
    decision, capability: "core.grants/1", requestedLevel: GrantLevel.READ,
    denyCause: decision === GrantDecision.PROMPT ? EvaluateGrantResponse_DenyCause.UNSPECIFIED : EvaluateGrantResponse_DenyCause.DEFAULT,
  });
  expect((JSON.parse(f.rows()) as { asks: unknown[] }).asks).toEqual(asks);
  expect(f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence).toBe(before + 1n);
  expect(f.effects).toEqual(["adopt"]);
});

test("ListGrantAudit preserves an explicit DENY cause over live caller ALLOW", () => {
  const f = fixture(true);
  f.grant(true, GrantDecision.ALLOW);
  f.grant(true, GrantDecision.DENY);
  const result = f.audit();
  if (result.response.result.case !== "error") throw new Error("explicit audit denial bypassed");
  expect(result.response.result.value.code).toBe(ErrorCode.PERMISSION_DENIED);
  expect(anyUnpack(result.response.result.value.details[0]!, GrantDenialSchema)).toMatchObject({
    decision: GrantDecision.DENY, denyCause: EvaluateGrantResponse_DenyCause.EXPLICIT,
  });
});

test.each([false, true])("ListGrantAudit refuses absent or mismatched durable authority (mismatch=%s)", (mismatch) => {
  const f = grantAuthorityFixture(false, mismatch, mismatch ? {
    adoptGrantExpiry() {}, async deliverGrantExpiry() { return []; },
  } : undefined);
  const before = f.rows();
  const result = f.connection.handleRequest(request(uid("req", 36_990),
    "spaces.v1.GrantService.ListGrantAudit", ListGrantAuditRequestSchema, create(ListGrantAuditRequestSchema)));
  expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
  expect(f.rows()).toBe(before);
});

test.each(["expired", "revoked", "disabled"] as const)("ListGrantAudit historical cursor cannot retain %s access", (change) => {
  const f = fixture(true);
  const due = new Date(f.clock().getTime() + 2_000);
  const permission = f.grant(true, GrantDecision.ALLOW, change === "expired" ? due : undefined);
  f.grant(false);
  const first = anyUnpack(successPayload(f.audit({ limit: 1 })), ListGrantAuditResponseSchema)!;
  expect(first.nextCursor).toBeDefined();
  if (change === "expired") f.setClock(due);
  else if (change === "disabled") f.security.disablePrincipal(f.actor.principalUid, { authorizationReference: "approved" });
  else f.repository.revokeGrantIdempotent(create(RevokeGrantRequestSchema, {
    grantUid: permission.grantUid, idempotencyKey: uid("idem", 36_900),
  }), f.ownerActor, create(TimestampSchema, { seconds: BigInt(due.getTime() / 1_000) }), f.clock());
  const result = f.audit({ cursor: first.nextCursor });
  expect(result.response.result.case === "error" && result.response.result.value.code)
    .toBe(change === "disabled" ? ErrorCode.UNAUTHENTICATED : ErrorCode.PERMISSION_DENIED);
});

test("ListGrantAudit empty filtered page captures full post-expiry high-water and delivers after response", async () => {
  const f = fixture();
  const due = new Date(f.clock().getTime() + 2_000);
  f.grant(false, GrantDecision.ALLOW, due);
  const before = f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence;
  f.setClock(due);
  const result = f.audit({ kinds: [GrantAuditKind.PRINCIPAL_CREATED] });
  const page = anyUnpack(successPayload(result), ListGrantAuditResponseSchema)!;
  expect(page.records).toEqual([]);
  expect(page.asOfSeq).toBe(before + 1n);
  expect(f.effects).toEqual(["adopt"]);
  await result.afterResponse?.();
  expect(f.effects).toEqual(["adopt", "deliver"]);
});

test("ListGrantAudit frame-shrunk continuation preserves historical sequence and confidential bindings", () => {
  const f = fixture();
  f.grant(false, GrantDecision.ALLOW, undefined, "a".repeat(590_000));
  f.grant(false, GrantDecision.PROMPT, undefined, "b".repeat(590_000));
  const first = anyUnpack(successPayload(f.audit({ limit: 2 })), ListGrantAuditResponseSchema)!;
  expect(first.records.map((record) => record.seq)).toEqual([1n]);
  expect(first.asOfSeq).toBe(2n);
  expect(first.nextCursor).toBeDefined();
  expect(first.nextCursor).not.toContain(f.ownerActor.principalUid);
  const changed = f.audit({ kinds: [GrantAuditKind.GRANT_CREATED], cursor: first.nextCursor });
  expect(changed.response.result.case === "error" && changed.response.result.value.code).toBe(ErrorCode.INVALID_ARGUMENT);
  f.grant(false, GrantDecision.DENY);
  const second = anyUnpack(successPayload(f.audit({ limit: 2, cursor: first.nextCursor })), ListGrantAuditResponseSchema)!;
  expect(second.records.map((record) => record.seq)).toEqual([2n]);
  expect(second.asOfSeq).toBe(2n);
  expect(second.nextCursor).toBeUndefined();
});

test("ListGrantAudit filters semantic subject rather than mutation actor and uses half-open time", () => {
  const f = fixture();
  f.grant(false);
  const at = create(TimestampSchema, { seconds: BigInt(f.clock().getTime() / 1_000) });
  const ownerPage = anyUnpack(successPayload(f.audit({ principalUid: f.ownerActor.principalUid })), ListGrantAuditResponseSchema)!;
  expect(ownerPage.records).toEqual([]);
  expect(ownerPage.asOfSeq).toBe(1n);
  const subjectPage = anyUnpack(successPayload(f.audit({ principalUid: f.actor.principalUid, occurredFromAt: at })), ListGrantAuditResponseSchema)!;
  expect(subjectPage.records.map((record) => record.seq)).toEqual([1n]);
  const beforePage = anyUnpack(successPayload(f.audit({ occurredBeforeAt: at })), ListGrantAuditResponseSchema)!;
  expect(beforePage.records).toEqual([]);
  expect(beforePage.asOfSeq).toBe(1n);
});

test("ListGrantAudit refuses before decoding a corrupt target audit projection", () => {
  const f = fixture(true);
  f.grant(false);
  const db = new Database(f.ledgerPath);
  try {
    db.exec("DROP TRIGGER grant_audit_query_records_update");
    db.exec("UPDATE grant_audit_query_records SET source_sha256 = zeroblob(32)");
  } finally { db.close(); }
  const before = f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence;
  const result = f.audit();
  expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.PERMISSION_DENIED);
  expect(f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence).toBe(before + 1n);
});

test("ListGrantAudit cannot use Space-only READ even with a matching target Principal filter", () => {
  const f = fixture(true);
  f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    ...f.actor, capability: "core.grants/1", level: GrantLevel.READ, decision: GrantDecision.ALLOW,
    scope: create(GrantScopeSchema, { scope: { case: "spaceUid", value: f.spaceUid } }),
    reason: "Space-only audit caller", idempotencyKey: uid("idem", 36_951),
  }), f.ownerActor, () => uid("grt", 36_952));
  const result = f.audit({ principalUid: f.actor.principalUid });
  expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.PERMISSION_DENIED);
});

test("ListGrantAudit refusal failure rolls back preceding expiry and publishes nothing", () => {
  const f = fixture(true);
  const due = new Date(f.clock().getTime() + 2_000);
  f.grant(false, GrantDecision.ALLOW, due);
  f.setClock(due);
  const db = new Database(f.ledgerPath);
  try {
    db.exec(`CREATE TRIGGER injected_audit_refusal_failure BEFORE INSERT ON grant_audit_records
      WHEN NEW.actor_principal_uid IS NOT NULL BEGIN SELECT RAISE(ABORT, 'injected refusal failure'); END`);
  } finally { db.close(); }
  const before = f.rows();
  const publications: unknown[] = [];
  const unsubscribe = f.repository.observeGrantAuditCommits((commit) => publications.push(commit));
  try {
    const result = f.audit();
    expect(result.response.result.case).toBe("error");
    expect(f.rows()).toBe(before);
    expect(publications).toEqual([]);
    expect(f.effects).toEqual([]);
    expect(result.afterResponse).toBeUndefined();
  } finally { unsubscribe(); }
});

test("ListGrantAudit unavailable historical snapshot preserves committed expiry delivery", async () => {
  const f = fixture();
  const due = new Date(f.clock().getTime() + 2_000);
  f.grant(false, GrantDecision.ALLOW, due);
  f.grant(false, GrantDecision.PROMPT);
  const first = anyUnpack(successPayload(f.audit({ limit: 1 })), ListGrantAuditResponseSchema)!;
  const decoded = decodeGrantAuditCursor(f.configuration.cursorKey, first.nextCursor!);
  if (decoded instanceof Error) throw decoded;
  const cursor = encodeGrantAuditCursor(f.configuration.cursorKey, { ...decoded, q: "999" });
  f.effects.length = 0;
  f.setClock(due);
  const before = f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence;
  const result = f.audit({ cursor });
  expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.FAILED_PRECONDITION);
  expect(f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence).toBe(before + 1n);
  expect(f.effects).toEqual(["adopt"]);
  await result.afterResponse?.();
  expect(f.effects).toEqual(["adopt", "deliver"]);
});

test("ListGrantAudit unexpected projection failure rolls back expiry and publishes nothing", () => {
  const f = fixture();
  const due = new Date(f.clock().getTime() + 2_000);
  f.grant(false, GrantDecision.ALLOW, due);
  const db = new Database(f.ledgerPath);
  try {
    db.exec("DROP TRIGGER grant_audit_query_records_update");
    db.exec("UPDATE grant_audit_query_records SET source_sha256 = zeroblob(32)");
  } finally { db.close(); }
  f.setClock(due);
  const before = f.rows();
  const publications: unknown[] = [];
  const unsubscribe = f.repository.observeGrantAuditCommits((commit) => publications.push(commit));
  try {
    const result = f.audit();
    expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.FAILED_PRECONDITION);
    expect(f.rows()).toBe(before);
    expect(publications).toEqual([]);
    expect(f.effects).toEqual([]);
    expect(result.afterResponse).toBeUndefined();
  } finally { unsubscribe(); }
});

test("ListGrantAudit response rendering failure retains committed expiry delivery", async () => {
  const f = fixture();
  const due = new Date(f.clock().getTime() + 2_000);
  f.grant(false, GrantDecision.ALLOW, due);
  const original = f.coordinator.listGrantAudit.bind(f.coordinator);
  // Real authority, expiry and durable query run; fault only the returned presentation data.
  f.coordinator.listGrantAudit = (query, actor) => {
    const outcome = original(query, actor);
    if (outcome.case !== "page") return outcome;
    return { ...outcome, page: { ...outcome.page, records: outcome.page.records.map((record) => ({
      ...record, get event(): never { throw new Error("injected serialization failure"); },
    })) } };
  };
  f.setClock(due);
  const before = f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence;
  const result = f.audit();
  expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.INTERNAL);
  expect(f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence).toBe(before + 1n);
  expect(f.effects).toEqual(["adopt"]);
  await result.afterResponse?.();
  expect(f.effects).toEqual(["adopt", "deliver"]);
});
