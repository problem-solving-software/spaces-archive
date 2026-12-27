import { afterEach, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  GrantDecision,
  GrantLevel,
  GrantScopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ParticipantSchema, SpaceSchema, SpaceStatus } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { PublicSigningKeySchema, SigningAlgorithm } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { ThreadSchema, ThreadStatus } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { CreateGrantRequestSchema, RevokeGrantRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import { CreateExecutionGrantRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/harness_permission_service_pb.ts";
import { DurableHostSecurityStore } from "./durable-host-security.ts";
import { configuration, initialize, MemoryHostKeyProvider } from "./durable-host-security-helpers.ts";
import { DurablePrincipalAuthorizationCoordinator } from "./principal-authorization-coordinator.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import type { DurableGrantEvaluatorAuthority } from "./durable-ledger-types.ts";
import { createNativeHarnessProductionAuthorization } from "./native-harness-ledger-authorization.ts";
import { nativeHarnessGrantAuthority } from "./native-harness-grant-authority.ts";
import { transportTestUid } from "./transport-test-fixture.ts";

const directories: string[] = [];
const resources: Array<{ security: DurableHostSecurityStore; ledger: DurableSpaceLedgerRepository }> = [];
afterEach(() => {
  for (const resource of resources.splice(0)) { resource.ledger.close(); resource.security.close(); }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-native-grant-authority-"));
  directories.push(directory);
  const now = new Date("2026-09-06T10:00:00.000Z");
  const security = new DurableHostSecurityStore(
    configuration(join(directory, "security.sqlite3"), new MemoryHostKeyProvider()),
  );
  const owner = initialize(security, create(PublicSigningKeySchema, {
    algorithm: SigningAlgorithm.ED25519, publicKey: new Uint8Array(32).fill(7),
  }));
  const hosted = security.ensureInternalHostedAgent();
  const authority = nativeHarnessGrantAuthority(owner.localOwnerPrincipal.principalUid);
  const ledger = new DurableSpaceLedgerRepository(join(directory, "ledger.sqlite3"), () => now, {
    requiredParticipants: [hosted.participant],
    grantEvaluatorAuthority: authority,
  });
  resources.push({ security, ledger });
  const coordinator = new DurablePrincipalAuthorizationCoordinator(security, ledger);
  coordinator.synchronize();
  const timestamp = create(TimestampSchema, { seconds: BigInt(now.getTime() / 1000) });
  const spaceUid = transportTestUid("spc", 9901);
  const threadUid = transportTestUid("thr", 9902);
  ledger.createSpace({
    space: create(SpaceSchema, { spaceUid, name: "Native grant authority", status: SpaceStatus.ACTIVE, defaultThreadUid: threadUid, createdByParticipantUid: owner.localOwnerParticipant.participantUid, createdAt: timestamp, updatedAt: timestamp }),
    creator: create(ParticipantSchema, owner.localOwnerParticipant),
    defaultThread: create(ThreadSchema, { threadUid, spaceUid, title: "Main", status: ThreadStatus.ACTIVE, createdByParticipantUid: owner.localOwnerParticipant.participantUid, createdAt: timestamp, updatedAt: timestamp }),
    emittedAt: now,
  });
  const production = createNativeHarnessProductionAuthorization({
    repository: ledger, security, ownerPrincipalUid: owner.localOwnerPrincipal.principalUid,
  });
  production.coordinator.synchronizePrincipalReads();
  const request = {
    principalUid: owner.localOwnerPrincipal.principalUid,
    sessionUid: transportTestUid("ses", 9903), requestSha256: new Uint8Array(32),
    capability: "profile.harness" as const, level: "execute" as const, hostWide: true as const,
  };
  return { ledger, owner, coordinator, productionCoordinator: production.coordinator, authorization: production.authorization, request, now };
}

test("production evaluator denies owner without an explicit Grant and allows a live Grant", async () => {
  const f = fixture();
  await expect(f.authorization.evaluateBegin(f.request)).resolves.toEqual({ grant: "deny" });
  const created = f.ledger.createGrantIdempotent(create(CreateGrantRequestSchema, {
    capability: "profile.harness", level: GrantLevel.EXECUTE, decision: GrantDecision.ALLOW,
    principalUid: f.owner.localOwnerPrincipal.principalUid,
    scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
    reason: "native harness test", idempotencyKey: transportTestUid("idm", 9904),
  }), transportTestUid("grt", 9905), { principalUid: f.owner.localOwnerPrincipal.principalUid, participantUid: f.owner.localOwnerParticipant.participantUid }, f.now);
  expect(created.response.grant?.grantUid).toBe(transportTestUid("grt", 9905));
  f.productionCoordinator.synchronizePrincipalReads();
  await expect(f.authorization.evaluateBegin(f.request)).resolves.toMatchObject({ grant: "allow" });
});

test("native management authority can create an explicit execution Grant without test registry additions", async () => {
  const f = fixture();
  const result = f.productionCoordinator.createExecutionGrant(create(CreateExecutionGrantRequestSchema, {
    idempotencyKey: transportTestUid("idm", 9940), reason: "Explicit native permission review",
  }), {
    principalUid: f.owner.localOwnerPrincipal.principalUid,
    participantUid: f.owner.localOwnerParticipant.participantUid,
  }, () => transportTestUid("grt", 9941));
  expect(result.case).toBe("created");
  await expect(f.authorization.evaluateBegin(f.request)).resolves.toMatchObject({
    grant: "allow", governingGrantUid: transportTestUid("grt", 9941),
  });
});

test("production evaluator denies a revoked governing Grant", async () => {
  const f = fixture();
  const cutoffs: string[] = [];
  const unsubscribe = f.authorization.subscribeCutoffs!((grantUid) => cutoffs.push(grantUid));
  const grantUid = transportTestUid("grt", 9910);
  f.ledger.createGrantIdempotent(create(CreateGrantRequestSchema, {
    capability: "profile.harness", level: GrantLevel.EXECUTE, decision: GrantDecision.ALLOW,
    principalUid: f.owner.localOwnerPrincipal.principalUid,
    scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }), reason: "native harness test",
    idempotencyKey: transportTestUid("idm", 9911),
  }), grantUid, { principalUid: f.owner.localOwnerPrincipal.principalUid, participantUid: f.owner.localOwnerParticipant.participantUid }, f.now);
  f.productionCoordinator.synchronizePrincipalReads();
  await expect(f.authorization.evaluateBegin(f.request)).resolves.toMatchObject({ grant: "allow", governingGrantUid: grantUid });
  f.ledger.revokeGrantIdempotent(create(RevokeGrantRequestSchema, { grantUid, idempotencyKey: transportTestUid("idm", 9912) }), { principalUid: f.owner.localOwnerPrincipal.principalUid, participantUid: f.owner.localOwnerParticipant.participantUid }, create(TimestampSchema, { seconds: BigInt(Math.floor(f.now.getTime() / 1000) + 1) }));
  f.productionCoordinator.synchronizePrincipalReads();
  await expect(f.authorization.evaluateBegin(f.request)).resolves.toEqual({ grant: "deny" });
  expect(cutoffs).toContain(grantUid);
  unsubscribe();
});

test("production evaluator denies a Grant at the trusted expiry boundary", async () => {
  const f = fixture();
  const grantUid = transportTestUid("grt", 9920);
  const expiresAt = f.now.getTime() + 1_000;
  f.ledger.createGrantIdempotent(create(CreateGrantRequestSchema, {
    capability: "profile.harness", level: GrantLevel.EXECUTE, decision: GrantDecision.ALLOW,
    principalUid: f.owner.localOwnerPrincipal.principalUid,
    scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
    expiresAt: create(TimestampSchema, { seconds: BigInt(Math.floor(expiresAt / 1000)) }),
    reason: "native harness expiry test", idempotencyKey: transportTestUid("idm", 9921),
  }), grantUid, { principalUid: f.owner.localOwnerPrincipal.principalUid, participantUid: f.owner.localOwnerParticipant.participantUid }, f.now);
  f.productionCoordinator.synchronizePrincipalReads();
  const originalNow = Date.now;
  try {
    Date.now = () => expiresAt - 1;
    await expect(f.authorization.evaluateBegin(f.request)).resolves.toMatchObject({ grant: "allow", governingGrantUid: grantUid });
    Date.now = () => expiresAt;
    await expect(f.authorization.evaluateBegin(f.request)).resolves.toEqual({ grant: "deny" });
  } finally {
    Date.now = originalNow;
  }
});

test("native authority reopens only with the exact durable profile and registry pin", () => {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-native-authority-pin-"));
  directories.push(directory);
  const path = join(directory, "ledger.sqlite3");
  const owner = transportTestUid("pri", 9930);
  const authority = nativeHarnessGrantAuthority(owner);
  const first = new DurableSpaceLedgerRepository(path, () => new Date("2026-09-06T10:00:00.000Z"), {
    grantEvaluatorAuthority: authority,
  });
  const pinnedProfile = {
    ...first.grantSecurityProfile(),
    hardBlockedCapabilities: [...first.grantSecurityProfile().hardBlockedCapabilities],
    platformSecurityRefs: [...first.grantSecurityProfile().platformSecurityRefs],
  };
  first.close();

  const changedRegistry: DurableGrantEvaluatorAuthority = {
    ...authority,
    capabilityRegistry: [...authority.capabilityRegistry, {
      capability: "profile.test-pin", grantable: true,
      levels: [GrantLevel.READ], scopeKinds: ["hostWide" as const], defaultDecision: GrantDecision.DENY,
    }],
  };
  expect(() => new DurableSpaceLedgerRepository(path, () => new Date("2026-09-06T10:00:00.000Z"), {
    grantEvaluatorAuthority: changedRegistry,
  })).toThrow("differs from durable authority");

  const changedProfile = {
    ...authority,
    securityProfile: {
      ...authority.securityProfile,
      hardBlockedCapabilities: [...authority.securityProfile.hardBlockedCapabilities],
      platformSecurityRefs: [...authority.securityProfile.platformSecurityRefs],
    },
  };
  changedProfile.securityProfile.displayName = "Changed native profile";
  expect(() => new DurableSpaceLedgerRepository(path, () => new Date("2026-09-06T10:00:00.000Z"), {
    grantEvaluatorAuthority: changedProfile,
  })).toThrow("differs from durable authority");

  const reopened = new DurableSpaceLedgerRepository(path, () => new Date("2026-09-06T10:00:00.000Z"), {
    grantEvaluatorAuthority: authority,
  });
  expect(reopened.grantSecurityProfile()).toEqual(pinnedProfile);
  reopened.close();
});
