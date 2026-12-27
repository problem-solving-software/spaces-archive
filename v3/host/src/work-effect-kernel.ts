import { create } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import {
  CommandResultSchema,
  type CommandResult,
  type CommandSpec,
  type VerificationContract,
  WorkSkipReason,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  WorkEffectInvocationSchema,
  type WorkEffectInvocation,
  WorkEffectPhase,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
  type Error as SpacesError,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";

export interface WorkEffectKernelLimits {
  readonly maxCommandTimeoutMilliseconds: number;
  readonly maxVerificationCommands: number;
  readonly maxCommandResultBytes: number;
}

export class WorkEffectKernelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkEffectKernelError";
  }
}

export type WorkCommandResultClassification =
  | { readonly outcome: "zero" }
  | { readonly outcome: "nonzero"; readonly exitCode: number }
  | { readonly outcome: "timeout" }
  | { readonly outcome: "malformed"; readonly reason: string };

export type PrecheckResultDecision =
  | { readonly outcome: "continue" }
  | {
    readonly outcome: "skip";
    readonly skipReason:
      | WorkSkipReason.PRECHECK_NONZERO
      | WorkSkipReason.PRECHECK_TIMEOUT;
  }
  | {
    readonly outcome: "failed";
    readonly terminalError: SpacesError;
  };

export type VerificationProgressDecision =
  | { readonly outcome: "continue" }
  | { readonly outcome: "succeeded" }
  | {
    readonly outcome: "failed";
    readonly failedCommandIndex: number;
    readonly terminalError: SpacesError;
  };

// The repository must resolve candidate symlinks before calling this pure
// validator and persist the resulting canonical path in CommandSpec.
export function validateWorkCommandSpec(
  command: CommandSpec,
  limits: WorkEffectKernelLimits,
): void {
  validateLimits(limits);
  if (command.command.trim().length === 0 || command.command.includes("\0")) {
    throw new WorkEffectKernelError(
      "Work command source must be nonempty and contain no NUL",
    );
  }
  if (
    command.timeoutMs === 0n ||
    command.timeoutMs > BigInt(limits.maxCommandTimeoutMilliseconds)
  ) {
    throw new WorkEffectKernelError(
      "Work command timeout is outside the published limit",
    );
  }
  if (command.workingDirectoryPath === undefined) {
    throw new WorkEffectKernelError(
      "Work command working directory must be explicit",
    );
  }
  requireCanonicalAbsolutePath(command.workingDirectoryPath);
}

export function validateVerificationContract(
  verification: VerificationContract,
  limits: WorkEffectKernelLimits,
): void {
  validateLimits(limits);
  if (
    verification.commands.length === 0 ||
    verification.commands.length > limits.maxVerificationCommands
  ) {
    throw new WorkEffectKernelError(
      "Verification command count is outside the published limit",
    );
  }
  for (const command of verification.commands) {
    validateWorkCommandSpec(command, limits);
  }
}

export function validateWorkEffectInvocation(
  invocation: WorkEffectInvocation,
  limits: WorkEffectKernelLimits,
): void {
  if (invocation.command === undefined) {
    throw new WorkEffectKernelError(
      "Work effect invocation is missing its command",
    );
  }
  validateWorkCommandSpec(invocation.command, limits);
  if (
    invocation.phase === WorkEffectPhase.PRECHECK
      ? invocation.verificationCommandIndex !== undefined
      : invocation.phase === WorkEffectPhase.VERIFICATION
      ? invocation.verificationCommandIndex === undefined
      : true
  ) {
    throw new WorkEffectKernelError(
      "Work effect invocation phase and command index are inconsistent",
    );
  }
}

export function workEffectOperationInputSha256(
  invocation: WorkEffectInvocation,
  limits: WorkEffectKernelLimits,
): Uint8Array {
  validateWorkEffectInvocation(invocation, limits);
  return createHash("sha256")
    .update(canonicalProtoBytes(WorkEffectInvocationSchema, invocation))
    .digest();
}

export function classifyWorkCommandResult(
  result: CommandResult,
  limits: WorkEffectKernelLimits,
): WorkCommandResultClassification {
  validateLimits(limits);
  const bytes = canonicalProtoBytes(CommandResultSchema, result);
  if (bytes.byteLength > limits.maxCommandResultBytes) {
    throw new WorkEffectKernelError(
      "Work command result exceeds the published byte limit",
    );
  }
  for (const artifactUid of result.artifactUids) {
    if (!validTypedUid(artifactUid, "art")) {
      throw new WorkEffectKernelError(
        "Work command result contains an invalid Artifact uid",
      );
    }
  }
  if (new Set(result.artifactUids).size !== result.artifactUids.length) {
    return {
      outcome: "malformed",
      reason: "duplicate Artifact references",
    };
  }
  if (result.timedOut) {
    return result.exitCode === undefined
      ? { outcome: "timeout" }
      : {
        outcome: "malformed",
        reason: "a timed-out result also carried an exit code",
      };
  }
  if (result.exitCode === undefined) {
    return {
      outcome: "malformed",
      reason: "a completed result omitted its exit code",
    };
  }
  return result.exitCode === 0
    ? { outcome: "zero" }
    : { outcome: "nonzero", exitCode: result.exitCode };
}

