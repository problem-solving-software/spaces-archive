import type { RequestAgentTurnAskResponse } from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { AskState } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { HarnessContext } from "./production-runtime.ts";
import type { JsonRpcId, JsonRpcServerRequest } from "./codex-app-server-protocol.ts";
import { classifyCodexServerRequest, type CodexServerRequest } from "./codex-app-server-server-requests.ts";
import { mapAskResolutionToCodexResponse, mapCodexRequestToAskIntent } from "./codex-app-server-ask-mapping.ts";

export class CodexServerRequestLoop {
  readonly #pending = new Map<JsonRpcId, { readonly request: CodexServerRequest; readonly abort: AbortController; readonly task: Promise<void> }>();
  readonly #context: HarnessContext;
  readonly #send: (value: unknown) => void;
  readonly #threadId: () => string | undefined;

  constructor(context: HarnessContext, send: (value: unknown) => void, threadId: () => string | undefined) {
    this.#context = context; this.#send = send; this.#threadId = threadId;
  }

  accept(message: JsonRpcServerRequest): void {
    const classification = classifyCodexServerRequest(message);
    if (classification.kind === "unsupported") {
      this.#send({ id: classification.id, error: { code: -32601, message: "method not supported" } });
      return;
    }
    if (classification.kind === "invalid") {
      this.#send({ id: classification.id, error: { code: -32602, message: "invalid params" } });
      return;
    }
    const request = classification as CodexServerRequest;
    if (request.params.threadId !== this.#threadId()) {
      this.#send({ id: request.id, error: { code: -32000, message: "request is for a different thread" } });
      return;
    }
    if (this.#context.requestAsk === undefined) {
      this.#send({ id: request.id, error: { code: -32000, message: "Ask mediation unavailable" } });
      return;
    }
    const abort = new AbortController();
    const task = this.#run(request, abort.signal);
    this.#pending.set(request.id, { request, abort, task });
    void task.finally(() => this.#pending.delete(request.id));
  }

  async close(state: "expired" | "cancelled"): Promise<void> {
    for (const pending of this.#pending.values()) pending.abort.abort(state);
    await Promise.allSettled([...this.#pending.values()].map((pending) => pending.task));
  }

  get pendingCount(): number { return this.#pending.size; }

  async #run(request: CodexServerRequest, signal: AbortSignal): Promise<void> {
    try {
      const mapped = mapCodexRequestToAskIntent(request);
      const response = await this.#context.requestAsk!(mapped.intent, mapped.idempotencyKey, signal);
      this.#send(responseBody(request, response));
    } catch {
      if (signal.aborted) {
        this.#send({
          id: request.id,
          result: mapAskResolutionToCodexResponse(request, {
            state: signal.reason === "expired" ? AskState.EXPIRED : AskState.CANCELLED,
          }),
        });
      } else {
        this.#send({ id: request.id, error: { code: -32000, message: "request declined" } });
      }
    }
  }
}

function responseBody(request: CodexServerRequest, response: RequestAgentTurnAskResponse): unknown {
  const prepared = response.preparedResolution;
  if (prepared === undefined || prepared.resolution === undefined) return { id: request.id, error: { code: -32000, message: "request declined" } };
  const resolution = prepared.resolution;
  const mapped = {
    state: prepared.state,
    ...(resolution.outcome.case === "answer" && resolution.outcome.value.selectedOptionKey !== undefined
      ? { selectedOptionKey: resolution.outcome.value.selectedOptionKey } : {}),
    ...(resolution.outcome.case === "answer" && resolution.outcome.value.text !== undefined
      ? { text: resolution.outcome.value.text } : {}),
  };
  return { id: request.id, result: mapAskResolutionToCodexResponse(request, mapped) };
}
