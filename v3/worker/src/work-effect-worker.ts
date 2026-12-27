import { create, equals, fromBinary } from "@bufbuild/protobuf";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

import {
  CommandResultSchema,
  type CommandResult,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  WorkEffectPhase,
  ReportWorkEffectResultRequestSchema,
  type WorkEffectInvocation,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  ExecutionNetworkMode,
  type ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type { PublicSigningKey } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  ConsumeExecutionLeaseRequestSchema,
  WorkerLeaseExchangeRequestSchema,
  WorkerLeaseExchangeResponseSchema,
  type WorkerLeaseExchangeResponse,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { verifySessionAuthSignature } from "../../sdk/ts/src/session-auth.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { workEffectOperationInputSha256 } from "../../host/src/work-effect-kernel.ts";
import type { WorkerLeaseChannel } from "./production-runtime.ts";

const LEASE_SIGNATURE_DOMAIN = new TextEncoder().encode("spaces.v1/execution-lease\0");
const SHA256_BYTES = 32;

export interface WorkEffectWorkerPolicy {
  readonly workerRef: string;
  readonly hostSigningKey: PublicSigningKey;
  readonly leaseChannel: WorkerLeaseChannel;
  readonly maximumCommandTimeoutMilliseconds: number;
  readonly maximumVerificationCommands: number;
  readonly maximumCommandResultBytes: number;
  readonly maximumOutputBytes: number;
  readonly terminationGraceMs: number;
  readonly now?: () => Date;
  resolveEnvironment(
    environmentKeyRefs: readonly string[],
    signal: AbortSignal,
  ): Promise<Readonly<Record<string, string>>>;
}

/** Authenticated field-8 Work effect implementation for the production Worker runtime. */
export class ProductionWorkEffectWorker {
  readonly #policy: WorkEffectWorkerPolicy;
  readonly #consumed = new Set<string>();

  constructor(policy: WorkEffectWorkerPolicy) { this.#policy = policy; }

  async executeLease(leaseFrame: Uint8Array, signal: AbortSignal): Promise<void> {
    const lease = this.#decodeAndValidateLease(leaseFrame);
    if (this.#consumed.has(lease.executionLeaseUid)) {
      throw new WorkEffectWorkerAuthorizationError("EXECUTION_LEASE_REPLAYED");
    }
    const consume = create(ConsumeExecutionLeaseRequestSchema, {
      executionLeaseUid: lease.executionLeaseUid,
      workerRef: lease.workerRef,
      nonce: lease.nonce,
      hostSignature: lease.hostSignature,
    });
    const consumeFrame = await this.#policy.leaseChannel.exchange(
      canonicalProtoBytes(WorkerLeaseExchangeRequestSchema, create(
        WorkerLeaseExchangeRequestSchema,
        { request: { case: "consume", value: consume } },
      )),
      signal,
    );
    const exchange = decodeCanonicalExchange(consumeFrame);
    if (
      exchange.response.case !== "consume" ||
      exchange.response.value.state !== ExecutionLeaseState.CONSUMED ||
      exchange.response.value.lease === undefined ||
      !equals(ExecutionLeaseSchema, exchange.response.value.lease, lease) ||
      exchange.response.value.workEffectInvocation === undefined
    ) {
      throw new WorkEffectWorkerAuthorizationError("WORK_EFFECT_CONSUME_MISMATCH");
    }
    const invocation = exchange.response.value.workEffectInvocation;
    const expectedPurpose = invocation.phase === WorkEffectPhase.PRECHECK
      ? ExecutionLeasePurpose.WORK_PRECHECK
      : invocation.phase === WorkEffectPhase.VERIFICATION
        ? ExecutionLeasePurpose.WORK_VERIFICATION
        : undefined;
    if (expectedPurpose === undefined || lease.purpose !== expectedPurpose) {
      throw new WorkEffectWorkerAuthorizationError("WORK_EFFECT_PURPOSE_PHASE_MISMATCH");
    }
    const limits = {
      maxCommandTimeoutMilliseconds: this.#policy.maximumCommandTimeoutMilliseconds,
      maxVerificationCommands: this.#policy.maximumVerificationCommands,
      maxCommandResultBytes: this.#policy.maximumCommandResultBytes,
    };
    const expectedInput = workEffectOperationInputSha256(invocation, limits);
    if (!sameBytes(expectedInput, lease.operationInputSha256!)) {
      throw new WorkEffectWorkerAuthorizationError("WORK_EFFECT_INPUT_MISMATCH");
    }
    const command = invocation.command!;
    if (
      !sameOrderedStrings(
        lease.contextManifest!.workspacePathPrefixes,
        [command.workingDirectoryPath!],
      ) ||
      !sameOrderedStrings(
        lease.authority!.workspacePathPrefixes,
        [command.workingDirectoryPath!],
      ) ||
      lease.authority!.resources!.maximumWallTimeMs === undefined ||
      lease.authority!.resources!.maximumWallTimeMs! < command.timeoutMs
    ) {
      throw new WorkEffectWorkerAuthorizationError("WORK_EFFECT_PATH_OR_WALL_BOUND_MISMATCH");
    }
    this.#consumed.add(lease.executionLeaseUid);
    const manifestRefs = lease.contextManifest!.environmentKeyRefs;
    const authorityRefs = lease.authority!.process!.environmentKeyRefs;
    if (!sameOrderedStrings(manifestRefs, authorityRefs)) {
      throw new WorkEffectWorkerAuthorizationError("WORK_EFFECT_ENVIRONMENT_MISMATCH");
    }
    const environment = await this.#policy.resolveEnvironment(manifestRefs, signal);
    if (
      Object.keys(environment).length !== manifestRefs.length ||
      Object.keys(environment).some((key) => !manifestRefs.includes(key))
    ) {
      throw new WorkEffectWorkerAuthorizationError("WORK_EFFECT_ENVIRONMENT_WIDENED");
    }
    const mode = lease.authority!.networkPolicy!.mode;
    if (mode === ExecutionNetworkMode.ALLOW_LIST) {
      throw new WorkEffectWorkerAuthorizationError("WORK_EFFECT_NETWORK_ALLOWLIST_UNSUPPORTED");
    }
    if (mode !== lease.contextManifest!.networkPolicy!.mode) {
      throw new WorkEffectWorkerAuthorizationError("WORK_EFFECT_NETWORK_MISMATCH");
    }
    const maximumAuthorityOutput = lease.authority!.resources!.maximumOutputBytes;
    const result = await runBoundedWorkCommand(invocation, {
      maximumOutputBytes: Math.min(
        this.#policy.maximumOutputBytes,
        maximumAuthorityOutput === undefined
          ? this.#policy.maximumOutputBytes
          : Number(maximumAuthorityOutput),
      ),
      terminationGraceMs: this.#policy.terminationGraceMs,
      environment,
      networkPolicy: mode === ExecutionNetworkMode.NONE ? "deny" : "allow",
      wallTimeLimitMs: Math.max(
        0,
        timestampMillis(lease.expiresAt!) -
          (this.#policy.now ?? (() => new Date()))().getTime(),
      ),
    }, signal);
    const report = create(ReportWorkEffectResultRequestSchema, {
      executionLeaseUid: lease.executionLeaseUid,
      workAttemptUid: lease.workAttemptUid!,
      phase: invocation.phase,
      result,
      idempotencyKey: `complete:${lease.executionLeaseUid}`,
    });
    const reportFrame = await this.#policy.leaseChannel.exchange(
      canonicalProtoBytes(WorkerLeaseExchangeRequestSchema, create(
        WorkerLeaseExchangeRequestSchema,
        { request: { case: "reportWorkEffectResult", value: report } },
      )),
      signal,
    );
    const acknowledgement = decodeCanonicalExchange(reportFrame);
    if (
      acknowledgement.response.case !== "reportWorkEffectResult" ||
      acknowledgement.response.value.attempt === undefined ||
      acknowledgement.response.value.attempt.workAttemptUid !== lease.workAttemptUid
    ) {
      throw new WorkEffectWorkerAuthorizationError("WORK_EFFECT_ACK_MISMATCH");
    }
  }

  #decodeAndValidateLease(frame: Uint8Array): ExecutionLease {
    let lease: ExecutionLease;
    try { lease = fromBinary(ExecutionLeaseSchema, frame); }
    catch { throw new WorkEffectWorkerAuthorizationError("INVALID_EXECUTION_LEASE"); }
    if (!sameBytes(canonicalProtoBytes(ExecutionLeaseSchema, lease), frame)) {
      throw new WorkEffectWorkerAuthorizationError("NON_CANONICAL_EXECUTION_LEASE");
    }
    const now = (this.#policy.now ?? (() => new Date()))().getTime();
    if (
      lease.workerRef !== this.#policy.workerRef ||
      (lease.purpose !== ExecutionLeasePurpose.WORK_PRECHECK &&
        lease.purpose !== ExecutionLeasePurpose.WORK_VERIFICATION) ||
      lease.workItemUid === undefined || lease.workAttemptUid === undefined ||
      lease.agentSessionUid !== undefined || lease.turnUid !== undefined ||
      lease.bridgeUid !== undefined || lease.operationInputSha256?.byteLength !== SHA256_BYTES ||
      lease.contextManifest === undefined || lease.authority === undefined ||
      lease.authority.process === undefined || lease.authority.resources === undefined ||
      lease.contextManifest.networkPolicy === undefined ||
      lease.authority.networkPolicy === undefined ||
      lease.nonce.byteLength < SHA256_BYTES || lease.hostSignature.byteLength === 0 ||
      lease.issuedAt === undefined || lease.expiresAt === undefined ||
      timestampMillis(lease.issuedAt) > now || timestampMillis(lease.expiresAt) <= now
    ) throw new WorkEffectWorkerAuthorizationError("WORK_EFFECT_LEASE_BINDING_INVALID");
    const manifest = create(ContextManifestSchema, {
      ...lease.contextManifest,
      canonicalSha256: new Uint8Array(),
    });
    const manifestDigest = sha256(canonicalProtoBytes(ContextManifestSchema, manifest));
    const authorityDigest = sha256(canonicalProtoBytes(ExecutionAuthoritySchema, lease.authority));
    if (
      !sameBytes(manifestDigest, lease.contextManifest.canonicalSha256) ||
      !sameBytes(manifestDigest, lease.contextManifestSha256) ||
      !sameBytes(authorityDigest, lease.authoritySha256)
    ) throw new WorkEffectWorkerAuthorizationError("WORK_EFFECT_LEASE_DIGEST_INVALID");
    const cleared = create(ExecutionLeaseSchema, {
      ...lease,
      hostSignature: new Uint8Array(),
    });
    if (!verifySessionAuthSignature(
      this.#policy.hostSigningKey,
      Buffer.concat([LEASE_SIGNATURE_DOMAIN, canonicalProtoBytes(ExecutionLeaseSchema, cleared)]),
      lease.hostSignature,
    )) throw new WorkEffectWorkerAuthorizationError("WORK_EFFECT_LEASE_SIGNATURE_INVALID");
    return lease;
  }
}

export class WorkEffectWorkerAuthorizationError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "WorkEffectWorkerAuthorizationError";
  }
}

