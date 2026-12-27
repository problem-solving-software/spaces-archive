import { create } from "@bufbuild/protobuf";
import { expect, test } from "bun:test";
import { ModelDescriptorSchema } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { claudeCodeModelCatalogue, copyProviderModelCatalogue, validProviderModelCatalogue } from "./provider-model-catalogue.ts";

test("catalogue validation and copying retain bounded reasoning effort metadata", () => {
  const catalogue = { models: [create(ModelDescriptorSchema, {
    providerRef: "openai", modelRef: "m", displayName: "M", reasoningEffortRefs: ["low"],
    defaultReasoningEffortRef: "low",
  })] };
  expect(validProviderModelCatalogue(catalogue, "openai")).toBe(true);
  expect(copyProviderModelCatalogue(catalogue).models[0]?.reasoningEffortRefs).toEqual(["low"]);
  expect(validProviderModelCatalogue({ models: [create(ModelDescriptorSchema, {
    providerRef: "openai", modelRef: "m", displayName: "M", reasoningEffortRefs: ["x".repeat(33)],
  })] }, "openai")).toBe(false);
});

test("Claude catalogue advertises no reasoning efforts", () => {
  expect(claudeCodeModelCatalogue().models.every(model =>
    model.reasoningEffortRefs.length === 0 && model.defaultReasoningEffortRef === undefined)).toBe(true);
});
