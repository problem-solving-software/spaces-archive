import { clone, create, toBinary, type MessageShape } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  MonetaryAmountSchema,
  TurnUsageSchema,
  UsageCapsSchema,
  type TurnUsage,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { AgentSession } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { AgentSessionSchema } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type { SQLiteBlob } from "./durable-host-security-utils.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import { readRequired } from "./durable-space-ledger-kernel.ts";
import {
  bytesEqual,
  compareTimestamps,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  errorMessage,
} from "./durable-space-ledger-support.ts";
import {
  canonicalHostUsagePricingBasis,
  estimateHostUsageCostMicros,
  isCanonicalIso4217Currency,
  type HostUsagePricingBasis,
  type HostUsagePricingCatalog,
} from "./host-usage-pricing.ts";

interface PricingPlanRow {
  readonly reservation_caps: SQLiteBlob;
  readonly pricing_basis_sha256: SQLiteBlob | null;
  readonly valid_before: SQLiteBlob | null;
}

interface IntelligencePricingExecutionRow {
  readonly agent_session_uid: string;
  readonly started_at: SQLiteBlob;
  readonly pricing_currency_ref: string | null;
  readonly pricing_basis_sha256: SQLiteBlob | null;
}

interface IntelligencePricingBindingRow {
  readonly harness_ref: string;
  readonly provider_ref: string;
  readonly model_ref: string;
  readonly currency_ref: string;
  readonly valid_from: SQLiteBlob;
  readonly valid_before: SQLiteBlob;
  readonly uncached_prompt_micros_per_million_tokens: SQLiteBlob;
  readonly cached_prompt_micros_per_million_tokens: SQLiteBlob;
  readonly completion_micros_per_million_tokens: SQLiteBlob;
  readonly policy_ref: string;
  readonly policy_revision_sha256: SQLiteBlob;
  readonly pricing_basis: SQLiteBlob;
  readonly pricing_basis_sha256: SQLiteBlob;
  readonly bound_at: SQLiteBlob;
}

function pricingPlan(database: Database, turnUid: string): PricingPlanRow {
  const row = database.query(
    `SELECT reservation_caps, pricing_basis_sha256, valid_before
     FROM dispatch_target_admission_plans WHERE turn_uid = ?`,
  ).get(turnUid) as PricingPlanRow | null;
  if (row === null) {
    throw new DurableLedgerInvariantError(
      "Intelligence pricing admission plan is incomplete",
    );
  }
  return row;
}

export function resolveIntelligenceTurnPricingBasis(
  database: Database,
  catalog: HostUsagePricingCatalog | undefined,
  turnUid: string,
  session: AgentSession,
  startedAt: MessageShape<typeof TimestampSchema>,
  pricingBasisSha256: Uint8Array | undefined,
): HostUsagePricingBasis | undefined {
  if (pricingBasisSha256 === undefined) return undefined;
  const row = pricingPlan(database, turnUid);
  if (
    row.pricing_basis_sha256 === null ||
    row.valid_before === null ||
    !bytesEqual(row.pricing_basis_sha256, pricingBasisSha256)
  ) {
    throw new DurableLedgerInvariantError(
      "Intelligence pricing admission plan is incomplete",
    );
  }
  const caps = decodeStoredCanonical(
    UsageCapsSchema,
    row.reservation_caps,
    "stored pricing reservation caps are invalid",
  );
  const maximumCost = caps.maximumCost;
  if (
    maximumCost === undefined ||
    !isCanonicalIso4217Currency(maximumCost.currencyRef) ||
    maximumCost.amountMicros <= 0n
  ) {
    throw new DurableLedgerInvariantError(
      "signed maximum_cost is not a canonical positive monetary amount",
    );
  }
  const validBefore = decodeStoredCanonical(
    TimestampSchema,
    row.valid_before,
    "stored pricing valid_before is invalid",
  );
  if (catalog === undefined) {
    throw new DurableLedgerInvariantError(
      "cost-capped lease has no trusted Host pricing catalog",
    );
  }
  let basis: HostUsagePricingBasis | undefined;
  try {
    basis = catalog.resolve({
      harnessRef: session.harnessRef,
      providerRef: session.providerRef,
      modelRef: session.modelRef,
      currencyRef: maximumCost.currencyRef,
      issuedAt: startedAt,
      expiresAt: validBefore,
    });
  } catch (error) {
    throw new DurableLedgerInvariantError(
      `trusted Host pricing lookup failed: ${errorMessage(error)}`,
    );
  }
  if (basis === undefined) {
    throw new DurableLedgerInvariantError(
      "cost-capped lease has no deterministic price in its currency",
    );
  }
  if (!bytesEqual(basis.sha256, pricingBasisSha256)) {
    throw new DurableLedgerInvariantError(
      "ExecutionLease pricing differs from its Budget admission plan",
    );
  }
  return basis;
}

