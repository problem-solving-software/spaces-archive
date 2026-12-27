import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { create, toBinary } from "@bufbuild/protobuf";
import { anyUnpack } from "@bufbuild/protobuf/wkt";
import {
  EvaluateGrantResponse_DenyCause, GrantDecision, GrantDenialSchema, GrantLevel, GrantScopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { CreateGrantRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import { ErrorCode, ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { createExplicitWorkPromptFixture, FIXED_DATE } from "./durable-space-ledger-helpers.ts";
import { transportTestUid } from "./transport-test-fixture.ts";

test("CreateGrant PROMPT is refused and audited without Ask or allocation, then replays after restart", () => {
  const f = createExplicitWorkPromptFixture(24_000);
  let repository = f.repository;
  try {
    repository.createGrantIdempotent(create(CreateGrantRequestSchema, {
      ...f.actor, capability: "core.grants/1", level: GrantLevel.WRITE,
      decision: GrantDecision.PROMPT,
      scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
      reason: "non-prompting management gate",
      idempotencyKey: transportTestUid("idem", 24_101),
    }), transportTestUid("grt", 24_102), f.ownerActor, FIXED_DATE);
    const request = create(CreateGrantRequestSchema, {
      ...f.actor, capability: "profile.work/1", level: GrantLevel.EXECUTE,
      decision: GrantDecision.ALLOW,
      scope: create(GrantScopeSchema, { scope: { case: "spaceUid", value: f.foundation.spaceUid } }),
      reason: "must not create target Grant", idempotencyKey: transportTestUid("idem", 24_103),
    });
    const countAsks = () => {
      const db = new Database(f.path, { readonly: true });
      try { return db.query("SELECT COUNT(*) AS count FROM asks").get(); }
      finally { db.close(); }
    };
    const beforeAsks = countAsks();
    const beforeAudit = repository.grantAuditStreamBoundary(f.hostUid).lastSequence;
    let allocations = 0;
    const allocate = () => { allocations++; return transportTestUid("grt", 24_104); };
    const refused = repository.createGrantEnforced(request, allocate, f.actor, FIXED_DATE);
    expect(refused.case).toBe("denied");
    if (refused.case !== "denied") throw new Error("management PROMPT unexpectedly allowed");
    expect(allocations).toBe(0);
    expect(refused.error.code).toBe(ErrorCode.PERMISSION_DENIED);
    expect(refused.denial.decision).toBe(GrantDecision.PROMPT);
    expect(refused.denial.denyCause).toBe(EvaluateGrantResponse_DenyCause.UNSPECIFIED);
    expect(refused.denial.askUid).toBeUndefined();
    expect(anyUnpack(refused.error.details[0]!, GrantDenialSchema)).toEqual(refused.denial);
    expect(countAsks()).toEqual(beforeAsks);
    expect(repository.findGrant(transportTestUid("grt", 24_104))).toBeUndefined();
    const audit = repository.replayGrantAuditPage(f.hostUid, beforeAudit + 1n, 10);
    expect(audit).toHaveLength(1);
    expect(audit[0]!.event.case).toBe("grantAudit");
    if (audit[0]!.event.case !== "grantAudit") throw new Error("missing audit event");
    const event = audit[0]!.event.value.kind;
    expect(event.case).toBe("evaluationDenied");
    if (event.case !== "evaluationDenied") throw new Error("wrong audit event");
    expect(event.value.context).toMatchObject({
      ...f.actor, capability: "core.grants/1", level: GrantLevel.WRITE,
    });
    expect(event.value.denyCause).toBe(EvaluateGrantResponse_DenyCause.UNSPECIFIED);
    const boundary = repository.grantAuditStreamBoundary(f.hostUid);
    repository.close();
    repository = new DurableSpaceLedgerRepository(f.path, () => FIXED_DATE, {
      grantEvaluatorAuthority: f.authority, grantPromptPolicy: f.policy,
    });
    const replay = repository.createGrantEnforced(request, allocate, f.actor, FIXED_DATE);
    expect(replay.case).toBe("denied");
    if (replay.case !== "denied") throw new Error("missing refusal replay");
    expect(replay.replayed).toBe(true);
    expect(toBinary(ErrorSchema, replay.error)).toEqual(toBinary(ErrorSchema, refused.error));
    expect(replay.grantAuditEnvelopes).toEqual([]);
    expect(repository.grantAuditStreamBoundary(f.hostUid)).toEqual(boundary);
    expect(countAsks()).toEqual(beforeAsks);
    expect(allocations).toBe(0);
  } finally { repository.close(); }
});
