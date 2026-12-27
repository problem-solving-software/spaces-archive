import { afterEach, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import type { MessageShape } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  EvaluateGrantResponse_DenyCause,
  GrantDecision,
  GrantLevel,
  GrantScopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { CreateGrantRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import { grantAuthorityClosers, grantAuthorityFixture } from "./host-router-grant-authority-helpers.ts";
import { transportTestUid } from "./transport-test-fixture.ts";

afterEach(() => { for (const close of grantAuthorityClosers.splice(0).reverse()) close(); });

function targetGrant(f: ReturnType<typeof grantAuthorityFixture>, id: number, expiresAt?: MessageShape<typeof TimestampSchema>) {
  return f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    principalUid: f.hosted.principalUid,
    participantUid: f.hosted.participantUid,
    capability: "profile.work/1",
    level: GrantLevel.EXECUTE,
    decision: GrantDecision.ALLOW,
    scope: create(GrantScopeSchema, { scope: { case: "spaceUid", value: f.spaceUid } }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    reason: "durable get test",
    idempotencyKey: transportTestUid("idem", id),
  }), f.ownerActor, () => transportTestUid("grt", id));
}

test("GetGrant owner returns the target with no audit side effect", () => {
  const f = grantAuthorityFixture();
  const created = targetGrant(f, 27_001);
  if (created.case !== "created") throw new Error("target Grant was not created");
  const before = f.repository.grantAuditStreamBoundary(f.identity.hostUid);
  const result = f.repository.getGrantEnforced(created.result.response.grant!.grantUid, f.ownerActor);
  expect(result.case).toBe("found");
  if (result.case !== "found" || result.response.grant === undefined) throw new Error("Grant was not found");
  expect(result.response.grant.grantUid).toBe(created.result.response.grant!.grantUid);
  expect(result.grantAuditEnvelopes).toEqual([]);
  expect(f.repository.grantAuditStreamBoundary(f.identity.hostUid)).toEqual(before);
});

test("GetGrant default DENY refuses a non-owner before target disclosure", () => {
  const f = grantAuthorityFixture(true);
  const created = targetGrant(f, 27_011);
  if (created.case !== "created") throw new Error("target Grant was not created");
  const result = f.repository.getGrantEnforced(created.result.response.grant!.grantUid, f.actor);
  expect(result.case).toBe("denied");
  if (result.case !== "denied") throw new Error("caller unexpectedly admitted");
  expect(result.denial.decision).toBe(GrantDecision.DENY);
  expect(result.grantAuditEnvelopes).toHaveLength(1);
});

test("GetGrant supports a source-authorized non-owner", () => {
  const f = grantAuthorityFixture(true);
  const created = targetGrant(f, 27_016);
  if (created.case !== "created") throw new Error("target Grant was not created");
  const callerGrant = f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    principalUid: f.actor.principalUid, participantUid: f.actor.participantUid,
    capability: "core.grants/1", level: GrantLevel.READ, decision: GrantDecision.ALLOW,
    scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
    reason: "authorized caller", idempotencyKey: transportTestUid("idem", 27_017),
  }), f.ownerActor, () => transportTestUid("grt", 27_017));
  if (callerGrant.case !== "created") throw new Error("caller Grant was not created");
  const result = f.repository.getGrantEnforced(created.result.response.grant!.grantUid, f.actor);
  expect(result.case).toBe("found");
  if (result.case !== "found" || result.response.grant === undefined) throw new Error("Grant was not found");
  expect(result.response.grant.grantUid).toBe(created.result.response.grant!.grantUid);
});

