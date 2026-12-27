import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import {
  SecurityProfileSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  StartWorkItemRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  FIXED_DATE,
  createTypedWorkFoundation,
  databasePath,
  downgradeWorkEligibilityToV51,
  manualWorkRequest,
  principalAuthorizationChange,
  workGrantAuthority,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
test("pins Grant authority and witnesses fresh Work admission with Principal history", () => {
    const path = databasePath();
    const offset = 720;
    const ownerPrincipalUid = transportTestUid("pri", offset);
    const authority = workGrantAuthority(ownerPrincipalUid);
    authority.securityProfile.hardBlockedCapabilities = [
      "host.shell/1",
      "host.files/1",
      "host.shell/1",
    ];
    authority.securityProfile.platformSecurityRefs = [
      "sandbox",
      "keychain",
      "sandbox",
    ];
    let repository = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      { grantEvaluatorAuthority: authority },
    );
    const firstProfile = repository.grantSecurityProfile();
    expect(firstProfile).toMatchObject({
      profileRef: "sandboxed",
      displayName: "Sandboxed",
      hardBlockedCapabilities: ["host.files/1", "host.shell/1"],
      platformSecurityRefs: ["keychain", "sandbox"],
    });
    const stableProfile = clone(SecurityProfileSchema, firstProfile);
    firstProfile.displayName = "mutated";
    firstProfile.hardBlockedCapabilities.push("host.shell/1");
    expect(repository.grantSecurityProfile()).toEqual(stableProfile);
    const ownerAuthorization = principalAuthorizationChange({
      seq: 1,
      hostUid: transportTestUid("host", offset),
      principalUid: ownerPrincipalUid,
      localOwner: true,
    });
    const ownerAuthorizationHead =
      repository.applyPrincipalAuthorizationChanges([ownerAuthorization]);
    repository.activatePrincipalAuthorizationMirror(ownerAuthorizationHead!);
    const foundation = createTypedWorkFoundation(repository, offset);
    const actor = {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    };
    const item = repository.createWorkItemFoundationIdempotent(
      manualWorkRequest(
        foundation,
        transportTestUid("idem", offset + 10),
      ),
      transportTestUid("wrk", offset + 11),
      actor,
      actor,
      FIXED_DATE,
    ).response.workItem!;
    const request = create(StartWorkItemRequestSchema, {
      workItemUid: item.workItemUid,
      idempotencyKey: transportTestUid("idem", offset + 12),
      expectedRevisionCount: item.revisionCount,
    });
    const attemptUid = transportTestUid("run", offset + 13);
    const started = repository.beginEligibleManualWorkAttemptIdempotent(
      request,
      attemptUid,
      actor,
    );
    expect(started.case).toBe("started");
    if (started.case !== "started") throw new Error("expected Work Start");
    expect(started.result.response.workAttempt?.workAttemptUid).toBe(attemptUid);
    expect(
      repository.beginEligibleManualWorkAttemptIdempotent(
        request,
        transportTestUid("run", offset + 14),
        actor,
      ),
    ).toEqual({
      case: "started",
      grantAuditEnvelopes: [],
      result: {
        ...started.result,
        replayed: true,
        boardEnvelopes: [],
      },
    });
    repository.close();

    const database = new Database(path, { readonly: true, strict: true });
    try {
      expect(
        database.query(
          "SELECT COUNT(*) AS count FROM grant_evaluator_authority",
        ).get(),
      ).toEqual({ count: 1 });
      expect(
        database.query(
          `SELECT work_attempt_uid, grant_audit_as_of_seq,
                  attempt_board_seq, item_board_seq, evidence_version,
                  principal_authorization_host_uid,
                  principal_authorization_as_of_seq,
                  actor_principal_source_seq,
                  execution_principal_source_seq
           FROM work_start_eligibility`,
        ).get(),
      ).toMatchObject({
        work_attempt_uid: attemptUid,
        evidence_version: 2,
        principal_authorization_host_uid: ownerAuthorization.hostUid,
        principal_authorization_as_of_seq: 1,
        actor_principal_source_seq: 1,
        execution_principal_source_seq: 1,
      });
    } finally {
      database.close(false);
    }

    repository = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      { grantEvaluatorAuthority: authority },
    );
    repository.close();
    expect(() =>
      new DurableSpaceLedgerRepository(
        path,
        () => FIXED_DATE,
        {
          grantEvaluatorAuthority: {
            ...authority,
            localOwnerPrincipalUid: transportTestUid("pri", offset + 99),
          },
        },
      )
    ).toThrow("differs from durable authority");

    const tamper = new Database(path, { strict: true });
    try {
      tamper.exec(`
        DROP TRIGGER work_start_eligibility_update;
        UPDATE work_start_eligibility
        SET actor_response_sha256 = zeroblob(32);
        CREATE TRIGGER work_start_eligibility_update
        BEFORE UPDATE ON work_start_eligibility BEGIN
          SELECT RAISE(ABORT, 'Work start eligibility is immutable');
        END;
      `);
    } finally {
      tamper.close(false);
    }
    expect(() =>
      new DurableSpaceLedgerRepository(
        path,
        () => FIXED_DATE,
        { grantEvaluatorAuthority: authority },
      )
    ).toThrow("eligibility evidence is invalid");
  });

