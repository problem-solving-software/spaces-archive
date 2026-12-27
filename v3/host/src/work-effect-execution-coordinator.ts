import { create, fromBinary } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { createHash } from "node:crypto";

import { ErrorCode, ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  type ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  WorkerLeaseExchangeRequestSchema,
  WorkerLeaseExchangeResponseSchema,
  AcknowledgeExecutionLeaseInterruptionResponseSchema,
  ExecutionInterruptionCleanupDisposition,
  ExecutionLeaseInterruptionSchema,
  type ConsumeExecutionLeaseRequest,
  type ConsumeExecutionLeaseResponse,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import type { WorkAttempt } from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  type ReportWorkEffectResultRequest,
  type ReportWorkEffectResultResponse,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import type { WorkerRelay } from "./host-worker-execution-coordinator.ts";
import { WorkerLaunchProfile } from "./worker-launch-profile.ts";

export interface DurableWorkEffectLeaseStore {
  findWorkEffectLease(executionLeaseUid: string): {
    readonly leaseFrame: Uint8Array;
    readonly state: ExecutionLeaseState;
  } | undefined;
  allocateWorkEffectWorkerGeneration(executionLeaseUid: string): bigint;
  consumeWorkEffectExecutionLease(
    request: ConsumeExecutionLeaseRequest,
  ): ConsumeExecutionLeaseResponse;
  reportWorkEffectResult(
    request: ReportWorkEffectResultRequest,
  ): ReportWorkEffectResultResponse;
  findWorkAttempt(workAttemptUid: string): WorkAttempt | undefined;
  recordWorkEffectExecutionFailure(
    executionLeaseUid: string,
    reason: string,
  ): WorkAttempt;
}

/** Carries Work effects over the existing one-generation authenticated Worker relay. */
export class WorkEffectExecutionCoordinator {
  readonly #store: DurableWorkEffectLeaseStore;
  readonly #relay: WorkerRelay;

  constructor(store: DurableWorkEffectLeaseStore, relay: WorkerRelay) {
    this.#store = store;
    this.#relay = relay;
  }

  async executeLease(executionLeaseFrame: Uint8Array, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const lease = decodeCanonical(
      ExecutionLeaseSchema,
      executionLeaseFrame,
      "INVALID_WORK_EXECUTION_LEASE",
    );
    const stored = this.#store.findWorkEffectLease(lease.executionLeaseUid);
    if (stored === undefined || !sameBytes(stored.leaseFrame, executionLeaseFrame)) {
      throw new WorkEffectExecutionError("WORK_EXECUTION_LEASE_NOT_DURABLE");
    }
    if (stored.state === ExecutionLeaseState.COMPLETED) return;
    if (stored.state !== ExecutionLeaseState.ISSUED) {
      throw new WorkEffectExecutionError("WORK_EXECUTION_LEASE_NOT_ISSUED");
    }
    const generation = this.#store.allocateWorkEffectWorkerGeneration(
      lease.executionLeaseUid,
    );
    let started = false;
    let terminal = false;
    let aborting: Promise<unknown> | undefined;
    let rejectAbort: (reason: unknown) => void = () => {};
    const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
    const abort = () => {
      if (!started || terminal || aborting !== undefined) return;
      aborting = this.#interruptOrAbort(generation, lease, signal.reason)
        .catch(async (error) => {
          await this.#relay.abort(generation, abortBody());
          throw error;
        })
        .finally(() => {
          terminal = true;
          rejectAbort(signal.reason ?? new DOMException("Aborted", "AbortError"));
        });
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      started = true;
      let requestFrame = await Promise.race([
        Promise.resolve(this.#relay.start(
          generation,
          executionLeaseFrame,
          WorkerLaunchProfile.NONE,
        )),
        aborted,
      ]);
      let request = decodeCanonical(
        WorkerLeaseExchangeRequestSchema,
        requestFrame,
        "INVALID_WORKER_EXCHANGE",
      );
      if (request.request.case !== "consume") {
        throw new WorkEffectExecutionError("WORK_EFFECT_CONSUME_REQUIRED");
      }
      const consume = this.#store.consumeWorkEffectExecutionLease(request.request.value);
      requestFrame = await Promise.race([
        Promise.resolve(this.#relay.advance(
          generation,
          canonicalProtoBytes(WorkerLeaseExchangeResponseSchema, create(
            WorkerLeaseExchangeResponseSchema,
            { response: { case: "consume", value: consume } },
          )),
        )),
        aborted,
      ]);
      request = decodeCanonical(
        WorkerLeaseExchangeRequestSchema,
        requestFrame,
        "INVALID_WORKER_EXCHANGE",
      );
      if (request.request.case !== "reportWorkEffectResult") {
        throw new WorkEffectExecutionError("WORK_EFFECT_RESULT_REQUIRED");
      }
      const completion = this.#store.reportWorkEffectResult(request.request.value);
      const acknowledgement = await this.#relay.finish(
        generation,
        canonicalProtoBytes(WorkerLeaseExchangeResponseSchema, create(
          WorkerLeaseExchangeResponseSchema,
          { response: { case: "reportWorkEffectResult", value: completion } },
        )),
      );
      if (acknowledgement.byteLength !== 0) {
        throw new WorkEffectExecutionError("INVALID_WORK_EFFECT_TERMINAL_ACK");
      }
      terminal = true;
    } catch (error) {
      if (started && !terminal && aborting === undefined) {
        try {
          this.#store.recordWorkEffectExecutionFailure(
            lease.executionLeaseUid,
            error instanceof Error ? error.name : "worker_failure",
          );
        } catch { /* relay teardown still owns process cleanup */ }
        aborting = this.#interruptOrAbort(generation, lease, error)
          .catch(async (interruptionError) => {
            await this.#relay.abort(generation, abortBody());
            throw interruptionError;
          });
      }
      if (aborting !== undefined) {
        try { await aborting; } catch { /* preserve the execution failure */ }
      }
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  async #interruptOrAbort(
    generation: bigint,
    lease: ExecutionLease,
    reason: unknown,
  ): Promise<void> {
    const stored = this.#store.findWorkEffectLease(lease.executionLeaseUid);
    if (
      stored === undefined ||
      (stored.state !== ExecutionLeaseState.REVOKED &&
        stored.state !== ExecutionLeaseState.EXPIRED)
    ) {
      await this.#relay.abort(generation, abortBody());
      return;
    }
    const forceMs = Date.now() + 2_000;
    const interruption = create(ExecutionLeaseInterruptionSchema, {
      lease,
      state: stored.state,
      reasonRef: stored.state === ExecutionLeaseState.EXPIRED
        ? "wall_time_exceeded"
        : reason instanceof Error && reason.message === "Host shutdown"
        ? "host_shutdown"
        : "dispatch_cancelled",
      workerGeneration: generation,
      forceAt: create(TimestampSchema, {
        seconds: BigInt(Math.floor(forceMs / 1_000)),
        nanos: (forceMs % 1_000) * 1_000_000,
      }),
    });
    const interruptionFrame = canonicalProtoBytes(
      ExecutionLeaseInterruptionSchema,
      interruption,
    );
    const acknowledgementFrame = await this.#relay.interrupt(
      generation,
      interruptionFrame,
    );
    const acknowledgement = decodeCanonical(
      WorkerLeaseExchangeRequestSchema,
      acknowledgementFrame,
      "INVALID_WORKER_INTERRUPTION_ACK",
    );
    const request = acknowledgement.request.case === "acknowledgeInterruption"
      ? acknowledgement.request.value
      : undefined;
    const expectedDigest = createHash("sha256").update(interruptionFrame).digest();
    const attempt = lease.workAttemptUid === undefined
      ? undefined
      : this.#store.findWorkAttempt(lease.workAttemptUid);
    if (
      request === undefined || request.executionLeaseUid !== lease.executionLeaseUid ||
      request.idempotencyKey !==
        `worker-interrupt:${generation}:${Buffer.from(expectedDigest).toString("hex")}` ||
      !sameBytes(request.interruptionSha256, expectedDigest) ||
      request.cleanupDisposition !== ExecutionInterruptionCleanupDisposition.CHILDREN_REAPED ||
      attempt === undefined
    ) {
      throw new WorkEffectExecutionError("INVALID_WORKER_INTERRUPTION_ACK");
    }
    const terminal = await this.#relay.finish(
      generation,
      canonicalProtoBytes(WorkerLeaseExchangeResponseSchema, create(
        WorkerLeaseExchangeResponseSchema,
        {
          response: {
            case: "acknowledgeInterruption",
            value: create(AcknowledgeExecutionLeaseInterruptionResponseSchema, {
              lease,
              state: stored.state,
              workAttempt: attempt,
            }),
          },
        },
      )),
    );
    if (terminal.byteLength !== 0) {
      throw new WorkEffectExecutionError("INVALID_WORK_EFFECT_TERMINAL_ACK");
    }
  }
}

export class WorkEffectExecutionError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "WorkEffectExecutionError";
  }
}

function abortBody(): Uint8Array {
  return canonicalProtoBytes(ErrorSchema, create(ErrorSchema, {
    code: ErrorCode.CANCELLED,
    message: "Work effect Worker generation aborted",
    retryable: false,
  }));
}

function decodeCanonical<Schema extends Parameters<typeof fromBinary>[0]>(
  schema: Schema,
  bytes: Uint8Array,
  code: string,
): ReturnType<typeof fromBinary<Schema>> {
  let message: ReturnType<typeof fromBinary<Schema>>;
  try { message = fromBinary(schema, bytes); }
  catch { throw new WorkEffectExecutionError(code); }
  if (!sameBytes(canonicalProtoBytes(schema, message), bytes)) {
    throw new WorkEffectExecutionError(code);
  }
  return message;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return Buffer.from(left).equals(right);
}
