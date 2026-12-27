import { describe, expect, test } from "bun:test";
import { AskState } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { setup, waitForAbort, waitFor } from "./codex-persistent-app-server-harness-helpers.ts";
import type { RequestAgentTurnAskResponse } from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { CodexServerRequestLoop } from "./codex-app-server-server-request-loop.ts";
import type { HarnessContext } from "./production-runtime.ts";

function answered(selectedOptionKey: string): RequestAgentTurnAskResponse {
  return { preparedResolution: {
    state: AskState.ANSWERED,
    resolution: { outcome: { case: "answer", value: { selectedOptionKey } } },
  } } as RequestAgentTurnAskResponse;
}

describe("Codex server requests as Spaces Asks", () => {
  test.each([
    ["server-request-ask", "approve", "accept"],
    ["server-request-ask-deny", "deny", "decline"],
  ])("answers %s exactly once", async (mode, option, _decision) => {
    const prepared = await setup(mode);
    let calls = 0;
    Object.assign(prepared.context, {
      requestAsk: async (intent: unknown, key: string) => {
        calls += 1;
        expect(key).toBe("codex-ask:codex-thread-fixture:approval-fixture");
        expect((intent as { kind: number }).kind).toBe(2);
        return answered(option);
      },
    });
    const result = await prepared.harness(prepared.context);
    expect(result.text).toBe("fixture output");
    expect(calls).toBe(1);
  });

  test("interrupting a pending Ask sends the provider cancel response", async () => {
    const prepared = await setup("server-request-ask-expire");
    let cleanup: (() => Promise<unknown>) | undefined;
    let requestStarted = false;
    Object.assign(prepared.context, {
      registerInterruptionCleanup(handler: () => Promise<unknown>) { cleanup = handler; },
      async requestAsk(_intent: unknown, _key: string, signal?: AbortSignal) {
        requestStarted = true;
        await waitForAbort(signal);
        throw new Error("interrupted");
      },
    });
    const execution = prepared.harness(prepared.context);
    await waitFor(() => requestStarted);
    expect(cleanup).toBeDefined();
    await cleanup!();
    await expect(execution).rejects.toBeDefined();
  });

  test("declines a foreign thread and fails closed without requestAsk", () => {
    const sent: unknown[] = [];
    const loop = new CodexServerRequestLoop(
      { requestAsk: undefined } as unknown as HarnessContext,
      (value) => sent.push(value),
      () => "thread-current",
    );
    loop.accept({ kind: "server-request", id: "foreign", method: "item/commandExecution/requestApproval", params: {
      threadId: "thread-foreign", turnId: "turn", itemId: "item", startedAtMs: 1,
    } });
    expect(sent).toEqual([{ id: "foreign", error: { code: -32000, message: "request is for a different thread" } }]);
    loop.accept({ kind: "server-request", id: "missing", method: "item/commandExecution/requestApproval", params: {
      threadId: "thread-current", turnId: "turn", itemId: "item", startedAtMs: 1,
    } });
    expect(sent.at(-1)).toEqual({ id: "missing", error: { code: -32000, message: "Ask mediation unavailable" } });
  });
});
