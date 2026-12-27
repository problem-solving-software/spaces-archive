import { createHash } from "node:crypto";
import {
  CLAUDE_CODE_EXECUTABLE_PATH,
  INSTALLED_CLAUDE_CODE_ENVIRONMENT_KEY_REFS,
} from "./installed-claude-code-profile.ts";
import { providerNetworkDestinationRef } from "./provider-network-destinations.ts";

export const CLAUDE_CODE_HARNESS_REF = "anthropic.claude-code";
export const CLAUDE_CODE_EXECUTABLE_REF = "anthropic.claude-code";
export const CLAUDE_CODE_PROVIDER_NETWORK_DESTINATION_REF = providerNetworkDestinationRef(CLAUDE_CODE_HARNESS_REF);
export const CLAUDE_CODE_EXECUTABLE_DESTINATION_REF = CLAUDE_CODE_PROVIDER_NETWORK_DESTINATION_REF;
export const CLAUDE_CODE_ENVIRONMENT_KEY_REFS = INSTALLED_CLAUDE_CODE_ENVIRONMENT_KEY_REFS;
/** The normative v1 single-child argv digest domain (spec 05 ProcessAuthority), shared by every harness. */
export const CLAUDE_CODE_ARGUMENT_VECTOR_DOMAIN = new TextEncoder().encode(
  "spaces.v1/process-argument-vector/v1\0",
);

export class ClaudeCodeCommandError extends Error {
  readonly code = "HARNESS_EXECUTABLE_INVALID" as const;
  constructor() {
    super("HARNESS_EXECUTABLE_INVALID");
    this.name = "ClaudeCodeCommandError";
  }
}

export function claudeCodeCommand(options: {
  readonly executablePath: string;
  readonly fixtureScriptPath?: string | undefined;
  readonly modelRef: string;
  readonly persistent: boolean;
  readonly resumeSessionRef?: string | undefined;
}): readonly string[] {
  return [
    options.executablePath,
    ...(options.fixtureScriptPath === undefined ? [] : [options.fixtureScriptPath]),
    "--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--replay-user-messages", "--permission-prompt-tool", "stdio", "--permission-mode", "default",
    "--strict-mcp-config", "--disable-slash-commands", "--setting-sources", "user", "--safe-mode",
    "--model", options.modelRef,
    ...(options.persistent ? [] : ["--no-session-persistence"]),
    ...(options.resumeSessionRef === undefined ? [] : ["--resume", options.resumeSessionRef]),
  ];
}

export function claudeCodeArgumentVectorSha256(argv: readonly string[]): Uint8Array {
  if (argv.length === 0) throw new ClaudeCodeCommandError();
  const frame = (length: number) => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(length);
    return bytes;
  };
  const hash = createHash("sha256").update(CLAUDE_CODE_ARGUMENT_VECTOR_DOMAIN).update(frame(argv.length));
  for (const argument of argv) {
    // Empty elements remain admitted by the shared digest contract even though this vector has none.
    if (argument.includes("\0") || !argument.isWellFormed()) throw new ClaudeCodeCommandError();
    const bytes = new TextEncoder().encode(argument);
    hash.update(frame(bytes.byteLength)).update(bytes);
  }
  return new Uint8Array(hash.digest());
}

export { CLAUDE_CODE_EXECUTABLE_PATH };
