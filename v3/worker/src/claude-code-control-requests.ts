/** Private Claude Code 2.1.236 stdio control-protocol validation. */

export type ClaudeCodeQuestion = {
  readonly question: string;
  readonly header: string;
  readonly options: readonly { readonly label: string; readonly description: string }[];
  readonly multiSelect: boolean;
};

export type ClaudeCodeToolPermissionRequest = {
  readonly kind: "toolPermission";
  readonly requestId: string;
  readonly sessionId?: string;
  readonly toolName: string;
  readonly toolUseId: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly permissionSuggestions: readonly Readonly<Record<string, unknown>>[];
  readonly blockedPath?: string;
};

export type ClaudeCodeUserQuestionRequest = Omit<ClaudeCodeToolPermissionRequest, "kind"> & {
  readonly kind: "userQuestion";
  readonly questions: readonly ClaudeCodeQuestion[];
};

export type ClaudeCodeControlRequest =
  | ClaudeCodeToolPermissionRequest
  | ClaudeCodeUserQuestionRequest;

export type ClaudeCodeControlRequestClassification = ClaudeCodeControlRequest | {
  readonly kind: "unsupported" | "invalid";
  readonly requestId?: string;
};

export function classifyClaudeCodeControlRequest(
  value: unknown,
): ClaudeCodeControlRequestClassification {
  let requestId: string | undefined;
  try {
    const envelope = record(value);
    if (envelope.type !== "control_request") return { kind: "invalid" };
    requestId = boundedString(envelope.request_id, 256);
    const request = record(envelope.request);
    const subtype = boundedString(request.subtype, 64);
    if (subtype !== "can_use_tool") return { kind: "unsupported", requestId };
    const toolName = boundedString(request.tool_name, 256);
    const toolUseId = boundedString(request.tool_use_id, 256);
    const input = record(request.input);
    const permissionSuggestions = request.permission_suggestions === undefined
      ? [] : recordArray(request.permission_suggestions, 64);
    const blockedPath = request.blocked_path === undefined
      ? undefined : boundedString(request.blocked_path, 4_096);
    const sessionId = envelope.session_id === undefined
      ? undefined : boundedString(envelope.session_id, 256);
    const base = {
      requestId, ...(sessionId === undefined ? {} : { sessionId }), toolName, toolUseId,
      input, permissionSuggestions, ...(blockedPath === undefined ? {} : { blockedPath }),
    };
    if (toolName !== "AskUserQuestion") return { kind: "toolPermission", ...base };
    return { kind: "userQuestion", ...base, questions: parseQuestions(input.questions) };
  } catch {
    return { kind: "invalid", ...(requestId === undefined ? {} : { requestId }) };
  }
}

function parseQuestions(value: unknown): readonly ClaudeCodeQuestion[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) throw new Error();
  const seenQuestions = new Set<string>();
  return value.map((entry) => {
    const question = record(entry);
    const text = boundedString(question.question, 2_000);
    const header = boundedString(question.header, 200);
    if (seenQuestions.has(text)) throw new Error();
    seenQuestions.add(text);
    if (typeof question.multiSelect !== "boolean") throw new Error();
    if (!Array.isArray(question.options) || question.options.length < 2 || question.options.length > 4) {
      throw new Error();
    }
    const labels = new Set<string>();
    const options = question.options.map((entry) => {
      const option = record(entry);
      const label = boundedString(option.label, 200);
      const description = boundedString(option.description, 2_000);
      if (labels.has(label)) throw new Error();
      labels.add(label);
      if (option.preview !== undefined) boundedString(option.preview, 16_384);
      return { label, description };
    });
    return { question: text, header, options, multiSelect: question.multiSelect };
  });
}

function recordArray(value: unknown, maximum: number): readonly Readonly<Record<string, unknown>>[] {
  if (!Array.isArray(value) || value.length > maximum) throw new Error();
  return value.map(record);
}

function record(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error();
  return value as Readonly<Record<string, unknown>>;
}

function boundedString(value: unknown, maximumBytes: number): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0") ||
      new TextEncoder().encode(value).byteLength > maximumBytes) throw new Error();
  return value;
}
