import type { AgentSession, ExecutionLease } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { BudgetSchema, BudgetState, BudgetWindowKind } from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type { ExecutionLeaseBudgetAdmission } from "./durable-space-ledger-support.ts";
import { compareTimestamps, decodeStoredCanonical, requireMessage, timestampDate } from "./durable-space-ledger-support.ts";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  rolloverStaleBudgetReservationsForTurnInsideTransaction,
} from "./dlo-budget-rollover.ts";
import { lgcValidateExecutionLeaseBudgetAdmission } from "./dlctx-budget.ts";
import { lgcTrustedNow, type lgcCtx } from "./dlctx-misc.ts";
import { concreteHostBudgetWindow } from "./host-budget-policy.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";

export function lgcExecutionLeaseBudgetValidBefore(
  ctx: lgcCtx,
  turnUid: string,
  issuedAt: Date,
): Date | undefined {
  const budgetRows = ctx.database.query(
    `SELECT budget.message
     FROM budget_reservations AS reservation
     JOIN budgets AS budget ON budget.budget_uid = reservation.budget_uid
     WHERE reservation.turn_uid = ? AND reservation.released_at IS NULL`,
  ).all(turnUid) as Array<{ message: Uint8Array }>;
  const values = budgetRows.flatMap(({ message }) => {
    const budget = decodeStoredCanonical(BudgetSchema, message, "stored execution lease Budget is invalid");
    if (budget.state !== BudgetState.ACTIVE) return [];
    const window = concreteHostBudgetWindow(requireMessage(budget.window, "Budget.window"), issuedAt);
    return window?.kind === BudgetWindowKind.ROLLING || window?.endsAt === undefined
      ? []
      : [window.endsAt];
  });
  const plan = ctx.database.query(
    `SELECT valid_before FROM dispatch_target_admission_plans
     WHERE turn_uid = ? AND valid_before IS NOT NULL`,
  ).get(turnUid) as { valid_before: Uint8Array } | null;
  if (plan !== null) values.push(decodeStoredCanonical(
    TimestampSchema, plan.valid_before,
    "stored execution lease validity boundary is invalid"));
  values.sort(compareTimestamps);
  return values[0] === undefined
    ? undefined
    : timestampDate(values[0], "ExecutionLease valid_before");
}

export function lgcAdmitExecutionLeaseBudgetIssuance(
  ctx: lgcCtx,
  lease: ExecutionLease,
  session: AgentSession,
): ExecutionLeaseBudgetAdmission {
  rolloverStaleBudgetReservationsForTurnInsideTransaction(
    ctx.database,
    lease.turnUid!,
    lgcTrustedNow(ctx),
  );
  return lgcValidateExecutionLeaseBudgetAdmission(ctx, lease, session);
}

export function lgcValidateExecutionLeaseBudgetAdmissionForConsume(
  ctx: lgcCtx,
  lease: ExecutionLease,
  session: AgentSession,
): ExecutionLeaseBudgetAdmission {
  return lgcValidateExecutionLeaseBudgetAdmission(ctx, lease, session);
}

export function lgcResolveExecutionLeaseBudgetSuccessorAdmission(
  ctx: lgcCtx,
  lease: ExecutionLease,
  session: AgentSession,
  allowNarrowedUsageAuthority: boolean,
): ExecutionLeaseBudgetAdmission {
  const admission = allowNarrowedUsageAuthority
    ? lgcAdmitExecutionLeaseBudgetIssuance(ctx, lease, session)
    : lgcValidateExecutionLeaseBudgetAdmission(ctx, lease, session);
  if (
    allowNarrowedUsageAuthority &&
    admission.bindings.length === 0 &&
    admission.aggregateBindings.length === 0
  ) {
    throw new DurableLedgerInvariantError(
      "narrowed recovery successor requires a live usage binding",
    );
  }
  return admission;
}
