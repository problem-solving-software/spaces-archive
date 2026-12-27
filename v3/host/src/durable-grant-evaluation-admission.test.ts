import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { create, toBinary } from "@bufbuild/protobuf";
import { EvaluateGrantRequestSchema, GrantDecision, GrantLevel, SecurityProfileSchema, ThreadSchema, ThreadStatus } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ParticipantSchema, SpaceSchema, SpaceStatus } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { PublicSigningKeySchema, SigningAlgorithm } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DurableHostSecurityStore } from "./durable-host-security.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { DurablePrincipalAuthorizationCoordinator } from "./principal-authorization-coordinator.ts";
import { MemoryHostKeyProvider, configuration, initialize } from "./durable-host-security-helpers.ts";
import { transportTestUid } from "./transport-test-fixture.ts";
import { CreateGrantRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import { GrantScopeSchema, EvaluateGrantResponse_DenyCause } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

const cleanups: Array<() => void> = [];
let nextUid = 20_000;
afterEach(() => {
  const failures: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { cleanup(); } catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures, "admission cleanup failed");
});

function fixture(hardBlocked = false) {
  const dir = mkdtempSync(join(tmpdir(), "spaceskit-admission-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const security = new DurableHostSecurityStore(configuration(join(dir, "security.sqlite3"), new MemoryHostKeyProvider()));
  cleanups.push(() => security.close());
  const owner = initialize(security, create(PublicSigningKeySchema, { algorithm: SigningAlgorithm.ED25519, publicKey: new Uint8Array(32).fill(7) }));
  const hosted = security.ensureInternalHostedAgent();
  const authority = { localOwnerPrincipalUid: owner.localOwnerPrincipal.principalUid, securityProfile: create(SecurityProfileSchema, { profileRef: "admission", displayName: "Admission", hardBlockedCapabilities: [] }), capabilityRegistry: [
    { capability: "profile.work/1", grantable: true, levels: [GrantLevel.EXECUTE], scopeKinds: ["spaceUid" as const], defaultDecision: GrantDecision.DENY as const },
    { capability: "core.grants/1", grantable: true, levels: [GrantLevel.READ, GrantLevel.WRITE], scopeKinds: ["hostWide" as const, "spaceUid" as const], defaultDecision: GrantDecision.DENY as const },
    { capability: "test.target/1", grantable: true, levels: [GrantLevel.READ], scopeKinds: ["hostWide" as const], defaultDecision: GrantDecision.DENY as const },
  ] };
  if (hardBlocked) authority.securityProfile.hardBlockedCapabilities.push("core.grants/1");
  const now = new Date("2026-07-19T12:00:00Z");
  let clockCalls = 0;
  let clockHook: (() => void) | undefined;
  const ledgerPath = join(dir, "ledger.sqlite3");
  const options = { grantEvaluatorAuthority: authority, requiredParticipants: [hosted.participant] };
  const ledger = new DurableSpaceLedgerRepository(ledgerPath, () => {
    clockCalls++;
    const hook = clockHook;
    clockHook = undefined;
    hook?.();
    return now;
  }, options);
  cleanups.push(() => ledger.close());
  const coordinator = new DurablePrincipalAuthorizationCoordinator(security, ledger); coordinator.synchronize();
  const spaceUid = transportTestUid("spc", 880); const threadUid = transportTestUid("thr", 881); const timestamp = create(TimestampSchema, { seconds: BigInt(now.getTime() / 1000) });
  ledger.createSpace({ space: create(SpaceSchema, { spaceUid, name: "Admission", status: SpaceStatus.ACTIVE, defaultThreadUid: threadUid, createdByParticipantUid: owner.localOwnerParticipant.participantUid, createdAt: timestamp, updatedAt: timestamp }), creator: create(ParticipantSchema, owner.localOwnerParticipant), defaultThread: create(ThreadSchema, { threadUid, spaceUid, title: "Main", status: ThreadStatus.ACTIVE, createdByParticipantUid: owner.localOwnerParticipant.participantUid, createdAt: timestamp, updatedAt: timestamp }), emittedAt: now });
  const actor = { principalUid: owner.localOwnerPrincipal.principalUid, participantUid: owner.localOwnerParticipant.participantUid };
  const target = { principalUid: hosted.principalUid, participantUid: hosted.participantUid };
  const request = (principalUid = target.principalUid) => create(EvaluateGrantRequestSchema, { principalUid, participantUid: target.participantUid, capability: "test.target/1", level: GrantLevel.READ });
  const grantRequest = (decision = GrantDecision.ALLOW, capability = "core.grants/1") =>
    create(CreateGrantRequestSchema, {
      ...target, capability, level: GrantLevel.READ, decision, reason: "admission fixture",
      scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
      idempotencyKey: transportTestUid("idm", nextUid++),
    });
  const grant = (input = grantRequest(), controller = coordinator) => {
    const result = controller.createGrant(input, actor, () => transportTestUid("grt", nextUid++));
    if (result.case !== "created") throw new Error("fixture Grant refused");
    return result.result.response.grant!;
  };
  const openPeer = () => {
    const peer = new DurableSpaceLedgerRepository(ledgerPath, () => now, options);
    cleanups.push(() => peer.close());
    const controller = new DurablePrincipalAuthorizationCoordinator(security, peer);
    controller.synchronize();
    return controller;
  };
  return {
    security, ledger, ledgerPath, coordinator, actor, target, request, grantRequest,
    grant, spaceUid, now, openPeer,
    armClock: (hook: () => void) => { clockHook = hook; }, clockCalls: () => clockCalls,
  };
}

describe("private Grant caller admission", () => {
  test("non-owner caller is denied before target owner evaluation", () => {
    const f = fixture();
    const result = f.coordinator.evaluateGrantAdmission(f.request(f.actor.principalUid), f.target);
    expect(result.case).toBe("denied");
    if (result.case !== "denied") throw new Error("caller unexpectedly admitted");
    expect(result.callerResponse.decision).toBe(GrantDecision.DENY);
  });
  test("owner caller reaches target evaluation", () => {
    const f = fixture();
    const result = f.coordinator.evaluateGrantAdmission(f.request(), f.actor);
    expect(result.case).toBe("allowed");
    if (result.case !== "allowed") throw new Error("owner unexpectedly refused");
    expect(result.targetResponse).toEqual(f.coordinator.evaluateGrantDryRun(f.request()));
    expect(result.targetResponse.decision).toBe(GrantDecision.DENY);
  });
  test("caller denial short-circuits a missing target", () => {
    const f = fixture();
    const request = f.request(transportTestUid("pri", 999));
    expect(f.coordinator.evaluateGrantAdmission(request, f.target).case).toBe("denied");
    f.grant(f.grantRequest(GrantDecision.PROMPT));
    const result = f.coordinator.evaluateGrantAdmission(request, f.target);
    expect(result.case).toBe("denied");
    if (result.case !== "denied") throw new Error("prompt caller unexpectedly admitted");
    expect(result.callerResponse.decision).toBe(GrantDecision.PROMPT);
  });

  test("source disable overrides live caller READ and catches up stale mirror", () => {
    const f = fixture();
    f.grant();
    expect(f.coordinator.evaluateGrantAdmission(f.request(), f.target).case).toBe("allowed");
    f.security.disablePrincipal(f.target.principalUid, { authorizationReference: "approved" });
    expect(f.security.principalAuthorizationHead()!.lastSeq)
      .toBeGreaterThan(f.ledger.principalAuthorizationMirrorHead()!.lastSeq);
    const result = f.coordinator.evaluateGrantAdmission(f.request(), f.target);
    expect(result.case).toBe("denied");
    if (result.case !== "denied") throw new Error("disabled caller admitted");
    expect(result.callerResponse.denyCause).toBe(EvaluateGrantResponse_DenyCause.DEFAULT);
  });

  test("participant mismatch and absence fail closed and release the gate", () => {
    const f = fixture();
    for (const participantUid of [f.target.participantUid, transportTestUid("prt", 999)]) {
      expect(() => f.coordinator.evaluateGrantAdmission(f.request(), { ...f.actor, participantUid })).toThrow();
      expect(f.coordinator.evaluateGrantAdmission(f.request(), f.actor).case).toBe("allowed");
    }
  });

  test("deactivated global participant cannot use owner bypass", () => {
    const f = fixture();
    const participant = create(ParticipantSchema, f.ledger.findParticipant(f.actor.participantUid)!);
    participant.deactivatedAt = create(TimestampSchema, {
      seconds: BigInt(f.now.getTime() / 1000),
    });
    const db = new Database(f.ledgerPath);
    try {
      // Exercise the defensive liveness check with a canonical inactive projection.
      db.query("UPDATE participants SET message = ? WHERE participant_uid = ?")
        .run(toBinary(ParticipantSchema, participant), participant.participantUid);
    } finally { db.close(); }
    expect(() => f.coordinator.evaluateGrantAdmission(f.request(), f.actor)).toThrow(/inactive/);
    expect(f.coordinator.ready()).toBe(true);
  });

  test("caller READ scope is independent of target capability and coordinates", () => {
    const f = fixture();
    const grant = f.grantRequest();
    grant.scope = create(GrantScopeSchema, { scope: { case: "spaceUid", value: f.spaceUid } });
    f.grant(grant);
    const request = f.request(f.actor.principalUid);
    request.capability = "profile.work/1";
    request.level = GrantLevel.EXECUTE;
    request.path = "/outside";
    request.terminalUid = transportTestUid("trm", 999);
    request.spaceUid = f.spaceUid;
    expect(f.coordinator.evaluateGrantAdmission(request, f.target).case).toBe("allowed");
    request.spaceUid = transportTestUid("spc", 999);
    expect(f.coordinator.evaluateGrantAdmission(request, f.target).case).toBe("denied");
    request.spaceUid = undefined;
    expect(f.coordinator.evaluateGrantAdmission(request, f.target).case).toBe("denied");
  });

  test("caller hard block beats owner and short-circuits missing target", () => {
    const f = fixture(true);
    const result = f.coordinator.evaluateGrantAdmission(f.request(transportTestUid("pri", 999)), f.actor);
    expect(result.case).toBe("denied");
    if (result.case !== "denied") throw new Error("hard-blocked caller admitted");
    expect(result.callerResponse.denyCause).toBe(EvaluateGrantResponse_DenyCause.HARD_BLOCKED);
  });

  test("admission is write-free even when a Grant becomes due", () => {
    const f = fixture();
    const request = f.grantRequest();
    request.expiresAt = create(TimestampSchema, { seconds: BigInt(f.now.getTime() / 1000) + 1n });
    f.grant(request);
    const rows = () => {
      const db = new Database(f.ledgerPath, { readonly: true });
      try {
        return JSON.stringify(Object.fromEntries([
          "grants", "grant_versions", "grant_audit_records", "grant_audit_heads", "asks", "space_ledger",
        ].map((table) => [table, db.query(`SELECT * FROM ${table}`).all()])));
      } finally { db.close(); }
    };
    const before = rows();
    expect(f.coordinator.evaluateGrantAdmission(f.request(), f.target).case).toBe("allowed");
    f.now.setTime(f.now.getTime() + 1000);
    expect(f.coordinator.evaluateGrantAdmission(f.request(), f.target).case).toBe("denied");
    expect(rows()).toBe(before);
    f.grant(f.grantRequest(GrantDecision.PROMPT));
    const beforePrompt = rows();
    const result = f.coordinator.evaluateGrantAdmission(f.request(), f.target);
    expect(result.case).toBe("denied");
    if (result.case !== "denied") throw new Error("prompt caller admitted");
    expect(result.callerResponse.decision).toBe(GrantDecision.PROMPT);
    expect(rows()).toBe(beforePrompt);
  });

  test("one WAL snapshot and clock sample bind caller and target", () => {
    const f = fixture();
    f.grant();
    const peer = f.openPeer();
    let grantedUid: string | undefined;
    const before = f.clockCalls();
    f.armClock(() => { grantedUid = f.grant(f.grantRequest(GrantDecision.ALLOW, "test.target/1"), peer).grantUid; });
    const first = f.coordinator.evaluateGrantAdmission(f.request(), f.target);
    expect(f.clockCalls() - before).toBe(1);
    expect(first.case).toBe("allowed");
    if (first.case !== "allowed") throw new Error("caller unexpectedly refused");
    expect(first.targetResponse.decision).toBe(GrantDecision.DENY);
    const next = f.coordinator.evaluateGrantAdmission(f.request(), f.target);
    expect(next.case).toBe("allowed");
    if (next.case !== "allowed") throw new Error("caller unexpectedly refused");
    expect(next.targetResponse.decision).toBe(GrantDecision.ALLOW);
    expect(next.targetResponse.matchedGrantUid).toBe(grantedUid);
  });
});
