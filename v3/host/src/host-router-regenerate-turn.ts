import { clone, create, toBinary } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { DispatchCreatedSchema, DispatchSchema, DispatchStatus, DispatchTargetSchema, GrantLevel as GrantLevelValue, SpaceLedgerEventSchema, TurnSchema, TurnStatus } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { RegenerateTurnRequestSchema, RegenerateTurnResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import { ParticipantKind, SpaceStatus, type Participant } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type { Request } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { METHODS, type RoutedRequest } from "./hrouter-misc.ts";
import type { hcxCtx } from "./hrouter-connx-group0.ts";
import { hcxAuthorize, hcxHasCapability } from "./hrouter-connx-group0.ts";
import { CORE_BUDGETS, CORE_BUDGETS_VERSION, PROFILE_USAGE, PROFILE_USAGE_VERSION } from "./hrouter-group1.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger.ts";
import { invalidPayload, lifecycleFailure, normalizedDispatchUsageCaps, notFound, protocolError, requireUid, routedError, routedPayload, timestamp, unpackRequest, validUid, validateDispatchUsageCaps } from "./host-router-support.ts";
import { dispatchModelOverrideError, dispatchModelAdmissionError } from "./dispatch-model-admission.ts";

export function hcxRegenerateTurn(ctx: hcxCtx, request: Request): RoutedRequest {
    const input = unpackRequest(request, RegenerateTurnRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (
      !validUid(input.replyToTurnUid, "trn") ||
      input.idempotencyKey.length === 0
    ) {
      return invalidPayload(
        request.requestUid,
        "reply_to_turn_uid and idempotency_key must be valid",
      );
    }
    if (
      input.targetParticipantUids.some((participantUid) =>
        !validUid(participantUid, "prt")
      ) ||
      new Set(input.targetParticipantUids).size !==
        input.targetParticipantUids.length
    ) {
      return invalidPayload(
        request.requestUid,
        "target_participant_uids must be valid and duplicate-free",
      );
    }
    const idempotency = {
      principalUid: ctx.session!.principal.principalUid,
      method: METHODS.regenerateTurn,
      key: input.idempotencyKey,
      requestBytes: toBinary(RegenerateTurnRequestSchema, input, {
        writeUnknownFields: false,
      }),
    };
    const stored = ctx.configuration.repository.storedRegenerateTurnResult(
      idempotency,
    );
    if (stored !== undefined) {
      if (
        stored.dispatch === undefined ||
        !validUid(stored.dispatch.spaceUid, "spc")
      ) {
        return routedError(
          request.requestUid,
          protocolError(ErrorCode.INTERNAL, "stored RegenerateTurn response is invalid"),
        );
      }
      const denied = hcxAuthorize(ctx, GrantLevelValue.WRITE, {
        spaceUid: stored.dispatch.spaceUid,
      });
      if (denied !== undefined) return routedError(request.requestUid, denied);
      const replay = ctx.configuration.repository.regenerateTurnIdempotencyResult(
        idempotency,
      )!;
      return routedPayload(
        request.requestUid,
        RegenerateTurnResponseSchema,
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
    const inputTurn = ctx.configuration.repository.findTurnView(
      input.replyToTurnUid,
    )?.turn;
    if (inputTurn === undefined) return notFound(request.requestUid, "input Turn");
    if (
      inputTurn.dispatchUid === undefined ||
      !validUid(inputTurn.dispatchUid, "dsp")
    ) {
      return invalidPayload(
        request.requestUid,
        "reply_to_turn_uid must name an input Turn",
      );
    }
    const creatingDispatch = ctx.configuration.repository.findDispatch(
      inputTurn.dispatchUid,
    );
    if (creatingDispatch === undefined) {
      return invalidPayload(
        request.requestUid,
        "reply_to_turn_uid has inconsistent retained Dispatch topology",
      );
    }
    if (
      creatingDispatch.inputTurnUid !== inputTurn.turnUid ||
      creatingDispatch.spaceUid !== inputTurn.spaceUid ||
      creatingDispatch.threadUid !== inputTurn.threadUid ||
      inputTurn.status !== TurnStatus.COMPLETED
    ) {
      return invalidPayload(
        request.requestUid,
        "reply_to_turn_uid must name a consistent retained input Turn",
      );
    }
    if (inputTurn.replyToTurnUid === undefined) {
      if (inputTurn.rootTurnUid !== inputTurn.turnUid) {
        return invalidPayload(
          request.requestUid,
          "input Turn has inconsistent retained root topology",
        );
      }
    } else {
      const reply = ctx.configuration.repository.findTurnView(
        inputTurn.replyToTurnUid,
      )?.turn;
      if (
        reply === undefined ||
        reply.spaceUid !== inputTurn.spaceUid ||
        reply.threadUid !== inputTurn.threadUid ||
        reply.rootTurnUid !== inputTurn.rootTurnUid
      ) {
        return invalidPayload(
          request.requestUid,
          "input Turn has inconsistent retained reply topology",
        );
      }
    }
    const space = ctx.configuration.repository.findSpace(inputTurn.spaceUid);
    if (space === undefined) return notFound(request.requestUid, "Space");
    const denied = hcxAuthorize(ctx, GrantLevelValue.WRITE, {
      spaceUid: space.spaceUid,
    });
    if (denied !== undefined) return routedError(request.requestUid, denied);
    if (space.status !== SpaceStatus.ACTIVE) {
      return routedError(
        request.requestUid,
        protocolError(ErrorCode.FAILED_PRECONDITION, "Space is not active"),
      );
    }
    if (
      ![
        DispatchStatus.COMPLETED,
        DispatchStatus.PARTIAL,
        DispatchStatus.FAILED,
      ].includes(creatingDispatch.status)
    ) {
      return routedError(
        request.requestUid,
        protocolError(
          ErrorCode.FAILED_PRECONDITION,
          "RegenerateTurn requires a terminal creating Dispatch",
        ),
      );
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
    const targetUids = input.targetParticipantUids.length === 0
      ? creatingDispatch.targets.map((target) => target.participantUid)
      : [...input.targetParticipantUids];
    const usageCapsError = validateDispatchUsageCaps(input.usageCaps, targetUids);
    if (usageCapsError !== undefined) {
      return routedError(request.requestUid, usageCapsError);
    }
    const targetParticipants: Participant[] = [];
    for (const participantUid of targetUids) {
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
            "every regeneration target must be an active admitted hosted-agent Participant",
          ),
        );
      }
      targetParticipants.push(participant);
    }
    const requestedModelRef = input.executionOverrides?.modelRef ?? creatingDispatch.requestedModelRef;
    const requestedReasoningEffortRef = input.executionOverrides?.reasoningEffortRef ?? creatingDispatch.requestedReasoningEffortRef;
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
        targetUids.includes(controller.participantUid)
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

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const dispatchUid = ctx.configuration.uid("dsp");
      const targetTurnUids = targetParticipants.map(() =>
        ctx.configuration.uid("trn")
      );
      requireUid(dispatchUid, "dsp");
      targetTurnUids.forEach((turnUid) => requireUid(turnUid, "trn"));
      const now = ctx.configuration.clock?.() ?? new Date();
      const createdAt = timestamp(now);
      const targetTurns = targetParticipants.map((participant, index) =>
        create(TurnSchema, {
          turnUid: targetTurnUids[index]!,
          spaceUid: inputTurn.spaceUid,
          threadUid: inputTurn.threadUid,
          participantUid: participant.participantUid,
          dispatchUid,
          rootTurnUid: inputTurn.rootTurnUid,
          replyToTurnUid: inputTurn.turnUid,
          status: TurnStatus.QUEUED,
          createdAt: clone(TimestampSchema, createdAt),
        })
      );
      const dispatch = create(DispatchSchema, {
        requestedModelRef,
        requestedReasoningEffortRef,
        dispatchUid,
        spaceUid: inputTurn.spaceUid,
        threadUid: inputTurn.threadUid,
        inputTurnUid: inputTurn.turnUid,
        status: targetTurns.length === 0
          ? DispatchStatus.COMPLETED
          : DispatchStatus.RUNNING,
        targets: targetTurns.map((turn) =>
          create(DispatchTargetSchema, {
            participantUid: turn.participantUid,
            turnUid: turn.turnUid,
            turnStatus: turn.status,
          })
        ),
        requestedUsageCaps: normalizedDispatchUsageCaps(
          input.usageCaps,
          targetUids,
        ),
        createdAt: clone(TimestampSchema, createdAt),
        completedAt: targetTurns.length === 0
          ? clone(TimestampSchema, createdAt)
          : undefined,
      });
      const response = create(RegenerateTurnResponseSchema, { dispatch });
      try {
        const append = {
          event: create(SpaceLedgerEventSchema, {
            event: {
              case: "dispatchCreated",
              value: create(DispatchCreatedSchema, {
                dispatch,
                inputTurn: clone(TurnSchema, inputTurn),
                targetTurns,
              }),
            },
          }),
          participantUid: ctx.session!.participant.participantUid,
          emittedAt: now,
        };
        const result = budgetAdmissionEnabled
          ? ctx.configuration.repository.regenerateBudgetAdmittedTurnIdempotent(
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
          ? ctx.configuration.repository.regenerateUsageAdmittedTurnIdempotent(
            space.spaceUid,
            append,
            response,
            idempotency,
          )
          : ctx.configuration.repository.regenerateTurnIdempotent(
            space.spaceUid,
            append,
            response,
            idempotency,
          );
        return routedPayload(
          request.requestUid,
          RegenerateTurnResponseSchema,
          result.response,
        );
      } catch (error) {
        if (
          error instanceof DurableLedgerInvariantError &&
          error.message.includes("UNIQUE constraint failed") && attempt < 3
        ) {
          continue;
        }
        return lifecycleFailure(request.requestUid, error);
      }
    }
    return routedError(
      request.requestUid,
      protocolError(ErrorCode.INTERNAL, "Host uid collision retry was exhausted"),
    );
  }
