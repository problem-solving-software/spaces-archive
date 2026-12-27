import { describe, expect, test } from "bun:test";
import {
  isExactLiveCompletionText,
  liveCancellationNextAction,
} from "./native-host-worker-acceptance.ts";

describe("native Host/Worker live completion acceptance", () => {
  test("requires the exact completion text", () => {
    expect(isExactLiveCompletionText("SPACES_LIVE_OK")).toBe(true);
    expect(isExactLiveCompletionText(" SPACES_LIVE_OK")).toBe(false);
    expect(isExactLiveCompletionText("SPACES_LIVE_OK\n")).toBe(false);
    expect(isExactLiveCompletionText("SPACES_LIVE_OK trailing")).toBe(false);
    expect(isExactLiveCompletionText(undefined)).toBe(false);
  });

  test("accepts completion-winning cancellation races with at most one retry", () => {
    expect(liveCancellationNextAction(0, "completed")).toBe("retry");
    expect(liveCancellationNextAction(1, "completed")).toBe("accept");
    expect(liveCancellationNextAction(0, "interrupted")).toBe("accept");
    expect(liveCancellationNextAction(1, "interrupted")).toBe("accept");
  });
});
