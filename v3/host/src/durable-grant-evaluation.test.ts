import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { create } from "@bufbuild/protobuf";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EvaluateGrantRequestSchema, EvaluateGrantResponse_DenyCause, GrantDecision, GrantLevel, GrantScopeSchema, SecurityProfileSchema, ThreadSchema, ThreadStatus } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { CreateGrantRequestSchema, RevokeGrantRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import { ParticipantSchema, SpaceSchema, SpaceStatus } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { PublicSigningKeySchema, SigningAlgorithm } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { DurableHostSecurityStore } from "./durable-host-security.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { DurablePrincipalAuthorizationCoordinator } from "./principal-authorization-coordinator.ts";
import { MemoryHostKeyProvider, configuration, initialize } from "./durable-host-security-helpers.ts";
import { transportTestUid } from "./transport-test-fixture.ts";

const dirs: string[] = [];
const active: Array<{ ledger: DurableSpaceLedgerRepository; security: DurableHostSecurityStore }> = [];
let nextId = 10_000;
afterEach(() => {
  for (const f of active.splice(0)) { try { f.ledger.close(); } catch {} try { f.security.close(); } catch {} }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fixture(withAuthority = true) {
  const d = mkdtempSync(join(tmpdir(), "spaceskit-dry-run-")); dirs.push(d);
  const security = new DurableHostSecurityStore(configuration(join(d, "security.sqlite3"), new MemoryHostKeyProvider()));
  const owner = initialize(security, create(PublicSigningKeySchema, { algorithm: SigningAlgorithm.ED25519, publicKey: new Uint8Array(32).fill(9) }));
  const hosted = security.ensureInternalHostedAgent();
  const authority = {
    localOwnerPrincipalUid: owner.localOwnerPrincipal.principalUid,
    securityProfile: create(SecurityProfileSchema, { profileRef: "dry-run", displayName: "Dry run", hardBlockedCapabilities: ["test.hard/1"] }),
    capabilityRegistry: [
      { capability: "profile.work/1", grantable: true, levels: [GrantLevel.EXECUTE], scopeKinds: ["spaceUid" as const], defaultDecision: GrantDecision.DENY as const },
      { capability: "core.grants/1", grantable: true, levels: [GrantLevel.WRITE], scopeKinds: ["hostWide" as const], defaultDecision: GrantDecision.DENY as const },
      { capability: "test.allow/1", grantable: true, levels: [GrantLevel.READ, GrantLevel.WRITE, GrantLevel.EXECUTE], scopeKinds: ["spaceUid" as const, "hostWide" as const], defaultDecision: GrantDecision.DENY as const },
      { capability: "test.prompt/1", grantable: true, levels: [GrantLevel.READ], scopeKinds: ["hostWide" as const], defaultDecision: GrantDecision.PROMPT as const },
      { capability: "test.hard/1", grantable: true, levels: [GrantLevel.EXECUTE], scopeKinds: ["hostWide" as const], defaultDecision: GrantDecision.DENY as const },
    ],
  };
  const now = new Date("2026-07-19T12:00:00.000Z");
  let clockArmed = false; let clockCalls = 0; let clockHook: (() => void) | undefined;
  const ledgerPath = join(d, "ledger.sqlite3");
  const clock = () => { clockCalls += 1; if (clockArmed) { clockArmed = false; clockHook?.(); } return now; };
  const ledger = new DurableSpaceLedgerRepository(ledgerPath, clock, { ...(withAuthority ? { grantEvaluatorAuthority: authority } : {}), requiredParticipants: [hosted.participant] });
  active.push({ ledger, security });
  const coordinator = new DurablePrincipalAuthorizationCoordinator(security, ledger); coordinator.synchronize();
  const spaceUid = transportTestUid("spc", 701); const threadUid = transportTestUid("thr", 702);
  const timestamp = create(TimestampSchema, { seconds: BigInt(now.getTime() / 1000) });
  ledger.createSpace({
    space: create(SpaceSchema, { spaceUid, name: "Dry run", status: SpaceStatus.ACTIVE, defaultThreadUid: threadUid, createdByParticipantUid: owner.localOwnerParticipant.participantUid, createdAt: timestamp, updatedAt: timestamp }),
    creator: create(ParticipantSchema, owner.localOwnerParticipant),
    defaultThread: create(ThreadSchema, { threadUid, spaceUid, title: "Main", status: ThreadStatus.ACTIVE, createdByParticipantUid: owner.localOwnerParticipant.participantUid, createdAt: timestamp, updatedAt: timestamp }),
    emittedAt: now,
  });
  const ownerActor = { principalUid: owner.localOwnerPrincipal.principalUid, participantUid: owner.localOwnerParticipant.participantUid };
  const targetActor = { principalUid: hosted.principalUid, participantUid: hosted.participantUid };
  const request = (decision: GrantDecision, capability = "test.allow/1", extra: Record<string, unknown> = {}) => create(CreateGrantRequestSchema, { capability, level: GrantLevel.READ, decision, principalUid: targetActor.principalUid, participantUid: targetActor.participantUid, scope: create(GrantScopeSchema, { scope: { case: "spaceUid", value: spaceUid } }), reason: "fixture", idempotencyKey: transportTestUid("idm", nextId++), ...extra });
  const evaluate = (capability = "test.allow/1", extra: Record<string, unknown> = {}) => coordinator.evaluateGrantDryRun(create(EvaluateGrantRequestSchema, { principalUid: targetActor.principalUid, participantUid: targetActor.participantUid, capability, level: GrantLevel.READ, spaceUid, ...extra }));
  const openPeer = () => {
    const peerLedger = new DurableSpaceLedgerRepository(ledgerPath, () => now, { ...(withAuthority ? { grantEvaluatorAuthority: authority } : {}), requiredParticipants: [hosted.participant] });
    const peerCoordinator = new DurablePrincipalAuthorizationCoordinator(security, peerLedger); peerCoordinator.synchronize();
    return { ledger: peerLedger, coordinator: peerCoordinator };
  };
  return { ledgerPath, security, ledger, coordinator, owner, hosted, ownerActor, targetActor, spaceUid, now, request, evaluate, openPeer, armClock: (hook: () => void) => { clockHook = hook; clockArmed = true; }, clockCalls: () => clockCalls };
}
function close(f: ReturnType<typeof fixture>) { f.ledger.close(); f.security.close(); }
function counts(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    const names = ["grants", "grant_versions", "grant_audit_records", "asks", "space_ledger"];
    return Object.fromEntries(names.map((n) => [n, Number((db.query(`SELECT COUNT(*) n FROM ${n}`).get() as { n: number }).n)]));
  } finally { db.close(); }
}
function fullRows(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    const names = ["grants", "grant_versions", "grant_audit_records", "grant_audit_heads", "asks", "space_ledger"];
    return JSON.stringify(Object.fromEntries(names.map((n) => [n, db.query(`SELECT * FROM ${n}`).all()])));
  } finally { db.close(); }
}

describe("private Grant dry-run", () => {
  test("non-owner grants enforce default denial and overlapping deny precedence", () => {
    const f = fixture();
    expect(f.evaluate().decision).toBe(GrantDecision.DENY);
    const allow = f.coordinator.createGrant(f.request(GrantDecision.ALLOW), f.ownerActor, () => transportTestUid("grt", 710));
    expect(allow.case).toBe("created"); expect(f.evaluate().decision).toBe(GrantDecision.ALLOW);
    if (allow.case !== "created") throw new Error("grant not created");
    expect(f.evaluate().matchedGrantUid).toBe(allow.result.response.grant?.grantUid);
    const deny = f.coordinator.createGrant(f.request(GrantDecision.DENY, "test.allow/1", { scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }) }), f.ownerActor, () => transportTestUid("grt", 711));
    expect(deny.case).toBe("created"); expect(f.evaluate().decision).toBe(GrantDecision.DENY);
    if (deny.case !== "created") throw new Error("deny not created");
    expect(f.evaluate().matchedGrantUid).toBe(deny.result.response.grant?.grantUid);
    f.ledger.revokeGrantIdempotent(
      create(RevokeGrantRequestSchema, { grantUid: allow.result.response.grant!.grantUid, idempotencyKey: transportTestUid("idm", 7101) }),
      f.ownerActor,
      create(TimestampSchema, { seconds: BigInt(new Date("2026-07-19T12:00:01.000Z").getTime() / 1000) }),
    );
    expect(f.evaluate().decision).toBe(GrantDecision.DENY);
    expect(f.evaluate("test.prompt/1").decision).toBe(GrantDecision.PROMPT);
    close(f);
  });

  test("scope mismatches and source disable override a live allow", () => {
    const f = fixture();
    const grant = f.coordinator.createGrant(f.request(GrantDecision.ALLOW), f.ownerActor, () => transportTestUid("grt", 720));
    expect(grant.case).toBe("created");
    expect(f.evaluate("test.allow/1", { spaceUid: transportTestUid("spc", 999) }).decision).toBe(GrantDecision.DENY);
    expect(f.evaluate("test.allow/1", { participantUid: transportTestUid("prt", 999) }).decision).toBe(GrantDecision.DENY);
    expect(f.evaluate("test.hard/1").denyCause).toBe(EvaluateGrantResponse_DenyCause.HARD_BLOCKED);
    const live = f.coordinator.createGrant(f.request(GrantDecision.ALLOW), f.ownerActor, () => transportTestUid("grt", 722));
    expect(live.case).toBe("created"); expect(f.evaluate().decision).toBe(GrantDecision.ALLOW);
    f.security.disablePrincipal(f.hosted.principalUid, { authorizationReference: "approved" });
    expect(f.security.principalAuthorizationHead()!.lastSeq).toBeGreaterThan(f.ledger.principalAuthorizationMirrorHead()!.lastSeq);
    expect(f.evaluate().decision).toBe(GrantDecision.DENY); close(f);
  });

  test("live allow is read-only and owner hard block takes precedence", () => {
    const f = fixture();
    const ownerRequest = create(EvaluateGrantRequestSchema, { principalUid: f.owner.localOwnerPrincipal.principalUid, capability: "test.hard/1", level: GrantLevel.EXECUTE });
    expect(f.coordinator.evaluateGrantDryRun(ownerRequest).denyCause).toBe(EvaluateGrantResponse_DenyCause.HARD_BLOCKED);
    const grant = f.coordinator.createGrant(f.request(GrantDecision.ALLOW), f.ownerActor, () => transportTestUid("grt", 730));
    expect(grant.case).toBe("created");
    const listeners: unknown[] = []; const off = f.ledger.observeCommits((c) => listeners.push(c)); const offGrant = f.ledger.observeGrantAuditCommits((c) => listeners.push(c));
    const before = counts(f.ledgerPath); const response = f.evaluate();
    expect(response.decision).toBe(GrantDecision.ALLOW); expect(response).not.toBe(f.evaluate());
    expect(counts(f.ledgerPath)).toEqual(before); expect(listeners).toHaveLength(0); off(); offGrant(); close(f);
  });

  test("dry-run is read-only across every result and lexical paths reject", () => {
    const f = fixture(); const before = counts(f.ledgerPath);
    f.evaluate(); f.evaluate("test.prompt/1"); f.evaluate("test.hard/1");
    expect(counts(f.ledgerPath)).toEqual(before); expect(f.coordinator.ready()).toBe(true);
    expect(() => f.coordinator.evaluateGrantDryRun(create(EvaluateGrantRequestSchema, { principalUid: "../bad", capability: "test.allow/1", level: GrantLevel.READ }))).toThrow();
    expect(() => f.coordinator.evaluateGrantDryRun(create(EvaluateGrantRequestSchema, { principalUid: f.targetActor.principalUid, capability: "test.allow/1", level: GrantLevel.READ, path: "/a/../b" }))).toThrow();
    expect(() => f.coordinator.evaluateGrantDryRun(create(EvaluateGrantRequestSchema, { principalUid: f.targetActor.principalUid, capability: "test.allow/1", level: GrantLevel.READ, path: "/e\u0301" }))).toThrow();
    expect(f.coordinator.evaluateGrantDryRun(create(EvaluateGrantRequestSchema, { principalUid: f.targetActor.principalUid, capability: "test.allow/1", level: GrantLevel.READ, path: "/" })).decision).toBe(GrantDecision.DENY);
    close(f);
  });

  test("missing authority rejects and does not leave the coordinator gate busy", () => {
    const f = fixture(false);
    const coordinator = f.coordinator;
    expect(() => coordinator.evaluateGrantDryRun(create(EvaluateGrantRequestSchema, { principalUid: f.owner.localOwnerPrincipal.principalUid, capability: "test.allow/1", level: GrantLevel.READ }))).toThrow(/authority/);
    expect(() => coordinator.evaluateGrantDryRun(create(EvaluateGrantRequestSchema, { principalUid: f.owner.localOwnerPrincipal.principalUid, capability: "test.allow/1", level: GrantLevel.READ }))).toThrow(/authority/);
    f.ledger.close(); f.security.close();
  });

  test("missing target throws, releases the gate, and a later valid read still works", () => {
    const f = fixture();
    expect(() => f.coordinator.evaluateGrantDryRun(create(EvaluateGrantRequestSchema, { principalUid: transportTestUid("pri", 9999), capability: "test.allow/1", level: GrantLevel.READ }))).toThrow();
    expect(f.coordinator.ready()).toBe(true);
    expect(f.evaluate().decision).toBe(GrantDecision.DENY);
    close(f);
  });

  test("source failure fails closed without grant or ledger effects", () => {
    const f = fixture();
    const seeded = f.coordinator.createGrant(f.request(GrantDecision.ALLOW), f.ownerActor, () => transportTestUid("grt", 760));
    expect(seeded.case).toBe("created"); const before = counts(f.ledgerPath);
    f.security.close();
    expect(() => f.coordinator.evaluateGrantDryRun(create(EvaluateGrantRequestSchema, { principalUid: f.targetActor.principalUid, capability: "test.allow/1", level: GrantLevel.READ }))).toThrow();
    expect(f.coordinator.ready()).toBe(false);
    expect(counts(f.ledgerPath)).toEqual(before);
    f.ledger.close();
  });

  test("future-expiring allow becomes DEFAULT DENY at exact expiry without a sweep", () => {
    const f = fixture();
    try {
      const expiryMs = f.now.getTime() + 1_000;
      const expiry = create(TimestampSchema, { seconds: BigInt(Math.floor(expiryMs / 1_000)), nanos: (expiryMs % 1_000) * 1_000_000 });
      const created = f.coordinator.createGrant(f.request(GrantDecision.ALLOW, "test.allow/1", { expiresAt: expiry }), f.ownerActor, () => transportTestUid("grt", 740));
      expect(created.case).toBe("created");
      if (created.case !== "created") throw new Error("grant not created");
      expect(f.evaluate().decision).toBe(GrantDecision.ALLOW);
      const persistedExpiry = created.result.response.grant?.expiresAt;
      const before = fullRows(f.ledgerPath);
      const commits: unknown[] = [];
      const offLedger = f.ledger.observeCommits((c) => commits.push(c));
      const offAudit = f.ledger.observeGrantAuditCommits((c) => commits.push(c));
      try {
        f.now.setTime(expiryMs);
        const response = f.evaluate();
        expect(response.decision).toBe(GrantDecision.DENY);
        expect(response.denyCause).toBe(EvaluateGrantResponse_DenyCause.DEFAULT);
        expect(fullRows(f.ledgerPath)).toBe(before);
        expect(commits).toHaveLength(0);
        const retained = f.ledger.findGrant(created.result.response.grant!.grantUid)!;
        expect(retained.expiresAt).toEqual(persistedExpiry);
        expect(retained.revokedAt).toBeUndefined();
      } finally { offLedger(); offAudit(); }
    } finally { close(f); }
  });

  test("revoking the only live allow changes ALLOW to DEFAULT DENY", () => {
    const f = fixture();
    try {
      const g = f.coordinator.createGrant(f.request(GrantDecision.ALLOW), f.ownerActor, () => transportTestUid("grt", 770));
      expect(g.case).toBe("created"); if (g.case !== "created") throw new Error("grant not created");
      expect(f.evaluate().decision).toBe(GrantDecision.ALLOW); expect(f.evaluate().matchedGrantUid).toBe(g.result.response.grant?.grantUid);
      f.ledger.revokeGrantIdempotent(create(RevokeGrantRequestSchema, { grantUid: g.result.response.grant!.grantUid, idempotencyKey: transportTestUid("idm", 7701) }), f.ownerActor, create(TimestampSchema, { seconds: BigInt(f.now.getTime() / 1000 + 1) }));
      expect(f.evaluate().decision).toBe(GrantDecision.DENY); expect(f.evaluate().denyCause).toBe(EvaluateGrantResponse_DenyCause.DEFAULT);
    } finally { close(f); }
  });

  test("owner bypass recovers after direct readiness invalidation", () => {
    const f = fixture();
    try {
      const r = create(EvaluateGrantRequestSchema, { principalUid: f.owner.localOwnerPrincipal.principalUid, capability: "test.allow/1", level: GrantLevel.READ });
      expect(f.coordinator.evaluateGrantDryRun(r).decision).toBe(GrantDecision.ALLOW); f.ledger.invalidatePrincipalAuthorizationReadiness();
      expect(() => f.ledger.evaluateGrantDryRun(r)).toThrow(); expect(f.coordinator.evaluateGrantDryRun(r).decision).toBe(GrantDecision.ALLOW);
    } finally { close(f); }
  });

  test("mutating a dry-run response cannot corrupt later response or stored grant", () => {
    const f = fixture();
    try {
      const g = f.coordinator.createGrant(f.request(GrantDecision.ALLOW), f.ownerActor, () => transportTestUid("grt", 780));
      expect(g.case).toBe("created"); if (g.case !== "created") throw new Error("grant not created");
      const first = f.evaluate(); const uid = first.matchedGrantUid; first.decision = GrantDecision.DENY; first.matchedGrantUid = "corrupt";
      const next = f.evaluate(); expect(next.decision).toBe(GrantDecision.ALLOW); expect(next.matchedGrantUid).toBe(uid); expect(f.ledger.findGrant(uid!)?.decision).toBe(GrantDecision.ALLOW);
    } finally { close(f); }
  });

  test("invalid trusted clock rejects, releases gate, and valid clock recovers", () => {
    const f = fixture();
    try { f.now.setTime(Number.NaN); expect(() => f.evaluate()).toThrow(); expect(f.coordinator.ready()).toBe(true); f.now.setTime(new Date("2026-07-19T12:00:00.000Z").getTime()); expect(f.evaluate().decision).toBe(GrantDecision.DENY); } finally { close(f); }
  });

  test("WAL snapshot is stable while a peer commits a grant update", () => {
    const f = fixture();
    const created = f.coordinator.createGrant(f.request(GrantDecision.ALLOW), f.ownerActor, () => transportTestUid("grt", 750));
    expect(created.case).toBe("created"); if (created.case !== "created") throw new Error("grant not created");
    const peer = f.openPeer();
    try {
      let hookCalls = 0;
      const callsBefore = f.clockCalls();
      f.armClock(() => {
        hookCalls += 1;
        const updated = peer.coordinator.createGrant(f.request(GrantDecision.ALLOW, "test.allow/1", { level: GrantLevel.WRITE }), f.ownerActor, () => transportTestUid("grt", 751));
        expect(updated.case).toBe("created");
      });
      const first = f.coordinator.evaluateGrantDryRun(create(EvaluateGrantRequestSchema, { principalUid: f.targetActor.principalUid, participantUid: f.targetActor.participantUid, capability: "test.allow/1", level: GrantLevel.WRITE, spaceUid: f.spaceUid }));
      expect(first.decision).toBe(GrantDecision.DENY);
      expect(hookCalls).toBe(1);
      expect(f.clockCalls() - callsBefore).toBe(1);
      const next = f.evaluate("test.allow/1", { level: GrantLevel.WRITE });
      expect(next.decision).toBe(GrantDecision.ALLOW);
      expect(next.matchedGrantUid).toBe(created.result.response.grant?.grantUid);
      expect(f.ledger.findGrant(created.result.response.grant!.grantUid)?.level).toBe(GrantLevel.WRITE);
    } finally { peer.ledger.close(); close(f); }
  });
});
