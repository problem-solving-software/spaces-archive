import { create, fromBinary } from "@bufbuild/protobuf";

import { ErrorCode, ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  WorkerLeaseExchangeRequestSchema,
  WorkerLeaseExchangeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import type { BridgeLeaseExecutor, DurableBridgeService } from "./bridge-service.ts";
import type { WorkerRelay } from "./host-worker-execution-coordinator.ts";
import { WorkerLaunchProfile } from "./worker-launch-profile.ts";

/**
 * Runs Bridge leases on the same one-generation WorkerRelay used by Agent Turns.
 * The relay carries only canonical generated exchange bodies; durable Bridge lease
 * CAS and completion/cursor truth remain in DurableBridgeService.
 */
export class BridgeWorkerExecutionCoordinator implements BridgeLeaseExecutor {
  readonly #service: DurableBridgeService;
  readonly #relay: WorkerRelay;

  constructor(service: DurableBridgeService, relay: WorkerRelay) {
    this.#service = service;
    this.#relay = relay;
  }

  async executeLease(executionLeaseFrame: Uint8Array, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const lease = decodeCanonical(
      ExecutionLeaseSchema,
      executionLeaseFrame,
      "INVALID_BRIDGE_EXECUTION_LEASE",
    );
    const stored = this.#service.findExecutionLease(lease.executionLeaseUid);
    if (
      stored === undefined ||
      !sameBytes(
        canonicalProtoBytes(ExecutionLeaseSchema, stored.lease),
        executionLeaseFrame,
      )
    ) {
      throw new BridgeWorkerExecutionError("BRIDGE_EXECUTION_LEASE_NOT_DURABLE");
    }
    if (stored.state === ExecutionLeaseState.COMPLETED) return;
    if (stored.state !== ExecutionLeaseState.ISSUED) {
      throw new BridgeWorkerExecutionError("BRIDGE_EXECUTION_LEASE_NOT_ISSUED");
    }

    const generation = this.#service.allocateWorkerGeneration(lease.executionLeaseUid);
    let started = false;
    let terminal = false;
    let aborting: Promise<unknown> | undefined;
    let rejectAbort: (reason: unknown) => void = () => {};
    const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
    const abort = () => {
      if (!started || terminal || aborting !== undefined) return;
      aborting = Promise.resolve(this.#relay.abort(generation, abortBody())).finally(() => {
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
        "INVALID_BRIDGE_WORKER_EXCHANGE",
      );
      if (request.request.case !== "consume") {
        throw new BridgeWorkerExecutionError("BRIDGE_CONSUME_REQUIRED");
      }
      const consume = this.#service.consumeExecutionLease(request.request.value);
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
        "INVALID_BRIDGE_WORKER_EXCHANGE",
      );
      if (request.request.case !== "reportBridgeDeliveryResult") {
        throw new BridgeWorkerExecutionError("BRIDGE_COMPLETION_REQUIRED");
      }
      const completion = this.#service.reportBridgeDeliveryResult(request.request.value);
      const acknowledgement = await this.#relay.finish(
        generation,
        canonicalProtoBytes(WorkerLeaseExchangeResponseSchema, create(
          WorkerLeaseExchangeResponseSchema,
          { response: { case: "reportBridgeDeliveryResult", value: completion } },
        )),
      );
      if (acknowledgement.byteLength !== 0) {
        throw new BridgeWorkerExecutionError("INVALID_BRIDGE_TERMINAL_ACK");
      }
      terminal = true;
    } catch (error) {
      if (started && !terminal && aborting === undefined) {
        aborting = Promise.resolve(this.#relay.abort(generation, abortBody()));
      }
      if (aborting !== undefined) {
        try { await aborting; } catch { /* preserve the owning execution error */ }
      }
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
}

export class BridgeWorkerExecutionError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "BridgeWorkerExecutionError";
  }
}

function abortBody(): Uint8Array {
  return canonicalProtoBytes(ErrorSchema, create(ErrorSchema, {
    code: ErrorCode.CANCELLED,
    message: "bridge Worker generation aborted",
    retryable: true,
  }));
}

function decodeCanonical<Schema extends Parameters<typeof fromBinary>[0]>(
  schema: Schema,
  bytes: Uint8Array,
  code: string,
): ReturnType<typeof fromBinary<Schema>> {
  let message: ReturnType<typeof fromBinary<Schema>>;
  try { message = fromBinary(schema, bytes); }
  catch { throw new BridgeWorkerExecutionError(code); }
  if (!sameBytes(canonicalProtoBytes(schema, message), bytes)) {
    throw new BridgeWorkerExecutionError(code);
  }
  return message;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return Buffer.from(left).equals(right);
}
