import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";

import {
  CommandSpecSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  WorkEffectInvocationSchema,
  WorkEffectPhase,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  runBoundedWorkCommand,
} from "./work-effect-worker.ts";

describe("Worker-side Work command execution", () => {
  test("retains bounded stdout/stderr tails and reports the exact exit status", async () => {
    const invocation = create(WorkEffectInvocationSchema, {
      phase: WorkEffectPhase.PRECHECK,
      command: create(CommandSpecSchema, {
        command:
          "printf 'discard-stdout\\nkeep-stdout\\n'; printf 'discard-stderr\\nkeep-stderr\\n' >&2; exit 7",
        workingDirectoryPath: process.cwd(),
        timeoutMs: 2_000n,
      }),
    });

    const result = await runBoundedWorkCommand(invocation, {
      maximumOutputBytes: 12,
      terminationGraceMs: 250,
      environment: { PATH: "/usr/bin:/bin" },
      networkPolicy: "fixture-loopback-only",
    }, new AbortController().signal);

    expect(result.exitCode).toBe(7);
    expect(result.timedOut).toBe(false);
    expect(new TextDecoder().decode(result.stdoutTail)).toBe("keep-stdout\n");
    expect(new TextDecoder().decode(result.stderrTail)).toBe("keep-stderr\n");
    expect(result.durationMs).toBeGreaterThanOrEqual(0n);
  });

  test("times out and reaps the entire detached process group", async () => {
    const invocation = create(WorkEffectInvocationSchema, {
      phase: WorkEffectPhase.VERIFICATION,
      verificationCommandIndex: 0,
      command: create(CommandSpecSchema, {
        command: "sleep 30 & wait",
        workingDirectoryPath: process.cwd(),
        timeoutMs: 25n,
      }),
    });

    const result = await runBoundedWorkCommand(invocation, {
      maximumOutputBytes: 128,
      terminationGraceMs: 25,
      environment: { PATH: "/usr/bin:/bin" },
      networkPolicy: "fixture-loopback-only",
    }, new AbortController().signal);

    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeUndefined();
  });

  test("cancellation rejects only after child cleanup completes", async () => {
    const invocation = create(WorkEffectInvocationSchema, {
      phase: WorkEffectPhase.PRECHECK,
      command: create(CommandSpecSchema, {
        command: "sleep 30 & wait",
        workingDirectoryPath: process.cwd(),
        timeoutMs: 30_000n,
      }),
    });
    const controller = new AbortController();
    const execution = runBoundedWorkCommand(invocation, {
      maximumOutputBytes: 128,
      terminationGraceMs: 25,
      environment: { PATH: "/usr/bin:/bin" },
      networkPolicy: "fixture-loopback-only",
    }, controller.signal);
    setTimeout(() => controller.abort(new DOMException("cancelled", "AbortError")), 20);

    await expect(execution).rejects.toMatchObject({ name: "AbortError" });
  });
});
