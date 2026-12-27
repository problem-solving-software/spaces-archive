import { afterEach, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { anyUnpack, TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  GrantDecision, GrantDenialSchema, GrantLevel, GrantScopeSchema,
  EvaluateGrantResponse_DenyCause,
  type GrantDenial,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  CreateGrantRequestSchema, RevokeGrantRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import {
  GetPrincipalRequestSchema, GetPrincipalResponseSchema,
  ListPrincipalsRequestSchema, ListPrincipalsResponseSchema,
  type ListPrincipalsRequest,
  PrincipalLifecycleState,
} from "../../sdk/ts/src/gen/spaces/v1/principal_service_pb.ts";
import { PrincipalKind } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { grantAuthorityFixture, grantAuthorityClosers } from "./host-router-grant-authority-helpers.ts";
import { request, successPayload, uid } from "./host-router-helpers.ts";
import type { RoutedRequest } from "./hrouter-misc.ts";

afterEach(() => { for (const close of grantAuthorityClosers.splice(0).reverse()) close(); });

function fixture(asHosted = true, expiry = true, mismatched = false) {
  const effects: string[] = [];
  const f = grantAuthorityFixture(asHosted, mismatched, expiry ? {
    adoptGrantExpiry: () => { effects.push("adopt"); },
    deliverGrantExpiry: async () => { effects.push("deliver"); return []; },
  } : undefined);
  let sequence = 35_000;
  const get = (principalUid: string) => f.connection.handleRequest(request(
    uid("req", sequence++), "spaces.v1.PrincipalService.GetPrincipal",
    GetPrincipalRequestSchema, create(GetPrincipalRequestSchema, { principalUid }),
  ));
  const list = (input: Partial<Omit<ListPrincipalsRequest, "$typeName">> = {}) => f.connection.handleRequest(request(
    uid("req", sequence++), "spaces.v1.PrincipalService.ListPrincipals",
    ListPrincipalsRequestSchema, create(ListPrincipalsRequestSchema, input),
  ));
  const permission = (decision = GrantDecision.ALLOW, expiresAt?: Date) => {
    const result = f.coordinator.createGrant(create(CreateGrantRequestSchema, {
      ...f.actor, capability: "core.grants/1", level: GrantLevel.READ, decision,
      scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
      reason: "principal read", idempotencyKey: uid("idem", sequence++),
      ...(expiresAt === undefined ? {} : { expiresAt: create(TimestampSchema, { seconds: BigInt(expiresAt.getTime() / 1_000) }) }),
    }), f.ownerActor, () => uid("grt", sequence++));
    if (result.case !== "created") throw new Error("permission Grant refused");
    return result.result.response.grant!;
  };
  return { ...f, get, list, permission, effects, next: () => sequence++ };
}

function denial(result: RoutedRequest): GrantDenial {
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("request unexpectedly succeeded");
  expect(result.response.result.value.code).toBe(ErrorCode.PERMISSION_DENIED);
  return anyUnpack(result.response.result.value.details[0]!, GrantDenialSchema)!;
}

test.each(["get", "list"] as const)("Principal %s uses source-backed caller authority and audits default denial", (kind) => {
  const f = fixture();
  const before = f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence;
  const result = kind === "get" ? f.get(f.identity.localOwnerPrincipal.principalUid) : f.list();
  expect(denial(result)).toMatchObject({ capability: "core.grants/1", requestedLevel: GrantLevel.READ,
    decision: GrantDecision.DENY, denyCause: EvaluateGrantResponse_DenyCause.DEFAULT });
  expect(f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence).toBe(before + 1n);
  expect((JSON.parse(f.rows()) as { asks: unknown[] }).asks).toEqual([]);
});

test.each(["get", "list"] as const)("Principal %s refuses PROMPT without an Ask", (kind) => {
  const f = fixture();
  f.permission(GrantDecision.PROMPT);
  const before = f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence;
  const asks = (JSON.parse(f.rows()) as { asks: unknown[] }).asks;
  const result = kind === "get" ? f.get(f.identity.localOwnerPrincipal.principalUid) : f.list();
  const refused = denial(result);
  expect(refused).toMatchObject({ capability: "core.grants/1", decision: GrantDecision.PROMPT,
    denyCause: EvaluateGrantResponse_DenyCause.UNSPECIFIED });
  expect(refused.$typeName).toBe(GrantDenialSchema.typeName);
  expect(f.repository.grantAuditStreamBoundary(f.identity.hostUid).lastSequence).toBe(before + 1n);
  expect((JSON.parse(f.rows()) as { asks: unknown[] }).asks).toEqual(asks);
});

test("GetPrincipal conceals unauthorized existing and missing targets", () => {
  const f = fixture();
  const existing = f.get(f.identity.localOwnerPrincipal.principalUid);
  const missing = f.get(uid("pri", 35_999));
  expect(existing.response.result).toEqual(missing.response.result);
});

test("authorized Principal reads return source truth including owner keys", () => {
  const f = fixture(false);
  const result = f.get(f.identity.localOwnerPrincipal.principalUid);
  const principal = anyUnpack(successPayload(result), GetPrincipalResponseSchema)!.principal!;
  expect(principal).toEqual(f.security.findPrincipal(f.identity.localOwnerPrincipal.principalUid)!);
  const page = anyUnpack(successPayload(f.list({ limit: 1 })), ListPrincipalsResponseSchema)!;
  expect(page.principals).toHaveLength(1);
});

test.each([[false, false], [true, true]] as const)("Principal reads fail closed without exact expiry owner or coordinator (%o)", (expiry, mismatched) => {
  const f = fixture(true, expiry, mismatched);
  const result = f.get(f.identity.localOwnerPrincipal.principalUid);
  expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
  expect(f.effects).toEqual([]);
});

test("Space-only READ cannot authorize Principal Host-wide management reads", () => {
  const f = fixture();
  const result = f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    ...f.actor, capability: "core.grants/1", level: GrantLevel.READ, decision: GrantDecision.ALLOW,
    scope: create(GrantScopeSchema, { scope: { case: "spaceUid", value: f.spaceUid } }),
    reason: "space-only", idempotencyKey: uid("idem", 35_100),
  }), f.ownerActor, () => uid("grt", 35_101));
  expect(result.case).toBe("created");
  expect(denial(f.list()).decision).toBe(GrantDecision.DENY);
});