test("migrates a populated v51 owner witness without inventing Principal evidence", () => {
    const path = databasePath();
    const offset = 760;
    const ownerPrincipalUid = transportTestUid("pri", offset);
    const authority = workGrantAuthority(ownerPrincipalUid);
    let repository = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      { grantEvaluatorAuthority: authority },
    );
    const ownerAuthorization = principalAuthorizationChange({
      seq: 1,
      hostUid: transportTestUid("host", offset),
      principalUid: ownerPrincipalUid,
      localOwner: true,
    });
    repository.activatePrincipalAuthorizationMirror(
      repository.applyPrincipalAuthorizationChanges([ownerAuthorization])!,
    );
    const foundation = createTypedWorkFoundation(repository, offset);
    const actor = {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    };
    const item = repository.createWorkItemFoundationIdempotent(
      manualWorkRequest(
        foundation,
        transportTestUid("idem", offset + 10),
      ),
      transportTestUid("wrk", offset + 11),
      actor,
      actor,
      FIXED_DATE,
    ).response.workItem!;
    const request = create(StartWorkItemRequestSchema, {
      workItemUid: item.workItemUid,
      idempotencyKey: transportTestUid("idem", offset + 12),
      expectedRevisionCount: item.revisionCount,
    });
    const started = repository.beginEligibleManualWorkAttemptIdempotent(
      request,
      transportTestUid("run", offset + 13),
      actor,
    );
    expect(started.case).toBe("started");
    if (started.case !== "started") throw new Error("expected Work Start");
    repository.close();

    downgradeWorkEligibilityToV51(path);
    repository = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      { grantEvaluatorAuthority: authority },
    );
    try {
      expect(repository.beginEligibleManualWorkAttemptIdempotent(
        request,
        transportTestUid("run", offset + 14),
        actor,
      )).toEqual({
        case: "started",
        grantAuditEnvelopes: [],
        result: {
          ...started.result,
          replayed: true,
          boardEnvelopes: [],
        },
      });
      const database = new Database(path, { readonly: true, strict: true });
      try {
        expect(database.query(
          `SELECT evidence_version, grant_set_sha256,
                  principal_authorization_host_uid,
                  prompt_action_sha256,
                  actor_once_authorization_sha256,
                  execution_once_authorization_sha256
           FROM work_start_eligibility`,
        ).get()).toEqual({
          evidence_version: 1,
          grant_set_sha256: null,
          principal_authorization_host_uid: null,
          prompt_action_sha256: null,
          actor_once_authorization_sha256: null,
          execution_once_authorization_sha256: null,
        });
        const schema = database.query(
          `SELECT sql FROM sqlite_schema
           WHERE type = 'table' AND name = 'work_start_eligibility'`,
        ).get() as { sql: string };
        expect(schema.sql).toMatch(
          /evidence_version\s+IN\s*\(\s*1\s*,\s*2\s*,\s*3\s*\)/u,
        );
        expect((database.query("PRAGMA user_version").get() as {
          user_version: number;
        }).user_version).toBe(87);
      } finally {
        database.close(false);
      }
    } finally {
      repository.close();
    }
  });

test("mirrors Principal authorization history behind an ephemeral exact-head barrier", () => {
    const path = databasePath();
    const hostUid = transportTestUid("host", 730);
    const ownerUid = transportTestUid("pri", 731);
    const workerUid = transportTestUid("pri", 732);
    const authority = workGrantAuthority(ownerUid);
    const first = principalAuthorizationChange({
      seq: 1,
      hostUid,
      principalUid: ownerUid,
      localOwner: true,
    });
    const second = principalAuthorizationChange({
      seq: 2,
      hostUid,
      principalUid: workerUid,
      previousDigestSha256: first.rowDigestSha256,
    });
    const repositoryA = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      { grantEvaluatorAuthority: authority },
    );
    const repositoryB = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      { grantEvaluatorAuthority: authority },
    );
    try {
      expect(repositoryA.principalAuthorizationReady()).toBe(false);
      const firstHead = repositoryA.applyPrincipalAuthorizationChanges([first]);
      expect(firstHead).toEqual({
        hostUid,
        lastSeq: 1,
        lastDigestSha256: first.rowDigestSha256,
      });
      repositoryA.activatePrincipalAuthorizationMirror(firstHead!);
      repositoryB.activatePrincipalAuthorizationMirror(firstHead!);
      expect(repositoryA.principalAuthorizationSnapshot(ownerUid).principal)
        .toEqual(first.principal);
      expect(repositoryB.principalAuthorizationReady()).toBe(true);

      const secondHead = repositoryA.applyPrincipalAuthorizationChanges([
        first,
        second,
      ]);
      expect(secondHead?.lastSeq).toBe(2);
      expect(repositoryA.principalAuthorizationReady()).toBe(false);
      expect(repositoryB.principalAuthorizationReady()).toBe(false);
      expect(() => repositoryB.principalAuthorizationSnapshot(ownerUid))
        .toThrow("mirror is not ready");
      repositoryB.activatePrincipalAuthorizationMirror(secondHead!);
      expect(repositoryB.principalAuthorizationSnapshot(workerUid).principal)
        .toEqual(second.principal);
    } finally {
      repositoryA.close();
      repositoryB.close();
    }

    const restarted = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      { grantEvaluatorAuthority: authority },
    );
    try {
      expect(restarted.principalAuthorizationReady()).toBe(false);
      expect(restarted.principalAuthorizationMirrorHead()?.lastSeq).toBe(2);
    } finally {
      restarted.close();
    }
  });
});
