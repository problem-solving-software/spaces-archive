import { ExecutionProfile } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { HarnessOption } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { CODEX_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/codex-provider-profile.ts";
import { CODEX_LOCAL_USER_PROVIDER_STATE_REF } from "../../shared/ts/installed-codex-profile.ts";
import {
  deterministicHarness,
  type HarnessContext,
  type HarnessRunner,
  WorkerRuntimeError,
} from "./production-runtime.ts";

const ACCEPTANCE_HARNESS_REF = "harness.acceptance";
const ACCEPTANCE_PROVIDER_REF = "provider.acceptance";
const ACCEPTANCE_MODEL_REF = "model.acceptance";
const ACCEPTANCE_MEDIA_TYPE = "application/json";
const ACCEPTANCE_VALUE = new TextEncoder().encode("true");
const ACCEPTANCE_VALUE_SHA256 = new Uint8Array([
  0xb5, 0xbe, 0xa4, 0x1b, 0x6c, 0x62, 0x3f, 0x7c,
  0x09, 0xf1, 0xbf, 0x24, 0xdc, 0xae, 0x58, 0xeb,
  0xab, 0x3c, 0x0c, 0xdd, 0x90, 0xad, 0x96, 0x6b,
  0xc4, 0x3a, 0x45, 0xb4, 0x48, 0x67, 0xe1, 0x2b,
]);
const ACCEPTANCE_CRASH_OPTION_REF = "spaces.acceptance.crash-after-consume.v1";
const ACCEPTANCE_RESUME_OPTION_REF = "spaces.acceptance.bind-progress-crash.v1";
const ACCEPTANCE_FORCE_CLEANUP_OPTION_REF = "spaces.acceptance.block-until-force.v1";
const ACCEPTANCE_RESUME_PROVIDER_REF = "test-only-provider-session-v1";
const CODEX_HARNESS_REF = "openai.codex-app-server";
const GROK_CHAT_HARNESS_REF = "xai.grok-chat";
const CLAUDE_CODE_HARNESS_REF = "anthropic.claude-code";

export interface ProductionHarnessDispatcherOptions {
  readonly codexAppServer?: HarnessRunner;
  readonly grokChat?: HarnessRunner;
  readonly claudeCode?: HarnessRunner;
}

/** Selects a runner only from the Host-returned AgentSession. There is no fallback. */
export function createProductionHarnessDispatcher(
  options: ProductionHarnessDispatcherOptions = {},
): HarnessRunner {
  return async (context) => {
    switch (context.agentSession.harnessRef) {
      case ACCEPTANCE_HARNESS_REF:
        return runAcceptanceHarness(context);
      case CODEX_HARNESS_REF:
        if (!codexSelectorMatchesProfile(
          context.agentSession.providerStateRef,
          context.lease.executionProfile,
        )) {
          throw new WorkerRuntimeError("WORKER_PROVIDER_PROFILE_INVALID");
        }
        if (context.lease.contextManifest?.harnessOptions.length !== 0) {
          throw new WorkerRuntimeError("HARNESS_OPTIONS_UNSUPPORTED");
        }
        if (options.codexAppServer === undefined) {
          throw new WorkerRuntimeError("HARNESS_NOT_CONFIGURED");
        }
        return options.codexAppServer(context);
      case GROK_CHAT_HARNESS_REF:
        if (context.lease.executionProfile !== ExecutionProfile.RESTRICTED) {
          throw new WorkerRuntimeError("HARNESS_EXECUTION_PROFILE_UNSUPPORTED");
        }
        if (context.lease.contextManifest?.harnessOptions.length !== 0) {
          throw new WorkerRuntimeError("HARNESS_OPTIONS_UNSUPPORTED");
        }
        if (options.grokChat === undefined) {
          throw new WorkerRuntimeError("HARNESS_NOT_CONFIGURED");
        }
        return options.grokChat(context);
      case CLAUDE_CODE_HARNESS_REF:
        if (context.lease.executionProfile !== ExecutionProfile.RESTRICTED) {
          throw new WorkerRuntimeError("HARNESS_EXECUTION_PROFILE_UNSUPPORTED");
        }
        if (context.lease.contextManifest?.harnessOptions.length !== 0) {
          throw new WorkerRuntimeError("HARNESS_OPTIONS_UNSUPPORTED");
        }
        if (options.claudeCode === undefined) {
          throw new WorkerRuntimeError("HARNESS_NOT_CONFIGURED");
        }
        return options.claudeCode(context);
      default:
        throw new WorkerRuntimeError("HARNESS_NOT_CONFIGURED");
    }
  };
}

function codexSelectorMatchesProfile(
  providerStateRef: string | undefined,
  executionProfile: ExecutionProfile,
): boolean {
  return (providerStateRef === CODEX_PERSISTENT_PROVIDER_STATE_REF &&
      executionProfile === ExecutionProfile.RESTRICTED) ||
    (providerStateRef === CODEX_LOCAL_USER_PROVIDER_STATE_REF &&
      executionProfile === ExecutionProfile.PROVIDER_GOVERNED);
}

async function runAcceptanceHarness(context: HarnessContext) {
  if (
    context.agentSession.providerRef !== ACCEPTANCE_PROVIDER_REF ||
    context.agentSession.modelRef !== ACCEPTANCE_MODEL_REF ||
    context.lease.executionProfile !== ExecutionProfile.NATIVE
  ) {
    throw new WorkerRuntimeError("ACCEPTANCE_HARNESS_IDENTITY_MISMATCH");
  }
  const mode = acceptanceMode(context.lease.contextManifest?.harnessOptions ?? []);
  if (
    (mode === "success" && (
      context.agentSession.providerSessionRef !== undefined || context.acknowledgedProgressSeq !== 0n
    )) ||
    (mode === "crash" && (
      context.agentSession.providerSessionRef !== undefined || context.acknowledgedProgressSeq !== 0n
    )) ||
    (mode === "resume" && context.agentSession.providerSessionRef === undefined &&
      context.acknowledgedProgressSeq !== 0n) ||
    (mode === "resume" && context.agentSession.providerSessionRef !== undefined && (
      context.agentSession.providerSessionRef !== ACCEPTANCE_RESUME_PROVIDER_REF ||
      context.acknowledgedProgressSeq !== 1n
    ))
  ) {
    throw new WorkerRuntimeError("ACCEPTANCE_HARNESS_STATE_MISMATCH");
  }
  if (mode === "crash") {
    throw new WorkerRuntimeError("ACCEPTANCE_CRASH_AFTER_CONSUME");
  }
  return deterministicHarness(context);
}

function acceptanceMode(
  options: readonly HarnessOption[],
): "success" | "crash" | "resume" | "force-cleanup" {
  if (options.length === 0) return "success";
  if (options.length !== 1) throw new WorkerRuntimeError("ACCEPTANCE_HARNESS_OPTIONS_INVALID");
  const option = options[0]!;
  if (
    option.mediaTypeRef !== ACCEPTANCE_MEDIA_TYPE ||
    !equalBytes(option.canonicalValue, ACCEPTANCE_VALUE) ||
    !equalBytes(option.valueSha256, ACCEPTANCE_VALUE_SHA256)
  ) {
    throw new WorkerRuntimeError("ACCEPTANCE_HARNESS_OPTIONS_INVALID");
  }
  if (option.optionRef === ACCEPTANCE_CRASH_OPTION_REF) return "crash";
  if (option.optionRef === ACCEPTANCE_RESUME_OPTION_REF) return "resume";
  if (option.optionRef === ACCEPTANCE_FORCE_CLEANUP_OPTION_REF) return "force-cleanup";
  throw new WorkerRuntimeError("ACCEPTANCE_HARNESS_OPTIONS_INVALID");
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((value, index) => value === right[index]);
}
