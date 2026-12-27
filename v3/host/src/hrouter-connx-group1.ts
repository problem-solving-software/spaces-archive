import { create } from "@bufbuild/protobuf";
import type { Error as ProtocolError } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { UpdateBudgetRequestSchema, UpdateBudgetResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import { budgetFailure, budgetGrantScope } from "./host-router-helpers-budget.ts";
import { invalidPayload, notFound, protocolError, routedError, routedPayload, unpackRequest } from "./hrh-misc-group1.ts";
import { CORE_BUDGETS } from "./hrouter-group1.ts";
import type { RoutedRequest } from "./hrouter-misc.ts";
import { validUid } from "./y-hrh-misc-group0-group0.ts";
import { GrantLevel as GrantLevelValue } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ArchiveBudgetRequestSchema, ArchiveBudgetResponseSchema, CreateBudgetRequestSchema, CreateBudgetResponseSchema, GetBudgetRequestSchema, GetBudgetResponseSchema, PreflightBudgetRequestSchema, PreflightBudgetResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import type { Request } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { hcxAuthorize, hcxCapabilityLimit, type hcxCtx } from "./hrouter-connx-group0.ts";

export { hcxAttentionEnvelope, hcxAttentionLimits } from "./host-attention-envelope.ts";

export function hcxGetBudget(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, GetBudgetRequestSchema);
    if (input instanceof Error) {
      return invalidPayload(request.requestUid, input.message);
    }
    if (!validUid(input.budgetUid, "bgt")) {
      return invalidPayload(request.requestUid, "budget_uid is invalid");
    }
    const record = ctx.configuration.repository.findBudgetAuthorizedView(
      input.budgetUid,
      ctx.configuration.clock?.() ?? new Date());
    if (record === undefined) return notFound(request.requestUid, "Budget");
    const scope = budgetGrantScope(record.scope);
    if (
      scope instanceof Error ||
      hcxAuthorize(ctx, GrantLevelValue.READ, scope, CORE_BUDGETS) !==
        undefined
    ) {
      return notFound(request.requestUid, "Budget");
    }
    return routedPayload(
      request.requestUid,
      GetBudgetResponseSchema,
      create(GetBudgetResponseSchema, { budget: record.view }));
  }

export function hcxCreateBudget(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, CreateBudgetRequestSchema);
    if (input instanceof Error) {
      return invalidPayload(request.requestUid, input.message);
    }
    if (input.budget === undefined || input.idempotencyKey.length === 0) {
      return invalidPayload(
        request.requestUid,
        "budget and idempotency_key are required");
    }
    const scope = budgetGrantScope(input.budget.scope);
    if (scope instanceof Error) {
      return invalidPayload(request.requestUid, scope.message);
    }
    const denied = hcxAuthorize(ctx, 
      GrantLevelValue.WRITE,
      scope,
      CORE_BUDGETS);
    if (denied !== undefined) return routedError(request.requestUid, denied);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const budgetUid = ctx.configuration.uid("bgt");
      if (!validUid(budgetUid, "bgt")) {
        return routedError(
          request.requestUid,
          protocolError(ErrorCode.INTERNAL, "Host Budget uid source is invalid"));
      }
      try {
        const response = ctx.configuration.repository.createBudget(
          budgetUid,
          input,
          ctx.session!.principal.principalUid);
        return routedPayload(
          request.requestUid,
          CreateBudgetResponseSchema,
          response);
      } catch (error) {
        if (
          error instanceof DurableLedgerInvariantError &&
          error.message.includes("Budget uid already exists") &&
          attempt < 3
        ) {
          continue;
        }
        return budgetFailure(request.requestUid, error);
      }
    }
    return routedError(
      request.requestUid,
      protocolError(ErrorCode.INTERNAL, "Host Budget uid collision retry was exhausted"));
  }