export interface WorkCommandExecutionPolicy {
  readonly maximumOutputBytes: number;
  readonly terminationGraceMs: number;
  readonly environment: Readonly<Record<string, string>>;
  /** `fixture-loopback-only` is accepted solely by repository-owned offline tests. */
  readonly networkPolicy: "deny" | "allow" | "fixture-loopback-only";
  readonly wallTimeLimitMs?: number;
}

/**
 * Executes one already-authenticated WorkEffectInvocation in the effects plane.
 * The promise settles only after the detached process group has closed, including
 * timeout and caller-cancellation paths.
 */
export async function runBoundedWorkCommand(
  invocation: WorkEffectInvocation,
  policy: WorkCommandExecutionPolicy,
  signal: AbortSignal,
): Promise<CommandResult> {
  validateInput(invocation, policy);
  signal.throwIfAborted();
  const command = invocation.command!;
  const started = performance.now();
  const launch = shellLaunch(command.command, policy.networkPolicy);
  const child = spawn(launch.executable, launch.arguments, {
    cwd: command.workingDirectoryPath!,
    detached: true,
    env: { ...policy.environment },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stdout = new TailBuffer(policy.maximumOutputBytes);
  const stderr = new TailBuffer(policy.maximumOutputBytes);
  child.stdout!.on("data", (chunk: Uint8Array) => stdout.append(chunk));
  child.stderr!.on("data", (chunk: Uint8Array) => stderr.append(chunk));

  let timedOut = false;
  let cancelled = false;
  let terminating = false;
  let forceTimer: ReturnType<typeof setTimeout> | undefined;
  const terminate = () => {
    if (terminating || child.exitCode !== null || child.signalCode !== null) return;
    terminating = true;
    try { process.kill(-child.pid!, "SIGTERM"); } catch { /* already reaped */ }
    forceTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already reaped */ }
      }
    }, policy.terminationGraceMs);
  };
  const abort = () => {
    cancelled = true;
    terminate();
  };
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  const remainingLeaseMs = policy.wallTimeLimitMs === undefined
    ? Number(command.timeoutMs)
    : policy.wallTimeLimitMs;
  const timeout = setTimeout(() => {
    timedOut = true;
    terminate();
  }, Math.min(Number(command.timeoutMs), remainingLeaseMs));

  let exitCode: number | null;
  try {
    exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
  } finally {
    clearTimeout(timeout);
    if (forceTimer !== undefined) clearTimeout(forceTimer);
    signal.removeEventListener("abort", abort);
  }
  if (cancelled) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException("Work command cancelled", "AbortError");
  }
  const durationMs = BigInt(Math.max(0, Math.ceil(performance.now() - started)));
  return create(CommandResultSchema, {
    ...(timedOut ? {} : { exitCode: exitCode ?? 1 }),
    timedOut,
    stdoutTail: stdout.bytes(),
    stderrTail: stderr.bytes(),
    durationMs,
  });
}

