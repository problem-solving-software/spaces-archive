import { expect, test } from "bun:test";
import {
  AUTONOMY_HOST_UID, CreateGrantRequestSchema, DurableSpaceLedgerRepository,
  ExecutionLeaseState, GRANT_ACTOR_PARTICIPANT_UID, GRANT_ACTOR_PRINCIPAL_UID,
  GrantDecision, GrantLevel, GrantScopeSchema, NOW, activateGrantRevocationActor,
  admitGrantRevocationActor, autonomyAuthorityFixture, consume, create, directories,
  grantRevocationRepositoryOptions, join, lease, materializedContext, mkdtempSync,
  prepare, session, tmpdir, transportTestUid, ts,
} from "./durable-execution-lease-test-helpers.ts";

test.each([false, true])("GetGrant expiry retains complete dependent lease cutoffs across restart (consumed=%s)", (consumed) => {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-read-grant-cutoff-"));
  directories.push(directory);
  const path = join(directory, "host.sqlite3");
  const baseOptions = grantRevocationRepositoryOptions(autonomyAuthorityFixture());
  const options = { ...baseOptions, grantEvaluatorAuthority: {
    ...baseOptions.grantEvaluatorAuthority,
    capabilityRegistry: baseOptions.grantEvaluatorAuthority.capabilityRegistry.map((declaration) =>
      declaration.capability === "core.grants/1"
        ? { ...declaration, levels: [GrantLevel.READ, GrantLevel.WRITE] } : declaration),
  } };
  let now = NOW;
  let repository = new DurableSpaceLedgerRepository(path, () => now, options);
  try {
    activateGrantRevocationActor(repository);
    prepare(repository);
    admitGrantRevocationActor(repository);
    const actor = { principalUid: GRANT_ACTOR_PRINCIPAL_UID, participantUid: GRANT_ACTOR_PARTICIPANT_UID };
    const grantUid = transportTestUid("grt", 33_001);
    repository.createGrantIdempotent(create(CreateGrantRequestSchema, {
      ...actor, capability: "profile.work/1", level: GrantLevel.EXECUTE, decision: GrantDecision.ALLOW,
      scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
      expiresAt: ts(90n), reason: "read-triggered expiry", idempotencyKey: transportTestUid("idem", 33_002),
    }), grantUid, actor, NOW);
    const token = lease();
    token.authorizingGrantUids = [grantUid];
    repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
    expect(repository.allocateExecutionLeaseWorkerGeneration(token.executionLeaseUid)).toBe(1n);
    if (consumed) repository.consumeExecutionLease(consume(token));
    now = new Date(NOW.getTime() + 90_000);
    const result = repository.getGrantEnforced(grantUid, actor);
    expect(result.case).toBe("found");
    if (result.case !== "found") throw new Error("owner read denied");
    expect(result.response.grant?.grantUid).toBe(grantUid);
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
    const auditBoundary = repository.grantAuditStreamBoundary(AUTONOMY_HOST_UID);
    repository.close();
    repository = new DurableSpaceLedgerRepository(path, () => now, options);
    expect(repository.findExecutionLease(token.executionLeaseUid)?.state).toBe(ExecutionLeaseState.EXPIRED);
    expect(repository.findGrant(grantUid)?.grantUid).toBe(grantUid);
    expect(repository.grantAuditStreamBoundary(AUTONOMY_HOST_UID)).toEqual(auditBoundary);
    if (!consumed) expect(repository.listPendingGrantExpiryGenerationTeardowns())
      .toHaveLength(1);
  } finally { repository.close(); }
});
