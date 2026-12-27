import { WorkerRuntimeError } from "./production-runtime.ts";
import { CODEX_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/codex-provider-profile.ts";
import {
  CLAUDE_CODE_EXECUTABLE_PATH,
  CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF,
  CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/installed-claude-code-profile.ts";
import { INSTALLED_CODEX_PREFLIGHT_EXECUTABLE } from "./installed-codex-preflight.ts";
import { CODEX_LOCAL_USER_PROVIDER_STATE_REF } from "../../shared/ts/installed-codex-profile.ts";

export interface NativeProviderProfile {
  readonly stateRef: string;
  readonly providerHome: string;
  readonly executable: string;
  readonly temporaryDirectory: string;
}

export function nativeProviderProfileRef(
  environment: NodeJS.ProcessEnv = process.env,
): NativeProviderProfile | undefined {
  if (environment.SPACES_CODEX_EXECUTABLE !== undefined) {
    throw new WorkerRuntimeError("WORKER_PROVIDER_PROFILE_INVALID");
  }
  const stateRef = environment.SPACES_CODEX_PROVIDER_STATE_REF;
  const providerHome = environment.SPACES_CODEX_PROVIDER_HOME;
  const temporaryDirectory = environment.SPACES_CODEX_PROVIDER_TMPDIR;
  if (stateRef === undefined && providerHome === undefined && temporaryDirectory === undefined) return undefined;
  if ((stateRef !== CODEX_PERSISTENT_PROVIDER_STATE_REF && stateRef !== CODEX_LOCAL_USER_PROVIDER_STATE_REF) || providerHome === undefined || providerHome.length === 0 || temporaryDirectory === undefined || temporaryDirectory.length === 0 || !providerHome.startsWith("/") || !temporaryDirectory.startsWith("/")) {
    throw new WorkerRuntimeError("WORKER_PROVIDER_PROFILE_INVALID");
  }
  return { stateRef, providerHome, executable: INSTALLED_CODEX_PREFLIGHT_EXECUTABLE, temporaryDirectory };
}

/**
 * Resolves the Spaces-owned Claude provider profile.
 *
 * `admitLocalAccountSource` widens only *which account source the selector may name*; it never
 * changes a path. It is enabled by the one-shot local status-probe lane alone. The ordinary
 * execution runtime leaves it off, so the local-user selector cannot reach hosted execution or be
 * advertised through `nativeProviderStateRefs`.
 */
export function claudeCodeProviderProfileRef(
  environment: NodeJS.ProcessEnv = process.env,
  admitLocalAccountSource = false,
): NativeProviderProfile | undefined {
  if (environment.SPACES_CLAUDE_CODE_EXECUTABLE !== undefined) {
    throw new WorkerRuntimeError("WORKER_PROVIDER_PROFILE_INVALID");
  }
  const stateRef = environment.SPACES_CLAUDE_CODE_PROVIDER_STATE_REF;
  const providerHome = environment.SPACES_CLAUDE_CODE_PROVIDER_HOME;
  const temporaryDirectory = environment.SPACES_CLAUDE_CODE_PROVIDER_TMPDIR;
  if (stateRef === undefined && providerHome === undefined && temporaryDirectory === undefined) return undefined;
  // Both admitted account sources use the same Spaces-owned provider home and temporary directory;
  // the selector says which account the probe lane was asked for, not which paths it may use.
  const admitted = stateRef === CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF ||
    (admitLocalAccountSource && stateRef === CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF);
  if (!admitted || providerHome === undefined || providerHome.length === 0 || temporaryDirectory === undefined || temporaryDirectory.length === 0 || !providerHome.startsWith("/") || !temporaryDirectory.startsWith("/")) {
    throw new WorkerRuntimeError("WORKER_PROVIDER_PROFILE_INVALID");
  }
  return { stateRef, providerHome, executable: CLAUDE_CODE_EXECUTABLE_PATH, temporaryDirectory };
}
