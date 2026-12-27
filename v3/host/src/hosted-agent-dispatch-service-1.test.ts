import { describe, expect, test } from "bun:test";
import {
  AgentProviderSessionPersistence,
  ContentPartSchema,
  create,
  DurableSpaceLedgerRepository,
  ExecutionLeaseState,
  sign,
  TextPartSchema,
  TurnPartAddedSchema,
  TurnStatus,
  canonicalProtoBytes,
  type HarnessRunner,
} from "./host-worker-execution-test-support.ts";
import {
  appendSecondAgentDispatch,
  appendThirdAgentDispatch,
  InProcessWorkerRelay,
  ExecutionLeaseSchema,
  keyPair,
  materializedContext,
  NOW,
  openPrepared,
  signedLease,
  signedRecoveryLease,
  waitForCondition,
  fromBinary,
} from "./host-worker-execution-test-support.ts";
import {
  AgentTurnProgressSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  HostedAgentDispatchService,
} from "./hosted-agent-dispatch-service.ts";
import {
  coordinatorFor,
  echoHarness,
  persistIssuedLeaseAfterFailedHandoff,
  policy,
  serviceOptions,
  sessionForRecoverySuccessor,
  turnStartedCount,
} from "./hosted-agent-dispatch-service-helpers.ts";

