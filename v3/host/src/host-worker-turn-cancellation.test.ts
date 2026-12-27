import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";

import {
  DispatchSchema,
  DispatchStatus,
  DispatchTargetSchema,
  TurnSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentTurnExecutionLeaseRaceError,
  BlockedDispatchCancellationRaceError,
  type DurableAgentTurnExecution,
  type DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  HostExecutionCancellationUnavailableError,
} from "./host-router.ts";
import {
  HostWorkerExecutionError,
  type HostWorkerCancellationOptions,
  type HostWorkerExecutionCoordinator,
} from "./host-worker-execution-coordinator.ts";
import { HostWorkerTurnCancellationController } from "./host-worker-turn-cancellation.ts";

const TURN_UID = "trn_018f0e7e2a0b700080000000000000001";
const DISPATCH_UID = "dsp_018f0e7e2a0b700080000000000000002";
const PARTICIPANT_UID = "prt_018f0e7e2a0b700080000000000000003";
const ACTOR_UID = "prt_018f0e7e2a0b700080000000000000004";
const LEASE_UID = "exl_018f0e7e2a0b700080000000000000005";
const SECOND_TURN_UID = "trn_018f0e7e2a0b70008000000000000000a";

function target(
  state?: ExecutionLeaseState,
  predecessorExecutionLeaseUid?: string,
): DurableAgentTurnExecution {
  const turn = create(TurnSchema, {
    turnUid: TURN_UID,
    spaceUid: "spc_018f0e7e2a0b700080000000000000006",
    threadUid: "thr_018f0e7e2a0b700080000000000000007",
    participantUid: PARTICIPANT_UID,
    dispatchUid: DISPATCH_UID,
    rootTurnUid: TURN_UID,
    status: state === ExecutionLeaseState.CONSUMED ||
        predecessorExecutionLeaseUid !== undefined
      ? TurnStatus.RUNNING
      : TurnStatus.QUEUED,
  });
  const dispatch = create(DispatchSchema, {
    dispatchUid: DISPATCH_UID,
    spaceUid: turn.spaceUid,
    threadUid: turn.threadUid,
    inputTurnUid: "trn_018f0e7e2a0b700080000000000000008",
    status: DispatchStatus.RUNNING,
    targets: [create(DispatchTargetSchema, {
      participantUid: PARTICIPANT_UID,
      turnUid: TURN_UID,
      turnStatus: turn.status,
    })],
  });
  return {
    turn,
    dispatch,
    ...(state === undefined
      ? {}
      : {
        currentExecutionLease: {
          lease: create(ExecutionLeaseSchema, {
            executionLeaseUid: LEASE_UID,
            turnUid: TURN_UID,
            dispatchUid: DISPATCH_UID,
            participantUid: PARTICIPANT_UID,
            predecessorExecutionLeaseUid,
          }),
          state,
        },
      }),
  };
}

