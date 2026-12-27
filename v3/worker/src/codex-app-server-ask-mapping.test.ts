import { describe, expect, test } from "bun:test";
import { AskExpiryBehavior, AskKind, AskState } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { mapCodexRequestToAskIntent, mapAskResolutionToCodexResponse } from "./codex-app-server-ask-mapping.ts";

describe("Codex Ask mapping", () => {
  test("maps command approvals to bounded approval intent and deterministic idempotency", () => {
    const request = { kind: "commandExecution" as const, id: 4, params: {
      threadId: "thread", turnId: "turn", itemId: "item", startedAtMs: 1,
      command: "echo safe", reason: "needs approval",
    } };
    const mapped = mapCodexRequestToAskIntent(request);
    expect(mapped.intent.kind).toBe(AskKind.APPROVAL);
    expect(mapped.intent.prompt).toBe("Allow command execution?");
    expect(mapped.intent.body).toContain("echo safe");
    expect(mapped.idempotencyKey).toBe("codex-ask:thread:4");
    expect(mapped.intent.expiryBehavior).toBe(AskExpiryBehavior.FAIL);
  });

  test("maps approval choices to provider decisions", () => {
    const command = { kind: "commandExecution" as const, id: 4, params: {
      threadId: "thread", turnId: "turn", itemId: "item", startedAtMs: 1, command: "echo safe",
    } };
    expect(mapAskResolutionToCodexResponse(command, { state: AskState.ANSWERED, selectedOptionKey: "approve" }))
      .toEqual({ decision: "accept" });
    expect(mapAskResolutionToCodexResponse(command, { state: AskState.ANSWERED, selectedOptionKey: "deny" }))
      .toEqual({ decision: "decline" });
    expect(mapAskResolutionToCodexResponse(command, { state: AskState.EXPIRED }))
      .toEqual({ decision: "cancel" });
  });
});