export function hcxUpdateBudget(ctx: hcxCtx, request: Request): RoutedRequest {
    const input = unpackRequest(request, UpdateBudgetRequestSchema);
    if (input instanceof Error) {
      return invalidPayload(request.requestUid, input.message);
    }
    if (
      !validUid(input.budgetUid, "bgt") ||
      input.budget === undefined ||
      input.expectedRevisionCount === 0 ||
      input.idempotencyKey.length === 0
    ) {
      return invalidPayload(
        request.requestUid,
        "Budget update identity, revision, draft, or idempotency key is invalid");
    }
    const sourceAuthorization =
      ctx.configuration.repository.findBudgetAuthorizationScopeAtRevision(
      input.budgetUid,
      input.expectedRevisionCount);
    if (sourceAuthorization === undefined) {
      return ctx.configuration.repository.findBudgetAuthorizationScope(
        input.budgetUid) === undefined
        ? notFound(request.requestUid, "Budget")
        : routedError(
          request.requestUid,
          protocolError(
            ErrorCode.FAILED_PRECONDITION,
            "Budget revision precondition failed"));
    }
    const sourceScope = budgetGrantScope(sourceAuthorization);
    const destinationScope = budgetGrantScope(input.budget.scope);
    if (sourceScope instanceof Error || destinationScope instanceof Error) {
      return invalidPayload(request.requestUid, "Budget scope is invalid");
    }
    const sourceDenied = hcxAuthorize(ctx, 
      GrantLevelValue.WRITE,
      sourceScope,
      CORE_BUDGETS);
    if (sourceDenied !== undefined) {
      return routedError(request.requestUid, sourceDenied);
    }
    const destinationDenied = hcxAuthorize(ctx, 
      GrantLevelValue.WRITE,
      destinationScope,
      CORE_BUDGETS);
    if (destinationDenied !== undefined) {
      return routedError(request.requestUid, destinationDenied);
    }
    try {
      const consumedLeaseUids: string[] = [];
      const response = ctx.configuration.repository.updateBudget(
        input,
        ctx.session!.principal.principalUid,
        {
          resolveConsumedLeaseSupersession: (executionLeaseUid) => {
            const control = ctx.configuration.budgetUpdateController
              ?.budgetConsumedLeaseSupersessionControl(executionLeaseUid);
            if (control !== undefined) consumedLeaseUids.push(executionLeaseUid);
            return control;
          },
        });
      for (const executionLeaseUid of consumedLeaseUids) {
        ctx.configuration.budgetUpdateController!
          .adoptBudgetConsumedLeaseSupersession(executionLeaseUid);
      }
      const routed = routedPayload(
        request.requestUid,
        UpdateBudgetResponseSchema,
        response);
      const revisionCount = response.budget?.budget?.revisionCount;
      const pendingLeaseUids = ctx.configuration.repository
        .listPendingBudgetConsumedLeaseSupersessions()
        .filter((supersession) =>
          supersession.budgetUid === input.budgetUid &&
          supersession.revisionCount === revisionCount
        )
        .map(({ executionLeaseUid }) => executionLeaseUid);
      const pendingIntelligence = revisionCount !== undefined && ctx.configuration.repository
        .listPendingIntelligenceBudgetReplanCancellations(input.budgetUid, revisionCount).length > 0;
      if (pendingLeaseUids.length === 0 && !pendingIntelligence) return routed;
      return {
        ...routed,
        afterResponse: () => {
          for (const executionLeaseUid of pendingLeaseUids) {
            void ctx.configuration.budgetUpdateController!
              .interruptBudgetConsumedLeaseSupersession(executionLeaseUid)
              .catch(() => {
                // The durable supersession and force deadline own retry/recovery.
              });
          }
          if (pendingIntelligence) ctx.configuration.repository.deliverIntelligenceBudgetReplanCancellations(input.budgetUid, revisionCount!);
        },
      };
    } catch (error) {
      return budgetFailure(request.requestUid, error);
    }
  }

export function hcxArchiveBudget(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, ArchiveBudgetRequestSchema);
    if (input instanceof Error) {
      return invalidPayload(request.requestUid, input.message);
    }
    if (
      !validUid(input.budgetUid, "bgt") ||
      input.expectedRevisionCount === 0 ||
      input.idempotencyKey.length === 0
    ) {
      return invalidPayload(
        request.requestUid,
        "Budget archive identity, revision, or idempotency key is invalid");
    }
    const sourceAuthorization =
      ctx.configuration.repository.findBudgetAuthorizationScopeAtRevision(
      input.budgetUid,
      input.expectedRevisionCount);
    if (sourceAuthorization === undefined) {
      return ctx.configuration.repository.findBudgetAuthorizationScope(
        input.budgetUid) === undefined
        ? notFound(request.requestUid, "Budget")
        : routedError(
          request.requestUid,
          protocolError(
            ErrorCode.FAILED_PRECONDITION,
            "Budget revision precondition failed"));
    }
    const scope = budgetGrantScope(sourceAuthorization);
    if (scope instanceof Error) {
      return routedError(
        request.requestUid,
        protocolError(ErrorCode.INTERNAL, "stored Budget scope is invalid"));
    }
    const denied = hcxAuthorize(ctx, 
      GrantLevelValue.WRITE,
      scope,
      CORE_BUDGETS);
    if (denied !== undefined) return routedError(request.requestUid, denied);
    try {
      const response = ctx.configuration.repository.archiveBudget(
        input,
        ctx.session!.principal.principalUid);
      return routedPayload(
        request.requestUid,
        ArchiveBudgetResponseSchema,
        response);
    } catch (error) {
      return budgetFailure(request.requestUid, error);
    }
  }

export function hcxPreflightBudget(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, PreflightBudgetRequestSchema);
    if (input instanceof Error) {
      return invalidPayload(request.requestUid, input.message);
    }
    if (
      !validUid(input.spaceUid, "spc") ||
      !validUid(input.participantUid, "prt")
    ) {
      return invalidPayload(
        request.requestUid,
        "space_uid or participant_uid is invalid");
    }
    const denied = hcxAuthorize(ctx, 
      GrantLevelValue.READ,
      { spaceUid: input.spaceUid },
      CORE_BUDGETS);
    if (denied !== undefined) return routedError(request.requestUid, denied);
    if (ctx.configuration.repository.findSpace(input.spaceUid) === undefined) {
      return notFound(request.requestUid, "Space");
    }
    try {
      const response = ctx.configuration.repository.preflightBudget(input);
      return routedPayload(
        request.requestUid,
        PreflightBudgetResponseSchema,
        response);
    } catch (error) {
      return budgetFailure(request.requestUid, error);
    }
  }

export function hcxBudgetPageSize(
  ctx: hcxCtx,
  limit: number | undefined,
): number | ProtocolError {
    const maximum = hcxCapabilityLimit(ctx, 
      CORE_BUDGETS,
      "max_budget_page_size");
    if (maximum instanceof Error) {
      return protocolError(ErrorCode.INTERNAL, maximum.message);
    }
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) {
      return protocolError(
        ErrorCode.INVALID_ARGUMENT,
        "limit must be a positive uint32 value");
    }
    if (limit !== undefined && BigInt(limit) > maximum) {
      return protocolError(
        ErrorCode.INVALID_ARGUMENT,
        "limit exceeds max_budget_page_size");
    }
    return limit ?? Number(maximum < 50n ? maximum : 50n);
  }
