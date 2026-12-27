import { clone, create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { ContentPartSchema, DispatchCreatedSchema, DispatchSchema, DispatchStatus, DispatchTargetSchema, GrantLevel as GrantLevelValue, SpaceLedgerEventSchema, TurnSchema, TurnStatus, type Turn } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { CreateDispatchRequestSchema, CreateDispatchResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import { ParticipantKind, SpaceStatus, type Participant } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type { Request } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { METHODS, type RoutedRequest } from "./hrouter-misc.ts";
import type { hcxCtx } from "./hrouter-connx-group0.ts";
import { hcxAuthorize, hcxHasCapability, hcxValidateContentParts } from "./hrouter-connx-group0.ts";
import { CORE_BUDGETS, CORE_BUDGETS_VERSION, PROFILE_USAGE, PROFILE_USAGE_VERSION } from "./hrouter-group1.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger.ts";
import { canonicalCreateDispatchRequestBytes } from "./work-dispatch-identity.ts";
import { invalidPayload, normalizedDispatchUsageCaps, notFound, protocolError, requireUid, routedError, routedPayload, timestamp, unpackRequest, validUid, validateDispatchUsageCaps } from "./host-router-support.ts";
import { dispatchModelOverrideError, dispatchModelAdmissionError } from "./dispatch-model-admission.ts";

export function hcxCreateDispatch(ctx: hcxCtx, request: Request): RoutedRequest {
    const input = unpackRequest(request, CreateDispatchRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (
      !validUid(input.spaceUid, "spc") ||
      !validUid(input.threadUid, "thr") ||
      input.idempotencyKey.length === 0
    ) {
      return invalidPayload(
        request.requestUid,
        "space_uid, thread_uid, and idempotency_key must be valid",
      );
    }
    const space = ctx.configuration.repository.findSpace(input.spaceUid);
    if (space === undefined) return notFound(request.requestUid, "Space");
    const denied = hcxAuthorize(ctx, GrantLevelValue.WRITE, {
      spaceUid: space.spaceUid,
    });
    if (denied !== undefined) return routedError(request.requestUid, denied);
    const idempotency = {
      principalUid: ctx.session!.principal.principalUid,
      method: METHODS.createDispatch,
      key: input.idempotencyKey,
      requestBytes: canonicalCreateDispatchRequestBytes(input),
    };
    const replay = ctx.configuration.repository.dispatchIdempotencyResult(
      idempotency,
    );
    if (replay !== undefined) {
      return routedPayload(
        request.requestUid,
        CreateDispatchResponseSchema,
        replay,
      );
    }
    const overrideError = dispatchModelOverrideError(input.executionOverrides);
    if (overrideError !== undefined) return routedError(request.requestUid, overrideError);
    if (
      input.autonomySessionUid !== undefined
    ) {
      return routedError(
        request.requestUid,
        protocolError(
          ErrorCode.CAPABILITY_UNAVAILABLE,
          "autonomy is not available in this Host slice",
        ),
      );
    }
    if (
      input.usageCaps !== undefined &&
      (
        !hcxHasCapability(ctx, PROFILE_USAGE, PROFILE_USAGE_VERSION) ||
        !ctx.configuration.repository.budgetAdmissionRuntimeAvailable()
      )
    ) {
      return routedError(
        request.requestUid,
        protocolError(
          ErrorCode.CAPABILITY_UNAVAILABLE,
          "usage caps require profile.usage/1 with trusted admission policy",
        ),
      );
    }
    const budgetAdmissionEnabled =
      ctx.configuration.serverHello.capabilities.some((capability) =>
        capability.name === CORE_BUDGETS &&
        capability.version === CORE_BUDGETS_VERSION
      );
    const partError = hcxValidateContentParts(ctx, input.parts);
    if (partError !== undefined) {
      return routedError(request.requestUid, partError);
    }
    const targets = [...input.targetParticipantUids];
    if (
      targets.some((participantUid) => !validUid(participantUid, "prt")) ||
      new Set(targets).size !== targets.length
    ) {
      return invalidPayload(
        request.requestUid,
        "target_participant_uids must be valid and duplicate-free",
      );
    }
    const usageCapsError = validateDispatchUsageCaps(input.usageCaps, targets);
    if (usageCapsError !== undefined) {
      return routedError(request.requestUid, usageCapsError);
    }
    if (space.status !== SpaceStatus.ACTIVE) {
      return routedError(
        request.requestUid,
        protocolError(ErrorCode.FAILED_PRECONDITION, "Space is not active"),
      );
    }
    const thread = ctx.configuration.repository.findThread(input.threadUid);
    if (thread === undefined) return notFound(request.requestUid, "Thread");
    if (thread.spaceUid !== space.spaceUid) {
      return invalidPayload(request.requestUid, "Thread belongs to another Space");
    }
    if (
      ctx.configuration.repository.participantInSpace(
        space.spaceUid,
        ctx.session!.participant.participantUid,
      ) === undefined
    ) {
      return routedError(
        request.requestUid,
        protocolError(
          ErrorCode.FAILED_PRECONDITION,
          "acting Participant is not admitted to the Space",
        ),
      );
    }
    const targetParticipants: Participant[] = [];
    for (const participantUid of targets) {
      const participant = ctx.configuration.repository.participantInSpace(
        space.spaceUid,
        participantUid,
      );
      if (
        participant === undefined ||
        participant.kind !== ParticipantKind.HOSTED_AGENT ||
        !validUid(participant.principalUid ?? "", "pri") ||
        participant.deactivatedAt !== undefined
      ) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.FAILED_PRECONDITION,
            "every target must be an active admitted hosted-agent Participant",
          ),
        );
      }
      targetParticipants.push(participant);
    }
    const requestedModelRef = input.executionOverrides?.modelRef;
    const requestedReasoningEffortRef = input.executionOverrides?.reasoningEffortRef;
    const modelError = dispatchModelAdmissionError(ctx.configuration, requestedModelRef, requestedReasoningEffortRef, targetParticipants);
    if (modelError !== undefined) return routedError(request.requestUid, modelError);
    if (budgetAdmissionEnabled) {
      const controller = ctx.configuration.repository.participantInSpace(
        space.spaceUid,
        ctx.configuration.budgetControllerParticipantUid!,
      );
      if (
        controller === undefined ||
        controller.kind !== ParticipantKind.HOSTED_AGENT ||
        !validUid(controller.principalUid ?? "", "pri") ||
        controller.deactivatedAt !== undefined ||
        targets.includes(controller.participantUid)
      ) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.FAILED_PRECONDITION,
            "Budget admission requires an independent active hosted controller admitted to the Space",
          ),
        );
      }
    }
    let reply: Turn | undefined;
    if (input.replyToTurnUid !== undefined) {
      if (!validUid(input.replyToTurnUid, "trn")) {
        return invalidPayload(request.requestUid, "reply_to_turn_uid is invalid");
      }
      reply = ctx.configuration.repository.findTurnView(input.replyToTurnUid)?.turn;
      if (reply === undefined) return notFound(request.requestUid, "reply Turn");
      if (reply.spaceUid !== space.spaceUid || reply.threadUid !== thread.threadUid) {
        return invalidPayload(
          request.requestUid,
          "reply Turn belongs to another Space or Thread",
        );
      }
    }

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const dispatchUid = ctx.configuration.uid("dsp");
      const inputTurnUid = ctx.configuration.uid("trn");
      const targetTurnUids = targetParticipants.map(() =>
        ctx.configuration.uid("trn")
      );
      requireUid(dispatchUid, "dsp");
      requireUid(inputTurnUid, "trn");
      targetTurnUids.forEach((turnUid) => requireUid(turnUid, "trn"));
      const now = ctx.configuration.clock?.() ?? new Date();
      const createdAt = timestamp(now);
      const rootTurnUid = reply?.rootTurnUid ?? inputTurnUid;
      const inputTurn = create(TurnSchema, {
        turnUid: inputTurnUid,
        spaceUid: space.spaceUid,
        threadUid: thread.threadUid,
        participantUid: ctx.session!.participant.participantUid,
        dispatchUid,
        rootTurnUid,
        replyToTurnUid: reply?.turnUid,
        status: TurnStatus.COMPLETED,
        parts: input.parts.map((part) => clone(ContentPartSchema, part)),
        createdAt,
        completedAt: clone(TimestampSchema, createdAt),
      });
      const targetTurns = targetParticipants.map((participant, index) =>
        create(TurnSchema, {
          turnUid: targetTurnUids[index]!,
          spaceUid: space.spaceUid,
          threadUid: thread.threadUid,
          participantUid: participant.participantUid,
          dispatchUid,
          rootTurnUid,
          replyToTurnUid: inputTurnUid,
          status: TurnStatus.QUEUED,
          createdAt: clone(TimestampSchema, createdAt),
        })
      );
      const dispatchTargets = targetTurns.map((turn) =>
        create(DispatchTargetSchema, {
          participantUid: turn.participantUid,
          turnUid: turn.turnUid,
          turnStatus: TurnStatus.QUEUED,
        })
      );
      const dispatch = create(DispatchSchema, {
        requestedModelRef,
        requestedReasoningEffortRef,
        dispatchUid,
        spaceUid: space.spaceUid,
        threadUid: thread.threadUid,
        inputTurnUid,
        status: targetTurns.length === 0
          ? DispatchStatus.COMPLETED
          : DispatchStatus.RUNNING,
        targets: dispatchTargets,
        requestedUsageCaps: normalizedDispatchUsageCaps(input.usageCaps, targets),
        createdAt: clone(TimestampSchema, createdAt),
        completedAt: targetTurns.length === 0
          ? clone(TimestampSchema, createdAt)
          : undefined,
      });
      const response = create(CreateDispatchResponseSchema, { dispatch });
      try {
        const append = {
          event: create(SpaceLedgerEventSchema, {
            event: {
              case: "dispatchCreated",
              value: create(DispatchCreatedSchema, {
                dispatch,
                inputTurn,
                targetTurns,
              }),
            },
          }),
          participantUid: ctx.session!.participant.participantUid,
          emittedAt: now,
        };
        const result = budgetAdmissionEnabled
          ? ctx.configuration.repository.createBudgetAdmittedDispatchIdempotent(
            space.spaceUid,
            append,
            response,
            idempotency,
            {
              askUid: ctx.configuration.uid("ask"),
              controllerParticipantUid:
                ctx.configuration.budgetControllerParticipantUid!,
            },
          )
          : ctx.configuration.repository.budgetAdmissionRuntimeAvailable()
          ? ctx.configuration.repository.createUsageAdmittedDispatchIdempotent(
            space.spaceUid,
            append,
            response,
            idempotency,
          )
          : ctx.configuration.repository.createDispatchIdempotent(
            space.spaceUid,
            append,
            response,
            idempotency,
          );
        return routedPayload(
          request.requestUid,
          CreateDispatchResponseSchema,
          result.response,
        );
      } catch (error) {
        if (
          error instanceof DurableLedgerInvariantError &&
          error.message.includes("UNIQUE constraint failed") && attempt < 3
        ) {
          continue;
        }
        throw error;
      }
    }
    throw new DurableLedgerInvariantError("Host uid collision retry was exhausted");
  }
