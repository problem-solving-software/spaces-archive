import { claudeCodeEnrollmentMain } from "./claude-code-enrollment-entrypoint.ts";
import { codexAccountProbeMain, codexEnrollmentMain } from "./codex-enrollment-entrypoint.ts";
import { claudeCodeAccountProbeMain } from "./claude-code-account-probe-entrypoint.ts";

/** Exact internal entrypoints; provider identity never comes from an additional CLI argument. */
export async function runEnrollmentEntrypoint(command: string | undefined): Promise<boolean> {
  switch (command) {
    case "--codex-enrollment": await codexEnrollmentMain(); return true;
    case "--codex-account-probe": await codexAccountProbeMain(); return true;
    case "--claude-code-enrollment": await claudeCodeEnrollmentMain(); return true;
    case "--claude-code-account-probe": await claudeCodeAccountProbeMain(["managed"]); return true;
    // A separate closed lane, not a flag on the managed one: neither can serve the other's source.
    case "--claude-code-local-account-probe":
      await claudeCodeAccountProbeMain(["local-user"]); return true;
    default: return false;
  }
}
