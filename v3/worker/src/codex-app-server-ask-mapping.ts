import { create } from "@bufbuild/protobuf";
import {
  AskExpiryBehavior,
  AskKind,
  AskOptionSchema,
  AskState,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentTurnAskIntentSchema,
  type AgentTurnAskIntent,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import type { CodexServerRequest } from "./codex-app-server-server-requests.ts";

export type AskResolution = {
  readonly state: AskState;
  readonly selectedOptionKey?: string;
  readonly text?: string;
};

export function mapCodexRequestToAskIntent(request: CodexServerRequest): {
  readonly intent: AgentTurnAskIntent;
  readonly idempotencyKey: string;
} {
  const idempotencyKey = `codex-ask:${request.params.threadId}:${String(request.id)}`;
  if (request.kind === "commandExecution") {
    const command = request.params.command ?? "(command text unavailable)";
    return { idempotencyKey, intent: approvalIntent("Allow command execution?", `Command: ${bound(command, 200)}`) };
  }
  if (request.kind === "fileChange") {
    const reason = request.params.reason ?? "The provider requested a file change.";
    return { idempotencyKey, intent: approvalIntent("Allow file changes?", bound(reason, 200)) };
  }
  if (request.kind === "permissions") {
    const reason = request.params.reason ?? "The provider requested additional permissions.";
    return { idempotencyKey, intent: approvalIntent("Allow additional permissions?", bound(reason, 200)) };
  }
  if (request.kind === "userInput") {
    const question = request.params.questions[0];
    if (question === undefined) throw new Error("USER_INPUT_QUESTION_MISSING");
    const options = question.options ?? [];
    return {
      idempotencyKey,
      intent: create(AgentTurnAskIntentSchema, {
        kind: options.length > 0 ? AskKind.QUESTION : AskKind.INPUT,
        prompt: bound(question.question, 200),
        body: bound(question.header, 16_384),
        options: options.map((option, index) => create(AskOptionSchema, {
          optionKey: `option-${index}`,
          label: bound(option.label, 48),
          description: bound(option.description, 200),
        })),
        allowsFreeText: question.isOther === true || options.length === 0,
        expiryBehavior: AskExpiryBehavior.FAIL,
      }),
    };
  }
  const schema = request.params.requestedSchema;
  const properties = schema?.properties;
  const options = properties !== undefined && typeof properties === "object" && properties !== null
    ? Object.keys(properties as object).slice(0, 12).map((key) => create(AskOptionSchema, { optionKey: key, label: bound(key, 48) }))
    : [];
  return {
    idempotencyKey,
    intent: create(AgentTurnAskIntentSchema, {
      kind: options.length > 0 ? AskKind.QUESTION : AskKind.INPUT,
      prompt: bound(request.params.message, 200),
      body: request.params.mode === "url" ? "External URL elicitation requested." : "MCP server input requested.",
      options,
      allowsFreeText: options.length === 0,
      expiryBehavior: AskExpiryBehavior.FAIL,
    }),
  };
}

export function mapAskResolutionToCodexResponse(
  request: CodexServerRequest,
  resolution: AskResolution,
): Record<string, unknown> {
  const approved = resolution.state === AskState.ANSWERED &&
    resolution.selectedOptionKey !== "deny" && resolution.selectedOptionKey !== "cancel";
  if (request.kind === "commandExecution") return { decision: approved ? "accept" : (resolution.state === AskState.ANSWERED ? "decline" : "cancel") };
  if (request.kind === "fileChange") return { decision: approved ? "accept" : (resolution.state === AskState.ANSWERED ? "decline" : "cancel") };
  if (request.kind === "permissions") {
    return { permissions: approved ? request.params.permissions : { fileSystem: null, network: null }, scope: "turn", strictAutoReview: null };
  }
  if (request.kind === "userInput") {
    const question = request.params.questions[0];
    const answer = resolution.text ?? (resolution.selectedOptionKey === undefined ? "" : resolution.selectedOptionKey);
    return { answers: question === undefined ? {} : { [question.id]: { answers: [answer] } } };
  }
  if (!approved) return { action: resolution.state === AskState.CANCELLED ? "cancel" : "decline" };
  const content = resolution.text === undefined ? undefined : { value: resolution.text };
  return content === undefined ? { action: "accept" } : { action: "accept", content };
}

function approvalIntent(prompt: string, body: string): AgentTurnAskIntent {
  return create(AgentTurnAskIntentSchema, {
    kind: AskKind.APPROVAL,
    prompt,
    body: bound(body, 16_384),
    options: [
      create(AskOptionSchema, { optionKey: "approve", label: "Allow" }),
      create(AskOptionSchema, { optionKey: "deny", label: "Deny", destructive: true }),
    ],
    allowsFreeText: false,
    expiryBehavior: AskExpiryBehavior.FAIL,
  });
}

function bound(value: string, maximum: number): string {
  return Array.from(value).slice(0, maximum).join("");
}
