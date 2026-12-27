import { create, type MessageShape } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { createHash } from "node:crypto";

const DOMAIN = "spaces.host-usage-pricing-basis/v1";
const CATALOG_DOMAIN = "spaces.host-usage-pricing-catalog/v1";
const TOKEN_RATE_QUANTUM = 1_000_000n;
const MAX_INT64 = (1n << 63n) - 1n;
const MAX_UINT64 = (1n << 64n) - 1n;
const UTF8 = new TextEncoder();
const ISO_4217_CURRENCIES = new Set(Intl.supportedValuesOf("currency"));

export interface HostUsagePriceEntryInput {
  readonly harnessRef: string;
  readonly providerRef: string;
  readonly modelRef: string;
  readonly currencyRef: string;
  readonly validFrom: MessageShape<typeof TimestampSchema>;
  readonly validBefore: MessageShape<typeof TimestampSchema>;
  readonly uncachedPromptMicrosPerMillionTokens: bigint;
  readonly cachedPromptMicrosPerMillionTokens: bigint;
  readonly completionMicrosPerMillionTokens: bigint;
  readonly policyRef: string;
  readonly policyRevisionSha256: Uint8Array;
}

export interface HostUsagePricingCatalogInput {
  readonly entries: readonly HostUsagePriceEntryInput[];
}

export interface HostUsagePricingBasis {
  readonly harnessRef: string;
  readonly providerRef: string;
  readonly modelRef: string;
  readonly currencyRef: string;
  readonly validFrom: MessageShape<typeof TimestampSchema>;
  readonly validBefore: MessageShape<typeof TimestampSchema>;
  readonly uncachedPromptMicrosPerMillionTokens: bigint;
  readonly cachedPromptMicrosPerMillionTokens: bigint;
  readonly completionMicrosPerMillionTokens: bigint;
  readonly policyRef: string;
  readonly policyRevisionSha256: Uint8Array;
  readonly canonicalBytes: Uint8Array;
  readonly sha256: Uint8Array;
}

interface CanonicalEntry extends Omit<
  HostUsagePricingBasis,
  "canonicalBytes" | "sha256"
> {
  readonly canonicalBytes: Uint8Array;
  readonly sha256: Uint8Array;
}

export class HostUsagePricingCatalog {
  readonly #entries: readonly CanonicalEntry[];
  readonly #sha256: Uint8Array;

  constructor(input: HostUsagePricingCatalogInput) {
    const entries = input.entries.map(canonicalizeEntry);
    const ordered = [...entries].sort((left, right) =>
      compareBytes(left.canonicalBytes, right.canonicalBytes)
    );
    for (let index = 1; index < ordered.length; index += 1) {
      if (compareBytes(ordered[index - 1]!.canonicalBytes, ordered[index]!.canonicalBytes) === 0) {
        throw new Error("Host pricing catalog contains a duplicate entry");
      }
    }
    this.#entries = Object.freeze(ordered);
    this.#sha256 = sha256(frame([
      UTF8.encode(CATALOG_DOMAIN),
      ...ordered.map((entry) => entry.canonicalBytes),
    ]));
  }

  get sha256(): Uint8Array {
    return Uint8Array.from(this.#sha256);
  }

  resolve(input: {
    readonly harnessRef: string;
    readonly providerRef: string;
    readonly modelRef: string;
    readonly issuedAt: MessageShape<typeof TimestampSchema>;
    readonly expiresAt: MessageShape<typeof TimestampSchema>;
    readonly currencyRef?: string;
  }): HostUsagePricingBasis | undefined {
    validateRef(input.harnessRef, "harness_ref");
    validateRef(input.providerRef, "provider_ref");
    validateRef(input.modelRef, "model_ref");
    validateTimestamp(input.issuedAt, "issued_at");
    validateTimestamp(input.expiresAt, "expires_at");
    if (compareTimestamp(input.issuedAt, input.expiresAt) >= 0) {
      throw new Error("Host pricing lookup interval is empty or reversed");
    }
    if (input.currencyRef !== undefined) validateCurrency(input.currencyRef);
    const matches = this.#entries.filter((entry) =>
      entry.harnessRef === input.harnessRef &&
      entry.providerRef === input.providerRef &&
      entry.modelRef === input.modelRef &&
      (input.currencyRef === undefined || entry.currencyRef === input.currencyRef) &&
      compareTimestamp(entry.validFrom, input.issuedAt) <= 0 &&
      compareTimestamp(input.expiresAt, entry.validBefore) <= 0
    );
    if (matches.length === 0) return undefined;
    if (matches.length !== 1) {
      throw new Error("Host pricing lookup is ambiguous");
    }
    return cloneBasis(matches[0]!);
  }
}

