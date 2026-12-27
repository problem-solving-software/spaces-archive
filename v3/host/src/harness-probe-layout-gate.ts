import type { CodexProfileLayout } from "../../shared/ts/codex-enrollment-state.ts";

/**
 * Account truth is probeable only after the authenticated layout observation
 * admits a complete provider profile. Callers must handle active enrollment
 * before consulting this gate; active-flow ProbeHarness remains a poll.
 */
export function shouldProbeAccountForLayout(
  layout: CodexProfileLayout,
  installationTrusted: boolean,
): boolean {
  return installationTrusted && layout.state === "ready";
}
