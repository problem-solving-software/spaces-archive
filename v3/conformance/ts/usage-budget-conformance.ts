import { createHash } from "node:crypto";

export class UsageContractFault extends Error {
  constructor(readonly code: string) { super(code); }
}

export interface Money {
  readonly currencyRef: string;
  readonly amountMicros: bigint;
}

export interface Caps {
  readonly maximumTokenCount?: bigint;
  readonly maximumCost?: Money;
}

export interface UsageContext {
  readonly spaceUid: string;
  readonly participantUid: string;
  readonly autonomySessionUid?: string;
  readonly providerRef?: string;
  readonly modelRef?: string;
}

export interface BudgetScopeModel {
  readonly hostWide?: true;
  readonly spaceUid?: string;
  readonly participantUid?: string;
  readonly autonomySessionUid?: string;
  readonly providerRef?: string;
  readonly modelRef?: string;
}

export type WindowModel =
  | { readonly kind: "LIFETIME" }
  | { readonly kind: "FIXED"; readonly startsAt: Date; readonly endsAt: Date }
  | { readonly kind: "ROLLING"; readonly rollingWindowMs: number }
  | { readonly kind: "UTC_DAY" | "UTC_WEEK" | "UTC_MONTH" };

export interface ConcreteWindow {
  readonly startsAt?: Date;
  readonly endsAt?: Date;
}

export interface BudgetModel {
  readonly budgetUid: string;
  readonly scope: BudgetScopeModel;
  readonly window: WindowModel;
  caps: Caps;
  readonly warningThresholdPercents: readonly number[];
  state: "ACTIVE" | "ARCHIVED";
  revisionCount: number;
}

export function budgetMatches(scope: BudgetScopeModel, context: UsageContext): boolean {
  if ((scope.hostWide ? 1 : 0) + (scope.spaceUid ? 1 : 0) !== 1) {
    throw new UsageContractFault("InvalidBudgetScope");
  }
  if (scope.modelRef && !scope.providerRef) throw new UsageContractFault("ModelRequiresProvider");
  return (scope.hostWide === true || scope.spaceUid === context.spaceUid)
    && (!scope.participantUid || scope.participantUid === context.participantUid)
    && (!scope.autonomySessionUid || scope.autonomySessionUid === context.autonomySessionUid)
    && (!scope.providerRef || scope.providerRef === context.providerRef)
    && (!scope.modelRef || scope.modelRef === context.modelRef);
}

export function concreteWindow(window: WindowModel, now: Date): ConcreteWindow | undefined {
  if (window.kind === "LIFETIME") return {};
  if (window.kind === "FIXED") {
    if (!(window.startsAt < window.endsAt)) throw new UsageContractFault("InvalidWindow");
    return now >= window.startsAt && now < window.endsAt
      ? { startsAt: window.startsAt, endsAt: window.endsAt }
      : undefined;
  }
  if (window.kind === "ROLLING") {
    if (!Number.isSafeInteger(window.rollingWindowMs) || window.rollingWindowMs <= 0) {
      throw new UsageContractFault("InvalidWindow");
    }
    return { startsAt: new Date(now.getTime() - window.rollingWindowMs), endsAt: now };
  }
  const startsAt = new Date(now);
  startsAt.setUTCHours(0, 0, 0, 0);
  if (window.kind === "UTC_WEEK") {
    const daysSinceMonday = (startsAt.getUTCDay() + 6) % 7;
    startsAt.setUTCDate(startsAt.getUTCDate() - daysSinceMonday);
  } else if (window.kind === "UTC_MONTH") {
    startsAt.setUTCDate(1);
  }
  const endsAt = new Date(startsAt);
  if (window.kind === "UTC_DAY") endsAt.setUTCDate(endsAt.getUTCDate() + 1);
  if (window.kind === "UTC_WEEK") endsAt.setUTCDate(endsAt.getUTCDate() + 7);
  if (window.kind === "UTC_MONTH") endsAt.setUTCMonth(endsAt.getUTCMonth() + 1);
  return { startsAt, endsAt };
}

