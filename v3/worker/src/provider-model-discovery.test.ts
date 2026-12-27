import { expect, test } from "bun:test";
import { discoverCodexModels } from "./provider-model-discovery.ts";

const model = (ref: string, extra = {}) => ({ model: ref, displayName: ref, hidden: false,
  isDefault: false, inputModalities: ["text"], supportedReasoningEfforts: [{ reasoningEffort: "low" }],
  defaultReasoningEffort: "low", ...extra });

test("uses the provider model identity and bounded pagination, excludes hidden/non-text", async () => {
  const requests: unknown[] = [];
  const pages = [
    { data: [model("chosen", { id: "row-key", isDefault: true,
      supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
      defaultReasoningEffort: "low" }), model("hidden", { hidden: true })], nextCursor: "next" },
    { data: [model("image", { inputModalities: ["image"] }), model("second")], nextCursor: null },
  ];
  const result = await discoverCodexModels(async (method, params) => { requests.push({ method, params }); return pages.shift(); });
  expect(result.models.map(value => value.modelRef)).toEqual(["chosen", "second"]);
  expect(result.models[0]?.providerRef).toBe("openai");
  expect(result.models[0]?.recommended).toBe(true);
  expect(result.models[0]?.reasoningEffortRefs).toEqual(["low", "high"]);
  expect(result.models[0]?.defaultReasoningEffortRef).toBe("low");
  expect(requests).toEqual([
    { method: "model/list", params: { limit: 64, includeHidden: false } },
    { method: "model/list", params: { limit: 64, includeHidden: false, cursor: "next" } },
  ]);
});

test("rejects malformed, duplicate, unsafe and over-bound catalogues without partial data", async () => {
  for (const data of [[model("same"), model("same")], [model("bad\nref")],
    [model("ok", { displayName: "\u001b[2J" })], Array.from({ length: 65 }, (_, i) => model(`m${i}`)), [null]]) {
    expect(await discoverCodexModels(async () => ({ data, nextCursor: null }))).toEqual({
      models: [], modelCatalogueErrorRef: "provider.models_unavailable",
    });
  }
});

test("rejects malformed or over-limit advertised reasoning efforts", async () => {
  for (const efforts of [Array.from({ length: 17 }, (_, i) => ({ reasoningEffort: `e${i}` })),
    [{ reasoningEffort: "" }], [{ reasoningEffort: "not printable\n" }],
    Array.from({ length: 1 }, () => ({ reasoningEffort: "x".repeat(33) }))]) {
    expect(await discoverCodexModels(async () => ({ data: [model("m", {
      supportedReasoningEfforts: efforts, defaultReasoningEffort: efforts[0]?.reasoningEffort ?? "",
    })], nextCursor: null }))).toEqual({
      models: [], modelCatalogueErrorRef: "provider.models_unavailable",
    });
  }
});

test("bounds repeated cursors and a pending provider without inventing defaults", async () => {
  let calls = 0;
  const loop = await discoverCodexModels(async () => ({ data: [model(`m${calls++}`)], nextCursor: "same" }));
  expect(loop.models).toEqual([]);
  expect(calls).toBe(2);
  expect((await discoverCodexModels(() => new Promise(() => {}), 5)).modelCatalogueErrorRef)
    .toBe("provider.models_unavailable");
});
