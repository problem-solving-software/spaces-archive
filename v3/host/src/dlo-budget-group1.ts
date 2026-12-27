/**
 * Ledger operations extracted from DurableSpaceLedgerRepository. Readonly
 * constructor fields are threaded as explicit parameters. Behaviour unchanged.
 */

import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  createHash,
} from "node:crypto";
import type {
  Ask,
  UsageCaps,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerCommitMode,
  AskAnswerSchema,
  AskResolutionSchema,
  AskResolvedEventSchema,
  AskState,
  BudgetExceededSchema,
  BudgetOverrideAllowanceSchema,
  BudgetResolutionDetailSchema,
  DispatchStatus,
  DispatchStatusChangedSchema,
  DispatchTargetSchema,
  DispatchSchema,
  SpaceLedgerEventSchema,
  TurnSchema,
  TurnStatus,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  intersectHostUsageCaps,
} from "./host-budget-policy.ts";
import {
  BudgetAdmissionUsage,
  budgetDispatchOverrideDigest,
  budgetOverrideAllowanceSetDigest,
  budgetOverrideComponentDigest,
  budgetReservationDigest,
  compareBudgetViolations,
  encodeSequence,
  errorMessage,
  requireMessage,
  requireNoWiderUsageCaps,
  timestamp,
  validateBudgetReservationCaps,
  validateBudgetRuntimePlan,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
  DurableBudgetAskExceededError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
  requireParticipant,
} from "./durable-space-ledger-kernel.ts";
import {
  budgetUsageForAdmission,
  nextBudgetChangeSequenceInsideTransaction,
} from "./durable-space-ledger-validators.ts";
import type {
  AskStorageLimits,
  BudgetAdmissionRuntimePlan,
} from "./durable-space-ledger.ts";
import {
  BudgetAdmissionRuntimePolicy,
} from "./durable-space-ledger.ts";

import {
  allocateDispatchAggregateCaps,
  insertDispatchAggregateReservationInsideTransaction,
  insertDispatchTargetAdmissionPlanInsideTransaction,
  validateDispatchAggregates,
} from "./dlo-dispatch.ts";
import {
  appendInsideTransaction,
} from "./dlo-misc.ts";
import {
  evaluateBudgetTargetAdmission,
} from "./dlo-budget-group3.ts";
import {
  insertBudgetReservationInsideTransaction,
  matchingBudgetsForAdmission,
  sweepBudgetReservationsInsideTransaction,
} from "./dlo-budget-group4.ts";

