import { CLIUsageError, runConversationCLI, usage } from "./conversation-commands.ts";

try {
  process.exitCode = await runConversationCLI(Bun.argv.slice(2));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  if (error instanceof CLIUsageError && message !== usage()) {
    process.stderr.write(`${usage()}\n`);
  }
  process.exitCode = error instanceof CLIUsageError ? 64 : 1;
}