function validateInput(
  invocation: WorkEffectInvocation,
  policy: WorkCommandExecutionPolicy,
): void {
  const command = invocation.command;
  if (
    command === undefined || command.command.trim().length === 0 ||
    command.command.includes("\0") || command.workingDirectoryPath === undefined ||
    !command.workingDirectoryPath.startsWith("/") || command.timeoutMs <= 0n ||
    (invocation.phase !== WorkEffectPhase.PRECHECK &&
      invocation.phase !== WorkEffectPhase.VERIFICATION) ||
    (invocation.phase === WorkEffectPhase.PRECHECK) !==
      (invocation.verificationCommandIndex === undefined) ||
    !Number.isSafeInteger(policy.maximumOutputBytes) || policy.maximumOutputBytes < 0 ||
    !Number.isSafeInteger(policy.terminationGraceMs) || policy.terminationGraceMs < 1
  ) {
    throw new TypeError("Work command execution input is invalid");
  }
}

function shellLaunch(
  command: string,
  networkPolicy: WorkCommandExecutionPolicy["networkPolicy"],
): { readonly executable: string; readonly arguments: readonly string[] } {
  if (networkPolicy === "deny") {
    if (process.platform !== "darwin") {
      throw new Error("Network-denied Work commands require the macOS sandbox profile");
    }
    return {
      executable: "/usr/bin/sandbox-exec",
      arguments: [
        "-p",
        "(version 1) (allow default) (deny network*)",
        "/bin/sh",
        "-c",
        command,
      ],
    };
  }
  return { executable: "/bin/sh", arguments: ["-c", command] };
}