export function windowContains(window: WindowModel, occurredAt: Date, now: Date): boolean {
  const concrete = concreteWindow(window, now);
  if (!concrete) return false;
  const afterStart = !concrete.startsAt || (window.kind === "ROLLING"
    ? occurredAt > concrete.startsAt
    : occurredAt >= concrete.startsAt);
  const beforeEnd = !concrete.endsAt || (window.kind === "ROLLING"
    ? occurredAt <= concrete.endsAt
    : occurredAt < concrete.endsAt);
  return afterStart && beforeEnd;
}

export function intersectCaps(layers: readonly Caps[]): Caps {
  const tokens = layers.flatMap((caps) => caps.maximumTokenCount === undefined ? [] : [caps.maximumTokenCount]);
  const costs = layers.flatMap((caps) => caps.maximumCost === undefined ? [] : [caps.maximumCost]);
  const currencies = new Set(costs.map((cost) => cost.currencyRef));
  if (currencies.size > 1) throw new UsageContractFault("UNPRICED_COST");
  return {
    ...(tokens.length ? { maximumTokenCount: tokens.reduce((left, right) => left < right ? left : right) } : {}),
    ...(costs.length ? {
      maximumCost: {
        currencyRef: costs[0]!.currencyRef,
        amountMicros: costs.map((cost) => cost.amountMicros).reduce((left, right) => left < right ? left : right),
      },
    } : {}),
  };
}

interface ChargeBucket {
  readonly budgetUid: string;
  readonly turnUid: string;
  readonly occurredAt: Date;
  tokenDelta: bigint;
  costDeltaMicros: bigint;
}

interface Reservation {
  readonly budgetUid: string;
  readonly turnUid: string;
  readonly dispatchUid: string;
  readonly budgetRevisionCount: number;
  readonly window: ConcreteWindow;
  tokenRemaining: bigint;
  costRemainingMicros: bigint;
  readonly currencyRef?: string;
}

interface DispatchRecord {
  readonly dispatchUid: string;
  readonly turnUids: readonly string[];
  state: "RUNNING" | "BLOCKED" | "FAILED";
  askUid?: string;
  blockReason?: "BUDGET_EXCEEDED" | "UNPRICED_COST";
  effectStarted: boolean;
  overrideTokenCount: bigint;
  resolution?: { readonly dispatchUid: string; readonly additionalTokenCount: bigint };
}

interface LeaseRecord {
  readonly leaseUid: string;
  readonly turnUid: string;
  readonly dispatchUid: string;
  readonly budgetUids: readonly string[];
  readonly effectiveCaps: Caps;
  lastTokenCount: bigint;
  lastCostMicros: bigint;
  revoked: boolean;
  settlementUsed: boolean;
}

export interface AttributionRevisionModel {
  readonly turnUid: string;
  readonly usageRevisionCount: number;
  readonly promptTokenCount: bigint;
  readonly completionTokenCount: bigint;
  readonly cost?: Money;
  readonly tokenSource: "PROVIDER_REPORTED" | "PROVIDER_RECONCILED";
  readonly costSource?: "PROVIDER_REPORTED" | "HOST_ESTIMATED" | "PROVIDER_RECONCILED";
  readonly occurredAt: Date;
  readonly terminal: boolean;
  readonly sourceEvidenceSha256?: string;
}

export interface ReportResult {
  readonly attribution: AttributionRevisionModel;
  readonly stopRequired: boolean;
}

export class UsageBudgetHost {
  readonly budgets = new Map<string, BudgetModel>();
  readonly reservations = new Map<string, Reservation>();
  readonly dispatches = new Map<string, DispatchRecord>();
  readonly leases = new Map<string, LeaseRecord>();
  readonly attributions = new Map<string, AttributionRevisionModel[]>();
  readonly thresholdEvents = new Set<string>();
  readonly ledgerEvents: string[] = [];
  readonly terminalTurns = new Set<string>();
  private readonly buckets: ChargeBucket[] = [];
  private readonly reportIdempotency = new Map<string, { digest: string; result: ReportResult }>();
  private readonly reconciliationIdempotency = new Map<string, AttributionRevisionModel>();
  private nextAsk = 1;

