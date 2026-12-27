import {
  AgentProviderSessionPersistence,
  type AgentSession,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { CODEX_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/codex-provider-profile.ts";
import { CODEX_LOCAL_USER_PROVIDER_STATE_REF } from "../../shared/ts/installed-codex-profile.ts";
import { CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/installed-claude-code-profile.ts";
import { CLAUDE_CODE_HARNESS_REF } from "../../shared/ts/claude-code-command.ts";
import { WorkerRuntimeError } from "./production-runtime.ts";

/** Closed key set: an unknown or misspelled harness key is a type error, never a silent no-op. */
export type NativeProviderHarnessRef = "openai.codex-app-server" | typeof CLAUDE_CODE_HARNESS_REF;
export type NativeProviderStateRefs = Readonly<Partial<Record<NativeProviderHarnessRef, string>>>;

export function validateNativeLaunchProfile(
  session: AgentSession,
  nativeProviderStateRefs: NativeProviderStateRefs | undefined,
): void {
  const isNativeProfileSession = isPersistentCodex(session) || isPersistentClaude(session);
  if (nativeProviderStateRefs === undefined) {
    if (isNativeProfileSession) throw new WorkerRuntimeError("NATIVE_PROVIDER_PROFILE_MISMATCH");
    return;
  }
  if (
    nativeProviderStateRefs["openai.codex-app-server"] !== undefined &&
    nativeProviderStateRefs["openai.codex-app-server"] !== CODEX_PERSISTENT_PROVIDER_STATE_REF &&
    nativeProviderStateRefs["openai.codex-app-server"] !== CODEX_LOCAL_USER_PROVIDER_STATE_REF
  ) {
    throw new WorkerRuntimeError("NATIVE_PROVIDER_PROFILE_INVALID");
  }
  const expectedStateRef = isNativeProviderHarnessRef(session.harnessRef)
    ? nativeProviderStateRefs[session.harnessRef]
    : undefined;
  if (expectedStateRef === undefined) {
    throw new WorkerRuntimeError("NATIVE_PROVIDER_PROFILE_MISMATCH");
  }
  const isPersistent = session.providerSessionPersistence === AgentProviderSessionPersistence.PERSISTENT;
  const expectedSession =
    isPersistentCodex(session) ||
    (session.harnessRef === CLAUDE_CODE_HARNESS_REF && session.providerRef === "anthropic" &&
      isPersistent && session.providerStateRef === CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF);
  if (!expectedSession || session.providerStateRef !== expectedStateRef) {
    throw new WorkerRuntimeError("NATIVE_PROVIDER_PROFILE_MISMATCH");
  }
}

function isNativeProviderHarnessRef(harnessRef: string): harnessRef is NativeProviderHarnessRef {
  return harnessRef === "openai.codex-app-server" || harnessRef === CLAUDE_CODE_HARNESS_REF;
}

function isPersistentClaude(session: AgentSession): boolean {
  return session.harnessRef === CLAUDE_CODE_HARNESS_REF && session.providerRef === "anthropic" &&
    session.providerSessionPersistence === AgentProviderSessionPersistence.PERSISTENT &&
    session.providerStateRef === CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF;
}

function isPersistentCodex(session: AgentSession): boolean {
  return session.harnessRef === "openai.codex-app-server" && session.providerRef === "openai" &&
    session.providerSessionPersistence === AgentProviderSessionPersistence.PERSISTENT &&
    (session.providerStateRef === CODEX_PERSISTENT_PROVIDER_STATE_REF ||
      session.providerStateRef === CODEX_LOCAL_USER_PROVIDER_STATE_REF);
}
