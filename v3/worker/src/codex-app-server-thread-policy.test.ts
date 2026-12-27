import { expect, test } from "bun:test";
import { ExecutionProfile } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { codexThreadApprovalPolicy } from "./codex-app-server-thread-policy.ts";

test("managed and provider-governed threads use their exact approval policies", () => {
  expect(codexThreadApprovalPolicy(ExecutionProfile.RESTRICTED, true)).toBe("never");
  expect(codexThreadApprovalPolicy(ExecutionProfile.RESTRICTED, false)).toBe("on-request");
  expect(codexThreadApprovalPolicy(ExecutionProfile.PROVIDER_GOVERNED, true)).toBe("on-request");
  for (const profile of [
    ExecutionProfile.UNSPECIFIED,
    ExecutionProfile.NATIVE,
    ExecutionProfile.ISOLATED,
  ]) expect(() => codexThreadApprovalPolicy(profile, true)).toThrow("HARNESS_EXECUTION_PROFILE_UNSUPPORTED");
});