  constructor(readonly now: () => Date, readonly budgetsCapability = true) {}

  addBudget(budget: BudgetModel): void {
    if (budget.caps.maximumTokenCount !== undefined && budget.caps.maximumTokenCount <= 0n) {
      throw new UsageContractFault("InvalidCap");
    }
    if (budget.caps.maximumCost && budget.caps.maximumCost.amountMicros <= 0n) {
      throw new UsageContractFault("InvalidCap");
    }
    this.budgets.set(budget.budgetUid, budget);
  }

  matchingBudgets(context: UsageContext): BudgetModel[] {
    if (!this.budgetsCapability) return [];
    return [...this.budgets.values()]
      .filter((budget) => budget.state === "ACTIVE" && budgetMatches(budget.scope, context) && concreteWindow(budget.window, this.now()))
      .sort((left, right) => left.budgetUid.localeCompare(right.budgetUid));
  }

  admit(
    dispatchUid: string,
    turnUid: string,
    context: UsageContext,
    requested: Caps,
    priced = true,
  ): { readonly allowed: boolean; readonly askUid?: string; readonly reason?: "BUDGET_EXCEEDED" | "UNPRICED_COST"; readonly budgetUids: readonly string[] } {
    const existing = this.dispatches.get(dispatchUid);
    if (existing) return {
      allowed: existing.state === "RUNNING",
      ...(existing.askUid ? { askUid: existing.askUid } : {}),
      ...(existing.blockReason ? { reason: existing.blockReason } : {}),
      budgetUids: this.reservationBudgetUids(turnUid),
    };
    const budgets = this.matchingBudgets(context);
    if (budgets.some((budget) => budget.caps.maximumCost) && (!priced || !requested.maximumCost)) {
      return this.block(dispatchUid, turnUid, budgets, "UNPRICED_COST");
    }
    const violations = budgets.filter((budget) => !this.fits(budget, requested));
    if (violations.length) return this.block(dispatchUid, turnUid, violations, "BUDGET_EXCEEDED");

    const dispatch: DispatchRecord = {
      dispatchUid,
      turnUids: [turnUid],
      state: "RUNNING",
      effectStarted: false,
      overrideTokenCount: 0n,
    };
    this.dispatches.set(dispatchUid, dispatch);
    for (const budget of budgets) this.reserve(budget, dispatchUid, turnUid, requested);
    return { allowed: true, budgetUids: budgets.map((budget) => budget.budgetUid) };
  }

  private block(
    dispatchUid: string,
    turnUid: string,
    budgets: readonly BudgetModel[],
    reason: "BUDGET_EXCEEDED" | "UNPRICED_COST",
  ) {
    const askUid = `ask_test_${this.nextAsk++}`;
    this.dispatches.set(dispatchUid, {
      dispatchUid,
      turnUids: [turnUid],
      state: "BLOCKED",
      askUid,
      blockReason: reason,
      effectStarted: false,
      overrideTokenCount: 0n,
    });
    this.ledgerEvents.push(`DispatchCreated:${dispatchUid}`, `DispatchStatusChanged:BLOCKED:${askUid}`);
    return { allowed: false as const, askUid, reason, budgetUids: budgets.map((budget) => budget.budgetUid) };
  }

  approveOverride(dispatchUid: string, context: UsageContext, requested: Caps, additionalTokenCount: bigint): void {
    const dispatch = this.dispatches.get(dispatchUid);
    if (!dispatch || dispatch.state !== "BLOCKED") throw new UsageContractFault("InvalidOverride");
    const budgets = this.matchingBudgets(context);
    for (const budget of budgets) {
      if (!this.fits(budget, requested, additionalTokenCount)) throw new UsageContractFault("BudgetExceeded");
    }
    dispatch.overrideTokenCount = additionalTokenCount;
    dispatch.resolution = { dispatchUid, additionalTokenCount };
    dispatch.state = "RUNNING";
    delete dispatch.askUid;
    delete dispatch.blockReason;
    for (const budget of budgets) this.reserve(budget, dispatchUid, dispatch.turnUids[0]!, requested);
  }

