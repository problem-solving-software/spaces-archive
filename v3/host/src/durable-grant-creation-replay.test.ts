import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { anyPack } from "@bufbuild/protobuf/wkt";
import { create, toBinary } from "@bufbuild/protobuf";
import {
  EvaluateGrantResponse_DenyCause,
  GrantDecision,
  GrantDenialSchema,
  GrantLevel,
  GrantScopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { CreateGrantRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import { ErrorCode, ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { createExplicitWorkPromptFixture, FIXED_DATE } from "./durable-space-ledger-helpers.ts";
import { transportTestUid } from "./transport-test-fixture.ts";

const denialFor = (overrides: {
  capability?: string;
  decision?: GrantDecision;
  denyCause?: EvaluateGrantResponse_DenyCause;
  askUid?: string;
} = {}) =>
  create(GrantDenialSchema, {
    capability: "core.grants/1",
    requestedLevel: GrantLevel.WRITE,
    decision: GrantDecision.DENY,
    denyCause: EvaluateGrantResponse_DenyCause.DEFAULT,
    ...overrides,
  });

test("CreateGrant replay rejects corrupted management refusal shapes", () => {
  const f = createExplicitWorkPromptFixture(25_000);
  try {
    const cases = [
      ["prompt-wrong-cause", denialFor({ decision: GrantDecision.PROMPT, denyCause: EvaluateGrantResponse_DenyCause.DEFAULT })],
      ["prompt-with-ask", denialFor({ decision: GrantDecision.PROMPT, denyCause: EvaluateGrantResponse_DenyCause.UNSPECIFIED, askUid: transportTestUid("ask", 25_101) })],
      ["wrong-capability", denialFor({ capability: "profile.work/1" })],
      ["deny-unspecified", denialFor({ denyCause: EvaluateGrantResponse_DenyCause.UNSPECIFIED })],
      ["allow", denialFor({ decision: GrantDecision.ALLOW })],
    ] as const;
    for (const [index, [label, denial]] of cases.entries()) {
      const request = create(CreateGrantRequestSchema, {
        ...f.actor,
        capability: "profile.work/1",
        level: GrantLevel.EXECUTE,
        decision: GrantDecision.ALLOW,
        scope: create(GrantScopeSchema, { scope: { case: "spaceUid", value: f.foundation.spaceUid } }),
        reason: `replay corruption ${label}`,
        idempotencyKey: transportTestUid("idem", 25_200 + index),
      });
      const refused = f.repository.createGrantEnforced(
        request,
        () => transportTestUid("grt", 25_300),
        f.actor,
        FIXED_DATE,
      );
      expect(refused.case).toBe("denied");
      const db = new Database(f.path);
      try {
        const error = create(ErrorSchema, {
          code: ErrorCode.PERMISSION_DENIED,
          message: "grant denied",
          retryable: false,
          details: [anyPack(GrantDenialSchema, denial)],
        });
        db.query(
          "UPDATE idempotency_results SET result = ? WHERE principal_uid = ? AND method = ? AND idempotency_key = ?",
        ).run(
          toBinary(ErrorSchema, error),
          f.actor.principalUid,
          "spaces.v1.GrantService/CreateGrant",
          request.idempotencyKey,
        );
      } finally { db.close(); }
      expect(() => f.repository.replayCreateGrantEnforcement(request, f.actor))
        .toThrow("stored CreateGrant GrantDenial is invalid");
    }
  } finally { f.repository.close(); }
});

test("CreateGrant replay rejects a conflicting request under one idempotency key", () => {
  const f = createExplicitWorkPromptFixture(25_500);
  try {
    const request = create(CreateGrantRequestSchema, {
      ...f.actor,
      capability: "profile.work/1",
      level: GrantLevel.EXECUTE,
      decision: GrantDecision.ALLOW,
      scope: create(GrantScopeSchema, { scope: { case: "spaceUid", value: f.foundation.spaceUid } }),
      reason: "original request",
      idempotencyKey: transportTestUid("idem", 25_501),
    });
    const refused = f.repository.createGrantEnforced(
      request,
      () => transportTestUid("grt", 25_502),
      f.actor,
      FIXED_DATE,
    );
    expect(refused.case).toBe("denied");
    const conflicting = create(CreateGrantRequestSchema, { ...request, reason: "conflicting request" });
    expect(() => f.repository.replayCreateGrantEnforcement(conflicting, f.actor))
      .toThrow("idempotency key was already used with a different request");
  } finally { f.repository.close(); }
});
