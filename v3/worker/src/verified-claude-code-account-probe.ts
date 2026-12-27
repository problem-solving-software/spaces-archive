import { isAbsolute } from "node:path";
import { CLAUDE_CODE_EXECUTABLE_PATH } from "../../shared/ts/installed-claude-code-profile.ts";
import type { ClaudeCodeAccountProbePurpose } from "./claude-code-local-account-selector.ts";
import { claudeCodeSpawnIdentity, VERIFIED_CLAUDE_CODE_SPAWN_ADDON_FILENAME,
  type VerifiedClaudeCodeSpawnOptions } from "./verified-claude-code-spawn.ts";
import { createVerifiedSpawnChild, loadVerifiedSpawnAddon, requireSpawnResult,
  type VerifiedSpawnChild, type VerifiedSpawnLifecycleAddon, type VerifiedSpawnResult } from "./verified-spawn-child.ts";

interface ProbeRequest {
  readonly pathHint: string;
  readonly identity: ReturnType<typeof claudeCodeSpawnIdentity>;
  readonly providerHome: string;
}
export interface ClaudeCodeAccountProbeSpawnAddon extends VerifiedSpawnLifecycleAddon {
  spawnVerifiedInstalledClaudeCodeAccountProbe(request: ProbeRequest): VerifiedSpawnResult;
  spawnVerifiedInstalledClaudeCodeLocalAccountProbe?(request: ProbeRequest): VerifiedSpawnResult;
}
export type ClaudeCodeAccountProbeSpawnOptions = Pick<VerifiedClaudeCodeSpawnOptions,
  "identity" | "providerHome" | "loadAddon" | "closeDescriptor" | "adaptStreams"> & {
    readonly addon?: ClaudeCodeAccountProbeSpawnAddon;
    /** Exact account source. Absent means the managed account; never inferred from a path. */
    readonly purpose?: ClaudeCodeAccountProbePurpose;
  };

/** Each purpose has exactly one export. An unrecognized purpose selects no account at all. */
const PROBE_EXPORTS = {
  managed: "spawnVerifiedInstalledClaudeCodeAccountProbe",
  "local-user": "spawnVerifiedInstalledClaudeCodeLocalAccountProbe",
} as const satisfies Record<ClaudeCodeAccountProbePurpose, string>;

/** No caller argv, environment, executable, workspace or model enters this purpose. */
export function spawnClaudeCodeAccountProbe(options: ClaudeCodeAccountProbeSpawnOptions): VerifiedSpawnChild {
  const unavailable = () => new Error("CLAUDE_ACCOUNT_PROBE_UNAVAILABLE");
  if (!isAbsolute(options.providerHome) || options.providerHome.includes("\0")) throw unavailable();
  // Only a literally omitted purpose means the managed account, preserving every prior caller.
  // `null`, `false` and other falsy spellings are malformed, not "unspecified", and are refused
  // rather than resolved to an account. Object.hasOwn: "toString" must not borrow a prototype
  // member, and a String object must not pass for its primitive.
  const purpose = options.purpose === undefined ? "managed" : options.purpose;
  if (typeof purpose !== "string" || !Object.hasOwn(PROBE_EXPORTS, purpose)) throw unavailable();
  const probeExport = PROBE_EXPORTS[purpose];
  const identity = claudeCodeSpawnIdentity(options.identity);
  const addon = options.addon ?? loadVerifiedSpawnAddon<ClaudeCodeAccountProbeSpawnAddon>(
    VERIFIED_CLAUDE_CODE_SPAWN_ADDON_FILENAME, unavailable, options.loadAddon);
  if (addon === null || typeof addon !== "object" ||
      [probeExport, "interrupt", "terminate", "wait"].some(
        method => typeof (addon as unknown as Record<string, unknown>)[method] !== "function")) throw unavailable();
  let raw: unknown;
  try {
    raw = (addon as unknown as Record<string, (request: ProbeRequest) => VerifiedSpawnResult>)[probeExport]!({
      pathHint: CLAUDE_CODE_EXECUTABLE_PATH, identity, providerHome: options.providerHome,
    });
  } catch { throw unavailable(); }
  return createVerifiedSpawnChild({
    result: requireSpawnResult(raw, addon, unavailable), addon,
    maximumStdoutBytes: 16_384, maximumStderrBytes: 16_384, makeError: unavailable,
    ...(options.closeDescriptor === undefined ? {} : { closeDescriptor: options.closeDescriptor }),
    ...(options.adaptStreams === undefined ? {} : { adaptStreams: options.adaptStreams }),
  });
}