export function canonicalHostUsagePricingBasis(
  input: Omit<
    HostUsagePricingBasis,
    "canonicalBytes" | "sha256"
  >,
): Uint8Array {
  validateRef(input.harnessRef, "harness_ref");
  validateRef(input.providerRef, "provider_ref");
  validateRef(input.modelRef, "model_ref");
  validateCurrency(input.currencyRef);
  validateTimestamp(input.validFrom, "valid_from");
  validateTimestamp(input.validBefore, "valid_before");
  if (compareTimestamp(input.validFrom, input.validBefore) >= 0) {
    throw new Error("Host pricing validity interval is empty or reversed");
  }
  validateRate(input.uncachedPromptMicrosPerMillionTokens, "uncached prompt rate");
  validateRate(input.cachedPromptMicrosPerMillionTokens, "cached prompt rate");
  validateRate(input.completionMicrosPerMillionTokens, "completion rate");
  validateRef(input.policyRef, "policy_ref");
  if (input.policyRevisionSha256.byteLength !== 32) {
    throw new Error("Host pricing policy revision digest must be 32 bytes");
  }
  return frame([
    UTF8.encode(DOMAIN),
    UTF8.encode(input.harnessRef),
    UTF8.encode(input.providerRef),
    UTF8.encode(input.modelRef),
    UTF8.encode(input.currencyRef),
    encodeTimestamp(input.validFrom),
    encodeTimestamp(input.validBefore),
    encodeUint64(input.uncachedPromptMicrosPerMillionTokens),
    encodeUint64(input.cachedPromptMicrosPerMillionTokens),
    encodeUint64(input.completionMicrosPerMillionTokens),
    UTF8.encode(input.policyRef),
    input.policyRevisionSha256,
  ]);
}

export function estimateHostUsageCostMicros(
  basis: Pick<
    HostUsagePricingBasis,
    | "uncachedPromptMicrosPerMillionTokens"
    | "cachedPromptMicrosPerMillionTokens"
    | "completionMicrosPerMillionTokens"
  >,
  usage: {
    readonly promptTokenCount: bigint;
    readonly completionTokenCount: bigint;
    readonly cachedPromptTokenCount?: bigint | undefined;
  },
): bigint {
  const cached = usage.cachedPromptTokenCount ?? 0n;
  if (
    usage.promptTokenCount < 0n ||
    usage.promptTokenCount > MAX_UINT64 ||
    usage.completionTokenCount < 0n ||
    usage.completionTokenCount > MAX_UINT64 ||
    cached < 0n ||
    cached > usage.promptTokenCount
  ) {
    throw new Error("Host pricing usage is outside canonical token bounds");
  }
  const numerator =
    (usage.promptTokenCount - cached) *
      basis.uncachedPromptMicrosPerMillionTokens +
    cached * basis.cachedPromptMicrosPerMillionTokens +
    usage.completionTokenCount * basis.completionMicrosPerMillionTokens;
  const amount = numerator === 0n
    ? 0n
    : (numerator + TOKEN_RATE_QUANTUM - 1n) / TOKEN_RATE_QUANTUM;
  if (amount > MAX_INT64) {
    throw new Error("Host-estimated usage cost overflowed int64");
  }
  return amount;
}

export function isCanonicalIso4217Currency(value: string): boolean {
  return /^[A-Z]{3}$/.test(value) && ISO_4217_CURRENCIES.has(value);
}