  denyOverride(dispatchUid: string): void {
    const dispatch = this.dispatches.get(dispatchUid);
    if (!dispatch || dispatch.state !== "BLOCKED") throw new UsageContractFault("InvalidOverride");
    dispatch.state = "FAILED";
    delete dispatch.askUid;
  }

  private fits(budget: BudgetModel, requested: Caps, allowance = 0n): boolean {
    const spent = this.spentForBudget(budget);
    const reserved = [...this.reservations.values()].filter((entry) => entry.budgetUid === budget.budgetUid)
      .reduce((sum, entry) => sum + entry.tokenRemaining, 0n);
    if (budget.caps.maximumTokenCount !== undefined && requested.maximumTokenCount !== undefined
      && spent.tokens + reserved + requested.maximumTokenCount > budget.caps.maximumTokenCount + allowance) return false;
    if (budget.caps.maximumCost && requested.maximumCost) {
      if (budget.caps.maximumCost.currencyRef !== requested.maximumCost.currencyRef) return false;
      const reservedCost = [...this.reservations.values()].filter((entry) => entry.budgetUid === budget.budgetUid)
        .reduce((sum, entry) => sum + entry.costRemainingMicros, 0n);
      if (spent.costMicros + reservedCost + requested.maximumCost.amountMicros > budget.caps.maximumCost.amountMicros) return false;
    }
    return true;
  }

  private reserve(budget: BudgetModel, dispatchUid: string, turnUid: string, requested: Caps): void {
    const window = concreteWindow(budget.window, this.now());
    if (!window) throw new UsageContractFault("InactiveWindow");
    this.reservations.set(`${budget.budgetUid}\0${turnUid}`, {
      budgetUid: budget.budgetUid,
      turnUid,
      dispatchUid,
      budgetRevisionCount: budget.revisionCount,
      window,
      tokenRemaining: requested.maximumTokenCount ?? 0n,
      costRemainingMicros: requested.maximumCost?.amountMicros ?? 0n,
      ...(requested.maximumCost ? { currencyRef: requested.maximumCost.currencyRef } : {}),
    });
  }

  createLease(leaseUid: string, dispatchUid: string, turnUid: string, capLayers: readonly Caps[]): Caps {
    const dispatch = this.dispatches.get(dispatchUid);
    if (!dispatch || dispatch.state !== "RUNNING") throw new UsageContractFault("DispatchBlocked");
    const reservationCaps: Caps[] = [...this.reservations.values()]
      .filter((reservation) => reservation.turnUid === turnUid)
      .map((reservation) => ({
        maximumTokenCount: reservation.tokenRemaining,
        ...(reservation.currencyRef ? { maximumCost: { currencyRef: reservation.currencyRef, amountMicros: reservation.costRemainingMicros } } : {}),
      }));
    const effectiveCaps = intersectCaps([...reservationCaps, ...capLayers]);
    this.leases.set(leaseUid, {
      leaseUid,
      turnUid,
      dispatchUid,
      budgetUids: this.reservationBudgetUids(turnUid),
      effectiveCaps,
      lastTokenCount: 0n,
      lastCostMicros: 0n,
      revoked: false,
      settlementUsed: false,
    });
    dispatch.effectStarted = true;
    return effectiveCaps;
  }

