import { describe, expect, test } from "bun:test";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  anyPack,
  anyUnpack,
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  AutonomyEnvelopeSchema,
  AutonomyMode,
  AutonomySessionSchema,
  AutonomyState,
  EvaluateGrantResponse_DenyCause,
  GrantDecision,
  GrantDenialSchema,
  GrantLevel as GrantLevelValue,
  GrantSchema,
  GrantScopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  RevokeAutonomySessionRequestSchema,
  RevokeAutonomySessionResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
import {
  CreateGrantRequestSchema,
  CreateGrantResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger.ts";
import {
  HostWorkerExecutionError,
} from "./host-worker-execution-coordinator.ts";
import type {
  HostGrantCreationController,
  HostAutonomySessionRevocationController,
} from "./host-router.ts";
import {
} from "./host-router.ts";
import {
  FIXED_DATE,
  authenticate,
  databasePath,
  enableGrantCapability,
  fixture,
  request,
  successPayload,
  timestamp,
  uid,
} from "./host-router-helpers.ts";

describe("DurableHostRouter", () => {
test("routes durable self-or-hostwide AutonomySession Stop before delivery", () => {
    const values = fixture(
      undefined,
      1,
      () => FIXED_DATE,
      false,
      true,
    );
    enableGrantCapability(values);
    const autonomySessionUid = uid("aut", 840);
    const terminal = create(AutonomySessionSchema, {
      autonomySessionUid,
      authorizingPrincipalUid: values.principal.principalUid,
      delegatePrincipalUid: uid("pri", 840),
      delegateParticipantUid: uid("prt", 840),
      spaceUid: uid("spc", 840),
      threadUid: uid("thr", 840),
      mode: AutonomyMode.BALANCED,
      missionDigestSha256: new Uint8Array(32).fill(0x84),
      missionSummary: "Stop the bounded Router autonomy session",
      envelope: create(AutonomyEnvelopeSchema),
      authorizationMethodRef: "spaces.authenticated-session",
      grantUids: [uid("grt", 840)],
      createdAt: timestamp(),
      expiresAt: timestamp(60n),
      lastActivityAt: timestamp(),
      state: AutonomyState.REVOKED,
      endedAt: timestamp(1n),
      endedByPrincipalUid: values.principal.principalUid,
    });
    const order: string[] = [];
    let calls = 0;
    let lastIdempotencyKey = "";
    let observedActor:
      | {
        readonly principalUid: string;
        readonly participantUid: string;
      }
      | undefined;
    const controller: HostAutonomySessionRevocationController = {
      endAutonomySession(input, principalUid, participantUid) {
        calls += 1;
        lastIdempotencyKey = input.idempotencyKey;
        observedActor = { principalUid, participantUid };
        if (input.idempotencyKey === "deny") {
          throw new DurableLedgerInvariantError(
            "RevokeAutonomySession actor lacks core.grants/1 WRITE authority",
          );
        }
        if (input.idempotencyKey === "missing") {
          throw new DurableLedgerInvariantError(
            "AutonomySession does not exist",
          );
        }
        order.push("commit");
        const returned = clone(AutonomySessionSchema, terminal);
        if (input.idempotencyKey === "invalid-mode") {
          returned.mode = 999 as AutonomyMode;
        }
        if (input.idempotencyKey === "invalid-time") {
          returned.endedAt = create(TimestampSchema, {
            seconds: 1n,
            nanos: 1_000_000_000,
          });
        }
        if (input.idempotencyKey === "invalid-order") {
          returned.lastActivityAt = timestamp(2n);
          returned.endedAt = timestamp(1n);
        }
        if (input.idempotencyKey === "late-expiry") {
          returned.state = AutonomyState.EXPIRED;
          returned.endedAt = timestamp(61n);
          delete returned.endedByPrincipalUid;
        }
        return {
          response: create(RevokeAutonomySessionResponseSchema, {
            session: returned,
          }),
          replayed: false,
          grantAuditEnvelopes: [],
          leaseCutoffs: [],
          recoverySuccessorCutoffs: [],
        };
      },
      adoptAutonomySessionEnd() {
        order.push("adopt");
        if (lastIdempotencyKey === "adopt-fail") {
          throw new HostWorkerExecutionError(
            "WORKER_AUTONOMY_INTERRUPTION_NOT_ACTIVE",
          );
        }
      },
      async deliverAutonomySessionEnd() {
        order.push("deliver");
        throw new Error("delivery remains durably retryable");
      },
    };
    try {
      const { connection } = authenticate(
        {
          ...values.configuration,
          autonomySessionRevocationController: controller,
        },
        values.pair.privateKey,
      );
      const malformed = connection.handleRequest(request(
        uid("req", 841),
        "spaces.v1.AutonomyService.RevokeAutonomySession",
        RevokeAutonomySessionRequestSchema,
        create(RevokeAutonomySessionRequestSchema, {
          autonomySessionUid: "aut_bad",
          idempotencyKey: "invalid",
        }),
      ));
      expect(
        malformed.response.result.case === "error" &&
          malformed.response.result.value.code,
      ).toBe(ErrorCode.INVALID_ARGUMENT);
      expect(calls).toBe(0);

      for (const [offset, idempotencyKey, code] of [
        [842, "deny", ErrorCode.PERMISSION_DENIED],
        [843, "missing", ErrorCode.NOT_FOUND],
      ] as const) {
        const failed = connection.handleRequest(request(
          uid("req", offset),
          "spaces.v1.AutonomyService.RevokeAutonomySession",
          RevokeAutonomySessionRequestSchema,
          create(RevokeAutonomySessionRequestSchema, {
            autonomySessionUid,
            idempotencyKey,
          }),
        ));
        expect(
          failed.response.result.case === "error" &&
            failed.response.result.value.code,
        ).toBe(code);
      }

      const routed = connection.handleRequest(request(
        uid("req", 844),
        "spaces.v1.AutonomyService.RevokeAutonomySession",
        RevokeAutonomySessionRequestSchema,
        create(RevokeAutonomySessionRequestSchema, {
          autonomySessionUid,
          idempotencyKey: "stop",
        }),
      ));
      expect(anyUnpack(
        successPayload(routed),
        RevokeAutonomySessionResponseSchema,
      )?.session).toEqual(terminal);
      expect(observedActor).toEqual({
        principalUid: values.principal.principalUid,
        participantUid: values.participant.participantUid,
      });
      expect(order).toEqual(["commit", "adopt"]);
      expect(values.authorization.requests).toEqual([]);
      routed.afterResponse?.();
      expect(order).toEqual(["commit", "adopt", "deliver"]);

      for (const [offset, idempotencyKey] of [
        [845, "invalid-mode"],
        [846, "invalid-time"],
        [847, "invalid-order"],
      ] as const) {
        order.length = 0;
        const invalid = connection.handleRequest(request(
          uid("req", offset),
          "spaces.v1.AutonomyService.RevokeAutonomySession",
          RevokeAutonomySessionRequestSchema,
          create(RevokeAutonomySessionRequestSchema, {
            autonomySessionUid,
            idempotencyKey,
          }),
        ));
        expect(
          invalid.response.result.case === "error" &&
            invalid.response.result.value.code,
        ).toBe(ErrorCode.INTERNAL);
        expect(order).toEqual(["commit"]);
        invalid.afterResponse?.();
        expect(order).toEqual(["commit", "deliver"]);
      }

      order.length = 0;
      const adoptionFailure = connection.handleRequest(request(
        uid("req", 848),
        "spaces.v1.AutonomyService.RevokeAutonomySession",
        RevokeAutonomySessionRequestSchema,
        create(RevokeAutonomySessionRequestSchema, {
          autonomySessionUid,
          idempotencyKey: "adopt-fail",
        }),
      ));
      expect(
        adoptionFailure.response.result.case === "error" &&
          adoptionFailure.response.result.value.code,
      ).toBe(ErrorCode.UNAVAILABLE);
      expect(order).toEqual(["commit", "adopt"]);
      adoptionFailure.afterResponse?.();
      expect(order).toEqual(["commit", "adopt", "deliver"]);

      order.length = 0;
      const lateExpiry = connection.handleRequest(request(
        uid("req", 849),
        "spaces.v1.AutonomyService.RevokeAutonomySession",
        RevokeAutonomySessionRequestSchema,
        create(RevokeAutonomySessionRequestSchema, {
          autonomySessionUid,
          idempotencyKey: "late-expiry",
        }),
      ));
      expect(anyUnpack(
        successPayload(lateExpiry),
        RevokeAutonomySessionResponseSchema,
      )?.session).toMatchObject({
        state: AutonomyState.EXPIRED,
        endedAt: timestamp(61n),
        expiresAt: timestamp(60n),
      });
      expect(order).toEqual(["commit", "adopt"]);
      lateExpiry.afterResponse?.();
      expect(order).toEqual(["commit", "adopt", "deliver"]);
    } finally {
      values.repository.close();
    }
  });

test("routes CreateGrant through source-first mutation and the expiry response fence", async () => {
    const values = fixture(
      databasePath(),
      1,
      () => FIXED_DATE,
      false,
      true,
    );
    enableGrantCapability(values);
    try {
      const input = create(CreateGrantRequestSchema, {
        capability: "test.grant/1",
        level: GrantLevelValue.READ,
        decision: GrantDecision.ALLOW,
        principalUid: values.principal.principalUid,
        participantUid: values.participant.participantUid,
        scope: create(GrantScopeSchema, {
          scope: { case: "hostWide", value: true },
        }),
        reason: "routed CreateGrant",
        idempotencyKey: "routed-create-grant",
      });
      const unavailable = authenticate(
        values.configuration,
        values.pair.privateKey,
      ).connection.handleRequest(request(
        uid("req", 850),
        "spaces.v1.GrantService.CreateGrant",
        CreateGrantRequestSchema,
        input,
      ));
      expect(unavailable.response.result.case === "error"
        ? unavailable.response.result.value.code
        : undefined).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
      expect(
        values.repository.grantAuditStreamBoundary(
          values.configuration.serverHello.hostUid,
        ).lastSequence,
      ).toBe(0n);

      const events: string[] = [];
      let storedResponse:
        MessageShape<typeof CreateGrantResponseSchema> | undefined;
      let observedActor:
        Parameters<HostGrantCreationController["createGrant"]>[1] | undefined;
      const creationController: HostGrantCreationController = {
        createGrant(request, actor, allocateGrantUid) {
          events.push("create");
          observedActor = actor;
          if (request.reason === "deny route") {
            const denial = create(GrantDenialSchema, {
              capability: "core.grants/1",
              requestedLevel: GrantLevelValue.WRITE,
              decision: GrantDecision.DENY,
              denyCause: EvaluateGrantResponse_DenyCause.DEFAULT,
            });
            return {
              case: "denied",
              error: create(ErrorSchema, {
                code: ErrorCode.PERMISSION_DENIED,
                message: "grant denied",
                retryable: false,
                details: [anyPack(GrantDenialSchema, denial)],
              }),
              denial,
              replayed: false,
              grantAuditEnvelopes: [],
              grantExpiry: {
                grantAuditEnvelopes: [],
                expiredGrantUids: [],
                leaseCutoffs: [],
                recoverySuccessorCutoffs: [],
                pendingGenerationTeardowns: [],
              },
            };
          }
          if (storedResponse !== undefined) {
            return {
              case: "created",
              result: {
                response: storedResponse,
                replayed: true,
                created: false,
                grantAuditEnvelopes: [],
              },
            };
          }
          storedResponse = create(CreateGrantResponseSchema, {
            grant: create(GrantSchema, {
              grantUid: allocateGrantUid(),
              capability: request.capability,
              level: request.level,
              decision: request.decision,
              principalUid: request.principalUid,
              participantUid: request.participantUid,
              scope: request.scope,
              expiresAt: request.expiresAt,
              createdAt: timestamp(),
              createdByPrincipalUid: actor.principalUid,
              reason: request.reason,
            }),
          });
          return {
            case: "created",
            result: {
              response: storedResponse,
              replayed: false,
              created: true,
              grantAuditEnvelopes: [],
              grantExpiry: {
                grantAuditEnvelopes: [],
                expiredGrantUids: [],
                leaseCutoffs: [],
                recoverySuccessorCutoffs: [],
                pendingGenerationTeardowns: [],
              },
            },
          };
        },
      };
      const { connection } = authenticate(
        {
          ...values.configuration,
          grantCreationController: creationController,
          grantExpiryController: {
            adoptGrantExpiry() {
              events.push("adopt");
            },
            async deliverGrantExpiry() {
              events.push("deliver");
              return [];
            },
          },
        },
        values.pair.privateKey,
      );
      const routed = connection.handleRequest(request(
        uid("req", 851),
        "spaces.v1.GrantService.CreateGrant",
        CreateGrantRequestSchema,
        input,
      ));
      const response = anyUnpack(
        successPayload(routed),
        CreateGrantResponseSchema,
      );
      expect(response?.grant).toMatchObject({
        capability: input.capability,
        principalUid: input.principalUid,
        participantUid: input.participantUid,
        reason: input.reason,
      });
      expect(observedActor).toMatchObject({
        principalUid: values.principal.principalUid,
        participantUid: values.participant.participantUid,
      });
      expect(events).toEqual(["create", "adopt"]);
      routed.afterResponse?.();
      await Promise.resolve();
      expect(events).toEqual(["create", "adopt", "deliver"]);
      const replay = connection.handleRequest(request(
        uid("req", 852),
        "spaces.v1.GrantService.CreateGrant",
        CreateGrantRequestSchema,
        input,
      ));
      expect(anyUnpack(
        successPayload(replay),
        CreateGrantResponseSchema,
      )).toEqual(response);
      expect(replay.afterResponse).toBeUndefined();
      expect(events).toEqual(["create", "adopt", "deliver", "create"]);
      const denied = connection.handleRequest(request(
        uid("req", 853),
        "spaces.v1.GrantService.CreateGrant",
        CreateGrantRequestSchema,
        create(CreateGrantRequestSchema, {
          ...input,
          reason: "deny route",
          idempotencyKey: uid("idem", 853),
        }),
      ));
      expect(denied.response.result.case).toBe("error");
      if (denied.response.result.case !== "error") {
        throw new Error("expected CreateGrant denial");
      }
      expect(denied.response.result.value.code).toBe(
        ErrorCode.PERMISSION_DENIED,
      );
      expect(events).toEqual([
        "create",
        "adopt",
        "deliver",
        "create",
        "create",
        "adopt",
      ]);
      denied.afterResponse?.();
      await Promise.resolve();
      expect(events.at(-1)).toBe("deliver");
    } finally {
      values.repository.close();
    }
  });
});
