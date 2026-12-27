import { create } from "@bufbuild/protobuf";
import {
  AskExpiryBehavior, AskKind, AskOptionSchema, AskState,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentTurnAskIntentSchema, type AgentTurnAskIntent,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import type { ClaudeCodeControlRequest } from "./claude-code-control-requests.ts";

export type ClaudeCodeAskResolution = {
  readonly state: AskState;
  readonly selectedOptionKey?: string;
  readonly text?: string;
};

export function mapClaudeCodeRequestToAskIntent(request: ClaudeCodeControlRequest): {
  readonly intent: AgentTurnAskIntent;
  readonly idempotencyKey: string;
} {
  const idempotencyKey = `claude-code-ask:${request.requestId}`;
  if (request.kind === "userQuestion") {
    if (request.questions.length !== 1 || request.questions[0]!.multiSelect) {
      throw new Error("CLAUDE_CODE_QUESTION_SET_UNSUPPORTED");
    }
    const options = request.questions.flatMap((question, questionIndex) =>
      question.options.map((option, optionIndex) => create(AskOptionSchema, {
        optionKey: `question-${questionIndex}-option-${optionIndex}`,
        label: bound(option.label, 48), description: bound(option.description, 200),
      })));
    if (options.length > 12) throw new Error("CLAUDE_CODE_QUESTION_OPTIONS_EXCEEDED");
    return { idempotencyKey, intent: create(AgentTurnAskIntentSchema, {
      kind: AskKind.QUESTION,
      prompt: bound(request.questions[0]!.question, 200),
      body: bound(request.questions.map((question) =>
        `${question.header}: ${question.question}`).join("\n"), 16_384),
      options, allowsFreeText: true, expiryBehavior: AskExpiryBehavior.FAIL,
    }) };
  }
  const summaries: string[] = [`Tool: ${visible(request.toolName)}`];
  const command = typeof request.input.command === "string" ? request.input.command : undefined;
  if (command !== undefined) summaries.push(`Command: ${redact(command)}`);
  if (request.blockedPath !== undefined) summaries.push(`Path: ${visible(request.blockedPath)}`);
  return { idempotencyKey, intent: create(AgentTurnAskIntentSchema, {
    kind: AskKind.APPROVAL,
    prompt: bound(`Allow ${visible(request.toolName)}?`, 200),
    body: bound(summaries.join("\n"), 16_384),
    options: [
      create(AskOptionSchema, { optionKey: "approve", label: "Allow" }),
      create(AskOptionSchema, { optionKey: "deny", label: "Deny", destructive: true }),
    ],
    allowsFreeText: false, expiryBehavior: AskExpiryBehavior.FAIL,
  }) };
}

export function mapAskResolutionToClaudeCodeResponse(
  request: ClaudeCodeControlRequest,
  resolution: ClaudeCodeAskResolution,
): Record<string, unknown> {
  if (resolution.state !== AskState.ANSWERED) {
    return { behavior: "deny", message: resolution.state === AskState.EXPIRED
      ? "Permission request expired" : "Permission request cancelled" };
  }
  if (request.kind === "toolPermission") {
    return resolution.selectedOptionKey === "approve"
      ? { behavior: "allow", updatedInput: request.input }
      : { behavior: "deny", message: "Permission denied by Spaces" };
  }
  const answers: Record<string, string> = {};
  if (resolution.selectedOptionKey !== undefined) {
    const match = /^question-(\d+)-option-(\d+)$/.exec(resolution.selectedOptionKey);
    const question = match === null ? undefined : request.questions[Number(match[1])];
    const option = match === null ? undefined : question?.options[Number(match[2])];
    if (question === undefined || option === undefined) {
      return { behavior: "deny", message: "Question answer was invalid" };
    }
    answers[question.question] = option.label;
  } else if (resolution.text !== undefined && request.questions.length === 1) {
    answers[request.questions[0]!.question] = resolution.text;
  } else {
    return { behavior: "deny", message: "Question was not answered" };
  }
  return { behavior: "allow", updatedInput: { questions: request.questions, answers } };
}

function redact(value: string): string {
  return visible(value)
    .replace(/(authorization\s*:\s*bearer\s+)[^\s'";]+/gi, "$1[REDACTED]")
    .replace(/((?:token|password|secret|api[_-]?key)\s*[=:]\s*)[^\s'";]+/gi, "$1[REDACTED]");
}

function visible(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ");
}

function bound(value: string, maximum: number): string {
  return Array.from(value).slice(0, maximum).join("");
}
