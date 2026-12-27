import type { ExecutionOverrides } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type { Participant } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type { HostRouterConfiguration } from "./host-router-configuration.ts";
import { protocolError } from "./host-router-support.ts";

export function dispatchModelOverrideError(overrides: ExecutionOverrides | undefined) {
  if (overrides === undefined) return undefined;
  if (overrides.harnessRef !== undefined || overrides.executionProfile !== undefined) {
    return protocolError(ErrorCode.CAPABILITY_UNAVAILABLE, "only model execution overrides are supported");
  }
  if (overrides.reasoningEffortRef !== undefined && overrides.modelRef === undefined) {
    return protocolError(ErrorCode.CAPABILITY_UNAVAILABLE, "reasoning effort requires a resolvable model");
  }
  if (overrides.modelRef === undefined || overrides.modelRef.trim().length === 0) {
    return protocolError(ErrorCode.INVALID_ARGUMENT, "execution override requires a nonempty model_ref");
  }
  return undefined;
}

export function dispatchModelAdmissionError(
  configuration: Pick<HostRouterConfiguration, "admitDispatchModel">,
  modelRef: string | undefined,
  reasoningEffortRef: string | undefined,
  targets: readonly Participant[],
) {
  if (modelRef === undefined && reasoningEffortRef === undefined) return undefined;
  const admit = configuration.admitDispatchModel;
  if (targets.length === 0 || modelRef === undefined ||
    (reasoningEffortRef !== undefined && (admit === undefined || admit.length < 3)) ||
    admit?.(modelRef, targets, reasoningEffortRef) !== true) {
    return protocolError(ErrorCode.FAILED_PRECONDITION, "selected model is unavailable for these hosted targets");
  }
  return undefined;
}