class TailBuffer {
  readonly #limit: number;
  #value = Buffer.alloc(0);

  constructor(limit: number) { this.#limit = limit; }

  append(chunk: Uint8Array): void {
    if (this.#limit === 0) return;
    const combined = Buffer.concat([this.#value, chunk]);
    this.#value = combined.subarray(Math.max(0, combined.byteLength - this.#limit));
  }

  bytes(): Uint8Array { return new Uint8Array(this.#value); }
}

function decodeCanonicalExchange(frame: Uint8Array): WorkerLeaseExchangeResponse {
  let exchange: WorkerLeaseExchangeResponse;
  try { exchange = fromBinary(WorkerLeaseExchangeResponseSchema, frame); }
  catch { throw new WorkEffectWorkerAuthorizationError("INVALID_WORKER_EXCHANGE"); }
  if (!sameBytes(canonicalProtoBytes(WorkerLeaseExchangeResponseSchema, exchange), frame)) {
    throw new WorkEffectWorkerAuthorizationError("NON_CANONICAL_WORKER_EXCHANGE");
  }
  return exchange;
}

function sha256(value: Uint8Array): Uint8Array {
  return createHash("sha256").update(value).digest();
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return Buffer.from(left).equals(right);
}

function sameOrderedStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function timestampMillis(value: { seconds: bigint; nanos: number }): number {
  return Number(value.seconds) * 1_000 + Math.floor(value.nanos / 1_000_000);
}
