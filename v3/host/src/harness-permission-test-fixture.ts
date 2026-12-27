import { afterEach } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { GrantDecision, GrantLevel, SecurityProfileSchema, ThreadSchema, ThreadStatus } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { SpaceSchema, SpaceStatus } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { CreateGrantRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import { CreateExecutionGrantRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/harness_permission_service_pb.ts";
import { DurableHostSecurityStore } from "./durable-host-security.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { DurablePrincipalAuthorizationCoordinator } from "./principal-authorization-coordinator.ts";
import { configuration, initialize, MemoryHostKeyProvider, securityPath, signingPair } from "./durable-host-security-helpers.ts";
import { transportTestUid } from "./transport-test-fixture.ts";

const close: Array<() => void> = [];
afterEach(() => { for (const callback of close.splice(0).reverse()) callback(); });
export function harnessPermissionFixture(hardBlockedCapabilities: string[] = []) {
  const security = new DurableHostSecurityStore(configuration(securityPath(), new MemoryHostKeyProvider()));
  close.push(() => security.close());
  const pair = signingPair();
  const identity = initialize(security, pair.publicKey);
  const hosted = security.ensureInternalHostedAgent();
  const ledgerPath = securityPath();
  let now = new Date("2026-08-23T12:00:00Z");
  const ledgerOptions = {
    grantAuditEventMaxFrameBytes: 1_048_576,
    requiredParticipants: [identity.localOwnerParticipant, hosted.participant],
    grantEvaluatorAuthority: {
      localOwnerPrincipalUid: identity.localOwnerPrincipal.principalUid,
      securityProfile: create(SecurityProfileSchema, { profileRef: "sandboxed", displayName: "Sandboxed", hardBlockedCapabilities }),
      capabilityRegistry: [
        { capability: "profile.work/1", grantable: true, levels: [GrantLevel.EXECUTE], scopeKinds: ["spaceUid"], defaultDecision: GrantDecision.DENY },
        { capability: "core.grants/1", grantable: true, levels: [GrantLevel.READ, GrantLevel.WRITE], scopeKinds: ["hostWide", "spaceUid"], defaultDecision: GrantDecision.DENY },
        { capability: "profile.harness", grantable: true, levels: [GrantLevel.READ, GrantLevel.EXECUTE], scopeKinds: ["hostWide"], defaultDecision: GrantDecision.DENY },
      ],
    },
  } satisfies ConstructorParameters<typeof DurableSpaceLedgerRepository>[2];
  const repository = new DurableSpaceLedgerRepository(ledgerPath, () => new Date(now.getTime()), ledgerOptions);
  close.push(() => repository.close());
  const coordinator = new DurablePrincipalAuthorizationCoordinator(security, repository);
  coordinator.synchronize();
  const at = timestampFromDate(new Date("2026-08-23T12:00:00Z"));
  const spaceUid = transportTestUid("spc", 90_100), threadUid = transportTestUid("thr", 90_101);
  repository.createSpace({
    space: create(SpaceSchema, { spaceUid, defaultThreadUid: threadUid, name: "Permission", status: SpaceStatus.ACTIVE, createdByParticipantUid: identity.localOwnerParticipant.participantUid, createdAt: at, updatedAt: at }),
    creator: identity.localOwnerParticipant,
    defaultThread: create(ThreadSchema, { threadUid, spaceUid, title: "Main", status: ThreadStatus.ACTIVE, createdByParticipantUid: identity.localOwnerParticipant.participantUid, createdAt: at, updatedAt: at }),
    emittedAt: new Date("2026-08-23T12:00:00Z"),
  });
  const actor = { principalUid: identity.localOwnerPrincipal.principalUid, participantUid: identity.localOwnerParticipant.participantUid };
  const request = create(CreateExecutionGrantRequestSchema, { idempotencyKey: "permission-create", reason: "Explicit permission" });
  const ordinary = (level = GrantLevel.EXECUTE, decision = GrantDecision.ALLOW) => create(CreateGrantRequestSchema, {
    idempotencyKey: request.idempotencyKey, reason: request.reason, capability: "profile.harness", principalUid: actor.principalUid, level, decision,
    scope: { scope: { case: "hostWide", value: true } },
  });
  let next = 91_000;
  const allocate = () => transportTestUid("grt", next++);
  return { clock: () => new Date(now.getTime()), setClock: (value: Date) => { now = new Date(value.getTime()); }, security, pair, identity, repository, coordinator, actor, hosted, request, ordinary, allocate, ledgerPath, hostUid: identity.hostUid,
    reopen() {
      repository.close();
      const restored = new DurableSpaceLedgerRepository(ledgerPath, () => new Date(now.getTime()), ledgerOptions);
      close.push(() => restored.close());
      const restoredCoordinator = new DurablePrincipalAuthorizationCoordinator(security, restored);
      restoredCoordinator.synchronize();
      return restoredCoordinator;
    },
  };
}
