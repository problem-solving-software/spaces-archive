import { create } from "@bufbuild/protobuf";
import { expect, test } from "bun:test";
import { DispatchSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { dispatchReasoningEffortRef } from "./dispatch-lease-target.ts";

test("lease target exposes the admitted reasoning effort beside model intent", () => {
  const dispatch = create(DispatchSchema, {
    dispatchUid: "dsp_test", requestedModelRef: "model.test", requestedReasoningEffortRef: "high",
  });
  expect(dispatchReasoningEffortRef(dispatch)).toBe("high");
});