  report(
    leaseUid: string,
    key: string,
    cumulative: { readonly prompt: bigint; readonly completion: bigint; readonly cost?: Money },
    options: { terminal?: boolean; settlementAfterRevocation?: boolean; estimatedCost?: boolean; evidence?: string } = {},
  ): ReportResult {
    const lease = this.leases.get(leaseUid);
    if (!lease) throw new UsageContractFault("WrongLease");
    const tokenCount = cumulative.prompt + cumulative.completion;
    const costMicros = cumulative.cost?.amountMicros ?? 0n;
    const digest = createHash("sha256").update(`${cumulative.prompt}\0${cumulative.completion}\0${cumulative.cost?.currencyRef ?? ""}\0${costMicros}\0${options.terminal ?? false}`).digest("hex");
    const naturalKey = `${leaseUid}\0${key}`;
    const prior = this.reportIdempotency.get(naturalKey);
    if (prior) {
      if (prior.digest !== digest) throw new UsageContractFault("IdempotencyConflict");
      return prior.result;
    }
    if (lease.revoked && !options.settlementAfterRevocation) throw new UsageContractFault("RevokedLease");
    if (options.settlementAfterRevocation) {
      if (!lease.revoked || lease.settlementUsed) throw new UsageContractFault("InvalidSettlement");
      lease.settlementUsed = true;
    }
    if (tokenCount < lease.lastTokenCount || costMicros < lease.lastCostMicros) throw new UsageContractFault("RegressedCumulativeUsage");
    const tokenDelta = tokenCount - lease.lastTokenCount;
    const costDelta = costMicros - lease.lastCostMicros;
    const occurredAt = this.now();
    for (const budgetUid of lease.budgetUids) {
      this.buckets.push({ budgetUid, turnUid: lease.turnUid, occurredAt, tokenDelta, costDeltaMicros: costDelta });
      const reservation = this.reservations.get(`${budgetUid}\0${lease.turnUid}`);
      if (reservation) {
        reservation.tokenRemaining = reservation.tokenRemaining > tokenDelta ? reservation.tokenRemaining - tokenDelta : 0n;
        reservation.costRemainingMicros = reservation.costRemainingMicros > costDelta ? reservation.costRemainingMicros - costDelta : 0n;
      }
      this.markThresholds(budgetUid);
    }
    lease.lastTokenCount = tokenCount;
    lease.lastCostMicros = costMicros;
    const revisions = this.attributions.get(lease.turnUid) ?? [];
    const attribution: AttributionRevisionModel = {
      turnUid: lease.turnUid,
      usageRevisionCount: revisions.length + 1,
      promptTokenCount: cumulative.prompt,
      completionTokenCount: cumulative.completion,
      ...(cumulative.cost ? { cost: cumulative.cost } : {}),
      tokenSource: "PROVIDER_REPORTED",
      ...(cumulative.cost ? { costSource: options.estimatedCost ? "HOST_ESTIMATED" as const : "PROVIDER_REPORTED" as const } : {}),
      occurredAt,
      terminal: options.terminal ?? false,
      ...(options.evidence ? { sourceEvidenceSha256: options.evidence } : {}),
    };
    revisions.push(attribution);
    this.attributions.set(lease.turnUid, revisions);
    if (options.terminal) {
      this.terminalTurns.add(lease.turnUid);
      this.releaseTurn(lease.turnUid);
      this.ledgerEvents.push(`TurnTerminal:${lease.turnUid}`);
    }
    const stopRequired = (lease.effectiveCaps.maximumTokenCount !== undefined && tokenCount > lease.effectiveCaps.maximumTokenCount)
      || (lease.effectiveCaps.maximumCost !== undefined && costMicros > lease.effectiveCaps.maximumCost.amountMicros);
    const result = { attribution, stopRequired };
    this.reportIdempotency.set(naturalKey, { digest, result });
    return result;
  }

  terminalReportAtomic(leaseUid: string, key: string, cumulative: { prompt: bigint; completion: bigint }, crash = false): ReportResult {
    if (crash) throw new UsageContractFault("InjectedCrash");
    return this.report(leaseUid, key, cumulative, { terminal: true });
  }