describe("HostWorkerTurnCancellationController", () => {
  test("fans Dispatch cancellation across exactly the selected durable Turns", async () => {
    const first = target();
    const second = {
      ...target(),
      turn: create(TurnSchema, {
        ...target().turn,
        turnUid: SECOND_TURN_UID,
      }),
    };
    const targets = new Map([
      [TURN_UID, first],
      [SECOND_TURN_UID, second],
    ]);
    const calls: string[] = [];
    const repository = {
      findDispatch: () => first.dispatch,
      beginBoundWorkDispatchCancellationIntent: () => {
        calls.push("intent");
        return true;
      },
      findAgentTurnExecution: (turnUid: string) => targets.get(turnUid),
      cancelUnleasedQueuedAgentTurn: (
        turnUid: string,
        _actorParticipantUid: string,
        reasonRef: string,
      ) => {
        calls.push(`${reasonRef}:${turnUid}`);
        const current = targets.get(turnUid)!;
        targets.set(turnUid, {
          ...current,
          turn: create(TurnSchema, {
            ...current.turn,
            status: TurnStatus.CANCELLED,
          }),
        });
        return { replayed: false };
      },
    } as unknown as DurableSpaceLedgerRepository;
    const controller = new HostWorkerTurnCancellationController(
      repository,
      {} as HostWorkerExecutionCoordinator,
    );

    await controller.cancelDispatch(
      DISPATCH_UID,
      [SECOND_TURN_UID, TURN_UID],
      [TURN_UID, SECOND_TURN_UID],
      ACTOR_UID,
      new AbortController().signal,
    );

    expect(calls[0]).toBe("intent");
    expect(calls.slice(1).sort()).toEqual([
      `dispatch_cancelled:${SECOND_TURN_UID}`,
      `dispatch_cancelled:${TURN_UID}`,
    ].sort());
  });

  test("atomically cancels a BLOCKED Dispatch instead of fanning out Turns", async () => {
    const blockedDispatch = create(DispatchSchema, {
      ...target().dispatch,
      status: DispatchStatus.BLOCKED,
      askUid: "ask_018f0e7e2a0b70008000000000000000b",
    });
    const calls: unknown[][] = [];
    const repository = {
      findDispatch: () => blockedDispatch,
      beginBoundWorkDispatchCancellationIntent: (...args: unknown[]) => {
        calls.push(["intent", ...args]);
        return true;
      },
      cancelBlockedDispatch: (...args: unknown[]) => {
        calls.push(args);
        return {
          dispatch: create(DispatchSchema, {
            ...blockedDispatch,
            status: DispatchStatus.FAILED,
          }),
          envelopes: [],
        };
      },
      findAgentTurnExecution: () => {
        throw new Error("BLOCKED cancellation must not inspect individual Turns");
      },
    } as unknown as DurableSpaceLedgerRepository;
    const coordinator = {
      cancelAgentTurn: () => {
        throw new Error("BLOCKED cancellation must not reach the Worker");
      },
    } as unknown as HostWorkerExecutionCoordinator;

    await new HostWorkerTurnCancellationController(repository, coordinator)
      .cancelDispatch(
        DISPATCH_UID,
        [TURN_UID],
        [TURN_UID],
        ACTOR_UID,
        new AbortController().signal,
      );

    expect(calls).toEqual([
      ["intent", DISPATCH_UID, ACTOR_UID, [TURN_UID]],
      [DISPATCH_UID, ACTOR_UID],
    ]);
  });

  test("recovers a RUNNING-to-BLOCKED race through atomic Dispatch cancellation", async () => {
    let dispatch = target().dispatch;
    const calls: string[] = [];
    const repository = {
      findDispatch: () => dispatch,
      beginBoundWorkDispatchCancellationIntent: () => {
        calls.push("intent");
        dispatch = create(DispatchSchema, {
          ...dispatch,
          status: DispatchStatus.BLOCKED,
          askUid: "ask_018f0e7e2a0b70008000000000000000b",
        });
        return true;
      },
      findAgentTurnExecution: () => target(),
      cancelUnleasedQueuedAgentTurn: () => {
        calls.push("queued-race");
        throw new BlockedDispatchCancellationRaceError(
          DISPATCH_UID,
          TURN_UID,
        );
      },
      cancelBlockedDispatch: () => {
        calls.push("blocked");
        dispatch = create(DispatchSchema, {
          ...dispatch,
          status: DispatchStatus.FAILED,
        });
        return { dispatch, envelopes: [] };
      },
    } as unknown as DurableSpaceLedgerRepository;

    await new HostWorkerTurnCancellationController(
      repository,
      {} as HostWorkerExecutionCoordinator,
    ).cancelDispatch(
      DISPATCH_UID,
      [TURN_UID],
      [TURN_UID],
      ACTOR_UID,
      new AbortController().signal,
    );

    expect(calls).toEqual(["intent", "queued-race", "blocked"]);
  });

  test("fans out after a stale BLOCKED Dispatch resumes during cancellation", async () => {
    let dispatch = create(DispatchSchema, {
      ...target().dispatch,
      status: DispatchStatus.BLOCKED,
      askUid: "ask_018f0e7e2a0b70008000000000000000b",
    });
    let current = target();
    const calls: string[] = [];
    const repository = {
      findDispatch: () => dispatch,
      beginBoundWorkDispatchCancellationIntent: () => {
        calls.push("intent");
        return true;
      },
      cancelBlockedDispatch: () => {
        calls.push("blocked-race");
        dispatch = create(DispatchSchema, {
          ...dispatch,
          status: DispatchStatus.RUNNING,
          askUid: undefined,
        });
        throw new Error("blocked Dispatch resumed");
      },
      findAgentTurnExecution: () => current,
      cancelUnleasedQueuedAgentTurn: () => {
        calls.push("queued");
        current = {
          ...current,
          turn: create(TurnSchema, {
            ...current.turn,
            status: TurnStatus.CANCELLED,
          }),
        };
        return { replayed: false };
      },
    } as unknown as DurableSpaceLedgerRepository;

    await new HostWorkerTurnCancellationController(
      repository,
      {} as HostWorkerExecutionCoordinator,
    ).cancelDispatch(
      DISPATCH_UID,
      [TURN_UID],
      [TURN_UID],
      ACTOR_UID,
      new AbortController().signal,
    );

    expect(calls).toEqual(["intent", "blocked-race", "queued"]);
  });

  test("atomically closes an unleased queued Turn with the requesting actor", async () => {
    const calls: unknown[][] = [];
    let current = target();
    const repository = {
      findAgentTurnExecution: () => current,
      cancelUnleasedQueuedAgentTurn: (...args: unknown[]) => {
        calls.push(args);
        current = {
          ...current,
          turn: create(TurnSchema, {
            ...current.turn,
            status: TurnStatus.CANCELLED,
          }),
        };
        return { turn: current.turn, dispatch: current.dispatch, replayed: false };
      },
    } as unknown as DurableSpaceLedgerRepository;
    const coordinator = {
      cancelAgentTurn: () => {
        throw new Error("leased coordinator must not run");
      },
    } as unknown as HostWorkerExecutionCoordinator;

    await new HostWorkerTurnCancellationController(repository, coordinator)
      .cancelTurn(TURN_UID, ACTOR_UID, new AbortController().signal);

    expect(calls).toEqual([[
      TURN_UID,
      ACTOR_UID,
      "turn_cancelled",
    ]]);
  });

  test("follows a lease-issuance race into actor-bound coordinator cancellation", async () => {
    let current = target();
    const calls: Array<{
      executionLeaseUid: string;
      actorParticipantUid: string | undefined;
      signal: AbortSignal | undefined;
    }> = [];
    const repository = {
      findAgentTurnExecution: () => current,
      cancelUnleasedQueuedAgentTurn: () => {
        current = target(ExecutionLeaseState.ISSUED);
        throw new AgentTurnExecutionLeaseRaceError(TURN_UID, LEASE_UID);
      },
    } as unknown as DurableSpaceLedgerRepository;
    const coordinator = {
      cancelAgentTurn: async (
        request: { executionLeaseUid: string },
        _state: ExecutionLeaseState,
        options: HostWorkerCancellationOptions,
      ) => {
        calls.push({
          executionLeaseUid: request.executionLeaseUid,
          actorParticipantUid: options.actorParticipantUid,
          signal: options.signal,
        });
        current = {
          ...current,
          turn: create(TurnSchema, {
            ...current.turn,
            status: TurnStatus.CANCELLED,
          }),
        };
        return { outcome: "cancelledBeforeConsume" };
      },
    } as unknown as HostWorkerExecutionCoordinator;
    const signal = new AbortController().signal;

    await new HostWorkerTurnCancellationController(repository, coordinator)
      .cancelTurn(TURN_UID, ACTOR_UID, signal);

    expect(calls).toEqual([{
      executionLeaseUid: LEASE_UID,
      actorParticipantUid: ACTOR_UID,
      signal,
    }]);
  });

  test("fails a recovery-successor ISSUED lease closed", async () => {
    const repository = {
      findAgentTurnExecution: () =>
        target(
          ExecutionLeaseState.ISSUED,
          "exl_018f0e7e2a0b700080000000000000009",
        ),
      findRecoverySuccessorCleanupProof: () => undefined,
      findRecoverySuccessorPendingGenerationTeardown: () => undefined,
      findExecutionLeaseWorkerGeneration: () => undefined,
    } as unknown as DurableSpaceLedgerRepository;
    const coordinator = {} as HostWorkerExecutionCoordinator;

    await expect(
      new HostWorkerTurnCancellationController(repository, coordinator)
        .cancelTurn(TURN_UID, ACTOR_UID, new AbortController().signal),
    ).rejects.toBeInstanceOf(HostExecutionCancellationUnavailableError);
  });

  test("atomically cancels an issued recovery successor from its combined proof", async () => {
    const proofSha256 = new Uint8Array(32).fill(0x5a);
    const calls: unknown[] = [];
    const repository = {
      findAgentTurnExecution: () =>
        target(
          ExecutionLeaseState.ISSUED,
          "exl_018f0e7e2a0b700080000000000000009",
        ),
      findRecoverySuccessorCleanupProof: () => ({ proofSha256 }),
      findRecoverySuccessorPendingGenerationTeardown: () => undefined,
      findExecutionLeaseWorkerGeneration: () => undefined,
      cancelRecoverySuccessorWithProof: (request: unknown) => {
        calls.push(request);
        return { pendingGenerationTeardownConfirmed: true };
      },
    } as unknown as DurableSpaceLedgerRepository;

    await new HostWorkerTurnCancellationController(
      repository,
      {} as HostWorkerExecutionCoordinator,
    ).cancelTurn(TURN_UID, ACTOR_UID, new AbortController().signal);

    expect(calls).toEqual([{
      successorExecutionLeaseUid: LEASE_UID,
      cleanupProofSha256: proofSha256,
      requestingParticipantUid: ACTOR_UID,
      state: ExecutionLeaseState.REVOKED,
      reasonRef: "turn_cancelled",
      idempotencyKey:
        `recovery-successor-cancel:${TURN_UID}:${ACTOR_UID}`,
    }]);
  });

  test("waits for exact pending-generation teardown after the durable recovery cutoff", async () => {
    const calls: unknown[] = [];
    const repository = {
      findAgentTurnExecution: () =>
        target(
          ExecutionLeaseState.ISSUED,
          "exl_018f0e7e2a0b700080000000000000009",
        ),
      findRecoverySuccessorCleanupProof: () => ({
        proofSha256: new Uint8Array(32),
      }),
      findRecoverySuccessorPendingGenerationTeardown: () => undefined,
      cancelRecoverySuccessorWithProof: () => {
        calls.push("cutoff");
        return {
          pendingWorkerGeneration: 12n,
          pendingGenerationTeardownConfirmed: false,
          state: ExecutionLeaseState.REVOKED,
        };
      },
    } as unknown as DurableSpaceLedgerRepository;
    const coordinator = {
      confirmRecoverySuccessorPendingGenerationTeardown(
        executionLeaseUid: string,
        generation: bigint,
        state: ExecutionLeaseState,
      ) {
        calls.push({ executionLeaseUid, generation, state });
        return Promise.resolve();
      },
    } as unknown as HostWorkerExecutionCoordinator;

    await new HostWorkerTurnCancellationController(repository, coordinator)
      .cancelTurn(TURN_UID, ACTOR_UID, new AbortController().signal);

    expect(calls).toEqual([
      "cutoff",
      {
        executionLeaseUid: LEASE_UID,
        generation: 12n,
        state: ExecutionLeaseState.REVOKED,
      },
    ]);
  });

  test("keeps a durable recovery cutoff retryable when absence proof is unavailable", async () => {
    const repository = {
      findAgentTurnExecution: () =>
        target(
          ExecutionLeaseState.ISSUED,
          "exl_018f0e7e2a0b700080000000000000009",
        ),
      findRecoverySuccessorCleanupProof: () => ({
        proofSha256: new Uint8Array(32),
      }),
      findRecoverySuccessorPendingGenerationTeardown: () => undefined,
      cancelRecoverySuccessorWithProof: () => ({
        pendingWorkerGeneration: 12n,
        pendingGenerationTeardownConfirmed: false,
        state: ExecutionLeaseState.REVOKED,
      }),
    } as unknown as DurableSpaceLedgerRepository;
    const coordinator = {
      confirmRecoverySuccessorPendingGenerationTeardown() {
        return Promise.reject(new HostWorkerExecutionError(
          "WORKER_RECOVERY_SUCCESSOR_TEARDOWN_PROOF_UNAVAILABLE",
        ));
      },
    } as unknown as HostWorkerExecutionCoordinator;

    await expect(
      new HostWorkerTurnCancellationController(repository, coordinator)
        .cancelTurn(TURN_UID, ACTOR_UID, new AbortController().signal),
    ).rejects.toBeInstanceOf(HostExecutionCancellationUnavailableError);
  });

  test("does not let terminal Turn replay bypass pending teardown recovery", async () => {
    const durable = target(
      ExecutionLeaseState.REVOKED,
      "exl_018f0e7e2a0b700080000000000000009",
    );
    durable.turn.status = TurnStatus.CANCELLED;
    const calls: string[] = [];
    const repository = {
      findAgentTurnExecution: () => durable,
      findRecoverySuccessorPendingGenerationTeardown: () => ({
        successorExecutionLeaseUid: LEASE_UID,
        workerGeneration: 12n,
      }),
      findRecoverySuccessorCleanupProof: () => ({
        proofSha256: new Uint8Array(32),
      }),
      cancelRecoverySuccessorWithProof: () => {
        calls.push("replay-cutoff");
        return {
          pendingWorkerGeneration: 12n,
          pendingGenerationTeardownConfirmed: false,
          state: ExecutionLeaseState.REVOKED,
        };
      },
    } as unknown as DurableSpaceLedgerRepository;
    const coordinator = {
      confirmRecoverySuccessorPendingGenerationTeardown() {
        calls.push("confirm-teardown");
        return Promise.resolve();
      },
    } as unknown as HostWorkerExecutionCoordinator;

    await new HostWorkerTurnCancellationController(repository, coordinator)
      .cancelTurn(TURN_UID, ACTOR_UID, new AbortController().signal);

    expect(calls).toEqual(["replay-cutoff", "confirm-teardown"]);
  });
});
