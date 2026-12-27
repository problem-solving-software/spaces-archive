import { afterEach, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { anyUnpack } from "@bufbuild/protobuf/wkt";
import {
  EvaluateGrantRequestSchema, EvaluateGrantResponseSchema, GrantDecision, GrantDenialSchema,
  GrantLevel, GrantScopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { CreateGrantRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { authenticate, fixture, request, successPayload, uid } from "./host-router-helpers.ts";
import { grantAuthorityFixture, grantAuthorityClosers as closers } from "./host-router-grant-authority-helpers.ts";
const setup = grantAuthorityFixture;
afterEach(() => { for (const close of closers.splice(0).reverse()) close(); });

test("EvaluateGrant routes source-backed target preflight without audit writes", () => {
  const f = setup();
  const before = f.rows();
  const result = anyUnpack(successPayload(f.evaluate()), EvaluateGrantResponseSchema)!;
  expect(result.decision).toBe(GrantDecision.DENY);
  expect(f.rows()).toBe(before);
});

test("EvaluateGrant refuses an unprivileged caller even when target is owner", () => {
  const f = setup(true);
  const before = f.rows();
  const result = f.evaluate(f.identity.localOwnerPrincipal.principalUid);
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("caller unexpectedly admitted");
  expect(result.response.result.value.code).toBe(ErrorCode.PERMISSION_DENIED);
  const denial = anyUnpack(result.response.result.value.details[0]!, GrantDenialSchema)!;
  expect(denial.capability).toBe("core.grants/1");
  expect(denial.decision).toBe(GrantDecision.DENY);
  expect(f.rows()).toBe(before);
});

test("EvaluateGrant caller PROMPT returns no Ask and does not look up missing target", () => {
  const f = setup(true);
  f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    principalUid: f.hosted.principalUid, participantUid: f.hosted.participantUid,
    capability: "core.grants/1", level: GrantLevel.READ, decision: GrantDecision.PROMPT,
    scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
    reason: "routed preflight fixture", idempotencyKey: uid("idem", 31_101),
  }), {
    principalUid: f.identity.localOwnerPrincipal.principalUid,
    participantUid: f.identity.localOwnerParticipant.participantUid,
  }, () => uid("grt", 31_102));
  const before = f.rows();
  const result = f.evaluate(uid("pri", 99_999));
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("prompt caller admitted");
  expect(result.response.result.value.code).toBe(ErrorCode.PERMISSION_DENIED);
  const denial = anyUnpack(result.response.result.value.details[0]!, GrantDenialSchema)!;
  expect(denial.decision).toBe(GrantDecision.PROMPT);
  expect(denial.askUid).toBeUndefined();
  expect(f.rows()).toBe(before);
});

test("EvaluateGrant supports a source-authorized non-owner caller", () => {
  const f = setup(true);
  f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    principalUid: f.hosted.principalUid, participantUid: f.hosted.participantUid,
    capability: "core.grants/1", level: GrantLevel.READ, decision: GrantDecision.ALLOW,
    scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
    reason: "authorized non-owner", idempotencyKey: uid("idem", 31_110),
  }), {
    principalUid: f.identity.localOwnerPrincipal.principalUid,
    participantUid: f.identity.localOwnerParticipant.participantUid,
  }, () => uid("grt", 31_111));
  const before = f.rows();
  const result = anyUnpack(successPayload(f.evaluate(f.identity.localOwnerPrincipal.principalUid)), EvaluateGrantResponseSchema)!;
  expect(result.decision).toBe(GrantDecision.ALLOW);
  expect(f.rows()).toBe(before);
});

test("EvaluateGrant rejects mismatched coordinator ownership without touching durable facts", () => {
  const f = setup(false, true);
  const before = f.rows();
  const result = f.evaluate();
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("mismatched coordinator admitted");
  expect(result.response.result.value.code).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
  expect(f.rows()).toBe(before);
});

test("EvaluateGrant fails closed while filesystem canonicalization is unavailable", () => {
  const f = setup();
  const before = f.rows();
  const result = f.evaluate(f.hosted.principalUid, "/canonical-looking/path");
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("unsupported path admitted");
  expect(result.response.result.value.code).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
  expect(f.rows()).toBe(before);
});

test("EvaluateGrant validates target identifiers before reading durable state", () => {
  const f = setup();
  const before = f.rows();
  const result = f.evaluate("not-a-principal-uid");
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("invalid target admitted");
  expect(result.response.result.value.code).toBe(ErrorCode.INVALID_ARGUMENT);
  expect(f.rows()).toBe(before);
});

test("EvaluateGrant checks capability negotiation before decoding the payload", () => {
  const base = fixture();
  closers.push(() => base.repository.close());
  const { connection } = authenticate(base.configuration, base.pair.privateKey);
  const result = connection.handleRequest(request(uid("req", 31_150),
    "spaces.v1.GrantService.EvaluateGrant", EvaluateGrantRequestSchema,
    create(EvaluateGrantRequestSchema)));
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("unnegotiated method admitted");
  expect(result.response.result.value.code).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
});

test("EvaluateGrant does not catch up a stale Principal mirror and succeeds after external synchronization", () => {
  const f = setup();
  f.security.disablePrincipal(f.hosted.principalUid, { authorizationReference: "approved" });
  expect(f.security.principalAuthorizationHead()!.lastSeq)
    .toBeGreaterThan(f.repository.principalAuthorizationMirrorHead()!.lastSeq);
  const before = f.rows();
  const result = f.evaluate();
  expect(f.rows()).toBe(before);
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("stale source was used");
  expect(result.response.result.value.code).toBe(ErrorCode.UNAVAILABLE);
  expect(result.response.result.value.retryable).toBe(true);
  f.coordinator.synchronize();
  const synchronized = f.rows();
  expect(anyUnpack(successPayload(f.evaluate()), EvaluateGrantResponseSchema)!.decision).toBe(GrantDecision.DENY);
  expect(f.rows()).toBe(synchronized);
});
