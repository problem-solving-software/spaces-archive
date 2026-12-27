import { closeSync } from "node:fs";
import { isAbsolute } from "node:path";
import { CLAUDE_CODE_EXECUTABLE_PATH } from "../../shared/ts/installed-claude-code-profile.ts";
import { canonicalClaudeCodeBrowserAuthorizationUrl } from "../../shared/ts/claude-code-browser-authorization-url.ts";
import {
  claudeCodeSpawnIdentity, VERIFIED_CLAUDE_CODE_SPAWN_ADDON_FILENAME,
  type VerifiedClaudeCodeSpawnOptions,
} from "./verified-claude-code-spawn.ts";
import {
  createVerifiedSpawnChild, loadVerifiedSpawnAddon, requireSpawnResult,
  type VerifiedSpawnChild, type VerifiedSpawnLifecycleAddon, type VerifiedSpawnResult,
} from "./verified-spawn-child.ts";

export interface ClaudeCodeLoginSpawnAddon extends VerifiedSpawnLifecycleAddon {
  spawnVerifiedInstalledClaudeCodeLogin(request: {
    readonly pathHint: string;
    readonly identity: ReturnType<typeof claudeCodeSpawnIdentity>;
    readonly providerHome: string;
  }): VerifiedSpawnResult;
  takeClaudeCodeBrowserRequest(handle: object): Promise<Uint8Array>;
}

export type ClaudeCodeLoginSpawnOptions = Pick<VerifiedClaudeCodeSpawnOptions,
  "identity" | "providerHome" | "loadAddon" | "closeDescriptor" | "adaptStreams"> & {
    readonly addon?: ClaudeCodeLoginSpawnAddon;
  };

export interface ClaudeCodeLoginChild extends VerifiedSpawnChild {
  readonly authorizationUrl: Promise<string>;
}

class ClaudeCodeLoginChildImpl implements ClaudeCodeLoginChild {
  constructor(
    private readonly child: VerifiedSpawnChild,
    readonly authorizationUrl: Promise<string>,
  ) {}

  get stdin() { return this.child.stdin; }
  get stdout() { return this.child.stdout; }
  get stderr() { return this.child.stderr; }
  get exited() { return this.child.exited; }
  interrupt(): void { this.child.interrupt(); }
  terminate(): void { this.child.terminate(); }
  dispose(): Promise<void> { return this.child.dispose(); }
}

const makeError = (code: string, cause?: unknown) => {
  const error = new Error(code);
  if (cause !== undefined) (error as Error & { cause?: unknown }).cause = cause;
  return error;
};

/** Spawns the fixed enrollment child and captures its one-shot browser request. */
export async function spawnClaudeCodeLogin(
  options: ClaudeCodeLoginSpawnOptions,
): Promise<ClaudeCodeLoginChild> {
  if (!isAbsolute(options.providerHome) || options.providerHome.includes("\0")) {
    throw makeError("CLAUDE_LOGIN_UNAVAILABLE");
  }
  const identity = claudeCodeSpawnIdentity(options.identity);
  const addon = options.addon ?? loadVerifiedSpawnAddon<ClaudeCodeLoginSpawnAddon>(
    VERIFIED_CLAUDE_CODE_SPAWN_ADDON_FILENAME,
    (code, cause) => makeError(code, cause), options.loadAddon,
  );
  requireAddon(addon);

  let raw: unknown;
  try {
    raw = addon.spawnVerifiedInstalledClaudeCodeLogin({
      pathHint: CLAUDE_CODE_EXECUTABLE_PATH, identity, providerHome: options.providerHome,
    });
  } catch (error) {
    throw makeError("CLAUDE_LOGIN_SPAWN_FAILED", error);
  }
  const result = requireSpawnResult(raw, addon, (code, cause) => makeError(code, cause));
  let adapted: ReturnType<NonNullable<ClaudeCodeLoginSpawnOptions["adaptStreams"]>> | undefined;
  try { adapted = options.adaptStreams?.(result); }
  catch (error) {
    // Adaptation precedes all native stream ownership transfer.
    await cleanupRawSpawnFailure(addon, result, options.closeDescriptor, error);
    throw error;
  }
  let child: VerifiedSpawnChild;
  try {
    child = createVerifiedSpawnChild({
      result, addon, maximumStdoutBytes: 16_384, maximumStderrBytes: 16_384,
      makeError: (code, cause) => makeError(code, cause),
      ...(options.closeDescriptor === undefined ? {} : { closeDescriptor: options.closeDescriptor }),
      ...(adapted === undefined ? {} : { adaptStreams: () => adapted! }),
    });
  } catch (error) {
    // A partial default stream construction may already own descriptors. Reap the child,
    // but never double-close numbers that a stream could have closed/reused. Outer Worker
    // teardown owns uncertain stream resources and this failure cannot report clean setup.
    try { addon.terminate(result.handle); } catch {}
    try { await addon.wait(result.handle); } catch {}
    throw makeError("CLAUDE_LOGIN_SETUP_CLEANUP_UNCERTAIN", error);
  }

  let request: Promise<Uint8Array>;
  try {
    request = Promise.resolve(addon.takeClaudeCodeBrowserRequest(result.handle));
  } catch (error) {
    await cleanupAfterSetupFailure(child, error);
    throw makeError("CLAUDE_LOGIN_BROWSER_REQUEST_UNAVAILABLE", error);
  }
  const authorizationUrl = request.then((bytes) => decodeAuthorizationUrl(bytes), (error) => {
    throw makeError("CLAUDE_LOGIN_BROWSER_REQUEST_UNAVAILABLE", error);
  });
  // The session observes this same promise and owns normal cancellation; this branch prevents
  // a native async failure from becoming an unhandled rejection if the caller tears down first.
  void authorizationUrl.catch(() => undefined);
  return new ClaudeCodeLoginChildImpl(child, authorizationUrl);
}