describe("HostedAgentDispatchService", () => {
test("redrives a persisted ISSUED lease after reopen without issuing fresh authority", async () => {
    const { path, frame: persistedFrame } = await persistIssuedLeaseAfterFailedHandoff();
    const repository = new DurableSpaceLedgerRepository(path, () => NOW);
    const observed: string[] = [];
    const relay = new InProcessWorkerRelay(echoHarness(observed));
    const coordinator = coordinatorFor(repository, relay);
    const realExecute = coordinator.execute.bind(coordinator);
    const redrivenFrames: Uint8Array[] = [];
    coordinator.execute = async (frame) => {
      redrivenFrames.push(Uint8Array.from(frame));
      return realExecute(frame);
    };
    let allocateCalls = 0;
    let signerCalls = 0;
    let policyCalls = 0;
    const service = new HostedAgentDispatchService(serviceOptions(
      repository,
      coordinator,
      {
        allocateUid: (prefix) => `${prefix}_reopened_${++allocateCalls}`,
        signExecutionLease: (payload) => {
          signerCalls += 1;
          return sign(null, payload, keyPair.privateKey);
        },
        prepareExecution: (work) => {
          policyCalls += 1;
          return policy(repository)(work);
        },
      },
    ));

    service.start();
    await waitForCondition(() =>
      repository.snapshot("spc_alpha").turns.find((turn) => turn.turnUid === "trn_agent")
        ?.status === TurnStatus.COMPLETED
    );

    expect(redrivenFrames).toHaveLength(1);
    expect(redrivenFrames[0]).toEqual(persistedFrame);
    expect(observed).toHaveLength(1);
    expect(allocateCalls).toBe(0);
    expect(signerCalls).toBe(0);
    expect(policyCalls).toBe(0);
    expect(turnStartedCount(repository, "trn_agent")).toBe(1);

    appendSecondAgentDispatch(repository);
    await waitForCondition(() => redrivenFrames.length === 2);
    await service.stop();

    const executedTurns = redrivenFrames.map((frame) =>
      fromBinary(ExecutionLeaseSchema, frame).turnUid
    );
    expect(executedTurns.filter((turnUid) => turnUid === "trn_agent"))
      .toHaveLength(1);
    expect(turnStartedCount(repository, "trn_agent")).toBe(1);
    repository.close();
  });

test("failed persisted ISSUED redrive is tried once per runtime without clearing durable ISSUED", async () => {
    const { path, frame: persistedFrame } = await persistIssuedLeaseAfterFailedHandoff();
    const repository = new DurableSpaceLedgerRepository(path, () => NOW);
    const failures: unknown[] = [];
    const redrivenFrames: Uint8Array[] = [];
    const coordinator = coordinatorFor(
      repository,
      new InProcessWorkerRelay(echoHarness([])),
    );
    coordinator.execute = async (frame) => {
      redrivenFrames.push(Uint8Array.from(frame));
      throw new Error("REDRIVE_WORKER_UNAVAILABLE");
    };
    const service = new HostedAgentDispatchService(serviceOptions(
      repository,
      coordinator,
      {
        prepareExecution: () => {
          throw new Error("redrive must not ask policy for a fresh lease");
        },
        allocateUid: () => {
          throw new Error("redrive must not allocate a fresh lease uid");
        },
        signExecutionLease: () => {
          throw new Error("redrive must not sign a fresh lease");
        },
        onExecutionFailed: (error) => { failures.push(error); },
      },
    ));

    service.start();
    await waitForCondition(() => failures.length === 1);
    await service.stop();

    expect(redrivenFrames).toEqual([persistedFrame]);
    expect(repository.findExecutionLease("exl_service_1")?.state)
      .toBe(ExecutionLeaseState.ISSUED);
    expect(repository.snapshot("spc_alpha").turns.find((turn) => turn.turnUid === "trn_agent")
      ?.status).toBe(TurnStatus.QUEUED);
    repository.close();
  });

test("does not redrive an ISSUED recovery successor for a RUNNING Turn", async () => {
    const repository = openPrepared();
    const predecessor = signedLease();
    repository.issueAgentTurnExecutionLease(
      predecessor,
      sessionForRecoverySuccessor(),
      materializedContext(),
    );
    const first = new InProcessWorkerRelay(async (context) => {
      await context.bindAgentSessionProvider(
        "foreign-thread-resume",
        "bind-resume",
        AgentProviderSessionPersistence.PERSISTENT,
      );
      await context.bindAgentTurnProvider("foreign-turn-resume", "bind-turn-resume");
      await context.reportProgress(create(AgentTurnProgressSchema, {
        progress: {
          case: "partAdded",
          value: create(TurnPartAddedSchema, {
            turnUid: "trn_agent",
            partIndex: 0,
            part: create(ContentPartSchema, {
              part: { case: "text", value: create(TextPartSchema, { text: "hel" }) },
            }),
          }),
        },
      }));
      throw new Error("lost after provider binding");
    });
    await expect(coordinatorFor(repository, first).execute(
      canonicalProtoBytes(ExecutionLeaseSchema, predecessor),
    )).rejects.toThrow("lost after provider binding");
    const successor = signedRecoveryLease(predecessor);
    repository.issueCompatibleAgentTurnSuccessorLease(successor);
    expect(repository.findAgentTurnExecution("trn_agent")?.turn.status)
      .toBe(TurnStatus.RUNNING);
    expect(repository.findAgentTurnExecution("trn_agent")?.currentExecutionLease)
      .toMatchObject({ state: ExecutionLeaseState.ISSUED });

    let executions = 0;
    const service = new HostedAgentDispatchService(serviceOptions(
      repository,
      coordinatorFor(repository, new InProcessWorkerRelay(echoHarness([]))),
      {
        prepareExecution: () => {
          throw new Error("running recovery successor must not ask policy");
        },
        allocateUid: () => {
          throw new Error("running recovery successor must not allocate");
        },
        signExecutionLease: () => {
          throw new Error("running recovery successor must not sign");
        },
        onExecutionFailed: () => { executions += 1; },
      },
    ));

    service.start();
    await service.stop();

    expect(executions).toBe(0);
    expect(repository.findExecutionLease(successor.executionLeaseUid)?.state)
      .toBe(ExecutionLeaseState.ISSUED);
    expect(turnStartedCount(repository, "trn_agent")).toBe(1);
  });

test("ignores a duplicate commit for a Turn already claimed in this process", async () => {
    const repository = openPrepared();
    const observed: string[] = [];
    const failures: unknown[] = [];
    const relay = new InProcessWorkerRelay(echoHarness(observed));
    const service = new HostedAgentDispatchService(serviceOptions(
      repository,
      coordinatorFor(repository, relay),
      { onExecutionFailed: (error) => { failures.push(error); } },
    ));

    service.start();
    appendSecondAgentDispatch(repository);
    await waitForCondition(() => observed.length === 2);
    await service.stop();

    expect(observed).toHaveLength(2);
    expect(new Set(observed).size).toBe(2);
    expect(failures).toHaveLength(0);
    const snapshot = repository.snapshot("spc_alpha");
    expect(snapshot.turns.find((t) => t.turnUid === "trn_agent")?.status)
      .toBe(TurnStatus.COMPLETED);
    expect(snapshot.turns.find((t) => t.turnUid === "trn_agent_two")?.status)
      .toBe(TurnStatus.COMPLETED);
  });

test("stop unsubscribes and then drains in-flight work", async () => {
    const repository = openPrepared();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started: string[] = [];
    const harness: HarnessRunner = async (context) => {
      started.push(context.lease.turnUid!);
      await gate;
      const text = "echo:drained";
      return {
        text,
        finalParts: [create(ContentPartSchema, {
          part: { case: "text", value: create(TextPartSchema, { text }) },
        })],
      };
    };
    const relay = new InProcessWorkerRelay(harness);
    const service = new HostedAgentDispatchService(
      serviceOptions(repository, coordinatorFor(repository, relay)),
    );

    service.start();
    await waitForCondition(() => started.length === 1);

    const stopped = service.stop();
    appendSecondAgentDispatch(repository);
    release();
    await stopped;

    expect(started).toEqual(["trn_agent"]);
    const snapshot = repository.snapshot("spc_alpha");
    expect(snapshot.turns.find((t) => t.turnUid === "trn_agent")?.status)
      .toBe(TurnStatus.COMPLETED);
    expect(snapshot.turns.find((t) => t.turnUid === "trn_agent_two")?.status)
      .toBe(TurnStatus.QUEUED);
  });

test("start during STOPPING is a no-op and repeated stop shares the drain", async () => {
    const repository = openPrepared();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started: string[] = [];
    const relay = new InProcessWorkerRelay(async (context) => {
      started.push(context.lease.turnUid!);
      await gate;
      return { text: "drained", finalParts: [] };
    });
    const service = new HostedAgentDispatchService(
      serviceOptions(repository, coordinatorFor(repository, relay)),
    );

    service.start();
    await waitForCondition(() => started.length === 1);
    const firstStop = service.stop();
    service.start();
    const secondStop = service.stop();
    expect(secondStop).toBe(firstStop);
    appendSecondAgentDispatch(repository);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(started).toEqual(["trn_agent"]);
    expect(repository.snapshot("spc_alpha").turns.find((turn) => turn.turnUid === "trn_agent_two")?.status)
      .toBe(TurnStatus.QUEUED);

    release();
    await firstStop;
    // There is no active observer after the drain: this commit remains queued
    // until a deliberate post-stop restart adopts it.
    appendThirdAgentDispatch(repository);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(started).toEqual(["trn_agent"]);

    service.start();
    await waitForCondition(() => started.length === 3);
    await service.stop();
    expect(started).toEqual(["trn_agent", "trn_agent_two", "trn_agent_three"]);
  });
});


