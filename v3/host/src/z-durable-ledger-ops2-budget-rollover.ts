import type { AgentSession, ExecutionLease } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type { ExecutionLeaseBudgetAdmission } from "./durable-space-ledger-support.ts";
import {
  lgcAdmitExecutionLeaseBudgetIssuance,
  lgcExecutionLeaseBudgetValidBefore,
  lgcValidateExecutionLeaseBudgetAdmissionForConsume,
} from "./dlctx-budget-rollover.ts";
import { lg3CtxValue, type lg3Ctx } from "./z-durable-ledger-ops2-group0.ts";

export function lg3AdmitExecutionLeaseBudgetIssuance(
  ctx: lg3Ctx,
  lease: ExecutionLease,
  session: AgentSession,
): ExecutionLeaseBudgetAdmission {
  return lgcAdmitExecutionLeaseBudgetIssuance(lg3CtxValue(ctx), lease, session);
}

export function lg3ExecutionLeaseBudgetValidBefore(
  ctx: lg3Ctx,
  turnUid: string,
  issuedAt: Date,
): Date | undefined {
  return lgcExecutionLeaseBudgetValidBefore(lg3CtxValue(ctx), turnUid, issuedAt);
}

export function lg3ValidateExecutionLeaseBudgetAdmissionForConsume(
  ctx: lg3Ctx,
  lease: ExecutionLease,
  session: AgentSession,
): ExecutionLeaseBudgetAdmission {
  return lgcValidateExecutionLeaseBudgetAdmissionForConsume(
    lg3CtxValue(ctx),
    lease,
    session,
  );
}
