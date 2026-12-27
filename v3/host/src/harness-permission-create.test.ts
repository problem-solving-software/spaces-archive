import { Database } from "bun:sqlite";
import { create, toBinary } from "@bufbuild/protobuf";
import { expect, test } from "bun:test";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { GrantDecision, GrantLevel } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { CreateGrantResponseSchema, RevokeGrantRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import { transportTestUid } from "./transport-test-fixture.ts";
import { harnessPermissionFixture as fixture } from "./harness-permission-test-fixture.ts";

test("narrow create commits an ordinary Grant and replays in its own service namespace", () => {
  const f = fixture();
  const first = f.coordinator.createExecutionGrant(f.request, f.actor, f.allocate);
  expect(first.case).toBe("created");
  if (first.case !== "created") throw new Error("expected creation");
  expect(first.result.response.grant).toMatchObject({ capability: "profile.harness", level: GrantLevel.EXECUTE, decision: GrantDecision.ALLOW, principalUid: f.actor.principalUid });
  const replay = f.coordinator.createExecutionGrant(f.request, f.actor, () => { throw new Error("replay allocated"); });
  expect(replay.case === "created" && replay.result.replayed).toBe(true);
  expect(() => f.coordinator.createExecutionGrant({ ...f.request, reason: "different" }, f.actor, f.allocate)).toThrow("different request");
  const ordinary = f.coordinator.createGrant(f.ordinary(), f.actor, f.allocate);
  expect(ordinary.case === "created" && ordinary.result.replayed).toBe(false);
});

test("narrow create refuses an unseen live READ ALLOW without changing its level", () => {
  const f = fixture();
  const prior = f.coordinator.createGrant(f.ordinary(GrantLevel.READ), f.actor, f.allocate);
  if (prior.case !== "created") throw new Error("expected creation");
  expect(() => f.coordinator.createExecutionGrant(f.request, f.actor, f.allocate)).toThrow("outside the harness permission profile");
  expect(f.repository.findGrant(prior.result.response.grant!.grantUid)?.level).toBe(GrantLevel.READ);
});

test("narrow create retains a matching DENY and rejects a non-owner actor", () => {
  const f = fixture();
  const prior = f.coordinator.createGrant(f.ordinary(GrantLevel.EXECUTE, GrantDecision.DENY), f.actor, f.allocate);
  if (prior.case !== "created") throw new Error("expected creation");
  expect(f.coordinator.createExecutionGrant(f.request, f.actor, f.allocate).case).toBe("created");
  expect(f.repository.findGrant(prior.result.response.grant!.grantUid)?.decision).toBe(GrantDecision.DENY);
  expect(() => f.coordinator.createExecutionGrant(f.request, {
    principalUid: f.hosted.principalUid, participantUid: f.hosted.participant.participantUid,
  }, f.allocate)).toThrow("active local owner");
});


test("narrow reads hide unrelated levels and paginate exact historical versions", () => {
  const f = fixture();
  const read = f.coordinator.createGrant(f.ordinary(GrantLevel.READ), f.actor, f.allocate);
  if (read.case !== "created") throw new Error("expected creation");
  const uid = read.result.response.grant!.grantUid;
  expect(f.coordinator.getExecutionGrant(uid, f.actor).case).toBe("missing");
  const before = f.coordinator.listExecutionGrants({ limit: 1 }, f.actor);
  expect(before.case).toBe("page");
  if (before.case !== "page") throw new Error("expected page");
  expect(before.page.grants).toHaveLength(0);
  const updated = f.coordinator.createGrant({ ...f.ordinary(), idempotencyKey: "ordinary-upgrade" }, f.actor, f.allocate);
  expect(updated.case).toBe("created");
  const historical = f.coordinator.listExecutionGrants({ limit: 1, snapshotSequence: before.page.snapshotSequence }, f.actor);
  expect(historical.case === "page" && historical.page.grants.length).toBe(0);
  const current = f.coordinator.listExecutionGrants({ limit: 1 }, f.actor);
  expect(current.case === "page" && current.page.grants.length).toBe(1);
  expect(f.coordinator.getExecutionGrant(uid, f.actor).case).toBe("found");
});


test("narrow revoke preserves exact-target privacy and replays the durable cutoff result", () => {
  const f = fixture();
  const created = f.coordinator.createExecutionGrant(f.request, f.actor, f.allocate);
  if (created.case !== "created") throw new Error("expected creation");
  const request = { $typeName: "spaces.v1.RevokeExecutionGrantRequest" as const, grantUid: created.result.response.grant!.grantUid, idempotencyKey: "revoke" };
  const forceAt = timestampFromDate(new Date("2026-08-23T12:00:01Z"));
  const first = f.coordinator.revokeExecutionGrant(request, f.actor, forceAt);
  expect(first.response.grant?.revokedAt).toBeDefined();
  expect(first.replayed).toBe(false);
  expect(f.coordinator.revokeExecutionGrant(request, f.actor, forceAt).replayed).toBe(true);
  expect(() => f.coordinator.revokeExecutionGrant({ ...request, grantUid: transportTestUid("grt", 99_990) }, f.actor, forceAt)).toThrow();
  const unrelated = f.coordinator.createGrant({ ...f.ordinary(GrantLevel.READ), idempotencyKey: "unrelated-read" }, f.actor, f.allocate);
  if (unrelated.case !== "created") throw new Error("expected creation");
  expect(() => f.coordinator.revokeExecutionGrant({ ...request, grantUid: unrelated.result.response.grant!.grantUid, idempotencyKey: "unrelated-revoke" }, f.actor, forceAt)).toThrow("Grant not found");
  expect(f.repository.findGrant(unrelated.result.response.grant!.grantUid)?.revokedAt).toBeUndefined();
  const page = f.coordinator.listExecutionGrants({ limit: 1 }, f.actor);
  expect(page.case === "page" && page.page.grants[0]?.revokedAt).toBeDefined();
});


test("narrow creation and revocation replay survive recovered repository construction", () => {
  const f = fixture();
  const created = f.coordinator.createExecutionGrant(f.request, f.actor, f.allocate);
  if (created.case !== "created") throw new Error("expected creation");
  const request = { $typeName: "spaces.v1.RevokeExecutionGrantRequest" as const, grantUid: created.result.response.grant!.grantUid, idempotencyKey: "restart-revoke" };
  const forceAt = timestampFromDate(new Date("2026-08-23T12:00:01Z"));
  f.coordinator.revokeExecutionGrant(request, f.actor, forceAt);
  const restored = f.reopen();
  const replay = restored.createExecutionGrant(f.request, f.actor, () => { throw new Error("replay allocated"); });
  expect(replay.case === "created" && replay.result.replayed).toBe(true);
  expect(restored.revokeExecutionGrant(request, f.actor, forceAt).replayed).toBe(true);
  expect(restored.getExecutionGrant(request.grantUid, f.actor).case).toBe("found");
});

test("narrow management retains raw hard-block denial and commits revoke refusal audit", () => {
  const f = fixture(["core.grants/1"]);
  const denied = f.coordinator.createExecutionGrant(f.request, f.actor, f.allocate);
  expect(denied.case).toBe("denied");
  if (denied.case !== "denied") throw new Error("expected denial");
  expect(denied.denial.decision).toBe(GrantDecision.DENY);
  const before = f.repository.grantAuditStreamBoundary(f.hostUid).lastSequence;
  expect(() => f.coordinator.revokeExecutionGrant({ $typeName: "spaces.v1.RevokeExecutionGrantRequest", grantUid: transportTestUid("grt", 99_990), idempotencyKey: "denied-revoke" }, f.actor,
    timestampFromDate(new Date("2026-08-23T12:00:01Z")))).toThrow("management was denied");
  expect(f.repository.grantAuditStreamBoundary(f.hostUid).lastSequence).toBe(before + 1n);
});


test("narrow pagination scans hidden batches and keeps historical level on continuation", () => {
  const f = fixture();
  const forceAt = timestampFromDate(new Date("2026-08-23T12:00:01Z"));
  for (let index = 0; index < 5; index++) {
    const hidden = f.coordinator.createGrant({ ...f.ordinary(GrantLevel.READ), idempotencyKey: `hidden-${index}` }, f.actor, f.allocate);
    if (hidden.case !== "created") throw new Error("expected creation");
    f.repository.revokeGrantIdempotent(create(RevokeGrantRequestSchema, { grantUid: hidden.result.response.grant!.grantUid, idempotencyKey: `hidden-revoke-${index}` }), f.actor, forceAt);
  }
  const first = f.coordinator.createExecutionGrant({ ...f.request, idempotencyKey: "first-visible" }, f.actor, f.allocate);
  if (first.case !== "created") throw new Error("expected creation");
  f.coordinator.revokeExecutionGrant({ $typeName: "spaces.v1.RevokeExecutionGrantRequest", grantUid: first.result.response.grant!.grantUid, idempotencyKey: "first-revoke" }, f.actor, forceAt);
  const second = f.coordinator.createExecutionGrant({ ...f.request, idempotencyKey: "second-visible" }, f.actor, f.allocate);
  if (second.case !== "created") throw new Error("expected creation");
  const page1 = f.coordinator.listExecutionGrants({ limit: 1 }, f.actor);
  if (page1.case !== "page") throw new Error("expected page");
  expect(page1.page.grants.map(g => g.grantUid)).toEqual([first.result.response.grant!.grantUid]);
  expect(page1.page.next).toBeDefined();
  f.coordinator.createGrant({ ...f.ordinary(GrantLevel.READ), idempotencyKey: "downgrade-current" }, f.actor, f.allocate);
  const page2 = f.coordinator.listExecutionGrants({ limit: 1, snapshotSequence: page1.page.snapshotSequence, after: page1.page.next! }, f.actor);
  if (page2.case !== "page") throw new Error("expected page");
  expect(page2.page.snapshotSequence).toBe(page1.page.snapshotSequence);
  expect(page2.page.grants.map(g => [g.grantUid, g.level])).toEqual([[second.result.response.grant!.grantUid, GrantLevel.EXECUTE]]);
  expect(page2.page.next).toBeUndefined();
  expect(() => f.coordinator.listExecutionGrants({ limit: 1001 }, f.actor)).toThrow("limit is invalid");
});


test("narrow create refuses a cached response outside its resource boundary", () => {
  const f = fixture();
  const result = f.coordinator.createExecutionGrant(f.request, f.actor, f.allocate);
  if (result.case !== "created") throw new Error("expected creation");
  const db = new Database(f.ledgerPath);
  try {
    const response = create(CreateGrantResponseSchema, { grant: { ...result.result.response.grant!, level: GrantLevel.READ } });
    db.query("UPDATE idempotency_results SET result = ? WHERE principal_uid = ? AND method = ? AND idempotency_key = ?")
      .run(toBinary(CreateGrantResponseSchema, response), f.actor.principalUid, "spaces.v1.HarnessPermissionService/CreateExecutionGrant", f.request.idempotencyKey);
  } finally { db.close(); }
  expect(() => f.coordinator.createExecutionGrant(f.request, f.actor, f.allocate)).toThrow("outside the harness permission profile");
});
