import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  create,
  fromBinary,
} from "@bufbuild/protobuf";
import {
  AnswerCommitMode,
  AskState,
  EvaluateGrantResponse_DenyCause,
  GrantDecision,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  FIXED_DATE,
  createExplicitWorkPromptFixture,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
for (
    const [index, outcome] of [
      "allow_once",
      "allow_time_window",
      "allow_always",
      "deny_once",
      "deny_always",
    ].entries()
  ) {
    test(`resolves a Work Grant prompt with ${outcome}`, () => {
      const fixture = createExplicitWorkPromptFixture(1200 + index * 50);
      try {
        fixture.repository.beginPromptableManualWorkAttemptIdempotent(
          fixture.request,
          fixture.candidateAttemptUid,
          fixture.candidateAskUid,
          fixture.challengeNonce,
          fixture.actor,
        );
        const beforeAttention = fixture.repository.attentionSequence();
        const response = fixture.repository.answerGrantAskIdempotent(
          create(AnswerAskRequestSchema, {
            askUid: fixture.candidateAskUid,
            selectedOptionKey: outcome,
            idempotencyKey: transportTestUid("idem", 1220 + index * 50),
            ...(outcome === "allow_time_window"
              ? {
                detail: {
                  case: "grant",
                  value: { validForMs: 60_000n },
                },
              }
              : {}),
          }),
          transportTestUid("grt", 1221 + index * 50),
          fixture.ownerActor.principalUid,
          fixture.ownerActor.participantUid,
          undefined,
          undefined,
          FIXED_DATE,
        );
        expect(response).toMatchObject({
          replayed: false,
          response: {
            ask: {
              askUid: fixture.candidateAskUid,
              state: AskState.ANSWERED,
              resolution: {
                outcome: {
                  case: "answer",
                  value: {
                    selectedOptionKey: outcome,
                    committedMode: AnswerCommitMode.FORK_RESUME,
                  },
                },
              },
            },
          },
        });
        if (
          outcome === "allow_time_window" ||
          outcome === "allow_always" ||
          outcome === "deny_always"
        ) {
          expect(response.grantExpiry).toMatchObject({
            expiredGrantUids: [],
            leaseCutoffs: [],
          });
        } else {
          expect(response.grantExpiry).toBeUndefined();
        }
        expect(fixture.repository.attentionSequence())
          .toBe(beforeAttention + 1n);
        if (
          outcome === "allow_time_window" ||
          outcome === "allow_always"
        ) {
          expect(fixture.repository.beginPromptableManualWorkAttemptIdempotent(
            fixture.request,
            fixture.candidateAttemptUid,
            transportTestUid("ask", 1219 + index * 50),
            new Uint8Array(32).fill(0xcc),
            fixture.actor,
          )).toMatchObject({
            case: "started",
            result: { replayed: false },
          });
        }
        const database = new Database(fixture.path, {
          readonly: true,
          strict: true,
        });
        try {
          const resolution = database.query(
            `SELECT outcome_ref, effective_valid_for_ms,
                    grant_uid IS NOT NULL AS has_grant
             FROM grant_prompt_resolutions`,
          ).get();
          expect(resolution).toEqual({
            outcome_ref: outcome,
            effective_valid_for_ms:
              outcome === "allow_time_window" ? 60_000 : null,
            has_grant:
              outcome === "allow_time_window" ||
                outcome === "allow_always" ||
                outcome === "deny_always"
                ? 1
                : 0,
          });
          expect(database.query(
            "SELECT COUNT(*) AS count FROM grant_once_authorizations",
          ).get()).toEqual({
            count: outcome === "allow_once" ? 1 : 0,
          });
          expect(database.query(
            "SELECT COUNT(*) AS count FROM work_start_prompt_refusals",
          ).get()).toEqual({
            count:
              outcome === "deny_once" || outcome === "deny_always" ? 1 : 0,
          });
          expect(database.query(
            "SELECT evidence_version FROM work_start_eligibility",
          ).all()).toEqual(
            outcome === "allow_time_window" || outcome === "allow_always"
              ? [{ evidence_version: 3 }]
              : [],
          );
          const auditCases = database.query(
            `SELECT envelope FROM grant_audit_records ORDER BY seq`,
          ).all().map((row) => {
            const envelope = fromBinary(
              EventEnvelopeSchema,
              new Uint8Array((row as { envelope: Uint8Array }).envelope),
            );
            return envelope.event.case === "grantAudit"
              ? envelope.event.value.kind.case
              : undefined;
          });
          expect(auditCases).toEqual([
            "grantCreated",
            "evaluationPrompted",
            ...(outcome === "allow_time_window" ||
                outcome === "allow_always" ||
                outcome === "deny_always"
              ? ["grantCreated" as const]
              : []),
            "promptResolved",
          ]);
        } finally {
          database.close(false);
        }
        fixture.repository.close();
        const restarted = new DurableSpaceLedgerRepository(
          fixture.path,
          () => FIXED_DATE,
          {
            grantEvaluatorAuthority: fixture.authority,
            grantPromptPolicy: fixture.policy,
          },
        );
        if (outcome === "deny_once" || outcome === "deny_always") {
          expect(restarted.beginPromptableManualWorkAttemptIdempotent(
            fixture.request,
            transportTestUid("run", 1222 + index * 50),
            transportTestUid("ask", 1223 + index * 50),
            new Uint8Array(32).fill(0xee),
            fixture.actor,
          )).toMatchObject({
            case: "denied",
            replayed: true,
            denial: {
              decision: GrantDecision.DENY,
              denyCause: outcome === "deny_always"
                ? EvaluateGrantResponse_DenyCause.EXPLICIT
                : EvaluateGrantResponse_DenyCause.DEFAULT,
            },
          });
        }
        restarted.close();
      } finally {
        try {
          fixture.repository.close();
        } catch {
          // A successful restart closes the original connection first.
        }
      }
    });
  }

test("defaults, bounds, and scopes Grant time-window duration", () => {
    for (
      const [index, requested, expected] of [
        [0, undefined, 900_000],
        [1, 86_400_000n, 86_400_000],
      ] as const
    ) {
      const fixture = createExplicitWorkPromptFixture(1460 + index * 20);
      try {
        fixture.repository.beginPromptableManualWorkAttemptIdempotent(
          fixture.request,
          fixture.candidateAttemptUid,
          fixture.candidateAskUid,
          fixture.challengeNonce,
          fixture.actor,
        );
        fixture.repository.answerGrantAskIdempotent(
          create(AnswerAskRequestSchema, {
            askUid: fixture.candidateAskUid,
            selectedOptionKey: "allow_time_window",
            idempotencyKey: transportTestUid("idem", 1470 + index * 20),
            ...(requested === undefined
              ? {}
              : {
                detail: {
                  case: "grant",
                  value: { validForMs: requested },
                },
              }),
          }),
          transportTestUid("grt", 1471 + index * 20),
          fixture.ownerActor.principalUid,
          fixture.ownerActor.participantUid,
          undefined,
          undefined,
          FIXED_DATE,
        );
        const database = new Database(fixture.path, {
          readonly: true,
          strict: true,
        });
        try {
          expect(database.query(
            `SELECT effective_valid_for_ms
             FROM grant_prompt_resolutions`,
          ).get()).toEqual({ effective_valid_for_ms: expected });
        } finally {
          database.close(false);
        }
      } finally {
        fixture.repository.close();
      }
    }

    const fixture = createExplicitWorkPromptFixture(1505);
    try {
      fixture.repository.beginPromptableManualWorkAttemptIdempotent(
        fixture.request,
        fixture.candidateAttemptUid,
        fixture.candidateAskUid,
        fixture.challengeNonce,
        fixture.actor,
      );
      const before = fixture.repository.lastSequence(
        fixture.foundation.spaceUid,
      );
      for (
        const [index, selectedOptionKey, validForMs, message] of [
          [0, "allow_time_window", 0n, "duration is invalid"],
          [1, "allow_time_window", 86_400_001n, "duration is invalid"],
          [
            2,
            "allow_once",
            1n,
            "duration is only valid for allow_time_window",
          ],
        ] as const
      ) {
        expect(() => fixture.repository.answerGrantAskIdempotent(
          create(AnswerAskRequestSchema, {
            askUid: fixture.candidateAskUid,
            selectedOptionKey,
            idempotencyKey: transportTestUid("idem", 1520 + index),
            detail: {
              case: "grant",
              value: { validForMs },
            },
          }),
          transportTestUid("grt", 1525 + index),
          fixture.ownerActor.principalUid,
          fixture.ownerActor.participantUid,
          undefined,
          undefined,
          FIXED_DATE,
        )).toThrow(message);
        expect(fixture.repository.findAsk(fixture.candidateAskUid)?.state)
          .toBe(AskState.PENDING);
        expect(fixture.repository.lastSequence(
          fixture.foundation.spaceUid,
        )).toBe(before);
      }
    } finally {
      fixture.repository.close();
    }
  });
});
