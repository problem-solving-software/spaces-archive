import { ExecutionProfile } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { CodexAppServerError } from "./codex-app-server-adapter.ts";

export type CodexThreadApprovalPolicy = "never" | "on-request";

export function codexReasoningEffortParams(
  reasoningEffortRef: string | undefined,
): Readonly<{ readonly effort: string } | Record<string, never>> {
  return reasoningEffortRef === undefined || reasoningEffortRef.length === 0
    ? {}
    : { effort: reasoningEffortRef };
}

export function codexThreadResultEffortMatches(
  threadResult: Readonly<Record<string, unknown>>,
  requestedEffortRef: string | undefined,
): boolean {
  if (requestedEffortRef === undefined || requestedEffortRef.length === 0) {
    return threadResult.reasoningEffort === undefined || threadResult.reasoningEffort === null;
  }
  return threadResult.reasoningEffort === requestedEffortRef;
}

export function codexThreadApprovalPolicy(
  executionProfile: ExecutionProfile,
  installed: boolean,
): CodexThreadApprovalPolicy {
  if (executionProfile === ExecutionProfile.RESTRICTED) return installed ? "never" : "on-request";
  if (executionProfile === ExecutionProfile.PROVIDER_GOVERNED) return "on-request";
  throw new CodexAppServerError("HARNESS_EXECUTION_PROFILE_UNSUPPORTED");
}
