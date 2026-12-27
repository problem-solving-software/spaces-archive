import { Database } from "bun:sqlite";
import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  EvaluateGrantRequestSchema,
  GrantDecision,
  GrantLevel,
  SecurityProfileSchema,
  ThreadSchema,
  ThreadStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { SpaceSchema, SpaceStatus } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { DurableHostSecurityStore } from "./durable-host-security.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { DurablePrincipalAuthorizationCoordinator } from "./principal-authorization-coordinator.ts";
import type { HostGrantExpiryController } from "./hrouter-group1.ts";
import {
  configuration as securityConfiguration,
  initialize,
  MemoryHostKeyProvider,
  signingPair,
} from "./durable-host-security-helpers.ts";
import {
  authenticate,
  databasePath,
  enableGrantCapability,
  fixture,
  FIXED_DATE,
  request,
  uid,
} from "./host-router-helpers.ts";

export const grantAuthorityClosers: Array<() => void> = [];

export function grantAuthorityFixture(asHosted = false, mismatchedCoordinator = false, grantExpiryController?: HostGrantExpiryController) {
  const base = fixture();
  base.repository.close();
  const security = new DurableHostSecurityStore(securityConfiguration(databasePath(), new MemoryHostKeyProvider()));
  grantAuthorityClosers.push(() => security.close());
  const identity = initialize(security, asHosted ? signingPair().publicKey : base.pair.publicKey);
  const hosted = security.ensureInternalHostedAgent();
  if (asHosted) security.addPrincipalAuthenticationKey(hosted.principalUid, base.pair.publicKey, { authorizationReference: "approved" });
  const path = databasePath();
  let now = new Date(FIXED_DATE.getTime());
  const repository = new DurableSpaceLedgerRepository(path, () => now, {
    autonomyHostUid: identity.hostUid,
    grantAuditEventMaxFrameBytes: 1_048_576,
    requiredParticipants: [identity.localOwnerParticipant, hosted.participant],
    grantEvaluatorAuthority: {
      localOwnerPrincipalUid: identity.localOwnerPrincipal.principalUid,
      securityProfile: create(SecurityProfileSchema, { profileRef: "sandboxed", displayName: "Sandboxed" }),
      capabilityRegistry: [
        { capability: "profile.work/1", grantable: true, levels: [GrantLevel.EXECUTE], scopeKinds: ["spaceUid"], defaultDecision: GrantDecision.DENY },
        { capability: "core.grants/1", grantable: true, levels: [GrantLevel.READ, GrantLevel.WRITE], scopeKinds: ["hostWide", "spaceUid"], defaultDecision: GrantDecision.DENY },
      ],
    },
  });
  grantAuthorityClosers.push(() => repository.close());
  const coordinator = new DurablePrincipalAuthorizationCoordinator(security, repository);
  coordinator.synchronize();
  const at = create(TimestampSchema, { seconds: BigInt(FIXED_DATE.getTime() / 1000) });
  const spaceUid = uid("spc", 31_200);
  const threadUid = uid("thr", 31_201);
  repository.createSpace({
    space: create(SpaceSchema, {
      spaceUid, defaultThreadUid: threadUid, name: "Permission routing", status: SpaceStatus.ACTIVE,
      createdByParticipantUid: identity.localOwnerParticipant.participantUid, createdAt: at, updatedAt: at,
    }),
    creator: identity.localOwnerParticipant,
    defaultThread: create(ThreadSchema, {
      threadUid, spaceUid, title: "Main", status: ThreadStatus.ACTIVE,
      createdByParticipantUid: identity.localOwnerParticipant.participantUid, createdAt: at, updatedAt: at,
    }),
    emittedAt: FIXED_DATE,
  });
  enableGrantCapability(base);
  const configuration = {
    ...base.configuration, repository, trustStore: security,
    principalReadController: mismatchedCoordinator
      ? new DurablePrincipalAuthorizationCoordinator(security, repository) : coordinator,
    grantCreationController: coordinator,
    grantAskAnswerController: coordinator,
    ...(grantExpiryController === undefined ? {} : { grantExpiryController }),
  };
  configuration.serverHello.hostUid = identity.hostUid;
  const { connection } = authenticate(configuration, base.pair.privateKey);
  // Cancel queued subscription pumps before the backing stores are closed.
  grantAuthorityClosers.push(() => connection.close());
  let nextRequest = 31_000;
  const evaluate = (principalUid = hosted.principalUid, path?: string) => connection.handleRequest(request(
    uid("req", nextRequest++), "spaces.v1.GrantService.EvaluateGrant", EvaluateGrantRequestSchema,
    create(EvaluateGrantRequestSchema, { principalUid, capability: "core.grants/1", level: GrantLevel.READ, ...(path === undefined ? {} : { path }) }),
  ));
  const rows = () => {
    const db = new Database(path, { readonly: true });
    try {
      const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>;
      return JSON.stringify(Object.fromEntries(tables.map(({ name }) => [name, db.query(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()])));
    } finally { db.close(); }
  };
  return {
    ...base, configuration, repository, security, coordinator, identity, hosted,
    connection, evaluate, rows, spaceUid, ledgerPath: path, ownerActor: {
      principalUid: identity.localOwnerPrincipal.principalUid,
      participantUid: identity.localOwnerParticipant.participantUid,
    }, actor: { principalUid: hosted.principalUid, participantUid: hosted.participantUid },
    clock: () => now,
    setClock: (value: Date) => { now = new Date(value.getTime()); },
  };
}
