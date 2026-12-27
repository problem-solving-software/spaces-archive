import { describe, expect, test } from "bun:test";
import {
  captureResumedCodexTokenUsageBaseline,
  normalizeResumedCodexTokenUsage,
  normalizeFreshCodexTokenUsage,
} from "./codex-token-usage.ts";

describe("pinned fresh-thread Codex token usage", () => {
  test("maps total usage with explicit cached-zero presence and stable evidence", () => {
    const first = normalizeFreshCodexTokenUsage(
      notification(),
      "codex-thread",
      "codex-turn",
    );
    const replay = normalizeFreshCodexTokenUsage(
      notification({ modelContextWindow: null }),
      "codex-thread",
      "codex-turn",
      first.leaseCumulativeUsage,
    );
    expect(first.leaseCumulativeUsage).toEqual({
      $typeName: "spaces.v1.TurnUsage",
      promptTokenCount: 70n,
      completionTokenCount: 30n,
      cachedPromptTokenCount: 0n,
    });
    expect(first.sourceEvidenceSha256).toHaveLength(32);
    expect(first.idempotencyKey).toMatch(/^codex-usage:[0-9a-f]{64}$/);
    expect(replay).toMatchObject({
      duplicate: true,
      idempotencyKey: first.idempotencyKey,
      sourceEvidenceSha256: first.sourceEvidenceSha256,
    });
  });

  test("maps cached prompt tokens without double-counting reasoning output", () => {
    const result = normalizeFreshCodexTokenUsage(
      notification({
        total: breakdown({
          inputTokens: 90,
          cachedInputTokens: 40,
          outputTokens: 50,
          reasoningOutputTokens: 20,
          totalTokens: 140,
        }),
      }),
      "codex-thread",
      "codex-turn",
    );
    expect(result.leaseCumulativeUsage).toMatchObject({
      promptTokenCount: 90n,
      completionTokenCount: 50n,
      cachedPromptTokenCount: 40n,
    });
  });

  test("accepts a componentwise increase and rejects a regression", () => {
    const first = normalizeFreshCodexTokenUsage(
      notification(),
      "codex-thread",
      "codex-turn",
    );
    const increased = normalizeFreshCodexTokenUsage(
      notification({
        total: breakdown({
          inputTokens: 80,
          outputTokens: 40,
          totalTokens: 120,
        }),
      }),
      "codex-thread",
      "codex-turn",
      first.leaseCumulativeUsage,
    );
    expect(increased.duplicate).toBe(false);
    expect(() => normalizeFreshCodexTokenUsage(
      notification({
        last: breakdown({
          inputTokens: 60,
          outputTokens: 30,
          totalTokens: 90,
        }),
        total: breakdown({
          inputTokens: 69,
          outputTokens: 40,
          totalTokens: 109,
        }),
      }),
      "codex-thread",
      "codex-turn",
      increased.leaseCumulativeUsage,
    )).toThrow("HARNESS_USAGE_REGRESSION");
  });

  test.each([
    ["wrong thread", notification({ threadId: "other" }), "HARNESS_USAGE_CORRELATION_MISMATCH"],
    ["wrong turn", notification({ turnId: "other" }), "HARNESS_USAGE_CORRELATION_MISMATCH"],
    ["missing total", notification({ tokenUsage: { last: breakdown() } }), "HARNESS_USAGE_INVALID"],
    ["extra field", notification({ extra: true }), "HARNESS_USAGE_INVALID"],
    ["negative", notification({
      total: breakdown({ inputTokens: -1, totalTokens: 29 }),
    }), "HARNESS_USAGE_INVALID"],
    ["unsafe", notification({
      total: breakdown({
        inputTokens: Number.MAX_SAFE_INTEGER + 1,
        totalTokens: Number.MAX_SAFE_INTEGER + 1,
      }),
    }), "HARNESS_USAGE_INVALID"],
    ["cached exceeds input", notification({
      total: breakdown({ cachedInputTokens: 71 }),
    }), "HARNESS_USAGE_INVALID"],
    ["reasoning exceeds output", notification({
      total: breakdown({ reasoningOutputTokens: 31 }),
    }), "HARNESS_USAGE_INVALID"],
    ["wrong total", notification({
      total: breakdown({ totalTokens: 101 }),
    }), "HARNESS_USAGE_INVALID"],
    ["cache write unsupported", notification({
      total: breakdown({ cacheWriteInputTokens: 1 }),
    }), "HARNESS_USAGE_INVALID"],
    ["last exceeds total", notification({
      last: breakdown({ inputTokens: 71, totalTokens: 101 }),
    }), "HARNESS_USAGE_INVALID"],
    ["invalid context window", notification({
      modelContextWindow: -1,
    }), "HARNESS_USAGE_INVALID"],
  ])("fails closed on %s", (_name, value, code) => {
    expect(() => normalizeFreshCodexTokenUsage(
      value,
      "codex-thread",
      "codex-turn",
    )).toThrow(code);
  });
});