export function insertIntelligenceTurnPricingBinding(
  database: Database,
  turnUid: string,
  basis: HostUsagePricingBasis | undefined,
  boundAt: MessageShape<typeof TimestampSchema>,
): void {
  if (basis === undefined) return;
  database.query(
    `INSERT INTO intelligence_turn_pricing_bindings(
       turn_uid, harness_ref, provider_ref, model_ref, currency_ref,
       valid_from, valid_before,
       uncached_prompt_micros_per_million_tokens,
       cached_prompt_micros_per_million_tokens,
       completion_micros_per_million_tokens, policy_ref,
       policy_revision_sha256, pricing_basis, pricing_basis_sha256, bound_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    turnUid,
    basis.harnessRef,
    basis.providerRef,
    basis.modelRef,
    basis.currencyRef,
    toBinary(TimestampSchema, basis.validFrom, { writeUnknownFields: false }),
    toBinary(TimestampSchema, basis.validBefore, { writeUnknownFields: false }),
    encodeSequence(basis.uncachedPromptMicrosPerMillionTokens),
    encodeSequence(basis.cachedPromptMicrosPerMillionTokens),
    encodeSequence(basis.completionMicrosPerMillionTokens),
    basis.policyRef,
    basis.policyRevisionSha256,
    basis.canonicalBytes,
    basis.sha256,
    toBinary(TimestampSchema, boundAt, { writeUnknownFields: false }),
  );
}

export function readIntelligenceTurnPricingBinding(
  database: Database,
  turnUid: string,
): HostUsagePricingBasis | undefined {
  const execution = database.query(
    `SELECT agent_session_uid, started_at, pricing_currency_ref,
            pricing_basis_sha256
     FROM intelligence_turn_executions WHERE turn_uid = ?`,
  ).get(turnUid) as IntelligencePricingExecutionRow | null;
  if (execution === null) {
    throw new DurableLedgerInvariantError(
      "Intelligence pricing execution disappeared",
    );
  }
  const row = database.query(
    `SELECT harness_ref, provider_ref, model_ref, currency_ref,
            valid_from, valid_before,
            uncached_prompt_micros_per_million_tokens,
            cached_prompt_micros_per_million_tokens,
            completion_micros_per_million_tokens, policy_ref,
            policy_revision_sha256, pricing_basis,
            pricing_basis_sha256, bound_at
     FROM intelligence_turn_pricing_bindings WHERE turn_uid = ?`,
  ).get(turnUid) as IntelligencePricingBindingRow | null;
  if (row === null) {
    if (
      execution.pricing_currency_ref !== null ||
      execution.pricing_basis_sha256 !== null
    ) {
      throw new DurableLedgerInvariantError(
        "Intelligence Turn lost its durable pricing binding",
      );
    }
    return undefined;
  }
  if (
    execution.pricing_currency_ref === null ||
    execution.pricing_basis_sha256 === null
  ) {
    throw new DurableLedgerInvariantError(
      "Intelligence Turn pricing disposition conflicts with its binding",
    );
  }
  const session = readRequired(
    database,
    "agent_sessions",
    "agent_session_uid",
    execution.agent_session_uid,
    AgentSessionSchema,
  );
  const startedAt = decodeStoredCanonical(
    TimestampSchema,
    execution.started_at,
    "stored Intelligence start is invalid",
  );
  const validFrom = decodeStoredCanonical(
    TimestampSchema,
    row.valid_from,
    "stored pricing valid_from is invalid",
  );
  const validBefore = decodeStoredCanonical(
    TimestampSchema,
    row.valid_before,
    "stored pricing valid_before is invalid",
  );
  const boundAt = decodeStoredCanonical(
    TimestampSchema,
    row.bound_at,
    "stored pricing bound_at is invalid",
  );
  const fields = {
    harnessRef: row.harness_ref,
    providerRef: row.provider_ref,
    modelRef: row.model_ref,
    currencyRef: row.currency_ref,
    validFrom,
    validBefore,
    uncachedPromptMicrosPerMillionTokens: decodeSequence(
      row.uncached_prompt_micros_per_million_tokens,
    ),
    cachedPromptMicrosPerMillionTokens: decodeSequence(
      row.cached_prompt_micros_per_million_tokens,
    ),
    completionMicrosPerMillionTokens: decodeSequence(
      row.completion_micros_per_million_tokens,
    ),
    policyRef: row.policy_ref,
    policyRevisionSha256: Uint8Array.from(row.policy_revision_sha256),
  };
  let canonical: Uint8Array;
  try {
    canonical = canonicalHostUsagePricingBasis(fields);
  } catch (error) {
    throw new DurableLedgerInvariantError(
      `stored Intelligence pricing binding is invalid: ${errorMessage(error)}`,
    );
  }
  const digest = createHash("sha256").update(canonical).digest();
  const plan = pricingPlan(database, turnUid);
  const planValidBefore = plan.valid_before === null
    ? undefined
    : decodeStoredCanonical(
      TimestampSchema,
      plan.valid_before,
      "stored pricing valid_before is invalid",
    );
  if (
    fields.harnessRef !== session.harnessRef ||
    fields.providerRef !== session.providerRef ||
    fields.modelRef !== session.modelRef ||
    fields.currencyRef !== execution.pricing_currency_ref ||
    compareTimestamps(validFrom, startedAt) > 0 ||
    compareTimestamps(startedAt, validBefore) >= 0 ||
    compareTimestamps(boundAt, startedAt) !== 0 ||
    planValidBefore === undefined ||
    compareTimestamps(validBefore, planValidBefore) !== 0 ||
    plan.pricing_basis_sha256 === null ||
    !bytesEqual(canonical, row.pricing_basis) ||
    !bytesEqual(digest, row.pricing_basis_sha256) ||
    !bytesEqual(digest, execution.pricing_basis_sha256) ||
    !bytesEqual(digest, plan.pricing_basis_sha256)
  ) {
    throw new DurableLedgerInvariantError(
      "stored Intelligence pricing binding lost its immutable Turn mirror",
    );
  }
  return {
    ...fields,
    canonicalBytes: canonical,
    sha256: Uint8Array.from(digest),
  };
}

export function priceIntelligenceTurnUsage(
  usage: TurnUsage,
  basis: HostUsagePricingBasis | undefined,
): TurnUsage {
  if (basis === undefined) return clone(TurnUsageSchema, usage);
  let amountMicros: bigint;
  try {
    amountMicros = estimateHostUsageCostMicros(basis, usage);
  } catch (error) {
    throw new DurableLedgerInvariantError(
      `Host-estimated usage cost failed: ${errorMessage(error)}`,
    );
  }
  return create(TurnUsageSchema, {
    promptTokenCount: usage.promptTokenCount,
    completionTokenCount: usage.completionTokenCount,
    ...(usage.cachedPromptTokenCount === undefined
      ? {}
      : { cachedPromptTokenCount: usage.cachedPromptTokenCount }),
    cost: create(MonetaryAmountSchema, {
      currencyRef: basis.currencyRef,
      amountMicros,
    }),
  });
}
