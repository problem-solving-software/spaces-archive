import {
  CODEX_LAYOUT_REASON_REFS,
  CODEX_LAYOUT_STATES,
  type CodexProfileLayout,
  type CodexWorkerPollResult,
  type CodexEnrollmentTerminalCommitIntent,
  type CodexWorkerStartResult,
} from "../../shared/ts/codex-enrollment-state.ts";
import { canonicalCodexAuthorizationUrl } from "../../shared/ts/codex-authorization-url.ts";
import { CodexEnrollmentError } from "./codex-enrollment-error.ts";

const MAX_DISPLAY_NAME_BYTES = 256;
const FAILURE_REASONS = new Set([
  "provider_login_failed",
  "account_not_authenticated",
  "provider_protocol_violation",
  "provider_process_exited",
  "provider_unavailable",
]);

export function validatePollResult(value: unknown): CodexWorkerPollResult {
  if (value === null || typeof value !== "object") throw new CodexEnrollmentError("INVALID_WORKER_RESPONSE");
  const result = value as Record<string, unknown>;
  const allowed = new Set(["generation", "authenticationRef", "state", "reaped", "accountPresent", "accountDisplayName", "failureReason"]);
  if (Object.keys(result).some((key) => !allowed.has(key)) || !Number.isSafeInteger(result.generation) ||
    (result.generation as number) <= 0 || typeof result.authenticationRef !== "string" ||
    typeof result.reaped !== "boolean" || typeof result.accountPresent !== "boolean" ||
    !["STARTING", "WAITING_FOR_USER", "VERIFYING_ACCOUNT", "COMPLETED", "CANCELLED", "EXPIRED", "FAILED"].includes(result.state as string)) {
    throw new CodexEnrollmentError("INVALID_WORKER_RESPONSE");
  }
  if (result.accountDisplayName !== undefined) safeDisplayName(result.accountDisplayName as string);
  if (result.failureReason !== undefined && typeof result.failureReason !== "string") {
    throw new CodexEnrollmentError("INVALID_WORKER_RESPONSE");
  }
  const typed = result as unknown as CodexWorkerPollResult;
  if (typed.state === "STARTING" || typed.state === "WAITING_FOR_USER" || typed.state === "VERIFYING_ACCOUNT") {
    if (typed.reaped || typed.accountPresent || typed.accountDisplayName !== undefined || typed.failureReason !== undefined) {
      throw new CodexEnrollmentError("INVALID_WORKER_RESPONSE");
    }
    return typed;
  }
  if (!typed.reaped || typed.state === "COMPLETED" && !typed.accountPresent ||
    typed.state !== "COMPLETED" && typed.accountPresent || typed.state === "COMPLETED" && typed.failureReason !== undefined ||
    typed.state !== "COMPLETED" && typed.accountDisplayName !== undefined) {
    throw new CodexEnrollmentError("INVALID_WORKER_RESPONSE");
  }
  if ((typed.state === "CANCELLED" || typed.state === "EXPIRED") && typed.failureReason !== undefined ||
    typed.state === "FAILED" && (typed.failureReason === undefined || !FAILURE_REASONS.has(typed.failureReason))) {
    throw new CodexEnrollmentError("INVALID_WORKER_RESPONSE");
  }
  return typed;
}

export function sameTerminal(left: CodexWorkerPollResult, intent: CodexEnrollmentTerminalCommitIntent): boolean {
  return left.generation === intent.generation && left.authenticationRef === intent.authenticationRef &&
    left.state === intent.state && left.reaped === true && left.accountPresent === intent.accountPresent &&
    left.accountDisplayName === intent.accountDisplayName && left.failureReason === intent.failureReason;
}

