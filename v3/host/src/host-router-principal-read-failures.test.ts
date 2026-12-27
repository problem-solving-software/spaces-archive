import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { GrantDecision, GrantLevel, GrantScopeSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { CreateGrantRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import { GetPrincipalRequestSchema, ListPrincipalsRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/principal_service_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { HostSecurityInvariantError } from "./durable-host-security.ts";
import { grantAuthorityFixture, grantAuthorityClosers } from "./host-router-grant-authority-helpers.ts";
import { request, uid } from "./host-router-helpers.ts";

afterEach(() => { for (const close of grantAuthorityClosers.splice(0).reverse()) close(); });

function fixture(asHosted = false) {
  const effects: string[] = [];
  const f = grantAuthorityFixture(asHosted, false, {
    adoptGrantExpiry: () => { effects.push("adopt"); },
    deliverGrantExpiry: async () => { effects.push("deliver"); return []; },
  });
  const due = new Date(f.clock().getTime() + 2_000);
  const created = f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    ...f.actor, capability: "profile.work/1", level: GrantLevel.EXECUTE,
    decision: GrantDecision.ALLOW,
    scope: create(GrantScopeSchema, { scope: { case: "spaceUid", value: f.spaceUid } }),
    expiresAt: create(TimestampSchema, { seconds: BigInt(due.getTime() / 1_000) }),
    reason: "Principal read expiry", idempotencyKey: uid("idem", 39_000),
  }), f.ownerActor, () => uid("grt", 39_001));
  if (created.case !== "created") throw new Error("fixture Grant refused");
  f.setClock(due);
  let next = 39_100;
  const read = (method: "get" | "list", target = f.actor.principalUid) => method === "get"
    ? f.connection.handleRequest(request(uid("req", next++), "spaces.v1.PrincipalService.GetPrincipal",
      GetPrincipalRequestSchema, create(GetPrincipalRequestSchema, { principalUid: target })))
    : f.connection.handleRequest(request(uid("req", next++), "spaces.v1.PrincipalService.ListPrincipals",
      ListPrincipalsRequestSchema, create(ListPrincipalsRequestSchema)));
  const sequence = () => f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence;
  return { ...f, effects, read, sequence };
}

test.each(["get", "list"] as const)("Principal %s source failure retains committed expiry and delayed delivery", async (method) => {
  const f = fixture();
  const original = f.security.findPrincipal.bind(f.security);
  if (method === "get") f.security.findPrincipal = (target) => {
    if (target === f.actor.principalUid) throw new HostSecurityInvariantError("target fault");
    return original(target);
  };
  else f.security.listPrincipalPage = () => { throw new HostSecurityInvariantError("target fault"); };
  const before = f.sequence();
  const result = f.read(method);
  expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.FAILED_PRECONDITION);
  expect(f.sequence()).toBe(before + 1n);
  expect(f.effects).toEqual(["adopt"]);
  await result.afterResponse?.();
  expect(f.effects).toEqual(["adopt", "deliver"]);
});

test.each(["get", "list"] as const)("Principal %s target read starts after the ledger transaction ends", (method) => {
  const f = fixture();
  const db = new Database(f.ledgerPath);
  let reads = 0;
  const assertLedgerReleased = () => {
    db.exec("BEGIN IMMEDIATE");
    db.exec("ROLLBACK");
    reads += 1;
  };
  const originalGet = f.security.findPrincipal.bind(f.security);
  const originalList = f.security.listPrincipalPage.bind(f.security);
  if (method === "get") f.security.findPrincipal = (target) => {
    if (target === f.actor.principalUid) assertLedgerReleased();
    return originalGet(target);
  };
  else f.security.listPrincipalPage = (query) => { assertLedgerReleased(); return originalList(query); };
  try {
    const before = f.sequence();
    const result = f.read(method);
    expect(result.response.result.case).toBe("payload");
    expect(reads).toBe(1);
    expect(f.sequence()).toBe(before + 1n);
    expect(f.effects).toEqual(["adopt"]);
  } finally { db.close(); }
});

test("Principal missing target preserves expiry before NOT_FOUND and delivery", async () => {
  const f = fixture();
  const before = f.sequence();
  const result = f.read("get", uid("pri", 39_999));
  expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.NOT_FOUND);
  expect(f.sequence()).toBe(before + 1n);
  expect(f.effects).toEqual(["adopt"]);
  await result.afterResponse?.();
  expect(f.effects).toEqual(["adopt", "deliver"]);
});