test.each([false, true])("unavailable targets retry without duplicate authority (readiness wake=%s)", async (readinessWake) => {
  const repository = openPrepared();
  let ready = false;
  let attempts = 0;
  let signatures = 0;
  const observed: string[] = [];
  const prepare = policy(repository);
  const service = new HostedAgentDispatchService(serviceOptions(repository,
    coordinatorFor(repository, new InProcessWorkerRelay(echoHarness(observed))), {
      prepareExecution: (work) => { attempts++; return ready ? prepare(work) : undefined; },
      signExecutionLease: (payload) => { signatures++; return sign(null, payload, keyPair.privateKey); },
    }));
  try {
    service.start();
    await waitForCondition(() => attempts === 1);
    expect(signatures).toBe(0);
    expect(observed).toHaveLength(0);
    expect(repository.findAgentTurnExecution("trn_agent")?.currentExecutionLease).toBeUndefined();
    ready = true;
    if (readinessWake) {
      service.retryPending();
      service.retryPending();
    } else appendSecondAgentDispatch(repository);
    await waitForCondition(() => repository.snapshot("spc_alpha").turns
      .filter((turn) => ["trn_agent", "trn_agent_two"].includes(turn.turnUid))
      .every((turn) => turn.status === TurnStatus.COMPLETED));
    expect(observed).toHaveLength(readinessWake ? 1 : 2);
    expect(signatures).toBe(readinessWake ? 1 : 2);
    expect(turnStartedCount(repository, "trn_agent")).toBe(1);
    if (!readinessWake) expect(turnStartedCount(repository, "trn_agent_two")).toBe(1);
  } finally { await service.stop(); repository.close(); }
});
