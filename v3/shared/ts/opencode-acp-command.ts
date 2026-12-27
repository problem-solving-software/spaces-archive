/**
 * Shared OpenCode-via-ACP launch facts (spec 05 §6.1): the harness ref, the
 * fixture identity, the closed environment key set, the exact argv, and its
 * digest. Host and Worker both import this file;
 * neither may import the other (D6).
 */

import { createHash } from "node:crypto";
export const OPENCODE_ACP_HARNESS_REF = "opencode.acp-fixture";
export const OPENCODE_ACP_FIXTURE_EXECUTABLE_REF = "spaces.acceptance.opencode-acp-execution-fixture.v1";
export const OPENCODE_ACP_VERSION = "1.18.20";
export const OPENCODE_ACP_PROTOCOL_VERSION = 1;
export const OPENCODE_ACP_FIXTURE_SCRIPT_PATH =
  new URL("../../worker/src/fixtures/opencode-acp-fixture.ts", import.meta.url).pathname;
/** Lexically ordered and closed; the fixture has no configuration or XDG store. */
export const OPENCODE_ACP_ENVIRONMENT_KEY_REFS = Object.freeze([
  "HOME", "LANG", "NO_COLOR", "PATH", "TMPDIR",
] as const);

export class OpenCodeAcpCommandError extends Error {
  readonly code = "HARNESS_EXECUTABLE_INVALID" as const;
  constructor() {
    super("HARNESS_EXECUTABLE_INVALID");
    this.name = "OpenCodeAcpCommandError";
  }
}

/** The exact ACP argv: pure (no external plugins), cwd pinned to the lease workspace. */
export function opencodeAcpCommand(options: {
  readonly cwd: string;
  readonly executablePath?: string;
}): readonly string[] {
  return [
    options.executablePath ?? process.execPath, OPENCODE_ACP_FIXTURE_SCRIPT_PATH,
    "acp", "--pure", "--cwd", options.cwd,
  ];
}

export function opencodeAcpArgumentVectorSha256(argv: readonly string[]): Uint8Array {
  if (argv.length === 0 || argv.length > 0xffff_ffff) throw new OpenCodeAcpCommandError();
  const frame = (length: number) => {
    if (length > 0xffff_ffff) throw new OpenCodeAcpCommandError();
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(length);
    return bytes;
  };
  const domain = new TextEncoder().encode("spaces.v1/process-argument-vector/v1\0");
  const hash = createHash("sha256").update(domain).update(frame(argv.length));
  for (const argument of argv) {
    if (argument.includes("\0") || !argument.isWellFormed()) throw new OpenCodeAcpCommandError();
    const bytes = new TextEncoder().encode(argument);
    hash.update(frame(bytes.byteLength)).update(bytes);
  }
  return new Uint8Array(hash.digest());
}