export function approveBlockedBudgetAskInsideTransaction(
  database: Database,
  askStorageLimits: AskStorageLimits,
  boardEventMaxFrameBytes: number | undefined,
  budgetAdmissionRuntimePolicy: BudgetAdmissionRuntimePolicy | undefined,
  clock: () => Date,
  ask: Ask,
  selectedOptionKey: string,
  answeringParticipantUid: string,
  answeringClientUid: string | undefined,
  at: Date): EventEnvelope[] {
  if (
    budgetAdmissionRuntimePolicy === undefined ||
    ask.detail.case !== "budget" ||
    ask.dispatchUid === undefined
  ) {
    throw new DurableLedgerInvariantError(
      "Budget approval runtime or binding is unavailable");
  }
  const variant = ask.detail.value.variants.find((candidate) =>
    candidate.optionKey === selectedOptionKey
  );
  if (
    variant === undefined ||
    variant.allowances.length === 0 ||
    variant.allowances.some((allowance) =>
      allowance.additionalCaps === undefined
    )
  ) {
    throw new DurableLedgerInvariantError(
      "Budget approval option has no exact persisted variant");
  }
  const allowanceMap = new Map<string, UsageCaps>();
  for (const allowance of variant.allowances) {
    if (allowanceMap.has(allowance.budgetUid)) {
      throw new DurableLedgerInvariantError(
        "Budget approval variant repeats a Budget");
    }
    validateBudgetReservationCaps(allowance.additionalCaps!);
    allowanceMap.set(
      allowance.budgetUid,
      clone(UsageCapsSchema, allowance.additionalCaps!));
  }
  const dispatch = readRequired(database, 
    "dispatches",
    "dispatch_uid",
    ask.dispatchUid,
    DispatchSchema);
  if (
    dispatch.status !== DispatchStatus.BLOCKED ||
    dispatch.askUid !== ask.askUid ||
    dispatch.completedAt !== undefined ||
    dispatch.targets.length === 0
  ) {
    throw new DurableLedgerInvariantError(
      "Budget approval lost its blocked Dispatch");
  }
  const admittedAtDate = new Date(at.getTime());
  const admittedAt = timestamp(admittedAtDate);
  sweepBudgetReservationsInsideTransaction(database, admittedAt);
  const resolvedTargets = dispatch.targets.map((target) => {
    const turn = readRequired(database, 
      "turns",
      "turn_uid",
      target.turnUid,
      TurnSchema);
    const execution = database.query(
      "SELECT 1 FROM agent_turn_executions WHERE turn_uid = ?").get(target.turnUid);
    if (
      turn.spaceUid !== dispatch.spaceUid ||
      turn.threadUid !== dispatch.threadUid ||
      turn.dispatchUid !== dispatch.dispatchUid ||
      turn.participantUid !== target.participantUid ||
      turn.status !== TurnStatus.QUEUED ||
      target.turnStatus !== TurnStatus.QUEUED ||
      turn.parts.length !== 0 ||
      turn.providerRef !== undefined ||
      turn.modelRef !== undefined ||
      turn.usage !== undefined ||
      turn.error !== undefined ||
      turn.guardrail !== undefined ||
      turn.startedAt !== undefined ||
      turn.completedAt !== undefined ||
      turn.durationMs !== undefined ||
      execution !== null
    ) {
      throw new DurableLedgerInvariantError(
        "Budget approval requires pristine unleased targets");
    }
    const participant = requireParticipant(database, 
      dispatch.spaceUid,
      target.participantUid);
    const requestedTargetCaps = dispatch.requestedUsageCaps?.targetCaps
      .find((candidate) =>
        candidate.participantUid === target.participantUid
      )?.caps;
    let runtime: BudgetAdmissionRuntimePlan;
    try {
      runtime = budgetAdmissionRuntimePolicy!.resolveTarget({
        participant,
        spaceUid: dispatch.spaceUid,
        ...(dispatch.autonomySessionUid === undefined
          ? {}
          : { autonomySessionUid: dispatch.autonomySessionUid }),
        ...(requestedTargetCaps === undefined
          ? {}
          : { requestedTargetCaps: clone(UsageCapsSchema, requestedTargetCaps) }),
        ...(dispatch.requestedUsageCaps?.aggregateCaps === undefined
          ? {}
          : {
            requestedAggregateCaps: clone(
              UsageCapsSchema,
              dispatch.requestedUsageCaps.aggregateCaps),
          }),
        admittedAt: clone(TimestampSchema, admittedAt),
      });
    } catch (error) {
      throw new DurableLedgerInvariantError(
        `Budget runtime selection failed: ${errorMessage(error)}`);
    }
    validateBudgetRuntimePlan(
      runtime,
      budgetAdmissionRuntimePolicy!.revisionSha256,
      admittedAt);
    if (requestedTargetCaps !== undefined) {
      runtime = {
        ...runtime,
        finiteReservationCaps: intersectHostUsageCaps([
          runtime.finiteReservationCaps,
          requestedTargetCaps,
        ]),
      };
    }
    return {
      turnUid: target.turnUid,
      participant,
      runtime,
    };
  });
  const aggregateReservation =
    dispatch.requestedUsageCaps?.aggregateCaps === undefined
      ? undefined
      : allocateDispatchAggregateCaps(budgetAdmissionRuntimePolicy, 
        dispatch.dispatchUid,
        dispatch.requestedUsageCaps.aggregateCaps,
        resolvedTargets,
        admittedAt);
  if (aggregateReservation !== undefined) {
    for (const target of resolvedTargets) {
      const allocation = aggregateReservation.allocations.find(
        (candidate) => candidate.turnUid === target.turnUid);
      if (allocation === undefined) {
        throw new DurableLedgerInvariantError(
          "Budget approval aggregate allocator omitted a target");
      }
      target.runtime = {
        ...target.runtime,
        finiteReservationCaps: clone(UsageCapsSchema, allocation.caps),
      };
    }
  }
  const provisionalUsage = new Map<string, BudgetAdmissionUsage>();
  const targets = resolvedTargets.map((target) => {
    const matching = matchingBudgetsForAdmission(database, 
      {
        spaceUid: dispatch.spaceUid,
        participantUid: target.participant.participantUid,
        ...(dispatch.autonomySessionUid === undefined
          ? {}
          : { autonomySessionUid: dispatch.autonomySessionUid }),
        providerRef: target.runtime.providerRef,
        modelRef: target.runtime.modelRef,
      },
      admittedAtDate);
    return evaluateBudgetTargetAdmission(database, 
      dispatch.dispatchUid,
      target.turnUid,
      target.participant,
      target.runtime,
      matching,
      admittedAt,
      admittedAtDate,
      provisionalUsage,
      allowanceMap);
  });
  const violations = targets.flatMap((target) => target.violations)
    .sort(compareBudgetViolations);
  const reservationBudgetUids = new Set(
    targets.flatMap((target) =>
      target.reservations.map((reservation) =>
        reservation.budget.budgetUid
      )
    ));
  if (
    violations.length > 0 ||
    [...allowanceMap.keys()].some((budgetUid) =>
      !reservationBudgetUids.has(budgetUid)
    )
  ) {
    const exceeded = create(BudgetExceededSchema, {
      askUid: ask.askUid,
      dispatchUid: dispatch.dispatchUid,
      violations: violations.length > 0
        ? violations
        : clone(
          BudgetExceededSchema,
          requireMessage(
            ask.detail.value.exceeded,
            "Budget Ask exceeded detail")).violations,
    });
    throw new DurableBudgetAskExceededError(exceeded);
  }
  for (const target of targets) {
    const persisted = dispatch.effectiveUsageCaps?.targetCaps.find(
      (candidate) =>
        candidate.participantUid === target.participant.participantUid
    )?.caps;
    if (persisted === undefined) {
      throw new DurableLedgerInvariantError(
        "blocked Dispatch lost its effective target caps");
    }
    requireNoWiderUsageCaps(
      target.effectiveCaps,
      persisted,
      "blocked Dispatch approval");
  }
  const appliedAllowances = variant.allowances.map((allowance) =>
    clone(BudgetOverrideAllowanceSchema, allowance)
  );
  const resolution = create(AskResolutionSchema, {
    outcome: {
      case: "answer",
      value: create(AskAnswerSchema, {
        selectedOptionKey,
        answeringParticipantUid,
        ...(answeringClientUid === undefined
          ? {}
          : { answeringClientUid }),
        committedMode: AnswerCommitMode.FORK_RESUME,
        detail: {
          case: "budget",
          value: create(BudgetResolutionDetailSchema, {
            dispatchUid: dispatch.dispatchUid,
            appliedAllowances,
          }),
        },
      }),
    },
    resolvedAt: admittedAt,
  });
  const askEnvelope = appendInsideTransaction(database, askStorageLimits, boardEventMaxFrameBytes, clock, dispatch.spaceUid, {
    participantUid: answeringParticipantUid,
    emittedAt: admittedAtDate,
    event: create(SpaceLedgerEventSchema, {
      event: {
        case: "askResolved",
        value: create(AskResolvedEventSchema, {
          askUid: ask.askUid,
          state: AskState.ANSWERED,
          resolution,
        }),
      },
    }),
  });
  const decisionChangeSeq =
    nextBudgetChangeSequenceInsideTransaction(database);
  const resolutionSha256 = createHash("sha256")
    .update(canonicalProtoBytes(AskResolutionSchema, resolution))
    .digest();
  const allowanceSetSha256 = budgetOverrideAllowanceSetDigest(
    ask.askUid,
    dispatch.dispatchUid,
    selectedOptionKey,
    resolutionSha256,
    appliedAllowances);
  const overrideShaByBudget = new Map<string, Uint8Array>();
  for (const allowance of appliedAllowances) {
    const reservation = targets.flatMap((target) => target.reservations)
      .find((candidate) =>
        candidate.budget.budgetUid === allowance.budgetUid
      )!;
    const allowanceBytes = canonicalProtoBytes(
      BudgetOverrideAllowanceSchema,
      allowance);
    const overrideSha256 = budgetDispatchOverrideDigest({
      askUid: ask.askUid,
      budgetUid: allowance.budgetUid,
      dispatchUid: dispatch.dispatchUid,
      spaceUid: dispatch.spaceUid,
      selectedOptionKey,
      budgetRevisionCount: reservation.budget.revisionCount,
      windowKey: reservation.windowKey,
      allowanceBytes,
      resolvedSeq: askEnvelope.seq,
      decisionChangeSeq,
      resolutionSha256,
      allowanceSetSha256,
    });
    database.query(
      `INSERT INTO budget_dispatch_overrides(
         ask_uid, budget_uid, dispatch_uid, space_uid,
         selected_option_key, budget_revision_count, window_key,
         allowance_message, resolved_seq, decision_change_seq,
         resolution_sha256, allowance_set_sha256, override_sha256
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      ask.askUid,
      allowance.budgetUid,
      dispatch.dispatchUid,
      dispatch.spaceUid,
      selectedOptionKey,
      reservation.budget.revisionCount,
      reservation.windowKey,
      allowanceBytes,
      encodeSequence(askEnvelope.seq),
      decisionChangeSeq,
      resolutionSha256,
      allowanceSetSha256,
      overrideSha256);
    overrideShaByBudget.set(allowance.budgetUid, overrideSha256);
  }
  if (aggregateReservation !== undefined) {
    insertDispatchAggregateReservationInsideTransaction(database, budgetAdmissionRuntimePolicy, 
      aggregateReservation,
      targets,
      admittedAt);
  }
  database.query(
    "DELETE FROM dispatch_target_admission_plans WHERE dispatch_uid = ?").run(dispatch.dispatchUid);
  const baseRemaining = new Map<string, {
    tokens?: bigint;
    costMicros?: bigint;
  }>();
  for (const target of targets) {
    insertDispatchTargetAdmissionPlanInsideTransaction(database, budgetAdmissionRuntimePolicy, 
      dispatch.dispatchUid,
      target.turnUid,
      target.participant,
      target.runtime,
      target.reservations,
      admittedAt);
    for (const reservation of target.reservations) {
      const key = `${reservation.budget.budgetUid}:${
        Buffer.from(reservation.windowKey).toString("hex")
      }`;
      let available = baseRemaining.get(key);
      if (available === undefined) {
        const usage = budgetUsageForAdmission(database, 
          reservation.budget,
          reservation.windowKey,
          reservation.window);
        const caps = requireMessage(
          reservation.budget.caps,
          "Budget.caps");
        available = {
          ...(caps.maximumTokenCount === undefined
            ? {}
            : {
              tokens: caps.maximumTokenCount >
                  usage.spentTokens + usage.reservedTokens
                ? caps.maximumTokenCount -
                  usage.spentTokens - usage.reservedTokens
                : 0n,
            }),
          ...(caps.maximumCost === undefined
            ? {}
            : {
              costMicros: caps.maximumCost.amountMicros >
                  usage.spentCostMicros + usage.reservedCostMicros
                ? caps.maximumCost.amountMicros -
                  usage.spentCostMicros - usage.reservedCostMicros
                : 0n,
            }),
        };
        baseRemaining.set(key, available);
      }
      const requestedTokens = reservation.caps.maximumTokenCount;
      const baseTokens = requestedTokens === undefined
        ? undefined
        : requestedTokens < (available.tokens ?? 0n)
        ? requestedTokens
        : (available.tokens ?? 0n);
      const allowanceTokens = requestedTokens === undefined
        ? undefined
        : requestedTokens - baseTokens!;
      if (baseTokens !== undefined) {
        available.tokens = (available.tokens ?? 0n) - baseTokens;
      }
      const requestedCost = reservation.caps.maximumCost?.amountMicros;
      const baseCost = requestedCost === undefined
        ? undefined
        : requestedCost < (available.costMicros ?? 0n)
        ? requestedCost
        : (available.costMicros ?? 0n);
      const allowanceCost = requestedCost === undefined
        ? undefined
        : requestedCost - baseCost!;
      if (baseCost !== undefined) {
        available.costMicros = (available.costMicros ?? 0n) - baseCost;
      }
      insertBudgetReservationInsideTransaction(database, 
        reservation,
        admittedAt);
      if (
        (allowanceTokens ?? 0n) > 0n ||
        (allowanceCost ?? 0n) > 0n
      ) {
        const overrideSha256 = overrideShaByBudget.get(
          reservation.budget.budgetUid);
        if (overrideSha256 === undefined) {
          throw new DurableLedgerInvariantError(
            "Budget allowance reservation lost its override");
        }
        const reservationSha256 = budgetReservationDigest(
          reservation,
          admittedAt);
        const componentSha256 = budgetOverrideComponentDigest({
          askUid: ask.askUid,
          budgetUid: reservation.budget.budgetUid,
          dispatchUid: dispatch.dispatchUid,
          turnUid: reservation.turnUid,
          budgetRevisionCount: reservation.budget.revisionCount,
          windowKey: reservation.windowKey,
          reservationSha256,
          overrideSha256,
          ...(baseTokens === undefined
            ? {}
            : { baseTokenCount: baseTokens }),
          ...(allowanceTokens === undefined
            ? {}
            : { allowanceTokenCount: allowanceTokens }),
          ...(reservation.caps.maximumCost === undefined
            ? {}
            : { currencyRef: reservation.caps.maximumCost.currencyRef }),
          ...(baseCost === undefined ? {} : { baseCostMicros: baseCost }),
          ...(allowanceCost === undefined
            ? {}
            : { allowanceCostMicros: allowanceCost }),
        });
        database.query(
          `INSERT INTO budget_override_reservation_components(
             budget_uid, turn_uid, ask_uid, dispatch_uid,
             budget_revision_count, window_key, reservation_sha256,
             override_sha256, base_token_count, allowance_token_count,
             cost_currency_ref, base_cost_micros, allowance_cost_micros,
             component_sha256
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          reservation.budget.budgetUid,
          reservation.turnUid,
          ask.askUid,
          dispatch.dispatchUid,
          reservation.budget.revisionCount,
          reservation.windowKey,
          reservationSha256,
          overrideSha256,
          baseTokens === undefined ? null : encodeSequence(baseTokens),
          allowanceTokens === undefined
            ? null
            : encodeSequence(allowanceTokens),
          reservation.caps.maximumCost?.currencyRef ?? null,
          baseCost === undefined ? null : encodeSequence(baseCost),
          allowanceCost === undefined
            ? null
            : encodeSequence(allowanceCost),
          componentSha256);
      }
    }
  }
  const runningEnvelope = appendInsideTransaction(database, askStorageLimits, boardEventMaxFrameBytes, clock, 
    dispatch.spaceUid,
    {
      participantUid: answeringParticipantUid,
      emittedAt: admittedAtDate,
      event: create(SpaceLedgerEventSchema, {
        event: {
          case: "dispatchStatusChanged",
          value: create(DispatchStatusChangedSchema, {
            dispatchUid: dispatch.dispatchUid,
            status: DispatchStatus.RUNNING,
            targets: dispatch.targets.map((target) =>
              clone(DispatchTargetSchema, target)
            ),
          }),
        },
      }),
    });
  validateDispatchAggregates(database, dispatch.spaceUid);
  return [askEnvelope, runningEnvelope];
}
