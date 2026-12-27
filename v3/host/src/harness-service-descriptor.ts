import { copyProviderModelCatalogue, validProviderModelCatalogue, type ProviderModelCatalogue } from "../../shared/ts/provider-model-catalogue.ts";
import { ErrorSchema, ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { create } from "@bufbuild/protobuf";

import {
  HarnessDescriptorSchema,
  HarnessState,
  type HarnessDescriptor,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type { CodexEnrollmentSnapshot } from "../../shared/ts/codex-enrollment-state.ts";

export function projectHarnessDescriptor(
  value: CodexEnrollmentSnapshot["harness"],
  readyForExecution?: () => boolean,
  catalogue: ProviderModelCatalogue = { models: [] },
  accountPresent?: () => boolean,
  accountSource?: () => string,
): HarnessDescriptor {
  const readinessState = readyForExecution === undefined ||
      (value.state !== "NEEDS_AUTH" && value.state !== "READY")
    ? value.state
    : readyForExecution() ? "READY" : accountPresent?.() === true ? "DEGRADED" : "NEEDS_AUTH";
  const activationUnavailable = readinessState === "DEGRADED" &&
    (value.state === "NEEDS_AUTH" || value.state === "READY");
  const states: Record<typeof value.state, HarnessState> = {
    UNAVAILABLE: HarnessState.UNAVAILABLE,
    NEEDS_INSTALL: HarnessState.NEEDS_INSTALL,
    NEEDS_AUTH: HarnessState.NEEDS_AUTH,
    AUTHENTICATING: HarnessState.AUTHENTICATING,
    READY: HarnessState.READY,
    DEGRADED: HarnessState.DEGRADED,
    ERROR: HarnessState.ERROR,
  };
  const available = readinessState === "READY";
  const providerRef = value.harnessRef === "anthropic.claude-code" ? "anthropic" : "openai";
  const valid = validProviderModelCatalogue(catalogue, providerRef);
  return create(HarnessDescriptorSchema, {
    harnessRef: value.harnessRef,
    displayName: value.displayName,
    versionRef: value.harnessRef === "anthropic.claude-code" ? "claude-code.cli/1" : "codex.app-server/1",
    state: states[readinessState],
    featureRefs: [...value.featureRefs],
    models: available && valid ? [...copyProviderModelCatalogue(catalogue).models] : [],
    ...(activationUnavailable ? { error: create(ErrorSchema, {
      code: ErrorCode.UNAVAILABLE,
      message: "Account is signed in. Provider execution is currently unavailable. Refresh to try again.",
    }) } : {}),
    ...(available && (!valid || catalogue.modelCatalogueErrorRef !== undefined) ? { error: create(ErrorSchema, {
      code: ErrorCode.UNAVAILABLE, message: "Model list unavailable. Refresh the provider to try again.",
    }) } : {}),
    ...(value.authenticationRef === undefined ? {} : { authenticationRef: value.authenticationRef }),
    ...(value.effectiveExpiresAt === undefined || value.authenticationRef === undefined || value.state !== "AUTHENTICATING"
      ? {} : { effectiveExpiresAt: timestamp(value.effectiveExpiresAt) }),
    ...(value.accountDisplayName === undefined ? {} : { accountDisplayName: value.accountDisplayName }),
    ...(accountSource === undefined ? {} : { accountSourceRef: accountSource() }),
  });
}

function timestamp(milliseconds: number) {
  const seconds = Math.floor(milliseconds / 1000);
  return { seconds: BigInt(seconds), nanos: (milliseconds - seconds * 1000) * 1_000_000 };
}
