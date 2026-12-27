import { describe, expect, test } from "bun:test";
import { clone, create } from "@bufbuild/protobuf";
import {
  CommandResultSchema,
  CommandSpecSchema,
  VerificationContractSchema,
  WorkSkipReason,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  WorkEffectInvocationSchema,
  WorkEffectPhase,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { transportTestUid } from "./transport-test-fixture.ts";
import {
  classifyPrecheckResult,
  classifyVerificationProgress,
  classifyWorkCommandResult,
  validateVerificationContract,
  validateWorkCommandSpec,
  validateWorkEffectInvocation,
  workEffectOperationInputSha256,
  WorkEffectKernelError,
} from "./work-effect-kernel.ts";

const LIMITS = Object.freeze({
  maxCommandTimeoutMilliseconds: 3_600_000,
  maxVerificationCommands: 16,
  maxCommandResultBytes: 65_536,
});

function command(
  source = "bun test",
  path: string | undefined = "/work/project",
  timeoutMs = 30_000n,
) {
  return create(CommandSpecSchema, {
    command: source,
    workingDirectoryPath: path,
    timeoutMs,
  });
}

function result(input: {
  exitCode?: number;
  timedOut?: boolean;
  stdoutTail?: Uint8Array;
  stderrTail?: Uint8Array;
  artifactUids?: string[];
} = {}) {
  return create(CommandResultSchema, {
    ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
    timedOut: input.timedOut ?? false,
    ...(input.stdoutTail === undefined ? {} : { stdoutTail: input.stdoutTail }),
    ...(input.stderrTail === undefined ? {} : { stderrTail: input.stderrTail }),
    durationMs: 100n,
    ...(input.artifactUids === undefined
      ? {}
      : { artifactUids: input.artifactUids }),
  });
}

describe("Work effect kernel", () => {
  test("accepts only bounded commands with canonical absolute working directories", () => {
    expect(() => validateWorkCommandSpec(command(), LIMITS)).not.toThrow();
    expect(() =>
      validateWorkCommandSpec(command("pwd", "/", 3_600_000n), LIMITS)
    ).not.toThrow();

    for (
      const [name, invalid] of [
        ["blank source", command("  ")],
        ["NUL source", command("echo \0 nope")],
        ["absent cwd", create(CommandSpecSchema, {
          command: "pwd",
          timeoutMs: 1n,
        })],
        ["relative cwd", command("pwd", "relative")],
        ["trailing separator", command("pwd", "/work/")],
        ["repeated separator", command("pwd", "/work//project")],
        ["dot segment", command("pwd", "/work/./project")],
        ["parent segment", command("pwd", "/work/../project")],
        ["non-NFC cwd", command("pwd", "/e\u0301")],
        ["root escape", command("pwd", "/../../escape")],
        ["zero timeout", command("pwd", "/work", 0n)],
        ["oversized timeout", command("pwd", "/work", 3_600_001n)],
      ] as const
    ) {
      expect(
        () => validateWorkCommandSpec(invalid, LIMITS),
        name,
      ).toThrow(WorkEffectKernelError);
    }
  });

  test("validates a nonempty ordered verification contract within its limit", () => {
    const verification = create(VerificationContractSchema, {
      commands: [command("lint"), command("test")],
    });
    expect(() => validateVerificationContract(verification, LIMITS))
      .not.toThrow();
    expect(() =>
      validateVerificationContract(
        create(VerificationContractSchema),
        LIMITS,
      )
    ).toThrow("Verification command count");
    expect(() =>
      validateVerificationContract(
        create(VerificationContractSchema, {
          commands: Array.from(
            { length: LIMITS.maxVerificationCommands + 1 },
            (_, index) => command(`check-${index}`),
          ),
        }),
        LIMITS,
      )
    ).toThrow("Verification command count");
  });

  test("purpose-closes invocation indices and hashes every command mutation", () => {
    const precheck = create(WorkEffectInvocationSchema, {
      phase: WorkEffectPhase.PRECHECK,
      command: command("precheck"),
    });
    const verification = create(WorkEffectInvocationSchema, {
      phase: WorkEffectPhase.VERIFICATION,
      command: command("verify"),
      verificationCommandIndex: 0,
    });
    expect(() => validateWorkEffectInvocation(precheck, LIMITS)).not.toThrow();
    expect(() => validateWorkEffectInvocation(verification, LIMITS))
      .not.toThrow();
    expect(workEffectOperationInputSha256(precheck, LIMITS)).toEqual(
      workEffectOperationInputSha256(
        clone(WorkEffectInvocationSchema, precheck),
        LIMITS,
      ),
    );

    const basis = workEffectOperationInputSha256(verification, LIMITS);
    for (
      const changed of [
        create(WorkEffectInvocationSchema, {
          phase: WorkEffectPhase.VERIFICATION,
          command: command("verify --all"),
          verificationCommandIndex: 0,
        }),
        create(WorkEffectInvocationSchema, {
          phase: WorkEffectPhase.VERIFICATION,
          command: command("verify"),
          verificationCommandIndex: 1,
        }),
        create(WorkEffectInvocationSchema, {
          phase: WorkEffectPhase.VERIFICATION,
          command: command("verify", "/work/other"),
          verificationCommandIndex: 0,
        }),
      ]
    ) {
      expect(workEffectOperationInputSha256(changed, LIMITS)).not.toEqual(basis);
    }

    expect(() =>
      validateWorkEffectInvocation(
        create(WorkEffectInvocationSchema, {
          phase: WorkEffectPhase.PRECHECK,
          command: command(),
          verificationCommandIndex: 0,
        }),
        LIMITS,
      )
    ).toThrow("phase and command index");
    expect(() =>
      validateWorkEffectInvocation(
        create(WorkEffectInvocationSchema, {
          phase: WorkEffectPhase.VERIFICATION,
          command: command(),
        }),
        LIMITS,
      )
    ).toThrow("phase and command index");
  });

  test("classifies bounded Worker facts without treating malformed results as success", () => {
    expect(classifyWorkCommandResult(result({ exitCode: 0 }), LIMITS))
      .toEqual({ outcome: "zero" });
    expect(classifyWorkCommandResult(result({ exitCode: 17 }), LIMITS))
      .toEqual({ outcome: "nonzero", exitCode: 17 });
    expect(classifyWorkCommandResult(result({ timedOut: true }), LIMITS))
      .toEqual({ outcome: "timeout" });
    expect(
      classifyWorkCommandResult(
        result({ timedOut: true, exitCode: 137 }),
        LIMITS,
      ).outcome,
    ).toBe("malformed");
    expect(classifyWorkCommandResult(result(), LIMITS).outcome)
      .toBe("malformed");
    const artifactUid = transportTestUid("art", 1);
    expect(
      classifyWorkCommandResult(
        result({ exitCode: 0, artifactUids: [artifactUid, artifactUid] }),
        LIMITS,
      ).outcome,
    ).toBe("malformed");
    expect(() =>
      classifyWorkCommandResult(
        result({ exitCode: 0, artifactUids: ["art_invalid"] }),
        LIMITS,
      )
    ).toThrow("invalid Artifact uid");
    expect(() =>
      classifyWorkCommandResult(
        result({ exitCode: 0, stdoutTail: new Uint8Array(256) }),
        { ...LIMITS, maxCommandResultBytes: 32 },
      )
    ).toThrow("published byte limit");
  });

  test("maps precheck zero, nonzero, timeout, and malformed facts exactly", () => {
    expect(classifyPrecheckResult(result({ exitCode: 0 }), LIMITS))
      .toEqual({ outcome: "continue" });
    expect(classifyPrecheckResult(result({ exitCode: 1 }), LIMITS))
      .toEqual({
        outcome: "skip",
        skipReason: WorkSkipReason.PRECHECK_NONZERO,
      });
    expect(classifyPrecheckResult(result({ timedOut: true }), LIMITS))
      .toEqual({
        outcome: "skip",
        skipReason: WorkSkipReason.PRECHECK_TIMEOUT,
      });
    const malformed = classifyPrecheckResult(result(), LIMITS);
    expect(malformed.outcome).toBe("failed");
    if (malformed.outcome === "failed") {
      expect(malformed.terminalError).toMatchObject({
        code: ErrorCode.INVALID_ARGUMENT,
        retryable: false,
      });
    }
  });

  test("classifies only an exact ordered verification prefix", () => {
    expect(
      classifyVerificationProgress([result({ exitCode: 0 })], 2, LIMITS),
    ).toEqual({ outcome: "continue" });
    expect(
      classifyVerificationProgress(
        [result({ exitCode: 0 }), result({ exitCode: 0 })],
        2,
        LIMITS,
      ),
    ).toEqual({ outcome: "succeeded" });

    const nonzero = classifyVerificationProgress(
      [result({ exitCode: 0 }), result({ exitCode: 2 })],
      2,
      LIMITS,
    );
    expect(nonzero).toMatchObject({
      outcome: "failed",
      failedCommandIndex: 1,
      terminalError: {
        code: ErrorCode.FAILED_PRECONDITION,
        retryable: false,
      },
    });
    expect(
      classifyVerificationProgress(
        [result({ timedOut: true })],
        2,
        LIMITS,
      ),
    ).toMatchObject({
      outcome: "failed",
      failedCommandIndex: 0,
      terminalError: { code: ErrorCode.DEADLINE_EXCEEDED },
    });
    expect(classifyVerificationProgress([result()], 1, LIMITS))
      .toMatchObject({
        outcome: "failed",
        failedCommandIndex: 0,
        terminalError: { code: ErrorCode.INVALID_ARGUMENT },
      });
    expect(() =>
      classifyVerificationProgress(
        [result({ exitCode: 1 }), result({ exitCode: 0 })],
        2,
        LIMITS,
      )
    ).toThrow("continues after a terminal command");
    expect(() => classifyVerificationProgress([], 1, LIMITS))
      .toThrow("declared command order");
    expect(() =>
      classifyVerificationProgress([result({ exitCode: 0 })], 0, LIMITS)
    ).toThrow("declared command order");
  });
});
