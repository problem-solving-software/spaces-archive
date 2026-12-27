import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  MonetaryAmountSchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  BudgetDraftSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  BudgetScopeSchema,
  BudgetWindowKind,
  BudgetWindowSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import {
  concreteBudgetWindowKey,
  concreteHostBudgetWindow,
  hostBudgetMatches,
  hostBudgetWindowContains,
  HostBudgetPolicyError,
  intersectHostUsageCaps,
  validateHostBudgetDraft,
} from "./host-budget-policy.ts";

function ts(milliseconds: number) {
  const seconds = Math.floor(milliseconds / 1_000);
  return create(TimestampSchema, {
    seconds: BigInt(seconds),
    nanos: (milliseconds - seconds * 1_000) * 1_000_000,
  });
}

function money(amountMicros: bigint, currencyRef = "USD") {
  return create(MonetaryAmountSchema, { amountMicros, currencyRef });
}

function draft() {
  return create(BudgetDraftSchema, {
    displayName: "Production budget",
    scope: create(BudgetScopeSchema, {
      container: { case: "spaceUid", value: "spc_alpha" },
      participantUid: "prt_agent",
      providerRef: "provider.test",
      modelRef: "model.test",
    }),
    window: create(BudgetWindowSchema, {
      kind: BudgetWindowKind.UTC_MONTH,
    }),
    caps: create(UsageCapsSchema, {
      maximumTokenCount: 1_000n,
      maximumCost: money(5_000n),
    }),
    warningThresholdPercents: [50, 80],
  });
}

describe("Host Budget policy", () => {
  test("validates the complete draft and rejects invalid variants", () => {
    expect(() => validateHostBudgetDraft(draft())).not.toThrow();

    const missingProvider = draft();
    missingProvider.scope!.providerRef = undefined;
    expect(() => validateHostBudgetDraft(missingProvider))
      .toThrow("model_ref requires provider_ref");

    const unsorted = draft();
    unsorted.warningThresholdPercents = [80, 50];
    expect(() => validateHostBudgetDraft(unsorted))
      .toThrow("sorted unique");

    const tokenOnlyThreshold = draft();
    tokenOnlyThreshold.caps!.maximumCost = undefined;
    expect(() => validateHostBudgetDraft(tokenOnlyThreshold))
      .toThrow("require a cost cap");

    const invalidCurrency = draft();
    invalidCurrency.caps!.maximumCost!.currencyRef = "ZZZ";
    expect(() => validateHostBudgetDraft(invalidCurrency))
      .toThrow("ISO-4217");

    const strayFixedField = draft();
    strayFixedField.window!.startsAt = ts(0);
    expect(() => validateHostBudgetDraft(strayFixedField))
      .toThrow("forbidden");
  });

  test("matches every populated selector as a strict conjunction", () => {
    const scope = draft().scope!;
    const context = {
      spaceUid: "spc_alpha",
      participantUid: "prt_agent",
      providerRef: "provider.test",
      modelRef: "model.test",
    };
    expect(hostBudgetMatches(scope, context)).toBe(true);
    expect(hostBudgetMatches(scope, { ...context, modelRef: "model.other" }))
      .toBe(false);
    expect(hostBudgetMatches(scope, { ...context, participantUid: "prt_other" }))
      .toBe(false);

    scope.container = { case: "hostWide", value: true };
    expect(hostBudgetMatches(scope, { ...context, spaceUid: "spc_other" }))
      .toBe(true);
    scope.container = { case: "hostWide", value: false };
    expect(() => hostBudgetMatches(scope, context))
      .toThrow("valid container");
  });

  test("selects fixed, rolling, and UTC windows at exact boundaries", () => {
    const fixed = create(BudgetWindowSchema, {
      kind: BudgetWindowKind.FIXED,
      startsAt: ts(1_000),
      endsAt: ts(2_000),
    });
    expect(concreteHostBudgetWindow(fixed, new Date(999))).toBeUndefined();
    expect(concreteHostBudgetWindow(fixed, new Date(1_000))).toBeDefined();
    expect(concreteHostBudgetWindow(fixed, new Date(2_000))).toBeUndefined();

    const rolling = create(BudgetWindowSchema, {
      kind: BudgetWindowKind.ROLLING,
      rollingWindowMs: 1_000n,
    });
    const rollingConcrete = concreteHostBudgetWindow(
      rolling,
      new Date(2_000),
    )!;
    expect(concreteBudgetWindowKey(rollingConcrete))
      .toBe(`${BudgetWindowKind.ROLLING}:1000000000:2000000000`);
    expect(hostBudgetWindowContains(rolling, ts(1_000), new Date(2_000)))
      .toBe(false);
    expect(hostBudgetWindowContains(rolling, ts(1_001), new Date(2_000)))
      .toBe(true);
    expect(hostBudgetWindowContains(rolling, ts(2_000), new Date(2_000)))
      .toBe(true);

    const monday = new Date("2026-07-13T12:34:56.000Z");
    const utcWeek = concreteHostBudgetWindow(
      create(BudgetWindowSchema, { kind: BudgetWindowKind.UTC_WEEK }),
      monday,
    )!;
    expect(utcWeek.startsAt?.seconds).toBe(
      BigInt(Date.parse("2026-07-13T00:00:00.000Z") / 1_000),
    );
    expect(utcWeek.endsAt?.seconds).toBe(
      BigInt(Date.parse("2026-07-20T00:00:00.000Z") / 1_000),
    );
  });

  test("intersects token and same-currency cost caps without sentinels", () => {
    const result = intersectHostUsageCaps([
      create(UsageCapsSchema, {
        maximumTokenCount: 100n,
        maximumCost: money(50n),
      }),
      create(UsageCapsSchema, {
        maximumTokenCount: 80n,
        maximumCost: money(60n),
      }),
    ]);
    expect(result.maximumTokenCount).toBe(80n);
    expect(result.maximumCost?.amountMicros).toBe(50n);
    expect(result.maximumCost?.currencyRef).toBe("USD");

    expect(() => intersectHostUsageCaps([
      create(UsageCapsSchema, { maximumCost: money(1n, "USD") }),
      create(UsageCapsSchema, { maximumCost: money(1n, "EUR") }),
    ])).toThrow("incompatible currencies");
    expect(() => intersectHostUsageCaps([
      create(UsageCapsSchema, { maximumTokenCount: 0n }),
    ])).toThrow(HostBudgetPolicyError);
  });
});