export function classifyPrecheckResult(
  result: CommandResult,
  limits: WorkEffectKernelLimits,
): PrecheckResultDecision {
  const classification = classifyWorkCommandResult(result, limits);
  switch (classification.outcome) {
    case "zero":
      return { outcome: "continue" };
    case "nonzero":
      return {
        outcome: "skip",
        skipReason: WorkSkipReason.PRECHECK_NONZERO,
      };
    case "timeout":
      return {
        outcome: "skip",
        skipReason: WorkSkipReason.PRECHECK_TIMEOUT,
      };
    case "malformed":
      return {
        outcome: "failed",
        terminalError: terminalWorkEffectError(
          ErrorCode.INVALID_ARGUMENT,
          "Work precheck returned a malformed result",
        ),
      };
  }
}

export function classifyVerificationProgress(
  commandResults: readonly CommandResult[],
  commandCount: number,
  limits: WorkEffectKernelLimits,
): VerificationProgressDecision {
  validateLimits(limits);
  if (
    !Number.isSafeInteger(commandCount) ||
    commandCount <= 0 ||
    commandCount > limits.maxVerificationCommands ||
    commandResults.length === 0 ||
    commandResults.length > commandCount
  ) {
    throw new WorkEffectKernelError(
      "Verification result prefix is outside the declared command order",
    );
  }
  for (let index = 0; index < commandResults.length; index += 1) {
    const classification = classifyWorkCommandResult(
      commandResults[index]!,
      limits,
    );
    if (classification.outcome === "zero") continue;
    if (index !== commandResults.length - 1) {
      throw new WorkEffectKernelError(
        "Verification result prefix continues after a terminal command",
      );
    }
    const terminalError = classification.outcome === "timeout"
      ? terminalWorkEffectError(
        ErrorCode.DEADLINE_EXCEEDED,
        "Work verification command timed out",
      )
      : classification.outcome === "nonzero"
      ? terminalWorkEffectError(
        ErrorCode.FAILED_PRECONDITION,
        "Work verification command exited nonzero",
      )
      : terminalWorkEffectError(
        ErrorCode.INVALID_ARGUMENT,
        "Work verification command returned a malformed result",
      );
    return {
      outcome: "failed",
      failedCommandIndex: index,
      terminalError,
    };
  }
  return commandResults.length === commandCount
    ? { outcome: "succeeded" }
    : { outcome: "continue" };
}

function terminalWorkEffectError(
  code: ErrorCode,
  message: string,
): SpacesError {
  return create(ErrorSchema, {
    code,
    message,
    retryable: false,
  });
}

function requireCanonicalAbsolutePath(value: string): void {
  if (
    value.length === 0 ||
    value.includes("\0") ||
    !value.startsWith("/") ||
    value.normalize("NFC") !== value
  ) {
    throw new WorkEffectKernelError(
      "Work command working directory must be a canonical absolute path",
    );
  }
  const canonicalParts: string[] = [];
  for (const part of value.split("/")) {
    if (part.length === 0 || part === ".") continue;
    if (part === "..") {
      if (canonicalParts.length === 0) {
        throw new WorkEffectKernelError(
          "Work command working directory escapes its root",
        );
      }
      canonicalParts.pop();
    } else {
      canonicalParts.push(part);
    }
  }
  const canonical = `/${canonicalParts.join("/")}`;
  if (canonical !== value) {
    throw new WorkEffectKernelError(
      "Work command working directory is not canonical",
    );
  }
}

function validTypedUid(value: string, prefix: string): boolean {
  const match = new RegExp(`^${prefix}_([0-9a-f]{32})$`).exec(value);
  const tail = match?.[1];
  return tail !== undefined &&
    tail[12] === "7" &&
    ["8", "9", "a", "b"].includes(tail[16]!);
}

function validateLimits(limits: WorkEffectKernelLimits): void {
  if (
    !Number.isSafeInteger(limits.maxCommandTimeoutMilliseconds) ||
    limits.maxCommandTimeoutMilliseconds <= 0 ||
    !Number.isSafeInteger(limits.maxVerificationCommands) ||
    limits.maxVerificationCommands <= 0 ||
    !Number.isSafeInteger(limits.maxCommandResultBytes) ||
    limits.maxCommandResultBytes <= 0
  ) {
    throw new WorkEffectKernelError("Work effect limits are invalid");
  }
}