  reconcile(turnUid: string, cumulative: { prompt: bigint; completion: bigint; cost?: Money }, evidenceSha256: string): AttributionRevisionModel {
    const reconciliationKey = `${turnUid}\0${evidenceSha256}`;
    const prior = this.reconciliationIdempotency.get(reconciliationKey);
    if (prior) return prior;
    const revisions = this.attributions.get(turnUid);
    const latest = revisions?.at(-1);
    if (!revisions || !latest) throw new UsageContractFault("NotFound");
    const oldTokens = latest.promptTokenCount + latest.completionTokenCount;
    const newTokens = cumulative.prompt + cumulative.completion;
    const oldCost = latest.cost?.amountMicros ?? 0n;
    const newCost = cumulative.cost?.amountMicros ?? 0n;
    const buckets = this.buckets.filter((bucket) => bucket.turnUid === turnUid);
    for (const budgetUid of new Set(buckets.map((bucket) => bucket.budgetUid))) {
      this.buckets.push({ budgetUid, turnUid, occurredAt: latest.occurredAt, tokenDelta: newTokens - oldTokens, costDeltaMicros: newCost - oldCost });
    }
    const revision: AttributionRevisionModel = {
      turnUid,
      usageRevisionCount: revisions.length + 1,
      promptTokenCount: cumulative.prompt,
      completionTokenCount: cumulative.completion,
      ...(cumulative.cost ? { cost: cumulative.cost } : {}),
      tokenSource: "PROVIDER_RECONCILED",
      ...(cumulative.cost ? { costSource: "PROVIDER_RECONCILED" as const } : {}),
      occurredAt: latest.occurredAt,
      terminal: latest.terminal,
      sourceEvidenceSha256: evidenceSha256,
    };
    revisions.push(revision);
    this.reconciliationIdempotency.set(reconciliationKey, revision);
    return revision;
  }

  revokeLease(leaseUid: string): void {
    const lease = this.leases.get(leaseUid);
    if (!lease) throw new UsageContractFault("WrongLease");
    lease.revoked = true;
  }

  recover(liveTurnUids: ReadonlySet<string>): number {
    let released = 0;
    for (const reservation of [...this.reservations.values()]) {
      if (!liveTurnUids.has(reservation.turnUid)) {
        this.reservations.delete(`${reservation.budgetUid}\0${reservation.turnUid}`);
        released += 1;
      }
    }
    return released;
  }

  private releaseTurn(turnUid: string): void {
    for (const reservation of [...this.reservations.values()]) {
      if (reservation.turnUid === turnUid) this.reservations.delete(`${reservation.budgetUid}\0${turnUid}`);
    }
  }

  private reservationBudgetUids(turnUid: string): string[] {
    return [...this.reservations.values()].filter((reservation) => reservation.turnUid === turnUid)
      .map((reservation) => reservation.budgetUid).sort();
  }

  private spentForBudget(budget: BudgetModel): { tokens: bigint; costMicros: bigint } {
    const now = this.now();
    const window = concreteWindow(budget.window, now);
    if (!window) return { tokens: 0n, costMicros: 0n };
    return this.buckets.filter((bucket) => bucket.budgetUid === budget.budgetUid
      && windowContains(budget.window, bucket.occurredAt, now))
      .reduce((total, bucket) => ({ tokens: total.tokens + bucket.tokenDelta, costMicros: total.costMicros + bucket.costDeltaMicros }), { tokens: 0n, costMicros: 0n });
  }

  private markThresholds(budgetUid: string): void {
    const budget = this.budgets.get(budgetUid);
    if (!budget?.caps.maximumCost) return;
    const spent = this.spentForBudget(budget).costMicros;
    for (const threshold of budget.warningThresholdPercents) {
      if (spent * 100n >= budget.caps.maximumCost.amountMicros * BigInt(threshold)) {
        const window = concreteWindow(budget.window, this.now());
        const key = `${budgetUid}\0${window?.startsAt?.toISOString() ?? "lifetime"}\0${threshold}`;
        if (!this.thresholdEvents.has(key)) {
          this.thresholdEvents.add(key);
          this.ledgerEvents.push(`BudgetThresholdReached:${key}`);
        }
      }
    }
  }
}

export function pageSnapshot<T>(rows: readonly T[], position: number, limit: number): { rows: T[]; next?: number } {
  if (limit <= 0) throw new UsageContractFault("InvalidPageSize");
  const page = rows.slice(position, position + limit);
  const next = position + page.length < rows.length ? position + page.length : undefined;
  return { rows: page, ...(next === undefined ? {} : { next }) };
}
