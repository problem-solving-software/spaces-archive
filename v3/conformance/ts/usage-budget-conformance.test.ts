import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { fromBinary, toBinary } from "@bufbuild/protobuf";
import { CreateBudgetRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import { BudgetWindowKind } from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";

import {
  budgetMatches,
  concreteWindow,
  intersectCaps,
  pageSnapshot,
  type BudgetModel,
  type Caps,
  UsageBudgetHost,
  windowContains,
} from "./usage-budget-conformance.ts";

interface Fixture {
  version: number;
  currency_ref: string;
  contract_vector: { type: string; canonical_binary_hex: string };
  window_cases: Array<{
    name: string;
    kind: "UTC_DAY" | "UTC_WEEK" | "UTC_MONTH" | "ROLLING";
    now_at: string;
    rolling_window_ms?: number;
    starts_at: string;
    ends_at: string;
  }>;
  race: {
    maximum_token_count: string;
    first_request_token_count: string;
    second_request_token_count: string;
    override_token_count: string;
  };
}

const root = join(import.meta.dir, "../..");
const fixture = JSON.parse(readFileSync(join(root, "conformance/fixtures/v1/usage-budget.json"), "utf8")) as Fixture;
const context = { spaceUid: "spc_test", participantUid: "prt_test", providerRef: "openai", modelRef: "gpt-test" } as const;

function tokenBudget(maximumTokenCount = 100n, overrides: Partial<BudgetModel> = {}): BudgetModel {
  return {
    budgetUid: "bgt_0190f4d1-7b2c-7abc-8def-0123456789ab",
    scope: { spaceUid: "spc_test" },
    window: { kind: "LIFETIME" },
    caps: { maximumTokenCount },
    warningThresholdPercents: [],
    state: "ACTIVE",
    revisionCount: 1,
    ...overrides,
  };
}

function cost(amountMicros: bigint): Caps {
  return { maximumCost: { currencyRef: fixture.currency_ref, amountMicros } };
}

export type ConformanceCaseRegistrar = (
  name: string,
  run: () => void | Promise<void>,
) => void;

export function registerUsageBudgetConformanceCases(
  register: ConformanceCaseRegistrar,
): void {
  register("spec 04 D9 budget refusal keeps Dispatch truth and deny rejects queued targets", () => {
    const host = new UsageBudgetHost(() => new Date("2026-07-14T12:00:00Z"));
    host.addBudget(tokenBudget(10n));
    const blocked = host.admit("dsp_d9", "trn_d9", context, {
      maximumTokenCount: 20n,
    });
    expect(blocked).toMatchObject({ allowed: false, askUid: "ask_test_1" });
    expect(host.dispatches.get("dsp_d9")).toMatchObject({
      state: "BLOCKED",
      effectStarted: false,
      turnUids: ["trn_d9"],
    });
    host.denyOverride("dsp_d9");
    expect(host.dispatches.get("dsp_d9")).toMatchObject({
      state: "FAILED",
      overrideTokenCount: 0n,
    });
  });

  register("U1 identity and schema law remains typed and fixed-point", () => {
    expect(tokenBudget().budgetUid).toMatch(/^bgt_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const schemas = ["usage_types.proto", "usage_service.proto", "health_service.proto"]
      .map((name) => readFileSync(join(root, "proto/spaces/v1", name), "utf8")).join("\n");
    expect(schemas).not.toMatch(/\bdouble\b|google\.protobuf\.Struct|\boffset\b/);
    expect(schemas).not.toMatch(/\b(?:usage|reservation|override)_uid\b/);
    expect(schemas).not.toMatch(/\b[a-z][a-z0-9_]*_id\b/);
    const bytes = Buffer.from(fixture.contract_vector.canonical_binary_hex, "hex");
    const request = fromBinary(CreateBudgetRequestSchema, bytes);
    expect(String(request.$typeName)).toBe(fixture.contract_vector.type);
    expect(request.budget?.scope?.container).toEqual({ case: "spaceUid", value: "spc_test" });
    expect(request.budget?.window?.kind).toBe(BudgetWindowKind.UTC_MONTH);
    expect(request.budget?.caps?.maximumTokenCount).toBe(1000n);
    expect(request.budget?.caps?.maximumCost).toMatchObject({ currencyRef: "EUR", amountMicros: 25_000_000n });
    expect(toBinary(CreateBudgetRequestSchema, request)).toEqual(bytes);
  });

  register("U2 scope selectors are ANDed and overlapping budgets form a strict intersection", () => {
    expect(budgetMatches({ hostWide: true }, context)).toBe(true);
    expect(budgetMatches({ spaceUid: "spc_test", participantUid: "prt_test", providerRef: "openai", modelRef: "gpt-test" }, context)).toBe(true);
    expect(budgetMatches({ spaceUid: "spc_test", participantUid: "prt_other" }, context)).toBe(false);
    expect(() => budgetMatches({ spaceUid: "spc_test", modelRef: "gpt-test" }, context)).toThrow("ModelRequiresProvider");
    expect(intersectCaps([{ maximumTokenCount: 100n }, { maximumTokenCount: 60n }]).maximumTokenCount).toBe(60n);
    expect(() => intersectCaps([cost(10n), { maximumCost: { currencyRef: "USD", amountMicros: 10n } }])).toThrow("UNPRICED_COST");
  });

  register("U3 fixed, rolling, and UTC calendar windows use the trusted clock", () => {
    expect(fixture.version).toBe(1);
    for (const vector of fixture.window_cases) {
      const window = vector.kind === "ROLLING"
        ? { kind: "ROLLING" as const, rollingWindowMs: vector.rolling_window_ms! }
        : { kind: vector.kind };
      const actual = concreteWindow(window, new Date(vector.now_at));
      expect(actual?.startsAt?.toISOString(), vector.name).toBe(vector.starts_at);
      expect(actual?.endsAt?.toISOString(), vector.name).toBe(vector.ends_at);
    }
    const fixed = { kind: "FIXED" as const, startsAt: new Date("2026-01-01Z"), endsAt: new Date("2026-02-01Z") };
    expect(concreteWindow(fixed, new Date("2026-01-01Z"))).toBeDefined();
    expect(concreteWindow(fixed, new Date("2026-02-01Z"))).toBeUndefined();
    const rolling = { kind: "ROLLING" as const, rollingWindowMs: 3_600_000 };
    const rollingNow = new Date("2026-07-14T12:00:00Z");
    expect(windowContains(rolling, new Date("2026-07-14T11:00:00Z"), rollingNow)).toBe(false);
    expect(windowContains(rolling, new Date("2026-07-14T11:00:00.001Z"), rollingNow)).toBe(true);
    expect(windowContains(rolling, rollingNow, rollingNow)).toBe(true);
    expect(windowContains(rolling, new Date("2026-07-14T12:00:00.001Z"), rollingNow)).toBe(false);
  });

  register("U4 atomic admission race never oversubscribes one remainder", async () => {
    const maximum = BigInt(fixture.race.maximum_token_count);
    const host = new UsageBudgetHost(() => new Date("2026-07-14T12:00:00Z"));
    host.addBudget(tokenBudget(maximum));
    const [first, second] = await Promise.all([
      Promise.resolve().then(() => host.admit("dsp_one", "trn_one", context, { maximumTokenCount: BigInt(fixture.race.first_request_token_count) })),
      Promise.resolve().then(() => host.admit("dsp_two", "trn_two", context, { maximumTokenCount: BigInt(fixture.race.second_request_token_count) })),
    ]);
    expect([first.allowed, second.allowed].filter(Boolean)).toHaveLength(1);
    expect([first.askUid, second.askUid].filter(Boolean)).toHaveLength(1);
    expect(host.reservations.size).toBe(1);
  });

  register("U5 blocked admission persists Dispatch truth and starts no effect", () => {
    const host = new UsageBudgetHost(() => new Date("2026-07-14T12:00:00Z"));
    host.addBudget(tokenBudget(10n));
    const result = host.admit("dsp_blocked", "trn_queued", context, { maximumTokenCount: 20n });
    expect(result).toMatchObject({ allowed: false, askUid: "ask_test_1" });
    expect(host.dispatches.get("dsp_blocked")).toMatchObject({ state: "BLOCKED", effectStarted: false, turnUids: ["trn_queued"] });
    expect(host.ledgerEvents).toEqual(["DispatchCreated:dsp_blocked", "DispatchStatusChanged:BLOCKED:ask_test_1"]);
  });

  register("U6 exact one-Dispatch override resumes only its named Dispatch; deny creates none", () => {
    const host = new UsageBudgetHost(() => new Date("2026-07-14T12:00:00Z"));
    host.addBudget(tokenBudget(100n));
    host.admit("dsp_seed", "trn_seed", context, { maximumTokenCount: 100n });
    host.createLease("els_seed", "dsp_seed", "trn_seed", []);
    host.report("els_seed", "r1", { prompt: 100n, completion: 0n });
    host.admit("dsp_override", "trn_override", context, { maximumTokenCount: 30n });
    host.approveOverride("dsp_override", context, { maximumTokenCount: 30n }, BigInt(fixture.race.override_token_count));
    expect(host.dispatches.get("dsp_override")?.resolution).toEqual({ dispatchUid: "dsp_override", additionalTokenCount: 30n });
    expect(host.dispatches.get("dsp_override")?.state).toBe("RUNNING");
    const denied = host.admit("dsp_denied", "trn_denied", context, { maximumTokenCount: 1n });
    host.denyOverride("dsp_denied");
    expect(denied.allowed).toBe(false);
    expect(host.dispatches.get("dsp_denied")).toMatchObject({ state: "FAILED", overrideTokenCount: 0n });
  });

  register("U7 reports are idempotent, regression-safe, race-serialized, and contiguous", async () => {
    const host = new UsageBudgetHost(() => new Date("2026-07-14T12:00:00Z"));
    host.addBudget(tokenBudget(500n));
    host.admit("dsp_report", "trn_report", context, { maximumTokenCount: 200n });
    host.createLease("els_report", "dsp_report", "trn_report", []);
    const first = host.report("els_report", "same", { prompt: 40n, completion: 60n });
    expect(host.report("els_report", "same", { prompt: 40n, completion: 60n })).toBe(first);
    expect(() => host.report("els_report", "same", { prompt: 41n, completion: 60n })).toThrow("IdempotencyConflict");
    const results = await Promise.allSettled([
      Promise.resolve().then(() => host.report("els_report", "higher", { prompt: 60n, completion: 60n })),
      Promise.resolve().then(() => host.report("els_report", "lower", { prompt: 50n, completion: 50n })),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(host.attributions.get("trn_report")?.map((revision) => revision.usageRevisionCount)).toEqual([1, 2]);
    expect(host.attributions.get("trn_report")?.at(-1)?.promptTokenCount).toBe(60n);
  });

  register("U8 final report and terminal transition commit atomically", () => {
    const host = new UsageBudgetHost(() => new Date("2026-07-14T12:00:00Z"));
    host.addBudget(tokenBudget());
    host.admit("dsp_terminal", "trn_terminal", context, { maximumTokenCount: 20n });
    host.createLease("els_terminal", "dsp_terminal", "trn_terminal", []);
    expect(() => host.terminalReportAtomic("els_terminal", "final", { prompt: 10n, completion: 0n }, true)).toThrow("InjectedCrash");
    expect(host.attributions.has("trn_terminal")).toBe(false);
    expect(host.terminalTurns.has("trn_terminal")).toBe(false);
    host.terminalReportAtomic("els_terminal", "final", { prompt: 10n, completion: 0n });
    expect(host.terminalTurns.has("trn_terminal")).toBe(true);
    expect(host.ledgerEvents).toContain("TurnTerminal:trn_terminal");
    expect(host.reservations.size).toBe(0);
  });

  register("U9 provider reconciliation appends provenance and adjusts the original window once", () => {
    const now = new Date("2026-07-14T12:00:00Z");
    const host = new UsageBudgetHost(() => now);
    host.addBudget(tokenBudget(1000n, { caps: { maximumTokenCount: 1000n, maximumCost: { currencyRef: "EUR", amountMicros: 1_000_000n } } }));
    host.admit("dsp_reconcile", "trn_reconcile", context, { maximumTokenCount: 100n, maximumCost: { currencyRef: "EUR", amountMicros: 100_000n } });
    host.createLease("els_reconcile", "dsp_reconcile", "trn_reconcile", []);
    const original = host.report("els_reconcile", "initial", { prompt: 40n, completion: 10n, cost: { currencyRef: "EUR", amountMicros: 50_000n } }, { terminal: true, estimatedCost: true, evidence: "digest-only" });
    const frozen = JSON.stringify(original.attribution, (_, value) => typeof value === "bigint" ? value.toString() : value);
    const reconciled = host.reconcile("trn_reconcile", { prompt: 42n, completion: 10n, cost: { currencyRef: "EUR", amountMicros: 48_000n } }, "provider-digest");
    expect(reconciled).toMatchObject({ usageRevisionCount: 2, tokenSource: "PROVIDER_RECONCILED", costSource: "PROVIDER_RECONCILED", sourceEvidenceSha256: "provider-digest" });
    expect(JSON.stringify(original.attribution, (_, value) => typeof value === "bigint" ? value.toString() : value)).toBe(frozen);
    expect(host.reconcile("trn_reconcile", { prompt: 42n, completion: 10n, cost: { currencyRef: "EUR", amountMicros: 48_000n } }, "provider-digest")).toBe(reconciled);
    expect(host.attributions.get("trn_reconcile")).toHaveLength(2);
  });

  register("U10 unpriced cost never becomes a zero estimate", () => {
    const host = new UsageBudgetHost(() => new Date("2026-07-14T12:00:00Z"));
    host.addBudget(tokenBudget(100n, { caps: { maximumCost: { currencyRef: "EUR", amountMicros: 100n } } }));
    const result = host.admit("dsp_unpriced", "trn_unpriced", context, { maximumTokenCount: 1n }, false);
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("UNPRICED_COST");
    expect(host.reservations.size).toBe(0);
  });

  register("U11 threshold markers are CAS-deduplicated and never re-arm after reconciliation", async () => {
    const host = new UsageBudgetHost(() => new Date("2026-07-14T12:00:00Z"));
    host.addBudget(tokenBudget(100n, {
      caps: { maximumCost: { currencyRef: "EUR", amountMicros: 100n } },
      warningThresholdPercents: [50, 80],
    }));
    host.admit("dsp_threshold", "trn_threshold", context, { maximumCost: { currencyRef: "EUR", amountMicros: 100n } });
    host.createLease("els_threshold", "dsp_threshold", "trn_threshold", []);
    await Promise.all([
      Promise.resolve().then(() => host.report("els_threshold", "half", { prompt: 0n, completion: 0n, cost: { currencyRef: "EUR", amountMicros: 50n } })),
      Promise.resolve().then(() => host.report("els_threshold", "eighty", { prompt: 0n, completion: 0n, cost: { currencyRef: "EUR", amountMicros: 80n } })),
    ]);
    expect(host.thresholdEvents.size).toBe(2);
    expect(host.ledgerEvents.filter((event) => event.startsWith("BudgetThresholdReached:"))).toHaveLength(2);
    host.reconcile("trn_threshold", { prompt: 0n, completion: 0n, cost: { currencyRef: "EUR", amountMicros: 40n } }, "downward");
    expect(host.thresholdEvents.size).toBe(2);
    expect(host.ledgerEvents.filter((event) => event.startsWith("BudgetThresholdReached:"))).toHaveLength(2);
  });

  register("U12 lease caps are the narrowest layer and over-cap reports require stop", () => {
    const host = new UsageBudgetHost(() => new Date("2026-07-14T12:00:00Z"));
    host.addBudget(tokenBudget(100n));
    host.admit("dsp_caps", "trn_caps", context, { maximumTokenCount: 80n });
    expect(host.createLease("els_caps", "dsp_caps", "trn_caps", [{ maximumTokenCount: 70n }, { maximumTokenCount: 60n }])).toEqual({ maximumTokenCount: 60n });
    expect(host.report("els_caps", "over", { prompt: 61n, completion: 0n }).stopRequired).toBe(true);
  });

  register("U13 autonomy approval remains a non-expanding cap snapshot", () => {
    const approved = cost(10_000_000n);
    const raisedCurrent = cost(100_000_000n);
    const effective = intersectCaps([approved, raisedCurrent]);
    expect(effective.maximumCost?.amountMicros).toBe(10_000_000n);
    const archivedAddsNoCap = intersectCaps([approved, {}]);
    expect(archivedAddsNoCap.maximumCost?.amountMicros).toBe(10_000_000n);
  });

  register("U14 snapshot pagination is stable under later writes", () => {
    const selected = ["bgt_a", "bgt_b", "bgt_c", "bgt_d"];
    const first = pageSnapshot(selected, 0, 2);
    selected.push("bgt_e");
    const second = pageSnapshot(["bgt_a", "bgt_b", "bgt_c", "bgt_d"], first.next!, 2);
    expect([...first.rows, ...second.rows]).toEqual(["bgt_a", "bgt_b", "bgt_c", "bgt_d"]);
    expect(new Set([...first.rows, ...second.rows]).size).toBe(4);
  });

  register("U15 authorization and privacy failures are write-free", () => {
    const host = new UsageBudgetHost(() => new Date("2026-07-14T12:00:00Z"));
    host.addBudget(tokenBudget());
    expect(host.matchingBudgets({ ...context, spaceUid: "spc_hidden" })).toEqual([]);
    expect(() => host.report("els_wrong", "key", { prompt: 1n, completion: 0n })).toThrow("WrongLease");
    expect(host.attributions.size).toBe(0);
    host.admit("dsp_settle", "trn_settle", context, { maximumTokenCount: 10n });
    host.createLease("els_settle", "dsp_settle", "trn_settle", []);
    host.revokeLease("els_settle");
    const settlement = host.report("els_settle", "settle", { prompt: 1n, completion: 0n }, { settlementAfterRevocation: true });
    expect(host.report("els_settle", "settle", { prompt: 1n, completion: 0n }, { settlementAfterRevocation: true })).toBe(settlement);
    expect(() => host.report("els_settle", "settle-again", { prompt: 2n, completion: 0n }, { settlementAfterRevocation: true })).toThrow("InvalidSettlement");
  });

  register("U16 capability absence and limits reject rather than truncate", () => {
    const host = new UsageBudgetHost(() => new Date("2026-07-14T12:00:00Z"), false);
    host.addBudget(tokenBudget(1n));
    expect(host.admit("dsp_no_profile", "trn_no_profile", context, { maximumTokenCount: 100n })).toEqual({ allowed: true, budgetUids: [] });
    expect(host.ledgerEvents).toEqual([]);
    expect(() => pageSnapshot([1, 2], 0, 0)).toThrow("InvalidPageSize");
  });

  register("U17 crash recovery releases orphan holds once and preserves resumable work", () => {
    const host = new UsageBudgetHost(() => new Date("2026-07-14T12:00:00Z"));
    host.addBudget(tokenBudget(200n));
    host.admit("dsp_live", "trn_live", context, { maximumTokenCount: 50n });
    host.admit("dsp_orphan", "trn_orphan", context, { maximumTokenCount: 50n });
    expect(host.recover(new Set(["trn_live"]))).toBe(1);
    expect(host.recover(new Set(["trn_live"]))).toBe(0);
    expect(host.reservations.size).toBe(1);
    expect(host.admit("dsp_after", "trn_after", context, { maximumTokenCount: 150n }).allowed).toBe(true);
  });
}

describe("spec 10 executable conformance", () => {
  registerUsageBudgetConformanceCases(test);
});
