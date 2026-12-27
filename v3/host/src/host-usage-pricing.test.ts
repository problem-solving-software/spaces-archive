import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  estimateHostUsageCostMicros,
  HostUsagePricingCatalog,
  type HostUsagePriceEntryInput,
} from "./host-usage-pricing.ts";

function ts(seconds: bigint, nanos = 0) {
  return create(TimestampSchema, { seconds, nanos });
}

function entry(
  overrides: Partial<HostUsagePriceEntryInput> = {},
): HostUsagePriceEntryInput {
  return {
    harnessRef: "harness.test",
    providerRef: "provider.test",
    modelRef: "model.test",
    currencyRef: "USD",
    validFrom: ts(100n),
    validBefore: ts(200n),
    uncachedPromptMicrosPerMillionTokens: 1_000_000n,
    cachedPromptMicrosPerMillionTokens: 250_000n,
    completionMicrosPerMillionTokens: 2_000_000n,
    policyRef: "pricing.test/v1",
    policyRevisionSha256: new Uint8Array(32).fill(4),
    ...overrides,
  };
}

describe("trusted Host usage pricing", () => {
  test("canonicalizes catalogs independently of input order", () => {
    const usd = entry();
    const eur = entry({
      currencyRef: "EUR",
      policyRevisionSha256: new Uint8Array(32).fill(5),
    });
    expect(new HostUsagePricingCatalog({ entries: [usd, eur] }).sha256)
      .toEqual(new HostUsagePricingCatalog({ entries: [eur, usd] }).sha256);
    expect(() => new HostUsagePricingCatalog({
      entries: [entry({ currencyRef: "ZZZ" })],
    })).toThrow("ISO 4217");
  });

  test("selects one exact full-interval quote and fails ambiguity closed", () => {
    const catalog = new HostUsagePricingCatalog({ entries: [entry()] });
    expect(catalog.resolve({
      harnessRef: "harness.test",
      providerRef: "provider.test",
      modelRef: "model.test",
      currencyRef: "USD",
      issuedAt: ts(100n),
      expiresAt: ts(200n),
    })?.currencyRef).toBe("USD");
    expect(catalog.resolve({
      harnessRef: "harness.test",
      providerRef: "provider.test",
      modelRef: "model.test",
      currencyRef: "USD",
      issuedAt: ts(99n, 999_999_999),
      expiresAt: ts(199n),
    })).toBeUndefined();
    expect(catalog.resolve({
      harnessRef: "harness.test",
      providerRef: "provider.test",
      modelRef: "model.test",
      currencyRef: "USD",
      issuedAt: ts(100n),
      expiresAt: ts(200n, 1),
    })).toBeUndefined();

    const ambiguous = new HostUsagePricingCatalog({
      entries: [
        entry(),
        entry({
          validFrom: ts(90n),
          validBefore: ts(210n),
          policyRevisionSha256: new Uint8Array(32).fill(6),
        }),
      ],
    });
    expect(() => ambiguous.resolve({
      harnessRef: "harness.test",
      providerRef: "provider.test",
      modelRef: "model.test",
      currencyRef: "USD",
      issuedAt: ts(100n),
      expiresAt: ts(200n),
    })).toThrow("ambiguous");
  });

  test("prices cumulative tokens with conservative ceil and cached-token rates", () => {
    const basis = new HostUsagePricingCatalog({
      entries: [entry({
        uncachedPromptMicrosPerMillionTokens: 1n,
        cachedPromptMicrosPerMillionTokens: 2n,
        completionMicrosPerMillionTokens: 3n,
      })],
    }).resolve({
      harnessRef: "harness.test",
      providerRef: "provider.test",
      modelRef: "model.test",
      currencyRef: "USD",
      issuedAt: ts(100n),
      expiresAt: ts(150n),
    })!;
    expect(estimateHostUsageCostMicros(basis, {
      promptTokenCount: 0n,
      completionTokenCount: 0n,
    })).toBe(0n);
    expect(estimateHostUsageCostMicros(basis, {
      promptTokenCount: 10n,
      cachedPromptTokenCount: 4n,
      completionTokenCount: 2n,
    })).toBe(1n);
    expect(estimateHostUsageCostMicros(basis, {
      promptTokenCount: 1_000_000n,
      cachedPromptTokenCount: 500_000n,
      completionTokenCount: 1_000_000n,
    })).toBe(5n);
    expect(() => estimateHostUsageCostMicros(basis, {
      promptTokenCount: 3n,
      cachedPromptTokenCount: 4n,
      completionTokenCount: 0n,
    })).toThrow("canonical token bounds");
  });

  test("prices full cumulative usage before subtraction and enforces int64", () => {
    const basis = new HostUsagePricingCatalog({
      entries: [entry({
        uncachedPromptMicrosPerMillionTokens: 500_000n,
        cachedPromptMicrosPerMillionTokens: 500_000n,
        completionMicrosPerMillionTokens: 0n,
      })],
    }).resolve({
      harnessRef: "harness.test",
      providerRef: "provider.test",
      modelRef: "model.test",
      issuedAt: ts(100n),
      expiresAt: ts(150n),
    })!;
    const first = estimateHostUsageCostMicros(basis, {
      promptTokenCount: 1n,
      completionTokenCount: 0n,
    });
    const final = estimateHostUsageCostMicros(basis, {
      promptTokenCount: 2n,
      completionTokenCount: 0n,
    });
    expect(first).toBe(1n);
    expect(final - first).toBe(0n);
    expect(final).toBe(1n);

    const overflowBasis = {
      ...basis,
      uncachedPromptMicrosPerMillionTokens: (1n << 64n) - 1n,
    };
    expect(() => estimateHostUsageCostMicros(overflowBasis, {
      promptTokenCount: (1n << 64n) - 1n,
      completionTokenCount: 0n,
    })).toThrow("overflowed int64");
  });
});