test.each(["get", "list"] as const)("Principal %s source synchronization failure never commits expiry", (method) => {
  const f = fixture();
  f.security.principalAuthorizationHead = () => { throw new HostSecurityInvariantError("source unavailable"); };
  const before = f.rows();
  const result = f.read(method);
  expect(result.response.result.case).toBe("error");
  expect(f.rows()).toBe(before);
  expect(f.effects).toEqual([]);
  expect(result.afterResponse).toBeUndefined();
});

test.each(["get", "list"] as const)("Principal %s refuses before reading a corrupt target", (method) => {
  const f = fixture(true);
  let targetReads = 0;
  const original = f.security.findPrincipal.bind(f.security);
  if (method === "get") f.security.findPrincipal = (target) => {
    if (target === f.ownerActor.principalUid) {
      targetReads += 1;
      throw new HostSecurityInvariantError("corrupt target");
    }
    return original(target);
  };
  else f.security.listPrincipalPage = () => {
    targetReads += 1;
    throw new HostSecurityInvariantError("corrupt target");
  };
  const before = f.sequence();
  const result = f.read(method, f.ownerActor.principalUid);
  expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.PERMISSION_DENIED);
  expect(targetReads).toBe(0);
  expect(f.sequence()).toBe(before + 2n);
  expect(f.effects).toEqual(["adopt"]);
});

test.each(["get", "list"] as const)("Principal %s refusal-audit failure rolls back expiry without publication", (method) => {
  const f = fixture(true);
  const db = new Database(f.ledgerPath);
  try {
    db.exec(`CREATE TRIGGER principal_read_refusal_fail BEFORE INSERT ON grant_audit_query_records
      WHEN NEW.kind = 1 BEGIN SELECT RAISE(ABORT, 'injected refusal failure'); END`);
  } finally { db.close(); }
  const before = f.rows();
  const publications: unknown[] = [];
  const unsubscribe = f.repository.observeGrantAuditCommits((commit) => publications.push(commit));
  try {
    const result = f.read(method);
    expect(result.response.result.case).toBe("error");
    expect(f.rows()).toBe(before);
    expect(publications).toEqual([]);
    expect(f.effects).toEqual([]);
    expect(result.afterResponse).toBeUndefined();
  } finally { unsubscribe(); }
});

test.each(["get", "list"] as const)("Principal %s serialization failure retains expiry delivery", async (method) => {
  const f = fixture();
  const originalGet = f.security.findPrincipal.bind(f.security);
  const originalList = f.security.listPrincipalPage.bind(f.security);
  const poison = <T extends object>(value: T): T => Object.defineProperty(value, "displayName", {
    get(): never { throw new Error("presentation fault"); }, enumerable: true,
  });
  if (method === "get") f.security.findPrincipal = (target) => {
    const result = originalGet(target);
    return target === f.actor.principalUid && result !== undefined ? poison(result) : result;
  };
  else f.security.listPrincipalPage = (query) => {
    const page = originalList(query);
    return { ...page, principals: page.principals.map(poison) };
  };
  const before = f.sequence();
  const result = f.read(method);
  expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.INTERNAL);
  expect(f.sequence()).toBe(before + 1n);
  expect(f.effects).toEqual(["adopt"]);
  await result.afterResponse?.();
  expect(f.effects).toEqual(["adopt", "deliver"]);
});

test("GetPrincipal oversized committed presentation retains expiry delivery", async () => {
  const f = fixture();
  const original = f.coordinator.getPrincipalEnforced.bind(f.coordinator);
  f.coordinator.getPrincipalEnforced = (principalUid, actor) => {
    const outcome = original(principalUid, actor);
    if (outcome.case !== "allowed" || outcome.principal === undefined) return outcome;
    return {
      ...outcome,
      principal: { ...outcome.principal, displayName: "x".repeat(1_048_576) },
    };
  };
  const before = f.sequence();
  const result = f.read("get");
  expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.INTERNAL);
  expect(f.sequence()).toBe(before + 1n);
  expect(f.effects).toEqual(["adopt"]);
  await result.afterResponse?.();
  expect(f.effects).toEqual(["adopt", "deliver"]);
});
