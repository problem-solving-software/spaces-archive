import type { Database } from "bun:sqlite";
import type { AgentSession } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { AgentProviderSessionPersistence, AgentSessionSchema } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { CODEX_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/codex-provider-profile.ts";
import { CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/installed-claude-code-profile.ts";
import { decodeInstalledCodexSeal, requireInstalledCodexSealBytes } from "../../shared/ts/installed-codex-seal.ts";
import { decodeInstalledClaudeCodeSeal, installedProviderSealSha256, requireInstalledProviderSeal, type InstalledProviderRef, type InstalledProviderSeal } from "../../shared/ts/installed-provider-seal.ts";
import { bytesEqual, decodeStoredCanonical } from "./durable-space-ledger-support.ts";

export function providerForExecutionLease(database: Database, executionLeaseUid: string): InstalledProviderRef {
  const execution = database.query("SELECT agent_session_uid FROM agent_turn_executions WHERE current_execution_lease_uid = ?").get(executionLeaseUid) as { agent_session_uid: string } | null;
  if (execution === null) throw new Error("stored Worker generation provider binding is missing");
  const row = database.query("SELECT message FROM agent_sessions WHERE agent_session_uid = ?").get(execution.agent_session_uid) as { message: Uint8Array } | null;
  if (row === null) throw new Error("stored Worker generation provider session is missing");
  const session = decodeStoredCanonical(AgentSessionSchema, row.message, "stored Worker generation provider session is invalid");
  if (session.harnessRef === "openai.codex-app-server" && session.providerRef === "openai") return "openai.codex-app-server";
  if (session.harnessRef === "anthropic.claude-code" && session.providerRef === "anthropic") return "anthropic.claude-code";
  throw new Error("stored Worker generation provider binding is invalid");
}

export function admittedInstalledProviderSeal(
  session: AgentSession,
  input?: InstalledProviderSeal | Uint8Array,
): { readonly seal: Uint8Array; readonly sha256: Uint8Array } | undefined {
  const codex = session.harnessRef === "openai.codex-app-server" && session.providerRef === "openai" &&
    session.providerSessionPersistence === AgentProviderSessionPersistence.PERSISTENT &&
    session.providerStateRef === CODEX_PERSISTENT_PROVIDER_STATE_REF;
  const claude = session.harnessRef === "anthropic.claude-code" && session.providerRef === "anthropic" &&
    session.providerSessionPersistence === AgentProviderSessionPersistence.PERSISTENT &&
    session.providerStateRef === CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF;
  const provider: InstalledProviderRef | undefined = codex
    ? "openai.codex-app-server" : claude ? "anthropic.claude-code" : undefined;
  const normalized = input === undefined ? undefined : input instanceof Uint8Array
    ? { provider: "openai.codex-app-server" as const, seal: Uint8Array.from(input), sha256: new Uint8Array() }
    : requireInstalledProviderSeal(input);
  if ((codex || claude) && normalized === undefined) {
    throw new Error(codex ? "persistent Codex Worker generation requires an admitted seal" : "persistent Claude Code Worker generation requires an admitted seal");
  }
  if (provider === undefined && normalized !== undefined) {
    throw new Error("ordinary Worker generation cannot carry an installed provider seal");
  }
  if (normalized !== undefined && normalized.provider !== provider) {
    throw new Error("Worker generation provider seal binding is invalid");
  }
  if (normalized === undefined) return undefined;
  if (normalized.seal === undefined) throw new Error("provider seal bytes unavailable");
  return validateInstalledProviderSeal(normalized.provider, normalized.seal, input instanceof Uint8Array ? undefined : normalized.sha256);
}

export function validateInstalledProviderSeal(
  provider: InstalledProviderRef,
  seal: Uint8Array,
  expectedDigest?: Uint8Array,
): { readonly seal: Uint8Array; readonly sha256: Uint8Array } {
  try {
    if (provider === "openai.codex-app-server") {
      requireInstalledCodexSealBytes(seal);
      decodeInstalledCodexSeal(seal);
    } else decodeInstalledClaudeCodeSeal(seal);
    const digest = installedProviderSealSha256(provider, seal);
    if (expectedDigest !== undefined && !bytesEqual(digest, expectedDigest)) throw new Error("seal digest mismatch");
    return { seal: Uint8Array.from(seal), sha256: Uint8Array.from(expectedDigest ?? digest) };
  } catch (error) {
    throw new Error(provider === "openai.codex-app-server"
      ? "persistent Codex Worker generation seal is invalid"
      : "persistent Claude Code Worker generation seal is invalid", { cause: error });
  }
}