test("GetGrant PROMPT refuses without Ask and audits the caller", () => {
  const f = grantAuthorityFixture(true);
  const created = targetGrant(f, 27_021);
  if (created.case !== "created") throw new Error("target Grant was not created");
  f.coordinator.createGrant(create(CreateGrantRequestSchema, {
    principalUid: f.hosted.principalUid, participantUid: f.hosted.participantUid,
    capability: "core.grants/1", level: GrantLevel.READ, decision: GrantDecision.PROMPT,
    scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
    reason: "prompt caller", idempotencyKey: transportTestUid("idem", 27_022),
  }), f.ownerActor, () => transportTestUid("grt", 27_022));
  const askCount = () => (JSON.parse(f.rows()) as { asks: unknown[] }).asks.length;
  const beforeAsks = askCount();
  const result = f.repository.getGrantEnforced(created.result.response.grant!.grantUid, f.actor);
  expect(result.case).toBe("denied");
  if (result.case !== "denied") throw new Error("caller unexpectedly admitted");
  expect(result.denial.decision).toBe(GrantDecision.PROMPT);
  expect(result.denial.denyCause).toBe(EvaluateGrantResponse_DenyCause.UNSPECIFIED);
  expect(result.denial.askUid).toBeUndefined();
  expect(result.grantAuditEnvelopes).toHaveLength(1);
  const envelope = result.grantAuditEnvelopes[0]!;
  if (envelope.event.case !== "grantAudit") throw new Error("missing Grant audit event");
  const event = envelope.event.value.kind;
  expect(event.case).toBe("evaluationDenied");
  if (event.case === "evaluationDenied") {
    if (event.value.context === undefined) throw new Error("missing denial context");
    expect(event.value.denyCause).toBe(EvaluateGrantResponse_DenyCause.UNSPECIFIED);
    expect(event.value.context.principalUid).toBe(f.actor.principalUid);
    expect(event.value.context.participantUid).toBe(f.actor.participantUid);
  }
  expect(askCount()).toBe(beforeAsks);
});

test("GetGrant missing target returns missing with no fabricated audit", () => {
  const f = grantAuthorityFixture();
  const before = f.repository.grantAuditStreamBoundary(f.identity.hostUid);
  const result = f.repository.getGrantEnforced(transportTestUid("grt", 27_031), f.ownerActor);
  expect(result.case).toBe("missing");
  expect(result.grantAuditEnvelopes).toEqual([]);
  expect(f.repository.grantAuditStreamBoundary(f.identity.hostUid)).toEqual(before);
});

test("GetGrant equality expiry materializes exactly once and returns rich expiry data", () => {
  const f = grantAuthorityFixture();
  const creationTime = f.clock();
  const expiresAt = create(TimestampSchema, { seconds: BigInt(creationTime.getTime() / 1000) + 2n });
  const created = targetGrant(f, 27_041, expiresAt);
  if (created.case !== "created") throw new Error("target Grant was not created");
  const grantUid = created.result.response.grant!.grantUid;
  f.setClock(new Date(creationTime.getTime() + 2_000));
  const first = f.repository.getGrantEnforced(grantUid, f.ownerActor);
  if (first.case === "missing") throw new Error("expired Grant was not retained");
  expect(first.grantExpiry.expiredGrantUids).toEqual([grantUid]);
  expect(first.grantExpiry.leaseCutoffs).toBeDefined();
  const second = f.repository.getGrantEnforced(grantUid, f.ownerActor);
  if (second.case === "missing") throw new Error("expired Grant was not retained");
  expect(second.grantExpiry).toMatchObject({ expiredGrantUids: [], leaseCutoffs: [], recoverySuccessorCutoffs: [], pendingGenerationTeardowns: [] });
  expect(second.case).toBe("found");
});

test("GetGrant rejects a mismatched participant without durable effects", () => {
  const f = grantAuthorityFixture();
  const created = targetGrant(f, 27_051);
  if (created.case !== "created") throw new Error("target Grant was not created");
  const before = f.repository.grantAuditStreamBoundary(f.identity.hostUid);
  expect(() => f.repository.getGrantEnforced(
    created.result.response.grant!.grantUid,
    { ...f.ownerActor, participantUid: f.hosted.participantUid },
  )).toThrow("Grant read actor participant is inactive or ownership is invalid");
  expect(f.repository.grantAuditStreamBoundary(f.identity.hostUid)).toEqual(before);
});
