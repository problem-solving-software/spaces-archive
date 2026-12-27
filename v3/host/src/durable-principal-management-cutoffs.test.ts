import { expect, test } from "bun:test";
import {
  AUTONOMY_HOST_UID, CreateGrantRequestSchema, DurableSpaceLedgerRepository,
  ExecutionLeaseState, GRANT_ACTOR_PARTICIPANT_UID, GRANT_ACTOR_PRINCIPAL_UID,
  GrantDecision, GrantLevel, GrantScopeSchema, NOW, activateGrantRevocationActor,
  admitGrantRevocationActor, autonomyAuthorityFixture, consume, create, directories,
  grantRevocationRepositoryOptions, join, lease, materializedContext, mkdtempSync,
  prepare, session, tmpdir, transportTestUid, ts, ParticipantSchema, ParticipantKind, PrincipalKind,
} from "./durable-execution-lease-test-helpers.ts";
import { principalAuthorizationChange } from "./durable-space-ledger-helpers.ts";

for (const outcome of ["allowed", "denied"] as const) {
  test.each([false, true])(`Principal management ${outcome} retains full expiry cutoffs across restart (consumed=%s)`, (consumed) => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-principal-read-cutoff-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const baseOptions = grantRevocationRepositoryOptions(autonomyAuthorityFixture());
    const options = { ...baseOptions, grantEvaluatorAuthority: {
      ...baseOptions.grantEvaluatorAuthority,
      capabilityRegistry: baseOptions.grantEvaluatorAuthority.capabilityRegistry.map((entry) =>
        entry.capability === "core.grants/1"
          ? { ...entry, levels: [GrantLevel.READ, GrantLevel.WRITE], scopeKinds: ["hostWide", "spaceUid"] as const }
          : entry),
    } };
    let now = NOW;
    let repository = new DurableSpaceLedgerRepository(path, () => now, options);
    try {
      activateGrantRevocationActor(repository);
      prepare(repository);
      admitGrantRevocationActor(repository);
      const actor = { principalUid: GRANT_ACTOR_PRINCIPAL_UID, participantUid: GRANT_ACTOR_PARTICIPANT_UID };
      const grantUid = transportTestUid("grt", 39_501);
      repository.createGrantIdempotent(create(CreateGrantRequestSchema, {
        ...actor, capability: "profile.work/1", level: GrantLevel.EXECUTE, decision: GrantDecision.ALLOW,
        scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
        expiresAt: ts(90n), reason: "Principal read expiry", idempotencyKey: transportTestUid("idem", 39_502),
      }), grantUid, actor, NOW);
      const token = lease();
      token.authorizingGrantUids = [grantUid];
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      expect(repository.allocateExecutionLeaseWorkerGeneration(token.executionLeaseUid)).toBe(1n);
      if (consumed) repository.consumeExecutionLease(consume(token));
      let caller = actor;
      if (outcome === "denied") {
        caller = { principalUid: transportTestUid("pri", 39_504), participantUid: transportTestUid("prt", 39_505) };
        const head = repository.principalAuthorizationMirrorHead()!;
        repository.activatePrincipalAuthorizationMirror(repository.applyPrincipalAuthorizationChanges([
          principalAuthorizationChange({ seq: head.lastSeq + 1, hostUid: AUTONOMY_HOST_UID,
            principalUid: caller.principalUid, kind: PrincipalKind.HUMAN, previousDigestSha256: head.lastDigestSha256 }),
        ])!);
        repository.admitParticipant("spc_alpha", create(ParticipantSchema, {
          ...caller, kind: ParticipantKind.HUMAN, displayName: "Refused caller", createdAt: ts(),
        }));
      }
      now = new Date(NOW.getTime() + 90_000);
      const result = repository.authorizePrincipalManagementRead(caller);
      expect(result.case).toBe(outcome);
      expect(result.grantExpiry).toMatchObject({
        expiredGrantUids: [grantUid],
        leaseCutoffs: [{ issuedBeforeConsume: !consumed, deliveryRequired: consumed,
          revocation: { state: ExecutionLeaseState.EXPIRED } }],
        recoverySuccessorCutoffs: [],
      });
      if (consumed) expect(result.grantExpiry.leaseCutoffs[0]!.interruption)
        .toMatchObject({ reasonRef: "lease_expired", workerGeneration: 1n });
      else expect(result.grantExpiry.pendingGenerationTeardowns)
        .toMatchObject([{ executionLeaseUid: token.executionLeaseUid, workerGeneration: 1n }]);
      const boundary = repository.grantAuditStreamBoundary(AUTONOMY_HOST_UID);
      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => now, options);
      expect(repository.findExecutionLease(token.executionLeaseUid)?.state).toBe(ExecutionLeaseState.EXPIRED);
      expect(repository.findGrant(grantUid)?.grantUid).toBe(grantUid);
      expect(repository.grantAuditStreamBoundary(AUTONOMY_HOST_UID)).toEqual(boundary);
      if (!consumed) expect(repository.listPendingGrantExpiryGenerationTeardowns()).toHaveLength(1);
    } finally { repository.close(); }
  });
}
