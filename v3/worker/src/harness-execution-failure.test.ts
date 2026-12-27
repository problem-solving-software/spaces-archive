import { describe, expect, test } from "bun:test";

import { HarnessExecutionFailure } from "./harness-execution-failure.ts";

describe("HarnessExecutionFailure.providerProcessExited", () => {
  test("omits the zero exit code the Host ledger invariant rejects", () => {
    const failure = HarnessExecutionFailure.providerProcessExited("turn", 0);
    expect(failure.childExitCode).toBeUndefined();
  });

  test("keeps nonzero exit codes", () => {
    const failure = HarnessExecutionFailure.providerProcessExited("turn", 137);
    expect(failure.childExitCode).toBe(137);
  });

  test("keeps an absent exit code absent", () => {
    const failure = HarnessExecutionFailure.providerProcessExited("turn");
    expect(failure.childExitCode).toBeUndefined();
  });
});