test.each(["get", "list"] as const)("Principal %s applies explicit DENY over an existing ALLOW", (kind) => {
  const f = fixture();
  f.permission(GrantDecision.ALLOW);
  const deniedGrant = f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    ...f.actor, capability: "core.grants/1", level: GrantLevel.READ, decision: GrantDecision.DENY,
    scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
    reason: "explicit deny", idempotencyKey: uid("idem", 35_150),
  }), f.ownerActor, () => uid("grt", 35_151));
  expect(deniedGrant.case).toBe("created");
  const result = kind === "get" ? f.get(f.identity.localOwnerPrincipal.principalUid) : f.list();
  expect(denial(result)).toMatchObject({ decision: GrantDecision.DENY,
    denyCause: EvaluateGrantResponse_DenyCause.EXPLICIT });
});

test.each(["expired", "revoked", "disabled"] as const)("ListPrincipals continuation reauthorizes %s caller permission", (change) => {
  const f = fixture();
  const due = new Date(f.clock().getTime() + 2_000);
  const permission = f.permission(GrantDecision.ALLOW, change === "expired" ? due : undefined);
  const first = anyUnpack(successPayload(f.list({ limit: 1 })), ListPrincipalsResponseSchema)!;
  expect(first.nextCursor).toBeDefined();
  if (change === "expired") f.setClock(due);
  else if (change === "disabled") f.security.disablePrincipal(f.actor.principalUid, { authorizationReference: "approved" });
  else f.repository.revokeGrantIdempotent(create(RevokeGrantRequestSchema, {
    grantUid: permission.grantUid, idempotencyKey: uid("idem", 35_200),
  }), f.ownerActor, create(TimestampSchema, { seconds: BigInt(f.clock().getTime() / 1_000) + 1n }), f.clock());
  const result = f.list({ limit: 1, cursor: first.nextCursor! });
  expect(result.response.result.case === "error" && result.response.result.value.code)
    .toBe(change === "disabled" ? ErrorCode.UNAUTHENTICATED : ErrorCode.PERMISSION_DENIED);
});

test.each([
  { kinds: [PrincipalKind.UNSPECIFIED] as PrincipalKind[] },
  { states: [PrincipalLifecycleState.UNSPECIFIED] as PrincipalLifecycleState[] },
  { limit: 1_001 },
])("ListPrincipals rejects malformed query before ledger side effects (%o)", (input) => {
  const f = fixture(false);
  const before = f.rows();
  const result = f.list(input);
  expect(result.response.result.case).toBe("error");
  expect(f.rows()).toBe(before);
});
