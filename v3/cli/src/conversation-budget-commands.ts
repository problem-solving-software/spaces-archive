import { create, type Message } from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import {
  BudgetDraftSchema,
  BudgetScopeSchema,
  BudgetState,
  BudgetWindowKind,
  BudgetWindowSchema,
  CreateBudgetRequestSchema,
  CreateBudgetResponseSchema,
  ListBudgetsRequestSchema,
  ListBudgetsResponseSchema,
  MonetaryAmountSchema,
  UpdateBudgetRequestSchema,
  UpdateBudgetResponseSchema,
  UsageCapsSchema,
  type BudgetView,
} from "@spaceskit/protocol";

import { ConversationConnection } from "./conversation-client.ts";
import type {
  BudgetWindowOption,
  ConversationCommand,
} from "./conversation-command-types.ts";
import { idempotencyKey, protoJson } from "./conversation-command-helpers.ts";

export async function setBudget(
  connection: ConversationConnection,
  command: Extract<ConversationCommand, { case: "budgetsSet" }>,
  output: (line: string) => void,
): Promise<void> {
  const draft = create(BudgetDraftSchema, {
    displayName: command.name,
    scope: create(BudgetScopeSchema, { container: { case: "spaceUid", value: command.spaceUid } }),
    window: create(BudgetWindowSchema, { kind: budgetWindowKind(command.window) }),
    caps: create(UsageCapsSchema, {
      ...(command.tokenCount === undefined ? {} : { maximumTokenCount: command.tokenCount }),
      ...(command.costMicros === undefined ? {} : {
        maximumCost: create(MonetaryAmountSchema, {
          currencyRef: command.currencyRef!,
          amountMicros: command.costMicros,
        }),
      }),
    }),
    warningThresholdPercents: [...command.warningThresholdPercents],
  });
  if (command.budgetUid === undefined) {
    const response = await connection.request(
      "spaces.v1.BudgetService.CreateBudget",
      CreateBudgetRequestSchema,
      create(CreateBudgetRequestSchema, { budget: draft, idempotencyKey: idempotencyKey("budget") }),
      CreateBudgetResponseSchema,
    );
    printBudgetMutation(CreateBudgetResponseSchema, response, command.json, output);
    return;
  }
  const response = await connection.request(
    "spaces.v1.BudgetService.UpdateBudget",
    UpdateBudgetRequestSchema,
    create(UpdateBudgetRequestSchema, {
      budgetUid: command.budgetUid,
      budget: draft,
      expectedRevisionCount: command.expectedRevisionCount!,
      idempotencyKey: idempotencyKey("budget-update"),
    }),
    UpdateBudgetResponseSchema,
  );
  printBudgetMutation(UpdateBudgetResponseSchema, response, command.json, output);
}

function printBudgetMutation<T extends Message & { budget?: BudgetView | undefined }>(
  schema: GenMessage<T>,
  response: T,
  json: boolean,
  output: (line: string) => void,
): void {
  if (json) output(protoJson(schema, response));
  else if (response.budget !== undefined) printBudget(response.budget, output);
}

export async function budgetStatus(
  connection: ConversationConnection,
  command: Extract<ConversationCommand, { case: "budgetsStatus" }>,
  output: (line: string) => void,
): Promise<void> {
  const budgets: BudgetView[] = [];
  let cursor: string | undefined;
  do {
    const response = await connection.request(
      "spaces.v1.BudgetService.ListBudgets",
      ListBudgetsRequestSchema,
      create(ListBudgetsRequestSchema, {
        spaceUid: command.spaceUid,
        states: [BudgetState.ACTIVE],
        ...(cursor === undefined ? {} : { cursor }),
      }),
      ListBudgetsResponseSchema,
    );
    budgets.push(...response.budgets);
    cursor = response.nextCursor;
  } while (cursor !== undefined);
  const result = create(ListBudgetsResponseSchema, { budgets });
  if (command.json) output(protoJson(ListBudgetsResponseSchema, result));
  else for (const budget of budgets) printBudget(budget, output);
}

function printBudget(view: BudgetView, output: (line: string) => void): void {
  const budget = view.budget;
  if (budget === undefined) return;
  const remaining = view.currentWindow?.remainingCaps;
  const tokens = remaining?.maximumTokenCount;
  const cost = remaining?.maximumCost;
  const values = [
    tokens === undefined ? undefined : `${tokens} tokens remaining`,
    cost === undefined ? undefined : `${cost.amountMicros} ${cost.currencyRef} micros remaining`,
  ].filter((value): value is string => value !== undefined).join(", ");
  output(`${budget.budgetUid}\t${budget.displayName}\t${values}`);
}


function budgetWindowKind(window: BudgetWindowOption): BudgetWindowKind {
  switch (window) {
    case "lifetime": return BudgetWindowKind.LIFETIME;
    case "utc-day": return BudgetWindowKind.UTC_DAY;
    case "utc-week": return BudgetWindowKind.UTC_WEEK;
    case "utc-month": return BudgetWindowKind.UTC_MONTH;
  }
}