describe("pinned resumed-thread Codex token usage", () => {
  test("captures a zero-charge baseline and subtracts it from later cumulative totals", () => {
    const baseline = captureResumedCodexTokenUsageBaseline(
      notification({ turnId: "codex-prior-turn" }),
      "codex-thread",
      "codex-prior-turn",
    );
    expect(baseline.leaseCumulativeUsage).toEqual({
      $typeName: "spaces.v1.TurnUsage",
      promptTokenCount: 0n,
      completionTokenCount: 0n,
      cachedPromptTokenCount: 0n,
    });
    expect(Buffer.from(baseline.sourceEvidenceSha256).toString("hex")).toBe(
      // v2 evidence framing: domain, 0.153.4 version/schema tuple, thread/turn,
      // provider cumulative (70/30/0), repeated baseline, then lease zero.
      "7afac790b847e2b006ff9de1370dcf1cd6ff32b791b81f5ad9d7394f097daa6a",
    );

    const current = normalizeResumedCodexTokenUsage(
      notification({
        total: breakdown({
          inputTokens: 90,
          cachedInputTokens: 10,
          outputTokens: 45,
          reasoningOutputTokens: 15,
          totalTokens: 135,
        }),
        last: breakdown({
          inputTokens: 20,
          cachedInputTokens: 10,
          outputTokens: 15,
          reasoningOutputTokens: 5,
          totalTokens: 35,
        }),
      }),
      "codex-thread",
      "codex-turn",
      baseline,
    );
    expect(current.leaseCumulativeUsage).toEqual({
      $typeName: "spaces.v1.TurnUsage",
      promptTokenCount: 20n,
      completionTokenCount: 15n,
      cachedPromptTokenCount: 10n,
    });
    expect(Buffer.from(current.sourceEvidenceSha256).toString("hex")).toBe(
      // Same v2 framing with provider 90/45/10, baseline 70/30/0, lease 20/15/10.
      "360782deeef5baeb68db43fe7c06186f468501bc3049918a83ef4a84cffee9fd",
    );
    expect(current.idempotencyKey).not.toBe(baseline.idempotencyKey);
  });

  test("rejects provider totals below the durable baseline and lease-local regression", () => {
    const baseline = captureResumedCodexTokenUsageBaseline(
      notification({ turnId: "codex-prior-turn" }),
      "codex-thread",
      "codex-prior-turn",
    );
    expect(() => normalizeResumedCodexTokenUsage(
      notification({
        total: breakdown({ inputTokens: 69, totalTokens: 99 }),
        last: breakdown({ inputTokens: 60, totalTokens: 90 }),
      }),
      "codex-thread",
      "codex-turn",
      baseline,
    )).toThrow("HARNESS_USAGE_REGRESSION");

    const increased = normalizeResumedCodexTokenUsage(
      notification({
        total: breakdown({ inputTokens: 80, outputTokens: 40, totalTokens: 120 }),
        last: breakdown({ inputTokens: 10, outputTokens: 10, totalTokens: 20 }),
      }),
      "codex-thread",
      "codex-turn",
      baseline,
    );
    expect(() => normalizeResumedCodexTokenUsage(
      notification({
        total: breakdown({ inputTokens: 79, outputTokens: 40, totalTokens: 119 }),
        last: breakdown({ inputTokens: 9, outputTokens: 10, totalTokens: 19 }),
      }),
      "codex-thread",
      "codex-turn",
      baseline,
      increased,
    )).toThrow("HARNESS_USAGE_REGRESSION");
  });
});

function notification(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    threadId: overrides.threadId ?? "codex-thread",
    turnId: overrides.turnId ?? "codex-turn",
    tokenUsage: Object.hasOwn(overrides, "tokenUsage")
      ? overrides.tokenUsage
      : {
      last: overrides.last ?? breakdown(),
      total: overrides.total ?? breakdown(),
      ...(Object.hasOwn(overrides, "modelContextWindow")
        ? { modelContextWindow: overrides.modelContextWindow }
        : {}),
      },
    ...(Object.hasOwn(overrides, "extra") ? { extra: overrides.extra } : {}),
  };
}

function breakdown(
  overrides: Record<string, number> = {},
): Record<string, number> {
  return {
    inputTokens: 70,
    cachedInputTokens: 0,
    outputTokens: 30,
    reasoningOutputTokens: 10,
    totalTokens: 100,
    ...overrides,
  };
}
