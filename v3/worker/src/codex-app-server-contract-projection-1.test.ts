import { describe, expect, test } from "bun:test";
import {
  projectCodexContract,
} from "./codex-app-server-contract-projection.ts";
import {
  contract,
  recordedSources,
} from "./codex-app-server-contract-projection-helpers.ts";

describe("contract projection loss-of-signal negative controls", () => {
test("detects a demoted field on the initialize response the handshake reads", () => {
    // The handshake reads userAgent, codexHome, platformFamily and platformOs
    // through requiredString(); a demotion to optional is a silent break.
    const sources = recordedSources("alpha15");
    const initializeResponse = structuredClone(sources.initializeResponse) as {
      required?: string[];
    };
    initializeResponse.required = (initializeResponse.required ?? []).filter(
      (field) => field !== "codexHome",
    );
    const projected = projectCodexContract({ ...sources, initializeResponse });
    expect(projected["response:initialize"]!.codexHome).toBe("optional AbsolutePathBuf");
    expect(projected).not.toEqual(contract);
  });
});
