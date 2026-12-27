import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { create } from "@bufbuild/protobuf";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  EvaluateGrantRequestSchema,
  GrantDecision,
  GrantLevel,
  SecurityProfileSchema,
  ThreadSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  PublicSigningKeySchema,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { DurableHostSecurityStore } from "./durable-host-security.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { DurablePrincipalAuthorizationCoordinator } from "./principal-authorization-coordinator.ts";
import { configuration, initialize, MemoryHostKeyProvider } from "./durable-host-security-helpers.ts";
import { transportTestUid } from "./transport-test-fixture.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-readiness-"));
  directories.push(directory);
  const security = new DurableHostSecurityStore(
    configuration(join(directory, "security.sqlite3"), new MemoryHostKeyProvider()),
  );
  const owner = initialize(security, create(PublicSigningKeySchema, {
    algorithm: SigningAlgorithm.ED25519,
    publicKey: new Uint8Array(32).fill(7),
  }));
  const hosted = security.ensureInternalHostedAgent();
  const authority = {
    localOwnerPrincipalUid: owner.localOwnerPrincipal.principalUid,
    securityProfile: create(SecurityProfileSchema, {
      profileRef: "readiness",
      displayName: "Readiness",
      hardBlockedCapabilities: [],
    }),
    capabilityRegistry: [
      {
        capability: "profile.work/1",
        grantable: true,
        levels: [GrantLevel.EXECUTE],
        scopeKinds: ["spaceUid" as const],
        defaultDecision: GrantDecision.DENY as const,
      },
      {
        capability: "test.target/1",
        grantable: true,
        levels: [GrantLevel.READ],
        scopeKinds: ["hostWide" as const],
        defaultDecision: GrantDecision.DENY as const,
      },
      {
        capability: "core.grants/1",
        grantable: true,
        levels: [GrantLevel.READ, GrantLevel.WRITE],
        scopeKinds: ["hostWide" as const, "spaceUid" as const],
        defaultDecision: GrantDecision.DENY as const,
      },
    ],
  };
  const now = new Date("2026-07-19T12:00:00.000Z");
  let clockHook: (() => void) | undefined;
  const ledgerPath = join(directory, "ledger.sqlite3");
  const ledger = new DurableSpaceLedgerRepository(ledgerPath, () => {
    const hook = clockHook;
    clockHook = undefined;
    hook?.();
    return now;
  }, { grantEvaluatorAuthority: authority });
  const coordinator = new DurablePrincipalAuthorizationCoordinator(security, ledger);
  coordinator.synchronize();
  const timestamp = create(TimestampSchema, { seconds: BigInt(now.getTime() / 1_000) });
  const spaceUid = transportTestUid("spc", 26_001);
  const threadUid = transportTestUid("thr", 26_002);
  ledger.createSpace({
    space: create(SpaceSchema, {
      spaceUid, name: "Readiness", status: SpaceStatus.ACTIVE,
      defaultThreadUid: threadUid,
      createdByParticipantUid: owner.localOwnerParticipant.participantUid,
      createdAt: timestamp, updatedAt: timestamp,
    }),
    creator: create(ParticipantSchema, owner.localOwnerParticipant),
    defaultThread: create(ThreadSchema, {
      threadUid, spaceUid, title: "Main", status: 1,
      createdByParticipantUid: owner.localOwnerParticipant.participantUid,
      createdAt: timestamp, updatedAt: timestamp,
    }),
    emittedAt: now,
  });
  const actor = {
    principalUid: owner.localOwnerPrincipal.principalUid,
    participantUid: owner.localOwnerParticipant.participantUid,
  };
  const request = create(EvaluateGrantRequestSchema, {
    principalUid: hosted.principalUid,
    participantUid: hosted.participantUid,
    capability: "test.target/1",
    level: GrantLevel.READ,
  });
  return {
    security, ledger, coordinator, actor, request, hosted, now,
    armClock: (hook: () => void) => { clockHook = hook; },
    snapshot: () => {
      const db = new Database(ledgerPath, { readonly: true });
      try {
        const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>;
        return JSON.stringify(tables.map(({ name }) => [name,
          db.query(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()]));
      } finally { db.close(); }
    },
  };
}

test("read-only preflight refuses absent activation and releases its gate", () => {
  const f = fixture();
  try {
    f.ledger.invalidatePrincipalAuthorizationReadiness();
    expect(() => f.coordinator.evaluateGrantReadOnly(f.request, f.actor))
      .toThrow("Principal mirror requires synchronization");
    f.coordinator.synchronize();
    expect(f.coordinator.evaluateGrantReadOnly(f.request, f.actor).case).toBe("allowed");
  } finally { f.ledger.close(); f.security.close(); }
});

test("read-only preflight rejects a stale source/mirror pair and recovers after synchronization", () => {
  const f = fixture();
  try {
    f.security.disablePrincipal(f.hosted.principalUid, { authorizationReference: "approved" });
    expect(() => f.coordinator.evaluateGrantReadOnly(f.request, f.actor))
      .toThrow("Principal mirror requires synchronization");
    f.coordinator.synchronize();
    const result = f.coordinator.evaluateGrantReadOnly(f.request, f.actor);
    expect(result.case).toBe("allowed");
    if (result.case === "allowed") expect(result.targetResponse.decision).toBe(GrantDecision.DENY);
  } finally { f.ledger.close(); f.security.close(); }
});

test("read-only preflight detects source mutation during its trusted-clock callback", () => {
  const f = fixture();
  try {
    const before = f.snapshot();
    f.armClock(() => f.security.disablePrincipal(
      f.hosted.principalUid,
      { authorizationReference: "approved" },
    ));
    expect(() => f.coordinator.evaluateGrantReadOnly(f.request, f.actor))
      .toThrow("Principal source changed during dry-run");
    expect(f.snapshot()).toBe(before);
    f.coordinator.synchronize();
    expect(f.coordinator.evaluateGrantReadOnly(f.request, f.actor).case).toBe("allowed");
  } finally { f.ledger.close(); f.security.close(); }
});

test("read-only preflight releases the gate after a source failure", () => {
  const f = fixture();
  try {
    f.security.close();
    expect(() => f.coordinator.evaluateGrantReadOnly(f.request, f.actor))
      .toThrow("Read-only Principal authorization failed");
    expect(() => f.coordinator.evaluateGrantReadOnly(f.request, f.actor))
      .toThrow("Read-only Principal authorization failed");
  } finally { f.ledger.close(); }
});