function decodeAuthorizationUrl(bytes: Uint8Array): string {
  try {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength < 1 || bytes.byteLength > 2_048) {
      throw new Error("invalid byte bounds");
    }
    const value = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    try { return canonicalClaudeCodeBrowserAuthorizationUrl(value); }
    catch (error) { throw makeError("CLAUDE_LOGIN_BROWSER_REQUEST_INVALID", error); }
  } catch (error) {
    if (error instanceof Error && error.message === "CLAUDE_LOGIN_BROWSER_REQUEST_INVALID") throw error;
    throw makeError("CLAUDE_LOGIN_BROWSER_REQUEST_INVALID", error);
  } finally {
    if (bytes instanceof Uint8Array) bytes.fill(0);
  }
}

async function cleanupAfterSetupFailure(child: VerifiedSpawnChild, cause: unknown): Promise<void> {
  let cleanupError: unknown;
  try { child.terminate(); } catch (error) { cleanupError = error; }
  try { await child.dispose(); } catch (error) { cleanupError ??= error; }
  if (cleanupError !== undefined) throw makeError("CLAUDE_LOGIN_SETUP_CLEANUP_UNCERTAIN", cleanupError);
  void cause;
}

async function cleanupRawSpawnFailure(
  addon: ClaudeCodeLoginSpawnAddon,
  result: VerifiedSpawnResult,
  closeDescriptor: ((descriptor: number) => void) | undefined,
  cause: unknown,
): Promise<void> {
  let cleanupError: unknown;
  try {
    const status = addon.terminate(result.handle);
    if (status !== 0) throw new Error("terminate refused");
  } catch (error) { cleanupError = error; }
  try { await addon.wait(result.handle); } catch (error) { cleanupError ??= error; }
  const close = closeDescriptor ?? closeSync;
  for (const descriptor of new Set([result.stdin, result.stdout, result.stderr])) {
    try { close(descriptor); } catch (error) { cleanupError ??= error; }
  }
  if (cleanupError !== undefined) {
    throw makeError("CLAUDE_LOGIN_SETUP_CLEANUP_UNCERTAIN", cleanupError);
  }
  void cause;
}

function requireAddon(value: unknown): asserts value is ClaudeCodeLoginSpawnAddon {
  if (value === null || typeof value !== "object" ||
      ["spawnVerifiedInstalledClaudeCodeLogin", "takeClaudeCodeBrowserRequest", "interrupt", "terminate", "wait"]
        .some(method => typeof (value as Record<string, unknown>)[method] !== "function")) {
    throw makeError("CLAUDE_LOGIN_ADDON_MALFORMED");
  }
}
