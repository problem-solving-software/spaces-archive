import { clone, create } from "@bufbuild/protobuf";
import {
  BudgetExceededSchema,
  BudgetViolationSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateBudgetRequestSchema,
  CreateBudgetResponseSchema,
  ListBudgetsRequestSchema,
  ListBudgetsResponseSchema,
  PreflightBudgetRequestSchema,
  PreflightBudgetResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  BudgetState,
  BudgetSchema,
  BudgetViewSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { FakeHostAsks } from "./fake-host-asks.ts";
import {
  deterministicTimestamp,
  protocolError,
} from "./fake-host-session.ts";

export class FakeHostBudgets extends FakeHostAsks {
  protected createBudget(input: ReturnType<typeof create<typeof CreateBudgetRequestSchema>>) {
    if (input.budget === undefined || input.idempotencyKey === "" ||
      input.budget.displayName === "" || input.budget.caps?.maximumTokenCount === undefined ||
      input.budget.caps.maximumTokenCount === 0n ||
      input.budget.scope?.container.case !== "spaceUid" ||
      !this.spaces.has(input.budget.scope.container.value)) {
      return protocolError(ErrorCode.INVALID_ARGUMENT, "invalid Budget draft");
    }
    const requestBytes = canonicalProtoBytes(CreateBudgetRequestSchema, input);
    const replay = this.budgetCreateRequests.get(input.idempotencyKey);
    if (replay !== undefined) {
      if (!Buffer.from(replay[0]).equals(Buffer.from(requestBytes))) {
        return protocolError(ErrorCode.INVALID_ARGUMENT,
          "idempotency_key was already used with a different request");
      }
      return create(CreateBudgetResponseSchema, {
        budget: create(BudgetViewSchema, { budget: clone(BudgetSchema, replay[1]) }),
      });
    }
    const at = deterministicTimestamp(this.uidCounter + 1n);
    const budget = create(BudgetSchema, {
      budgetUid: this.nextUid("bgt"),
      displayName: input.budget.displayName,
      scope: input.budget.scope,
      window: input.budget.window,
      caps: input.budget.caps,
      warningThresholdPercents: input.budget.warningThresholdPercents,
      state: BudgetState.ACTIVE,
      revisionCount: 1,
      createdAt: at,
      updatedAt: at,
      createdByPrincipalUid: this.principal.principalUid,
      updatedByPrincipalUid: this.principal.principalUid,
    });
    this.budgets.set(budget.budgetUid, budget);
    this.budgetCreateRequests.set(input.idempotencyKey,
      [requestBytes, clone(BudgetSchema, budget)]);
    return create(CreateBudgetResponseSchema, {
      budget: create(BudgetViewSchema, { budget: clone(BudgetSchema, budget) }),
    });
  }

  protected listBudgets(input: ReturnType<typeof create<typeof ListBudgetsRequestSchema>>) {
    const limit = input.limit ?? 100;
    if (limit === 0 || limit > 100) {
      return protocolError(ErrorCode.INVALID_ARGUMENT, "Budget limit exceeds maximum");
    }
    let snapshot: readonly string[];
    let offset = 0;
    if (input.cursor !== undefined) {
      const [token, encodedOffset] = input.cursor.split(":");
      snapshot = this.budgetSnapshots.get(token ?? "") ?? [];
      offset = Number(encodedOffset);
      if (snapshot.length === 0 || !Number.isSafeInteger(offset)) {
        return protocolError(ErrorCode.INVALID_ARGUMENT, "Budget cursor is invalid");
      }
    } else {
      snapshot = [...this.budgets.values()]
        .filter((budget) => input.spaceUid === undefined ||
          budget.scope?.container.case === "spaceUid" &&
          budget.scope.container.value === input.spaceUid)
        .map((budget) => budget.budgetUid);
    }
    const page = snapshot.slice(offset, offset + limit);
    let nextCursor: string | undefined;
    if (offset + page.length < snapshot.length) {
      let token: string;
      if (input.cursor === undefined) {
        token = this.nextUid("cur");
        this.budgetSnapshots.set(token, snapshot);
      } else {
        token = input.cursor.split(":")[0]!;
      }
      nextCursor = `${token}:${offset + page.length}`;
    }
    return create(ListBudgetsResponseSchema, {
      budgets: page.map((uid) => create(BudgetViewSchema, {
        budget: clone(BudgetSchema, this.budgets.get(uid)!),
      })),
      nextCursor,
    });
  }

  protected preflightBudget(input: ReturnType<typeof create<typeof PreflightBudgetRequestSchema>>) {
    if (input.requestedCaps?.maximumTokenCount === undefined) {
      return protocolError(ErrorCode.INVALID_ARGUMENT, "requested caps are required");
    }
    const applicable = [...this.budgets.values()].filter((budget) =>
      budget.state === BudgetState.ACTIVE &&
      budget.scope?.container.case === "spaceUid" &&
      budget.scope.container.value === input.spaceUid);
    const violations = applicable.filter((budget) =>
      (budget.caps?.maximumTokenCount ?? 0n) < input.requestedCaps!.maximumTokenCount!)
      .map((budget) => create(BudgetViolationSchema, { budgetUid: budget.budgetUid }));
    return create(PreflightBudgetResponseSchema, {
      allowed: violations.length === 0,
      applicableBudgetUids: applicable.map((budget) => budget.budgetUid),
      exceeded: violations.length === 0
        ? undefined
        : create(BudgetExceededSchema, { violations }),
    });
  }

}