export function validateCancelResult(
  value: unknown,
  generation: number,
  authenticationRef: string | undefined,
): asserts value is { readonly generation: number; readonly authenticationRef?: string; readonly reaped: boolean } {
  if (value === null || typeof value !== "object") throw new CodexEnrollmentError("INVALID_WORKER_RESPONSE");
  const result = value as Record<string, unknown>;
  if (Object.keys(result).some((key) => !["generation", "authenticationRef", "reaped"].includes(key)) ||
    result.generation !== generation || result.authenticationRef !== authenticationRef || typeof result.reaped !== "boolean") {
    throw new CodexEnrollmentError("INVALID_WORKER_RESPONSE");
  }
}

export function validateWorkerStartResult(
  value: unknown, authorizationUrl: (value: unknown) => string = validateAuthorizationUrl,
): CodexWorkerStartResult {
  if (value === null || typeof value !== "object") {
    throw new CodexEnrollmentError("INVALID_WORKER_RESPONSE");
  }
  const result = value as Record<string, unknown>;
  if (result.state === "WAITING_FOR_USER") {
    if (result.accountDisplayName !== undefined || typeof result.authorizationUrl !== "string") {
      throw new CodexEnrollmentError("INVALID_WORKER_RESPONSE");
    }
    return {
      authenticationRef: result.authenticationRef as string,
      state: "WAITING_FOR_USER",
      authorizationUrl: authorizationUrl(result.authorizationUrl),
      expiresAt: result.expiresAt as number | Date,
    };
  }
  if (result.state === "ACCOUNT_ALREADY_PRESENT") {
    if (result.authorizationUrl !== undefined) {
      throw new CodexEnrollmentError("INVALID_WORKER_RESPONSE");
    }
    const base = {
      authenticationRef: result.authenticationRef as string,
      state: "ACCOUNT_ALREADY_PRESENT" as const,
      expiresAt: result.expiresAt as number | Date,
    };
    if (result.accountDisplayName === undefined) return base;
    return { ...base, accountDisplayName: safeDisplayName(result.accountDisplayName as string)! };
  }
  throw new CodexEnrollmentError("INVALID_WORKER_RESPONSE");
}

export function validateAuthorizationUrl(value: unknown): string {
  try {
    return canonicalCodexAuthorizationUrl(value);
  } catch {
    throw new CodexEnrollmentError("INVALID_WORKER_RESPONSE");
  }
}

export function validateAuthenticationRef(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || new TextEncoder().encode(value).byteLength > 128 ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    /(?:token|secret|credential|password|api[ _-]?key|refresh[ _-]?token|Users|\.codex|\/)/iu.test(value)) {
    throw new CodexEnrollmentError("INVALID_WORKER_RESPONSE");
  }
  return value;
}

export function toMilliseconds(value: number | Date): number {
  const milliseconds = value instanceof Date ? value.getTime() : value;
  if (!Number.isSafeInteger(milliseconds) || milliseconds <= 0) {
    throw new CodexEnrollmentError("INVALID_WORKER_RESPONSE");
  }
  return milliseconds;
}

export function safeDisplayName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 ||
    new TextEncoder().encode(value).byteLength > MAX_DISPLAY_NAME_BYTES ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    /[\\/]|(?:token|secret|credential|password|api[ _-]?key|refresh[ _-]?token)\s*[:=]|(?:^|\/)Users(?:\/|$)|\.codex(?:\/|$)/iu.test(value)) {
    throw new CodexEnrollmentError("INVALID_WORKER_RESPONSE");
  }
  return value;
}

export function sanitizeLayout(layout: CodexProfileLayout): CodexProfileLayout {
  if (!CODEX_LAYOUT_STATES.includes(layout.state)) throw new TypeError("invalid layout state");
  if (layout.reason !== undefined && !CODEX_LAYOUT_REASON_REFS.includes(layout.reason)) {
    throw new TypeError("invalid layout reason");
  }
  if ((layout.state === "ready" || layout.state === "unknown") && layout.reason !== undefined) throw new TypeError("ready/unknown layout has no reason");
  if (layout.state === "unsafe" && layout.reason === undefined) {
    throw new TypeError("unsafe layout requires a reason");
  }
  return Object.freeze({ state: layout.state, ...(layout.reason === undefined ? {} : { reason: layout.reason }) });
}
