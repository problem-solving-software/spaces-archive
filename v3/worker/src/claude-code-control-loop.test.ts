import { describe, expect, test } from "bun:test";
import { AskState } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { RequestAgentTurnAskResponse } from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { ClaudeCodeControlLoop } from "./claude-code-control-loop.ts";
import type { HarnessContext } from "./production-runtime.ts";

const request = {
  type: "control_request", request_id: "permission-fixture", session_id: "session-current",
  request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "pwd" },
    permission_suggestions: [], tool_use_id: "toolu_fixture" },
};
const answered = (selectedOptionKey: string): RequestAgentTurnAskResponse => ({
  preparedResolution: { state: AskState.ANSWERED,
    resolution: { outcome: { case: "answer", value: { selectedOptionKey } } } },
} as RequestAgentTurnAskResponse);

describe("Claude Code control loop", () => {
  test("answers an exact request once", async () => {
    const sent: unknown[] = [];
    let calls = 0;
    const loop = new ClaudeCodeControlLoop({
      requestAsk: async () => { calls += 1; return answered("approve"); },
    } as unknown as HarnessContext, (value) => sent.push(value), () => "session-current");
    loop.accept(request);
    await loop.settle();
    expect(calls).toBe(1);
    expect(sent).toEqual([{ type: "control_response", response: { subtype: "success",
      request_id: "permission-fixture", response: { behavior: "allow", updatedInput: { command: "pwd" } } } }]);
  });

  test("denies then fails typed when Ask mediation is unavailable", async () => {
    const sent: unknown[] = [];
    const loop = new ClaudeCodeControlLoop(
      { requestAsk: undefined } as unknown as HarnessContext,
      (value) => sent.push(value), () => "session-current",
    );
    loop.accept(request);
    await expect(loop.failure).rejects.toMatchObject({ code: "HARNESS_EFFECT_REQUEST_FORBIDDEN" });
    expect(sent).toEqual([{ type: "control_response", response: { subtype: "success",
      request_id: "permission-fixture", response: { behavior: "deny", message: "Ask mediation unavailable" } } }]);
  });

  test("declines foreign sessions and expires a pending request on close", async () => {
    const sent: unknown[] = [];
    let observedAbort = false;
    const loop = new ClaudeCodeControlLoop({
      async requestAsk(_intent: unknown, _key: string, signal?: AbortSignal) {
        await new Promise<void>((_resolve, reject) => signal!.addEventListener("abort", () => {
          observedAbort = true; reject(new Error("expired"));
        }, { once: true }));
        throw new Error("unreachable");
      },
    } as unknown as HarnessContext, (value) => sent.push(value), () => "session-current");
    loop.accept({ ...request, request_id: "foreign", session_id: "session-foreign" });
    loop.accept(request);
    await loop.close("expired");
    expect(observedAbort).toBe(true);
    expect(sent).toContainEqual({ type: "control_response", response: { subtype: "success",
      request_id: "permission-fixture", response: { behavior: "deny", message: "Permission request expired" } } });
    expect(sent).toContainEqual({ type: "control_response", response: { subtype: "success",
      request_id: "foreign", response: { behavior: "deny", message: "Request is for a different session" } } });
  });

  test("errors and fails closed on an unknown control subtype", async () => {
    const sent: unknown[] = [];
    const loop = new ClaudeCodeControlLoop({ requestAsk: async () => answered("approve") } as unknown as HarnessContext,
      (value) => sent.push(value), () => "session-current");
    loop.accept({ type: "control_request", request_id: "future", request: { subtype: "future" } });
    await expect(loop.failure).rejects.toMatchObject({ code: "HARNESS_PROTOCOL_UNKNOWN_EVENT" });
    expect(sent).toEqual([{ type: "control_response", response: { subtype: "error",
      request_id: "future", error: "Unsupported control request" } }]);
  });

  test("fails a duplicate request id with exactly one response", async () => {
    const sent: unknown[] = [];
    let observedAbort = false;
    const loop = new ClaudeCodeControlLoop({
      async requestAsk(_intent: unknown, _key: string, signal?: AbortSignal) {
        await new Promise<void>((_resolve, reject) => signal!.addEventListener("abort", () => {
          observedAbort = true; reject(new Error("duplicate"));
        }, { once: true }));
        throw new Error("unreachable");
      },
    } as unknown as HarnessContext, (value) => sent.push(value), () => "session-current");
    loop.accept(request);
    loop.accept(request);
    await expect(loop.failure).rejects.toMatchObject({ code: "HARNESS_PROTOCOL_MALFORMED" });
    await loop.settle();
    expect(observedAbort).toBe(true);
    expect(sent).toEqual([{ type: "control_response", response: { subtype: "error",
      request_id: "permission-fixture", error: "Duplicate control request" } }]);
  });
});
