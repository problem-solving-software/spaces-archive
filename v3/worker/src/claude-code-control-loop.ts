import { AskState } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { RequestAgentTurnAskResponse } from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { mapAskResolutionToClaudeCodeResponse, mapClaudeCodeRequestToAskIntent }
  from "./claude-code-ask-mapping.ts";
import {
  classifyClaudeCodeControlRequest, type ClaudeCodeControlRequest,
} from "./claude-code-control-requests.ts";
import { type HarnessContext, WorkerRuntimeError } from "./production-runtime.ts";

type CloseState = "expired" | "cancelled";

export class ClaudeCodeControlLoop {
  readonly #pending = new Map<string, {
    readonly request: ClaudeCodeControlRequest;
    readonly abort: AbortController;
    readonly task: Promise<void>;
  }>();
  readonly #context: HarnessContext;
  readonly #send: (value: unknown) => void;
  readonly #sessionId: () => string | undefined;
  readonly failure: Promise<never>;
  #rejectFailure!: (error: unknown) => void;
  #failed = false;

  constructor(
    context: HarnessContext,
    send: (value: unknown) => void,
    sessionId: () => string | undefined,
  ) {
    this.#context = context; this.#send = send; this.#sessionId = sessionId;
    this.failure = new Promise<never>((_resolve, reject) => { this.#rejectFailure = reject; });
    void this.failure.catch(() => undefined);
  }

  accept(value: unknown): void {
    const classification = classifyClaudeCodeControlRequest(value);
    if (classification.kind !== "toolPermission" && classification.kind !== "userQuestion") {
      if (classification.requestId !== undefined) this.#send(errorResponse(
        classification.requestId,
        classification.kind === "unsupported" ? "Unsupported control request" : "Malformed control request",
      ));
      this.#fail(new WorkerRuntimeError(classification.kind === "unsupported"
        ? "HARNESS_PROTOCOL_UNKNOWN_EVENT" : "HARNESS_PROTOCOL_MALFORMED"));
      return;
    }
    const request = classification;
    if (request.sessionId !== undefined && request.sessionId !== this.#sessionId()) {
      this.#send(successResponse(request.requestId, {
        behavior: "deny", message: "Request is for a different session",
      }));
      return;
    }
    const duplicate = this.#pending.get(request.requestId);
    if (duplicate !== undefined) {
      duplicate.abort.abort("request-rejected");
      this.#send(errorResponse(request.requestId, "Duplicate control request"));
      this.#fail(new WorkerRuntimeError("HARNESS_PROTOCOL_MALFORMED"));
      return;
    }
    if (this.#context.requestAsk === undefined) {
      this.#send(successResponse(request.requestId, {
        behavior: "deny", message: "Ask mediation unavailable",
      }));
      this.#fail(new WorkerRuntimeError("HARNESS_EFFECT_REQUEST_FORBIDDEN"));
      return;
    }
    const abort = new AbortController();
    const task = this.#run(request, abort.signal);
    this.#pending.set(request.requestId, { request, abort, task });
    void task.finally(() => this.#pending.delete(request.requestId));
  }

  cancel(requestId: string): void {
    this.#pending.get(requestId)?.abort.abort("cancelled-by-provider");
  }

  async close(state: CloseState): Promise<void> {
    for (const pending of this.#pending.values()) pending.abort.abort(state);
    await Promise.allSettled([...this.#pending.values()].map((pending) => pending.task));
  }

  async settle(): Promise<void> {
    await Promise.all([...this.#pending.values()].map((pending) => pending.task));
  }

  get pendingCount(): number { return this.#pending.size; }

  async #run(request: ClaudeCodeControlRequest, signal: AbortSignal): Promise<void> {
    try {
      const mapped = mapClaudeCodeRequestToAskIntent(request);
      const response = await this.#context.requestAsk!(mapped.intent, mapped.idempotencyKey, signal);
      this.#send(successResponse(request.requestId, responsePayload(request, response)));
    } catch (error) {
      if (signal.aborted) {
        if (signal.reason !== "cancelled-by-provider" && signal.reason !== "request-rejected") {
          this.#send(successResponse(request.requestId, mapAskResolutionToClaudeCodeResponse(request, {
            state: signal.reason === "expired" ? AskState.EXPIRED : AskState.CANCELLED,
          })));
        }
        return;
      }
      this.#send(successResponse(request.requestId, {
        behavior: "deny", message: "Permission request declined",
      }));
      this.#fail(error instanceof WorkerRuntimeError
        ? error : new WorkerRuntimeError("HARNESS_EFFECT_REQUEST_FORBIDDEN"));
    }
  }

  #fail(error: WorkerRuntimeError): void {
    if (this.#failed) return;
    this.#failed = true;
    this.#rejectFailure(error);
  }
}

function responsePayload(
  request: ClaudeCodeControlRequest,
  response: RequestAgentTurnAskResponse,
): Record<string, unknown> {
  const prepared = response.preparedResolution;
  const resolution = prepared?.resolution;
  if (prepared === undefined || resolution === undefined) {
    return { behavior: "deny", message: "Permission request declined" };
  }
  return mapAskResolutionToClaudeCodeResponse(request, {
    state: prepared.state,
    ...(resolution.outcome.case === "answer" && resolution.outcome.value.selectedOptionKey !== undefined
      ? { selectedOptionKey: resolution.outcome.value.selectedOptionKey } : {}),
    ...(resolution.outcome.case === "answer" && resolution.outcome.value.text !== undefined
      ? { text: resolution.outcome.value.text } : {}),
  });
}

function successResponse(requestId: string, response: Record<string, unknown>): unknown {
  return { type: "control_response", response: { subtype: "success", request_id: requestId, response } };
}

function errorResponse(requestId: string, error: string): unknown {
  return { type: "control_response", response: { subtype: "error", request_id: requestId, error } };
}
