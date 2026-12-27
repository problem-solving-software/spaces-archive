import type { CodexProfileLayout, CodexLayoutReasonRef } from "../../shared/ts/codex-enrollment-state.ts";

const reasons: readonly CodexLayoutReasonRef[] = ["owner", "mode", "symlink", "ancestor", "nonempty_partial"];

/** Independent authenticated HELLO observation; unknown is never first-use permission. */
export function nativeClaudeProfileLayout(
  observation: { readonly state: number; readonly reason: number } | undefined,
): CodexProfileLayout {
  if (observation === undefined) return { state: "unknown" };
  const { state, reason } = observation;
  if (state === 3 && Number.isInteger(reason) && reason >= 1 && reason <= reasons.length) {
    return { state: "unsafe", reason: reasons[reason - 1]! };
  }
  if (reason !== 0) return { state: "unknown" };
  switch (state) {
    case 1: return { state: "absent" };
    case 2: return { state: "partial" };
    case 4: return { state: "ready" };
    default: return { state: "unknown" };
  }
}
