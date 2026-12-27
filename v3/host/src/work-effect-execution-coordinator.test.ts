import { expect, test } from "bun:test";
import { create, fromBinary } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";

import {
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  CommandSpecSchema,
  WorkAttemptSchema,
  WorkAttemptState,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  WorkEffectInvocationSchema,
  WorkEffectPhase,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  ConsumeExecutionLeaseResponseSchema,
  ExecutionInterruptionCleanupDisposition,
  ExecutionLeaseInterruptionSchema,
  WorkerLeaseExchangeRequestSchema,
  WorkerLeaseExchangeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import type { WorkerRelay } from "./host-worker-execution-coordinator.ts";
import {
  WorkEffectExecutionCoordinator,
  type DurableWorkEffectLeaseStore,
} from "./work-effect-execution-coordinator.ts";

test("Work effect cancellation uses the generation-bound interruption lane before settling", async () => {
  const invocation = create(WorkEffectInvocationSchema, {
    phase: WorkEffectPhase.PRECHECK,
    command: create(CommandSpecSchema, {
      command: "fixture-only",
      workingDirectoryPath: process.cwd(),
      timeoutMs: 1_000n,
    }),
  });
  const lease = create(ExecutionLeaseSchema, {
    executionLeaseUid: "exl_work",
    workerRef: "worker_local",
    workItemUid: "wrk_test",
    workAttemptUid: "wat_test",
    purpose: ExecutionLeasePurpose.WORK_PRECHECK,
  });
  const leaseFrame = canonicalProtoBytes(ExecutionLeaseSchema, lease);
  const attempt = create(WorkAttemptSchema, {
    workAttemptUid: "wat_test",
    workItemUid: "wrk_test",
    state: WorkAttemptState.CANCELLED,
  });
  let state = ExecutionLeaseState.ISSUED;
  const store: DurableWorkEffectLeaseStore = {
    findWorkEffectLease() { return { leaseFrame, state }; },
    findWorkAttempt() { return attempt; },
    allocateWorkEffectWorkerGeneration() { return 9n; },
    consumeWorkEffectExecutionLease() {
      state = ExecutionLeaseState.CONSUMED;
      return create(ConsumeExecutionLeaseResponseSchema, {
        lease,
        state,
        workEffectInvocation: invocation,
      });
    },
    reportWorkEffectResult() { throw new Error("result must lose to interruption"); },
    recordWorkEffectExecutionFailure() {
      state = ExecutionLeaseState.REVOKED;
      return attempt;
    },
  };
  let advanceEntered!: () => void;
  const advancing = new Promise<void>((resolve) => { advanceEntered = resolve; });
  let interruptCalls = 0;
  let abortCalls = 0;
  let finishCalls = 0;
  const relay = {
    start() {
      return canonicalProtoBytes(WorkerLeaseExchangeRequestSchema, create(
        WorkerLeaseExchangeRequestSchema,
        { request: { case: "consume", value: { executionLeaseUid: "exl_work" } } },
      ));
    },
    advance() {
      advanceEntered();
      return new Promise<Uint8Array>(() => {});
    },
    interrupt(generation: bigint, body: Uint8Array) {
      interruptCalls += 1;
      const interruption = fromBinary(ExecutionLeaseInterruptionSchema, body);
      expect(generation).toBe(9n);
      expect(interruption.state).toBe(ExecutionLeaseState.REVOKED);
      expect(interruption.reasonRef).toBe("dispatch_cancelled");
      const digest = createHash("sha256").update(body).digest();
      return canonicalProtoBytes(WorkerLeaseExchangeRequestSchema, create(
        WorkerLeaseExchangeRequestSchema,
        {
          request: {
            case: "acknowledgeInterruption",
            value: {
              executionLeaseUid: "exl_work",
              interruptionSha256: digest,
              idempotencyKey: `worker-interrupt:${generation}:${digest.toString("hex")}`,
              cleanupDisposition: ExecutionInterruptionCleanupDisposition.CHILDREN_REAPED,
            },
          },
        },
      ));
    },
    finish(_generation: bigint, body: Uint8Array) {
      finishCalls += 1;
      const response = fromBinary(WorkerLeaseExchangeResponseSchema, body);
      expect(response.response.case).toBe("acknowledgeInterruption");
      return new Uint8Array();
    },
    abort() { abortCalls += 1; return new Uint8Array(); },
  } as unknown as WorkerRelay;
  const controller = new AbortController();
  const execution = new WorkEffectExecutionCoordinator(store, relay)
    .executeLease(leaseFrame, controller.signal);
  await advancing;
  state = ExecutionLeaseState.REVOKED;
  controller.abort(new DOMException("cancelled", "AbortError"));

  await expect(execution).rejects.toMatchObject({ name: "AbortError" });
  expect(interruptCalls).toBe(1);
  expect(finishCalls).toBe(1);
  expect(abortCalls).toBe(0);
});
