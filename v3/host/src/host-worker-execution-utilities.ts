import {
create,
fromBinary,
type DescMessage,
type MessageShape,
} from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import type { ExecutionLease } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
AgentProviderSessionPersistence
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
type ConsumeExecutionLeaseRequest,
type RequestAgentTurnAskResponse
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
CODEX_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/codex-provider-profile.ts";
import {
CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/installed-claude-code-profile.ts";
import {
DurableLedgerInvariantError,
type DurableSpaceLedgerRepository
} from "./durable-space-ledger.ts";
import { WorkerLaunchProfile } from "./worker-launch-profile.ts";
import type { InstalledProviderSeal } from "../../shared/ts/installed-provider-seal.ts";


import { HostWorkerExecutionError,type HostWorkerDeadlineScheduler } from "./host-worker-execution-contracts.ts";
import type { ActiveAgentTurnAsk,Deferred } from "./host-worker-execution-state.ts";

const DEFAULT_MAXIMUM_FRAME_BYTES = 1024 * 1024;
const DEFAULT_FORCE_RETRY_MS = 250;

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

export function requireExactAgentTurnAskDelivery(
  response: RequestAgentTurnAskResponse,
  slot: ActiveAgentTurnAsk,
  generation: bigint,
  runtimeBindingSha256: Uint8Array,
): void {
  const prepared = response.preparedResolution;
  if (
    prepared === undefined ||
    prepared.askUid !== slot.askUid ||
    prepared.executionLeaseUid !== slot.executionLeaseUid ||
    prepared.workerGeneration !== generation ||
    prepared.deliverySha256.byteLength !== 32 ||
    !equalBytes(prepared.runtimeBindingSha256, runtimeBindingSha256)
  ) {
    throw new HostWorkerExecutionError(
      "INVALID_AGENT_TURN_ASK_PREPARED_DELIVERY",
    );
  }
}

export function waitForFinalization(
  finalization: Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const abort = (): void => {
      signal.removeEventListener("abort", abort);
      reject(abortError());
    };
    signal.addEventListener("abort", abort, { once: true });
    void finalization.then(
      () => {
        signal.removeEventListener("abort", abort);
        resolve();
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

export function abortError(): Error {
  const error = new Error("Agent-Turn AnswerAsk request was cancelled");
  error.name = "AbortError";
  return error;
}

export function requireExactConsume(
  lease: ExecutionLease,
  request: ConsumeExecutionLeaseRequest,
): void {
  if (
    request.executionLeaseUid !== lease.executionLeaseUid ||
    request.workerRef !== lease.workerRef ||
    !equalBytes(request.nonce, lease.nonce) ||
    !equalBytes(request.hostSignature, lease.hostSignature)
  ) {
    throw new HostWorkerExecutionError("EXECUTION_LEASE_BINDING_MISMATCH");
  }
}

export function decodeCanonical<Desc extends DescMessage>(
  schema: Desc,
  bytes: Uint8Array,
  maximumBytes: number,
  code: string,
): MessageShape<Desc> {
  if (bytes.byteLength === 0 || bytes.byteLength > maximumBytes) {
    throw new HostWorkerExecutionError("WORKER_FRAME_LIMIT_EXCEEDED");
  }
  try {
    const value = fromBinary(schema, bytes);
    if (!equalBytes(bytes, canonicalProtoBytes(schema, value))) {
      throw new HostWorkerExecutionError(code);
    }
    return value;
  } catch (error) {
    if (error instanceof HostWorkerExecutionError) throw error;
    throw new HostWorkerExecutionError(code, { cause: error });
  }
}

export function boundedCanonical<Desc extends DescMessage>(
  schema: Desc,
  value: MessageShape<Desc>,
  maximumBytes: number,
): Uint8Array {
  const bytes = canonicalProtoBytes(schema, value);
  if (bytes.byteLength === 0 || bytes.byteLength > maximumBytes) {
    throw new HostWorkerExecutionError("WORKER_FRAME_LIMIT_EXCEEDED");
  }
  return bytes;
}

export function positiveBound(value: number | undefined): number {
  const bound = value ?? DEFAULT_MAXIMUM_FRAME_BYTES;
  if (!Number.isSafeInteger(bound) || bound <= 0) {
    throw new HostWorkerExecutionError("INVALID_WORKER_FRAME_BOUND");
  }
  return bound;
}

export function interruptionGrace(value: number | undefined): number {
  const grace = value ?? 5_000;
  if (!Number.isSafeInteger(grace) || grace < 1 || grace > 5_000) {
    throw new HostWorkerExecutionError("INVALID_WORKER_INTERRUPTION_GRACE");
  }
  return grace;
}

export function forceRetry(value: number | undefined): number {
  const retry = value ?? DEFAULT_FORCE_RETRY_MS;
  if (!Number.isSafeInteger(retry) || retry < 1 || retry > 5_000) {
    throw new HostWorkerExecutionError("INVALID_WORKER_FORCE_RETRY");
  }
  return retry;
}

export function retryableForceCleanupFailure(error: unknown): boolean {
  let current = error;
  const visited = new Set<unknown>();
  while (current !== undefined && current !== null && !visited.has(current)) {
    visited.add(current);
    if (current instanceof DurableLedgerInvariantError) return false;
    if (
      current instanceof Error && "retryableForceCleanup" in current &&
      typeof current.retryableForceCleanup === "boolean"
    ) return current.retryableForceCleanup;
    if (current instanceof HostWorkerExecutionError && (
      current.code === "INVALID_WORKER_FORCE_CLEANUP_PROOF" ||
      current.code === "WORKER_INTERRUPTED_GENERATION_MISMATCH" ||
      current.code === "WORKER_FORCE_CLEANUP_NOT_DUE"
    )) return false;
    current = current instanceof Error ? current.cause : undefined;
  }
  return true;
}

export function defaultDeadlineScheduler(now: () => Date): HostWorkerDeadlineScheduler {
  return {
    now,
    async waitUntil(deadline: Date, signal: AbortSignal): Promise<void> {
      while (true) {
        if (signal.aborted) throw new HostWorkerExecutionError("WORKER_DEADLINE_CANCELLED");
        const remaining = deadline.getTime() - now().getTime();
        if (remaining <= 0) return;
        await abortableDelay(Math.min(remaining, 2_147_483_647), signal);
      }
    },
  };
}

export function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    const abort = (): void => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      reject(new HostWorkerExecutionError("WORKER_DEADLINE_CANCELLED"));
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

export function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

export function timestampFromDate(value: Date): MessageShape<typeof TimestampSchema> {
  const milliseconds = value.getTime();
  if (!Number.isSafeInteger(milliseconds)) {
    throw new HostWorkerExecutionError("INVALID_WORKER_FORCE_DEADLINE");
  }
  const seconds = Math.floor(milliseconds / 1_000);
  return create(TimestampSchema, {
    seconds: BigInt(seconds),
    nanos: (milliseconds - seconds * 1_000) * 1_000_000,
  });
}

export function timestampDate(value: MessageShape<typeof TimestampSchema>): number {
  if (
    value.nanos < 0 || value.nanos > 999_999_999 ||
    !Number.isSafeInteger(value.nanos)
  ) {
    throw new HostWorkerExecutionError("INVALID_WORKER_FORCE_DEADLINE");
  }
  const milliseconds = value.seconds * 1_000n + BigInt(Math.floor(value.nanos / 1_000_000));
  const result = Number(milliseconds);
  if (!Number.isSafeInteger(result) || Math.abs(result) > 8_640_000_000_000_000) {
    throw new HostWorkerExecutionError("INVALID_WORKER_FORCE_DEADLINE");
  }
  return result;
}

export function timestampDateCeiling(value: MessageShape<typeof TimestampSchema>): number {
  const milliseconds = timestampDate(value);
  if (value.nanos % 1_000_000 === 0) return milliseconds;
  const result = milliseconds + 1;
  if (!Number.isSafeInteger(result) || Math.abs(result) > 8_640_000_000_000_000) {
    throw new HostWorkerExecutionError("INVALID_WORKER_FORCE_DEADLINE");
  }
  return result;
}

export function selectWorkerLaunchProfile(
  ledger: DurableSpaceLedgerRepository,
  lease: ExecutionLease,
): WorkerLaunchProfile {
  if (lease.agentSessionUid === undefined) return WorkerLaunchProfile.NONE;
  const session = ledger.findAgentSession(lease.agentSessionUid);
  if (
    session === undefined ||
    session.agentSessionUid !== lease.agentSessionUid ||
    session.participantUid !== lease.participantUid
  ) {
    throw new HostWorkerExecutionError("WORKER_LAUNCH_SESSION_BINDING_MISMATCH");
  }
  const isCodex = session.harnessRef === "openai.codex-app-server" && session.providerRef === "openai";
  const isClaude = session.harnessRef === "anthropic.claude-code" && session.providerRef === "anthropic";
  if (!isCodex && !isClaude) return WorkerLaunchProfile.NONE;
  if (
    session.providerSessionPersistence !==
      AgentProviderSessionPersistence.PERSISTENT
  ) {
    return WorkerLaunchProfile.NONE;
  }
  if (isCodex && session.providerStateRef !== CODEX_PERSISTENT_PROVIDER_STATE_REF) {
    throw new HostWorkerExecutionError("WORKER_LAUNCH_PROFILE_INVALID");
  }
  if (isClaude && session.providerStateRef !== CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF) {
    throw new HostWorkerExecutionError("WORKER_LAUNCH_PROFILE_INVALID");
  }
  return isCodex ? WorkerLaunchProfile.CODEX_PERSISTENT_DEFAULT_V1 : WorkerLaunchProfile.CLAUDE_CODE_PERSISTENT_DEFAULT_V1;
}

export function installedProviderSealForLaunchProfile(
  launchProfile: WorkerLaunchProfile,
  sha256: Uint8Array,
): InstalledProviderSeal {
  if (sha256.byteLength !== 32) {
    throw new HostWorkerExecutionError("WORKER_PROVIDER_SEAL_BINDING_INVALID");
  }
  const provider = launchProfile === WorkerLaunchProfile.CODEX_PERSISTENT_DEFAULT_V1
    ? "openai.codex-app-server"
    : launchProfile === WorkerLaunchProfile.CLAUDE_CODE_PERSISTENT_DEFAULT_V1
    ? "anthropic.claude-code"
    : undefined;
  if (provider === undefined) {
    throw new HostWorkerExecutionError("WORKER_PROVIDER_SEAL_BINDING_INVALID");
  }
  return { provider, sha256: Uint8Array.from(sha256) };
}

export function copy(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes);
}

export function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let difference = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}