function canonicalizeEntry(input: HostUsagePriceEntryInput): CanonicalEntry {
  const fields = {
    harnessRef: input.harnessRef,
    providerRef: input.providerRef,
    modelRef: input.modelRef,
    currencyRef: input.currencyRef,
    validFrom: cloneTimestamp(input.validFrom),
    validBefore: cloneTimestamp(input.validBefore),
    uncachedPromptMicrosPerMillionTokens:
      input.uncachedPromptMicrosPerMillionTokens,
    cachedPromptMicrosPerMillionTokens:
      input.cachedPromptMicrosPerMillionTokens,
    completionMicrosPerMillionTokens: input.completionMicrosPerMillionTokens,
    policyRef: input.policyRef,
    policyRevisionSha256: Uint8Array.from(input.policyRevisionSha256),
  };
  const canonicalBytes = canonicalHostUsagePricingBasis(fields);
  return Object.freeze({
    ...fields,
    validFrom: Object.freeze(fields.validFrom),
    validBefore: Object.freeze(fields.validBefore),
    policyRevisionSha256: Uint8Array.from(fields.policyRevisionSha256),
    canonicalBytes,
    sha256: sha256(canonicalBytes),
  });
}

function cloneBasis(
  entry: CanonicalEntry,
): HostUsagePricingBasis {
  return {
    ...entry,
    validFrom: cloneTimestamp(entry.validFrom),
    validBefore: cloneTimestamp(entry.validBefore),
    policyRevisionSha256: Uint8Array.from(entry.policyRevisionSha256),
    canonicalBytes: Uint8Array.from(entry.canonicalBytes),
    sha256: Uint8Array.from(entry.sha256),
  };
}

function validateRef(value: string, label: string): void {
  if (value.length === 0 || UTF8.encode(value).byteLength === 0) {
    throw new Error(`Host pricing ${label} must not be empty`);
  }
}

function validateCurrency(value: string): void {
  if (!isCanonicalIso4217Currency(value)) {
    throw new Error("Host pricing currency_ref must be a canonical ISO 4217 code");
  }
}

function validateRate(value: bigint, label: string): void {
  if (value < 0n || value > MAX_UINT64) {
    throw new Error(`Host pricing ${label} is outside uint64`);
  }
}

function validateTimestamp(
  value: MessageShape<typeof TimestampSchema>,
  label: string,
): void {
  if (
    value.seconds < -62_135_596_800n ||
    value.seconds > 253_402_300_799n ||
    value.nanos < 0 ||
    value.nanos > 999_999_999
  ) {
    throw new Error(`Host pricing ${label} is invalid`);
  }
}

function compareTimestamp(
  left: MessageShape<typeof TimestampSchema>,
  right: MessageShape<typeof TimestampSchema>,
): number {
  return left.seconds < right.seconds
    ? -1
    : left.seconds > right.seconds
    ? 1
    : left.nanos - right.nanos;
}

function cloneTimestamp(
  value: MessageShape<typeof TimestampSchema>,
): MessageShape<typeof TimestampSchema> {
  return create(TimestampSchema, { seconds: value.seconds, nanos: value.nanos });
}

function encodeTimestamp(value: MessageShape<typeof TimestampSchema>): Uint8Array {
  const bytes = new Uint8Array(12);
  const view = new DataView(bytes.buffer);
  view.setBigInt64(0, value.seconds, false);
  view.setUint32(8, value.nanos, false);
  return bytes;
}

function encodeUint64(value: bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, false);
  return bytes;
}

function frame(fields: readonly Uint8Array[]): Uint8Array {
  const size = fields.reduce((total, field) => total + 4 + field.byteLength, 0);
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  let offset = 0;
  for (const field of fields) {
    view.setUint32(offset, field.byteLength, false);
    offset += 4;
    bytes.set(field, offset);
    offset += field.byteLength;
  }
  return bytes;
}

function sha256(bytes: Uint8Array): Uint8Array {
  return Uint8Array.from(createHash("sha256").update(bytes).digest());
}

function compareBytes(left: Uint8Array, right: Uint8Array): number {
  const length = Math.min(left.byteLength, right.byteLength);
  for (let index = 0; index < length; index += 1) {
    const delta = left[index]! - right[index]!;
    if (delta !== 0) return delta;
  }
  return left.byteLength - right.byteLength;
}
