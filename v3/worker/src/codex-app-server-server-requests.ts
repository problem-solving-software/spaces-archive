import type { JsonRpcId, JsonRpcServerRequest } from "./codex-app-server-protocol.ts";

export type CommandApprovalParams = {
  readonly threadId: string; readonly turnId: string; readonly itemId: string;
  readonly startedAtMs: number; readonly command?: string | null; readonly reason?: string | null;
  readonly cwd?: string | null; readonly approvalId?: string | null;
};
export type FileChangeApprovalParams = {
  readonly threadId: string; readonly turnId: string; readonly itemId: string;
  readonly startedAtMs: number; readonly reason?: string | null; readonly grantRoot?: string | null;
};
export type PermissionApprovalParams = CommandApprovalParams & { readonly cwd: string; readonly permissions: Record<string, unknown> };
export type UserInputParams = {
  readonly threadId: string; readonly turnId: string; readonly itemId: string;
  readonly isBlocking: boolean; readonly questions: readonly UserInputQuestion[];
};
export type UserInputQuestion = {
  readonly header: string; readonly id: string; readonly question: string;
  readonly isOther?: boolean; readonly isSecret?: boolean;
  readonly options?: readonly { readonly label: string; readonly description: string }[] | null;
};
export type ElicitationParams = {
  readonly threadId: string; readonly turnId?: string | null; readonly serverName: string;
  readonly mode: "form" | "openai/form" | "openaiForm" | "url";
  readonly message: string; readonly requestedSchema?: Record<string, unknown>;
  readonly elicitationId?: string; readonly url?: string;
};

export type CodexServerRequest =
  | { readonly kind: "commandExecution"; readonly id: JsonRpcId; readonly params: CommandApprovalParams }
  | { readonly kind: "fileChange"; readonly id: JsonRpcId; readonly params: FileChangeApprovalParams }
  | { readonly kind: "permissions"; readonly id: JsonRpcId; readonly params: PermissionApprovalParams }
  | { readonly kind: "userInput"; readonly id: JsonRpcId; readonly params: UserInputParams }
  | { readonly kind: "elicitation"; readonly id: JsonRpcId; readonly params: ElicitationParams };

export type ServerRequestClassification = CodexServerRequest | { readonly kind: "unsupported" | "invalid"; readonly id: JsonRpcId };

const methods = new Map<string, CodexServerRequest["kind"]>([
  ["item/commandExecution/requestApproval", "commandExecution"],
  ["item/fileChange/requestApproval", "fileChange"],
  ["item/permissions/requestApproval", "permissions"],
  ["item/tool/requestUserInput", "userInput"],
  ["mcpServer/elicitation/request", "elicitation"],
]);

export function classifyCodexServerRequest(request: JsonRpcServerRequest): ServerRequestClassification {
  const kind = methods.get(request.method);
  if (kind === undefined) return { kind: "unsupported", id: request.id };
  try {
    const value = record(request.params);
    if (kind === "commandExecution") return { kind, id: request.id, params: command(value) };
    if (kind === "fileChange") return { kind, id: request.id, params: fileChange(value) };
    if (kind === "permissions") return { kind, id: request.id, params: permissions(value) };
    if (kind === "userInput") return { kind, id: request.id, params: userInput(value) };
    return { kind, id: request.id, params: elicitation(value) };
  } catch {
    return { kind: "invalid", id: request.id };
  }
}

function command(value: Record<string, unknown>): CommandApprovalParams {
  base(value);
  optionalString(value, "command"); optionalString(value, "reason"); optionalString(value, "cwd");
  optionalString(value, "approvalId"); optionalString(value, "environmentId"); optionalStringArray(value, "proposedExecpolicyAmendment");
  optionalNumber(value, "startedAtMs");
  if (value.kind !== undefined && !["command", "login", "network", "mpx", "permissions"].includes(value.kind as string)) throw new Error();
  return value as unknown as CommandApprovalParams;
}
function fileChange(value: Record<string, unknown>): FileChangeApprovalParams {
  base(value); optionalString(value, "reason"); optionalString(value, "grantRoot"); optionalNumber(value, "startedAtMs");
  return value as unknown as FileChangeApprovalParams;
}
function permissions(value: Record<string, unknown>): PermissionApprovalParams {
  base(value); requiredString(value, "cwd"); const permissions = record(value.permissions);
  if (permissions.fileSystem !== undefined && permissions.fileSystem !== null && typeof permissions.fileSystem !== "object") throw new Error();
  if (permissions.network !== undefined && permissions.network !== null && typeof permissions.network !== "object") throw new Error();
  optionalString(value, "reason"); optionalString(value, "environmentId"); optionalNumber(value, "startedAtMs");
  return value as unknown as PermissionApprovalParams;
}
function userInput(value: Record<string, unknown>): UserInputParams {
  requiredString(value, "threadId"); requiredString(value, "turnId"); requiredString(value, "itemId");
  if (typeof value.isBlocking !== "boolean" || !Array.isArray(value.questions)) throw new Error();
  for (const question of value.questions) {
    const q = record(question); requiredString(q, "header"); requiredString(q, "id"); requiredString(q, "question");
    optionalBoolean(q, "isOther"); optionalBoolean(q, "isSecret");
    if (q.options !== undefined && q.options !== null) {
      if (!Array.isArray(q.options)) throw new Error();
      for (const option of q.options) { const o = record(option); requiredString(o, "label"); requiredString(o, "description"); }
    }
  }
  optionalNumber(value, "autoResolutionMs");
  return value as unknown as UserInputParams;
}
function elicitation(value: Record<string, unknown>): ElicitationParams {
  requiredString(value, "serverName"); requiredString(value, "threadId"); optionalString(value, "turnId");
  requiredString(value, "message"); requiredString(value, "mode");
  if (!["form", "openai/form", "openaiForm", "url"].includes(value.mode as string)) throw new Error();
  if (value.mode === "url") { requiredString(value, "elicitationId"); requiredString(value, "url"); }
  else if (value.requestedSchema !== undefined && typeof value.requestedSchema !== "object") throw new Error();
  return value as unknown as ElicitationParams;
}
function base(value: Record<string, unknown>): void {
  requiredString(value, "threadId"); requiredString(value, "turnId"); requiredString(value, "itemId");
}
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error();
  return value as Record<string, unknown>;
}
function requiredString(value: Record<string, unknown>, key: string): string { if (typeof value[key] !== "string" || value[key] === "") throw new Error(); return value[key] as string; }
function optionalString(value: Record<string, unknown>, key: string): void { if (value[key] !== undefined && value[key] !== null && typeof value[key] !== "string") throw new Error(); }
function optionalNumber(value: Record<string, unknown>, key: string): void { if (value[key] !== undefined && (!Number.isSafeInteger(value[key]) || (value[key] as number) < 0)) throw new Error(); }
function optionalBoolean(value: Record<string, unknown>, key: string): void { if (value[key] !== undefined && typeof value[key] !== "boolean") throw new Error(); }
function optionalStringArray(value: Record<string, unknown>, key: string): void { if (value[key] !== undefined && (!Array.isArray(value[key]) || value[key].some((item) => typeof item !== "string"))) throw new Error(); }
