import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { ExecutionOverridesSchema } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { dispatchModelAdmissionError, dispatchModelOverrideError } from "./dispatch-model-admission.ts";

const target = { agentUid: "agt_one" } as never;

test("reasoning effort admission requires a selected model and published effort", () => {
  const configuration = {
    admitDispatchModel: (model: string, _targets: readonly unknown[], effort?: string) =>
      model === "model.selected" && (effort === undefined || effort === "high"),
  };
  expect(dispatchModelAdmissionError(configuration, "model.selected", "high", [target])).toBeUndefined();
  expect(dispatchModelAdmissionError(configuration, "model.selected", "low", [target])).not.toBeUndefined();
  expect(dispatchModelAdmissionError(configuration, undefined, "high", [target])).not.toBeUndefined();
  expect(dispatchModelAdmissionError(configuration, "model.selected", "high", [])).not.toBeUndefined();
});

test("reasoning effort is no longer rejected as an unsupported override field", () => {
  expect(dispatchModelOverrideError(create(ExecutionOverridesSchema, { modelRef: "model.selected", reasoningEffortRef: "high" }))).toBeUndefined();
  expect(dispatchModelOverrideError(create(ExecutionOverridesSchema, { reasoningEffortRef: "high" }))?.code).toBe(12);
});
