

import {
  CodexAppServerError,
} from "./codex-app-server-adapter.ts";

import {
  requiredRecord,
  requiredString,
} from "./x-codex-app-server-harness-misc.ts";

export function resumedThreadError(value: unknown): CodexAppServerError {
  const error = requiredRecord(value);
  if (
    !Number.isSafeInteger(error.code) ||
    typeof error.message !== "string" || error.message.length === 0 ||
    Object.keys(error).some((key) =>
      key !== "code" && key !== "message" && key !== "data"
    )
  ) {
    return new CodexAppServerError("HARNESS_PROTOCOL_MALFORMED");
  }
  if (Object.hasOwn(error, "data")) {
    const data = error.data;
    if (
      typeof data === "object" && data !== null && !Array.isArray(data) &&
      Object.keys(data).length === 1 &&
      (data as Record<string, unknown>).kind === "threadNotFound"
    ) {
      return new CodexAppServerError("HARNESS_SESSION_NOT_FOUND");
    }
  }
  return new CodexAppServerError("HARNESS_SESSION_RESUME_REJECTED");
}

export function lastCompletedProviderTurnId(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) {
    throw new CodexAppServerError("HARNESS_USAGE_BASELINE_MISSING");
  }
  const turn = requiredRecord(value.at(-1));
  if (
    (turn.status !== "completed" && turn.status !== "interrupted" &&
      turn.status !== "failed") ||
    turn.completedAt === null || turn.completedAt === undefined
  ) {
    throw new CodexAppServerError("HARNESS_USAGE_BASELINE_MISSING");
  }
  return requiredString(turn.id);
}
