/**
 * Pure normalization of documented Claude Code hook input.
 *
 * This is deliberately smaller than the hosted stream parser. It records only
 * an opaque provider session reference and a coarse event classification. The
 * result is untrusted provider evidence; it carries no provider payload,
 * timestamp, ordering, authority, or Spaceskit identity.
 */

const MAX_INPUT_BYTES = 64 * 1024;
const MAX_SESSION_REF_BYTES = 1024;

const EVENT_KINDS = new Set([
  "SessionStart",
  "UserPromptSubmit",
  "PermissionRequest",
  "Notification",
  "Stop",
  "SessionEnd",
]);

export type ClaudeCodeObservationEvent =
  | "session_started"
  | "input_submitted"
  | "permission_requested"
  | "idle_prompt"
  | "response_stopped"
  | "session_ended";

export interface ClaudeCodeObservation {
  readonly providerSessionRef: string;
  readonly event: ClaudeCodeObservationEvent;
}

export class ClaudeCodeObservationError extends Error {
  constructor(readonly code: "CLAUDE_OBSERVATION_TOO_LARGE" | "CLAUDE_OBSERVATION_MALFORMED") {
    super(code);
    this.name = "ClaudeCodeObservationError";
  }
}

/** Parse one documented hook JSON object without retaining any provider data. */
export function parseClaudeCodeObservation(input: string): ClaudeCodeObservation | undefined {
  if (utf8ByteLength(input) > MAX_INPUT_BYTES) {
    throw new ClaudeCodeObservationError("CLAUDE_OBSERVATION_TOO_LARGE");
  }

  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    throw new ClaudeCodeObservationError("CLAUDE_OBSERVATION_MALFORMED");
  }
  if (!isPlainRecord(value)) {
    throw new ClaudeCodeObservationError("CLAUDE_OBSERVATION_MALFORMED");
  }

  const eventName = value.hook_event_name;
  if (typeof eventName !== "string" || !EVENT_KINDS.has(eventName)) return undefined;

  // Unknown notifications are deliberately ignored before looking at any
  // other field, including session_id: a future payload cannot widen this
  // parser's accepted evidence surface.
  if (eventName === "Notification"
      && value.notification_type !== "permission_prompt"
      && value.notification_type !== "idle_prompt") return undefined;

  const providerSessionRef = value.session_id;
  if (!validSessionRef(providerSessionRef)) {
    throw new ClaudeCodeObservationError("CLAUDE_OBSERVATION_MALFORMED");
  }

  switch (eventName) {
    case "SessionStart": return { providerSessionRef, event: "session_started" };
    case "UserPromptSubmit": return { providerSessionRef, event: "input_submitted" };
    case "PermissionRequest": return { providerSessionRef, event: "permission_requested" };
    case "Stop": return { providerSessionRef, event: "response_stopped" };
    case "SessionEnd": return { providerSessionRef, event: "session_ended" };
    case "Notification": {
      const notificationType = value.notification_type;
      if (notificationType === "permission_prompt") {
        return { providerSessionRef, event: "permission_requested" };
      }
      if (notificationType === "idle_prompt") {
        return { providerSessionRef, event: "idle_prompt" };
      }
      return undefined;
    }
  }
  return undefined;
}

function validSessionRef(value: unknown): value is string {
  return typeof value === "string" && value.length > 0
    && utf8ByteLength(value) <= MAX_SESSION_REF_BYTES && !/\p{Cc}/u.test(value)
    && new TextDecoder().decode(new TextEncoder().encode(value)) === value;
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}
