import { Database } from "bun:sqlite";
import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  AutonomyState,
  GrantDecision,
  GrantLevel,
  GrantScopeSchema,
  SecurityProfileSchema,
  ThreadSchema,
  ThreadStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { SpaceSchema, SpaceStatus } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { ParticipantKind, ParticipantSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  CreateGrantRequestSchema,
  RevokeGrantRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import {
  GetAutonomySessionRequestSchema,
  ListAutonomySessionsRequestSchema,
  RevokeAutonomySessionRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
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
  recoveredAskOwners,
  uid,
} from "./host-router-helpers.ts";
import {
  raiseAutonomyAsk,
  answerRequest,
  receipt,
  SPACE_UID as AUTONOMY_SPACE_UID,
  THREAD_UID as AUTONOMY_THREAD_UID,
} from "./durable-autonomy-approval-helpers.ts";

export const autonomyAuthorityClosers: Array<() => void> = [];

export function autonomyAuthorityFixture(asHosted = true, coreGrantsDefaultDecision: GrantDecision.DENY | GrantDecision.PROMPT = GrantDecision.DENY) {
  const base = fixture();
  base.repository.close();
  const security = new DurableHostSecurityStore(securityConfiguration(databasePath(), new MemoryHostKeyProvider()));
  autonomyAuthorityClosers.push(() => security.close());
  const identity = initialize(security, asHosted ? signingPair().publicKey : base.pair.publicKey);
  const hosted = security.ensureInternalHostedAgent();
  if (asHosted) security.addPrincipalAuthenticationKey(hosted.principalUid, base.pair.publicKey, { authorizationReference: "approved" });
  const path = databasePath();
  let now = new Date(FIXED_DATE.getTime());
  const authorityIds = new Map<string, number>();
  const repository = new DurableSpaceLedgerRepository(path, () => now, {
    autonomyHostUid: identity.hostUid,
    autonomyAuthorityUid: (prefix: "aut" | "grt") => {
      const next = (authorityIds.get(prefix) ?? 0) + 1;
      authorityIds.set(prefix, next);
      return uid(prefix, 39_000 + next);
    },
    autonomyApprovalPolicy: {
      authorize: () => ({ evaluationRevisionSha256: new Uint8Array(32).fill(0x41) }),
    },
    grantAuditEventMaxFrameBytes: 1_048_576,
    requiredParticipants: [identity.localOwnerParticipant, hosted.participant],
    grantEvaluatorAuthority: {
      localOwnerPrincipalUid: identity.localOwnerPrincipal.principalUid,
      securityProfile: create(SecurityProfileSchema, { profileRef: "sandboxed", displayName: "Sandboxed" }),
      capabilityRegistry: [
        { capability: "profile.work/1", grantable: true, levels: [GrantLevel.EXECUTE], scopeKinds: ["spaceUid"], defaultDecision: GrantDecision.DENY },
        { capability: "core.grants/1", grantable: true, levels: [GrantLevel.READ, GrantLevel.WRITE], scopeKinds: ["hostWide", "spaceUid"], defaultDecision: coreGrantsDefaultDecision },
      ],
    },
  });
  autonomyAuthorityClosers.push(() => repository.close());
  const coordinator = new DurablePrincipalAuthorizationCoordinator(security, repository);
  coordinator.synchronize();
  const at = create(TimestampSchema, { seconds: BigInt(FIXED_DATE.getTime() / 1000) });
  const spaceUid = AUTONOMY_SPACE_UID;
  const threadUid = AUTONOMY_THREAD_UID;
  repository.createSpace({
    space: create(SpaceSchema, {
      spaceUid, defaultThreadUid: threadUid, name: "Autonomy routing", status: SpaceStatus.ACTIVE,
      createdByParticipantUid: identity.localOwnerParticipant.participantUid, createdAt: at, updatedAt: at,
    }),
    creator: identity.localOwnerParticipant,
    defaultThread: create(ThreadSchema, {
      threadUid, spaceUid, title: "Main", status: ThreadStatus.ACTIVE,
      createdByParticipantUid: identity.localOwnerParticipant.participantUid, createdAt: at, updatedAt: at,
    }),
    emittedAt: FIXED_DATE,
  });
  const delegatePrincipalUid = "pri_00000000000070008000000000000002";
  repository.admitParticipant(spaceUid, create(ParticipantSchema, {
    participantUid: "prt_delegate", kind: ParticipantKind.HOSTED_AGENT, displayName: "Delegate",
    principalUid: delegatePrincipalUid, agentUid: "agt_delegate", createdAt: at,
  }));
  enableGrantCapability(base);
  const configuration = {
    ...base.configuration, repository, trustStore: security,
    principalReadController: coordinator, grantCreationController: coordinator,
    grantAskAnswerController: coordinator,
    grantExpiryController: recoveredAskOwners({
      ...base.configuration, repository, trustStore: security,
      principalReadController: coordinator, grantCreationController: coordinator,
      grantAskAnswerController: coordinator,
    }).grantExpiryController!,
  };
  const expiryController = configuration.grantExpiryController;
  const expiryDeliveries: unknown[] = [];
  configuration.grantExpiryController = {
    adoptGrantExpiry: (result) => expiryController!.adoptGrantExpiry(result),
    deliverGrantExpiry: async (result) => {
      expiryDeliveries.push(result);
      return expiryController!.deliverGrantExpiry(result);
    },
  } satisfies HostGrantExpiryController;
  configuration.serverHello.hostUid = identity.hostUid;
  const { connection } = authenticate(configuration, base.pair.privateKey);
  autonomyAuthorityClosers.push(() => connection.close());
  let nextRequest = 39_000;
  let nextAsk = 0;
  let callerGrantUid: string | undefined;
  const startSession = () => {
    const askUid = uid("ask", 39_500 + nextAsk);
    const approvalFixture = raiseAutonomyAsk(repository, askUid, undefined, nextAsk, undefined);
    nextAsk += 1;
    const answered = repository.answerAutonomyAskIdempotent(
      answerRequest(approvalFixture, new Uint8Array(64).fill(0xa1 + nextAsk), uid("idem", 39_600 + nextAsk)),
      identity.localOwnerPrincipal.principalUid, identity.localOwnerParticipant.participantUid, uid("clt", 901),
      () => ({ ...receipt(approvalFixture), hostUid: identity.hostUid, clientUid: uid("clt", 901), principalUid: identity.localOwnerPrincipal.principalUid }), now,
    );
    const outcome = answered.response.ask?.resolution?.outcome;
    const autonomySessionUid = outcome?.case === "answer" && outcome.value.detail.case === "autonomy"
      ? outcome.value.detail.value.autonomySessionUid : undefined;
    if (autonomySessionUid === undefined) throw new Error("fixture autonomy session was not created");
    return autonomySessionUid;
  };
  const endSession = (autonomySessionUid: string) => repository.endAutonomySessionIdempotent(
    create(RevokeAutonomySessionRequestSchema, { autonomySessionUid, idempotencyKey: uid("idem", 39_700 + nextRequest) }),
    identity.localOwnerPrincipal.principalUid, identity.localOwnerParticipant.participantUid, undefined, now,
  );
  const get = (autonomySessionUid: string) => connection.handleRequest(request(
    uid("req", nextRequest++), "spaces.v1.AutonomyService.GetAutonomySession", GetAutonomySessionRequestSchema,
    create(GetAutonomySessionRequestSchema, { autonomySessionUid }),
  ));
  const list = (input: Partial<{ spaceUid: string; delegatePrincipalUid: string; states: AutonomyState[]; cursor: string; limit: number }> = {}) => connection.handleRequest(request(
    uid("req", nextRequest++), "spaces.v1.AutonomyService.ListAutonomySessions", ListAutonomySessionsRequestSchema,
    create(ListAutonomySessionsRequestSchema, input),
  ));
  const grantCallerRead = (scope: "hostWide" | "spaceUid" = "hostWide", principal = asHosted ? hosted.principalUid : identity.localOwnerPrincipal.principalUid, participant = asHosted ? hosted.participantUid : identity.localOwnerParticipant.participantUid) => {
    callerGrantUid = uid("grt", 39_950 + nextRequest);
    return coordinator.createGrant(create(CreateGrantRequestSchema, {
    principalUid: principal, participantUid: participant, capability: "core.grants/1", level: GrantLevel.READ, decision: GrantDecision.ALLOW,
    scope: create(GrantScopeSchema, { scope: scope === "hostWide" ? { case: "hostWide", value: true } : { case: "spaceUid", value: spaceUid } }),
    reason: "autonomy caller READ", idempotencyKey: uid("idem", 39_900 + nextRequest),
    }), { principalUid: identity.localOwnerPrincipal.principalUid, participantUid: identity.localOwnerParticipant.participantUid }, () => callerGrantUid!);
  };
  const revokeCallerRead = () => {
    if (callerGrantUid === undefined) throw new Error("caller READ grant was not created");
    return repository.revokeGrantIdempotent(
      create(RevokeGrantRequestSchema, { grantUid: callerGrantUid, idempotencyKey: uid("idem", 39_960 + nextRequest) }),
      { principalUid: identity.localOwnerPrincipal.principalUid, participantUid: identity.localOwnerParticipant.participantUid },
      create(TimestampSchema, { seconds: BigInt(now.getTime() / 1_000 + 2) }), now,
    );
  };
  const rows = () => {
    const db = new Database(path, { readonly: true });
    try { const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>; return JSON.stringify(Object.fromEntries(tables.map(({ name }) => [name, db.query(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()]))); }
    finally { db.close(); }
  };
  const mutateTarget = (sql: string) => { const db = new Database(path); try { db.exec(sql); } finally { db.close(false); } };
  const vanishTarget = () => { const db = new Database(path); try { const triggers = db.query("SELECT name FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%Autonomy session version%'").all() as Array<{ name: string }>; for (const { name } of triggers) db.exec(`DROP TRIGGER "${name.replaceAll('"', '""')}"`); db.exec("CREATE TRIGGER injected_autonomy_vanish_target AFTER INSERT ON grant_audit_records BEGIN DELETE FROM autonomy_session_versions; END"); } finally { db.close(false); } };
  const corruptTarget = () => { const db = new Database(path); try { const triggers = db.query("SELECT name FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%Autonomy session version%'").all() as Array<{ name: string }>; for (const { name } of triggers) db.exec(`DROP TRIGGER "${name.replaceAll('"', '""')}"`); db.exec("UPDATE autonomy_session_versions SET message = X'00'"); } finally { db.close(false); } };
  return {
    ...base, configuration, repository, security, coordinator, identity, hosted, connection, get, list, startSession, endSession,
    grantCallerRead, revokeCallerRead, rows, mutateTarget, vanishTarget, corruptTarget, spaceUid, ledgerPath: path, delegatePrincipalUid, expiryDeliveries,
    callerActor: { principalUid: asHosted ? hosted.principalUid : identity.localOwnerPrincipal.principalUid, participantUid: asHosted ? hosted.participantUid : identity.localOwnerParticipant.participantUid },
    ownerActor: { principalUid: identity.localOwnerPrincipal.principalUid, participantUid: identity.localOwnerParticipant.participantUid },
    clock: () => now, setClock: (value: Date) => { now = new Date(value.getTime()); },
  };
}
