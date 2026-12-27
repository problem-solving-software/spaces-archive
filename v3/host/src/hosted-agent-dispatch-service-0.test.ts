import { describe, expect, test } from "bun:test";
import {
  AgentSessionSchema,
  AgentSessionState,
  ContentPartSchema,
  ContextManifestSchema,
  create,
  drainMicrotasks,
  DurableSpaceLedgerRepository,
  ExecutionLeaseState,
  MaterializedContentPartSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
  sign,
  TextPartSchema,
  TurnStatus,
} from "./host-worker-execution-test-support.ts";
import {
  appendLaterAgentDispatch,
  appendSecondAgentDispatch,
  InProcessWorkerRelay,
  keyPair,
  openPrepared,
  waitForCondition,
} from "./host-worker-execution-test-support.ts";
import {
  HostedAgentDispatchService,
} from "./hosted-agent-dispatch-service.ts";
import {
  SIGNING_DOMAIN,
  appendTwoTargetDispatch,
  coordinatorFor,
  echoHarness,
  gatedHarness,
  policy,
  proposedSession,
  serviceOptions,
} from "./hosted-agent-dispatch-service-helpers.ts";

describe("HostedAgentDispatchService", () => {
test("buffers startup adoption until the full pending scan succeeds", async () => {
    const repository = openPrepared();
    const failure = new Error("startup scan failed");
    const originalListSpaces = repository.listSpaces.bind(repository);
    repository.listSpaces = function* () {
      const [space] = originalListSpaces();
      if (space !== undefined) yield space;
      throw failure;
    } as unknown as DurableSpaceLedgerRepository["listSpaces"];
    const started: string[] = [];
    const relay = new InProcessWorkerRelay(async (context) => {
      started.push(context.lease.turnUid!);
      return { text: "must-not-run", finalParts: [] };
    });
    const service = new HostedAgentDispatchService(
      serviceOptions(repository, coordinatorFor(repository, relay)),
    );

    expect(() => service.start()).toThrow(failure);
    await drainMicrotasks();
    await drainMicrotasks();

    expect(started).toEqual([]);
    expect(repository.snapshot("spc_alpha").turns.find((turn) => turn.turnUid === "trn_agent")
      ?.status).toBe(TurnStatus.QUEUED);
    await service.stop();
  });

test("deduplicates startup adoption observed both by subscription and initial scan", async () => {
    const repository = openPrepared();
    const originalObserve = repository.observeCommits.bind(repository);
    repository.observeCommits = ((observer) => {
      observer({
        spaceUid: "spc_alpha",
        firstSequence: 1n,
        lastSequence: repository.lastSequence("spc_alpha"),
      });
      return originalObserve(observer);
    }) as DurableSpaceLedgerRepository["observeCommits"];
    const relay = new InProcessWorkerRelay(async () => {
      throw new Error("pre-issuance failure should prevent worker start");
    });
    let attempts = 0;
    const failures: unknown[] = [];
    const service = new HostedAgentDispatchService(serviceOptions(
      repository,
      coordinatorFor(repository, relay),
      {
        prepareExecution() {
          attempts += 1;
          throw new Error("policy failed before issuance");
        },
        onExecutionFailed(error) {
          failures.push(error);
        },
      },
    ));

    service.start();
    await waitForCondition(() => failures.length >= 1);
    await drainMicrotasks();
    await drainMicrotasks();

    expect(attempts).toBe(1);
    expect(repository.snapshot("spc_alpha").turns.find((turn) => turn.turnUid === "trn_agent")
      ?.status).toBe(TurnStatus.QUEUED);
    await service.stop();
  });

test("executes a committed Dispatch through the injected coordinator and durably attributes the Turn", async () => {
    const repository = openPrepared();
    const observed: string[] = [];
    const relay = new InProcessWorkerRelay(echoHarness(observed));
    const service = new HostedAgentDispatchService(
      serviceOptions(repository, coordinatorFor(repository, relay)),
    );

    service.start();
    await waitForCondition(() =>
      repository.snapshot("spc_alpha").turns.find((turn) => turn.turnUid === "trn_agent")
        ?.status === TurnStatus.COMPLETED
    );
    await service.stop();

    const snapshot = repository.snapshot("spc_alpha");
    const target = snapshot.turns.find((turn) => turn.turnUid === "trn_agent");
    expect(target?.status).toBe(TurnStatus.COMPLETED);
    expect(target?.participantUid).toBe("prt_agent");
    expect(target?.parts[0]?.part.case === "text" && target.parts[0].part.value.text)
      .toBe("echo:fixture input");
    expect(observed).toHaveLength(1);

    const stored = repository.findExecutionLease(observed[0]!);
    expect(stored?.state).toBe(ExecutionLeaseState.COMPLETED);
    expect(stored?.lease.agentSessionUid).toBe("ags_one");
    expect(stored?.lease.turnUid).toBe("trn_agent");
  });

test("requires a coordinator already bound to the same repository", () => {
    const repository = openPrepared();
    const other = openPrepared();
    const relay = new InProcessWorkerRelay(echoHarness([]));
    expect(() =>
      new HostedAgentDispatchService(
        serviceOptions(repository, coordinatorFor(other, relay)),
      )
    ).toThrow(/coordinate/i);
  });

test("persists a proposed STARTING AgentSession on issuance and reuses durable truth after", async () => {
    const repository = openPrepared();
    appendSecondAgentDispatch(repository);
    // Nothing durable exists up front: the ledger must store the proposal.
    expect(repository.findAgentSession("ags_one")).toBeUndefined();
    const observed: string[] = [];
    const proposals: AgentSessionState[] = [];
    const relay = new InProcessWorkerRelay(echoHarness(observed));
    const service = new HostedAgentDispatchService(serviceOptions(
      repository,
      coordinatorFor(repository, relay),
      {
        prepareExecution: policy(repository, {
          mutate: (prepared) => {
            proposals.push(prepared.agentSession.state);
            return prepared;
          },
        }),
      },
    ));

    service.start();
    await waitForCondition(() => observed.length === 2);
    await service.stop();

    const durable = repository.findAgentSession("ags_one");
    expect(durable).toBeDefined();
    expect(durable?.harnessRef).toBe("harness.test");
    // First attempt proposed a new STARTING session; the second read the
    // ledger's current truth rather than re-proposing process-local state.
    expect(proposals[0]).toBe(AgentSessionState.STARTING);
    expect(proposals[1]).not.toBe(AgentSessionState.STARTING);
  });

test("executes in durable commit order even when Dispatch uids sort in reverse", async () => {
    const repository = openPrepared();
    // "dsp_two" then "dsp_four": committed in that order, but lexicographic
    // dispatch_uid ordering (the snapshot's ORDER BY) puts "four" first.
    appendLaterAgentDispatch(repository, "two", -20);
    appendLaterAgentDispatch(repository, "four", -5);
    expect(
      [...repository.snapshot("spc_alpha").dispatches].map((d) => d.dispatchUid),
    ).toEqual(["dsp_four", "dsp_one", "dsp_two"]);

    const started: string[] = [];
    const gates = new Map<string, () => void>();
    const relay = new InProcessWorkerRelay(gatedHarness(started, gates));
    const service = new HostedAgentDispatchService(
      serviceOptions(repository, coordinatorFor(repository, relay)),
    );

    service.start();
    for (const expected of ["trn_agent", "trn_agent_two", "trn_agent_four"]) {
      await waitForCondition(() => gates.has(expected));
      expect(started.at(-1)).toBe(expected);
      gates.get(expected)!();
    }
    await waitForCondition(() => started.length === 3);
    await service.stop();

    // Commit order, not "dsp_four" first.
    expect(started).toEqual(["trn_agent", "trn_agent_two", "trn_agent_four"]);
  });

test("executes multiple targets of one Dispatch in target ordinal order", async () => {
    const repository = openPrepared();
    appendTwoTargetDispatch(repository);
    const started: string[] = [];
    const gates = new Map<string, () => void>();
    const relay = new InProcessWorkerRelay(gatedHarness(started, gates));
    const service = new HostedAgentDispatchService(serviceOptions(
      repository,
      coordinatorFor(repository, relay),
      {
        // Each target's session must address that target's own participant.
        prepareExecution: (work) => {
          const prepared = policy(repository)(work);
          if (prepared === undefined) return undefined;
          const participantUid = work.targetTurn.participantUid;
          if (participantUid === "prt_agent") return prepared;
          const agentSessionUid = `ags_${participantUid}`;
          return {
            ...prepared,
            agentSession: repository.findAgentSession(agentSessionUid)
              ?? create(AgentSessionSchema, {
                ...proposedSession(),
                agentSessionUid,
                participantUid,
              }),
          };
        },
      },
    ));

    service.start();
    for (const expected of ["trn_agent", "trn_multi_b", "trn_multi_a"]) {
      await waitForCondition(() => gates.has(expected));
      expect(started.at(-1)).toBe(expected);
      gates.get(expected)!();
    }
    await waitForCondition(() => started.length === 3);
    await service.stop();

    // Target ordinal as committed ("b" before "a"), not turn-uid ordering.
    expect(started).toEqual(["trn_agent", "trn_multi_b", "trn_multi_a"]);
  });

test("globally serializes distinct AgentSessions onto the single native generation", async () => {
    const repository = openPrepared();
    appendSecondAgentDispatch(repository);
    const started: string[] = [];
    const finished: string[] = [];
    const lifecycle: string[] = [];
    const gates = new Map<string, () => void>();
    const relay = new InProcessWorkerRelay(
      gatedHarness(started, gates, finished, lifecycle),
    );
    // Each target resolves to its own distinct AgentSession, yet the relay owns
    // exactly one live generation, so the two must not overlap.
    const sessionsByTurn = new Map([
      ["trn_agent", "ags_one"],
      ["trn_agent_two", "ags_two"],
    ]);
    const service = new HostedAgentDispatchService(serviceOptions(
      repository,
      coordinatorFor(repository, relay),
      {
        prepareExecution: (work) => {
          const prepared = policy(repository)(work);
          if (prepared === undefined) return undefined;
          const agentSessionUid = sessionsByTurn.get(work.targetTurn.turnUid)!;
          const durable = repository.findAgentSession(agentSessionUid);
          return {
            ...prepared,
            agentSession: durable ?? create(AgentSessionSchema, {
              ...proposedSession(),
              agentSessionUid,
            }),
          };
        },
      },
    ));

    service.start();
    await waitForCondition(() => started.length === 1);

    gates.get("trn_agent")!();
    await waitForCondition(() => started.length === 2);
    expect(finished).toEqual(["trn_agent"]);
    gates.get("trn_agent_two")!();
    await waitForCondition(() => finished.length === 2);
    await service.stop();

    expect(started).toEqual(["trn_agent", "trn_agent_two"]);
    expect(lifecycle).toEqual([
      "start:trn_agent",
      "finish:trn_agent",
      "start:trn_agent_two",
      "finish:trn_agent_two",
    ]);
    expect(repository.findAgentSession("ags_two")).toBeDefined();
  });

test("signs the lease through the injected signer over domain-separated canonical bytes", async () => {
    const repository = openPrepared();
    const payloads: Uint8Array[] = [];
    const observed: string[] = [];
    const relay = new InProcessWorkerRelay(echoHarness(observed));
    const service = new HostedAgentDispatchService(serviceOptions(
      repository,
      coordinatorFor(repository, relay),
      {
        signExecutionLease: (payload) => {
          payloads.push(Uint8Array.from(payload));
          return sign(null, payload, keyPair.privateKey);
        },
      },
    ));

    service.start();
    await waitForCondition(() => observed.length === 1);
    await service.stop();

    expect(payloads).toHaveLength(1);
    // Domain-separated: the callback never sees bare lease bytes.
    expect(payloads[0]!.subarray(0, SIGNING_DOMAIN.byteLength)).toEqual(SIGNING_DOMAIN);
    const stored = repository.findExecutionLease(observed[0]!);
    expect(stored?.lease.hostSignature.byteLength).toBe(64);
  });

test("issues nothing when the injected signer returns a wrong-length signature", async () => {
    const repository = openPrepared();
    const failures: unknown[] = [];
    const relay = new InProcessWorkerRelay(echoHarness([]));
    const service = new HostedAgentDispatchService(serviceOptions(
      repository,
      coordinatorFor(repository, relay),
      {
        signExecutionLease: () => new Uint8Array(63),
        onExecutionFailed: (error) => { failures.push(error); },
      },
    ));

    service.start();
    await service.stop();

    expect(relay.generations).toHaveLength(0);
    expect(failures).toHaveLength(1);
    // Rejected by this service's own length guard, before issuance — not by
    // some downstream ledger or transport complaint about bad bytes.
    expect((failures[0] as Error).message).toMatch(/malformed lease signature/);
    expect(repository.findExecutionLease("exl_service_1")).toBeUndefined();
    expect(repository.snapshot("spc_alpha").turns.find((t) => t.turnUid === "trn_agent")
      ?.status).toBe(TurnStatus.QUEUED);
  });

test("retries a pre-issuance failure on a later commit in the same process", async () => {
    const repository = openPrepared();
    const observed: string[] = [];
    const failures: unknown[] = [];
    let failNext = true;
    const relay = new InProcessWorkerRelay(echoHarness(observed));
    const service = new HostedAgentDispatchService(serviceOptions(
      repository,
      coordinatorFor(repository, relay),
      {
        signExecutionLease: (payload) => {
          if (failNext) {
            failNext = false;
            throw new Error("SIGNER_UNAVAILABLE");
          }
          return sign(null, payload, keyPair.privateKey);
        },
        onExecutionFailed: (error) => { failures.push(error); },
      },
    ));

    service.start();
    await waitForCondition(() => failures.length === 1);
    expect(observed).toHaveLength(0);
    // The claim must not wedge: a later commit re-presents the still-QUEUED
    // target and the now-healthy signer completes it.
    appendSecondAgentDispatch(repository);
    await waitForCondition(() =>
      repository.snapshot("spc_alpha").turns.find((t) => t.turnUid === "trn_agent")
        ?.status === TurnStatus.COMPLETED
    );
    await service.stop();

    expect(failures).toHaveLength(1);
    expect(observed.length).toBeGreaterThanOrEqual(1);
  });

test("a throwing failure observer cannot poison later queued dispatches", async () => {
    const repository = openPrepared();
    const observed: string[] = [];
    let failNext = true;
    let failureCalls = 0;
    const relay = new InProcessWorkerRelay(echoHarness(observed));
    const service = new HostedAgentDispatchService(serviceOptions(
      repository,
      coordinatorFor(repository, relay),
      {
        signExecutionLease: (payload) => {
          if (failNext) {
            failNext = false;
            throw new Error("SIGNER_UNAVAILABLE");
          }
          return sign(null, payload, keyPair.privateKey);
        },
        onExecutionFailed: () => {
          failureCalls += 1;
          throw new Error("DIAGNOSTIC_OBSERVER_FAILED");
        },
      },
    ));

    service.start();
    await waitForCondition(() => failureCalls === 1);
    appendSecondAgentDispatch(repository);
    await waitForCondition(() => observed.length === 2);
    await service.stop();

    expect(observed).toHaveLength(2);
    expect(failureCalls).toBe(1);
    expect(repository.snapshot("spc_alpha").turns
      .filter((turn) => turn.turnUid === "trn_agent" || turn.turnUid === "trn_agent_two")
      .every((turn) => turn.status === TurnStatus.COMPLETED)).toBe(true);
  });

test("relays nothing for a target the policy does not serve", async () => {
    const repository = openPrepared();
    const observed: string[] = [];
    const relay = new InProcessWorkerRelay(echoHarness(observed));
    const service = new HostedAgentDispatchService(serviceOptions(
      repository,
      coordinatorFor(repository, relay),
      { prepareExecution: policy(repository, { serves: false }) },
    ));

    service.start();
    await service.stop();

    expect(observed).toHaveLength(0);
    expect(relay.generations).toHaveLength(0);
    expect(repository.snapshot("spc_alpha").turns.find((t) => t.turnUid === "trn_agent")
      ?.status).toBe(TurnStatus.QUEUED);
  });

test("relays nothing when the prepared AgentSession names an unknown harness", async () => {
    const repository = openPrepared();
    const observed: string[] = [];
    const relay = new InProcessWorkerRelay(echoHarness(observed));
    const service = new HostedAgentDispatchService(serviceOptions(
      repository,
      coordinatorFor(repository, relay),
      { prepareExecution: policy(repository, { harnessRef: "harness.unregistered" }) },
    ));

    service.start();
    await service.stop();

    expect(observed).toHaveLength(0);
    expect(relay.generations).toHaveLength(0);
    expect(repository.findExecutionLease("exl_service_1")).toBeUndefined();
    expect(repository.snapshot("spc_alpha").turns.find((t) => t.turnUid === "trn_agent")
      ?.status).toBe(TurnStatus.QUEUED);
  });

test("refuses a prepared context whose coordinates disagree with the target", async () => {
    const repository = openPrepared();
    const observed: string[] = [];
    const failures: unknown[] = [];
    const relay = new InProcessWorkerRelay(echoHarness(observed));
    const service = new HostedAgentDispatchService(serviceOptions(
      repository,
      coordinatorFor(repository, relay),
      {
        prepareExecution: policy(repository, {
          mutate: (prepared) => ({
            ...prepared,
            // A context materializing some other Thread's Turn.
            materializedContext: create(MaterializedExecutionContextSchema, {
              ...prepared.materializedContext,
              inputTurnUid: "trn_somewhere_else",
            }),
          }),
        }),
        onExecutionFailed: (error) => { failures.push(error); },
      },
    ));

    service.start();
    await service.stop();

    expect(observed).toHaveLength(0);
    expect(relay.generations).toHaveLength(0);
    expect(repository.snapshot("spc_alpha").turns.find((t) => t.turnUid === "trn_agent")
      ?.status).toBe(TurnStatus.QUEUED);
  });

test("refuses a prepared session in a terminal state", async () => {
    const repository = openPrepared();
    const observed: string[] = [];
    const relay = new InProcessWorkerRelay(echoHarness(observed));
    const service = new HostedAgentDispatchService(serviceOptions(
      repository,
      coordinatorFor(repository, relay),
      {
        prepareExecution: policy(repository, {
          mutate: (prepared) => ({
            ...prepared,
            agentSession: create(AgentSessionSchema, {
              ...prepared.agentSession,
              state: AgentSessionState.COMPLETED,
            }),
          }),
        }),
      },
    ));

    service.start();
    await service.stop();

    expect(observed).toHaveLength(0);
    expect(relay.generations).toHaveLength(0);
  });

test("refuses a context whose input Turn carries more than one part", async () => {
    const repository = openPrepared();
    const observed: string[] = [];
    const partFailures: unknown[] = [];
    const relay = new InProcessWorkerRelay(echoHarness(observed));
    const service = new HostedAgentDispatchService(serviceOptions(
      repository,
      coordinatorFor(repository, relay),
      {
        onExecutionFailed: (error) => { partFailures.push(error); },
        prepareExecution: policy(repository, {
          mutate: (prepared) => {
            const turn = prepared.materializedContext.turns[0]!;
            const extra = create(MaterializedContentPartSchema, {
              partIndex: 1,
              part: create(ContentPartSchema, {
                part: { case: "text", value: create(TextPartSchema, { text: "smuggled" }) },
              }),
            });
            return {
              ...prepared,
              materializedContext: create(MaterializedExecutionContextSchema, {
                ...prepared.materializedContext,
                turns: [create(MaterializedTurnSchema, {
                  ...turn,
                  contentParts: [...turn.contentParts, extra],
                })],
              }),
            };
          },
        }),
      },
    ));

    service.start();
    await service.stop();

    expect(observed).toHaveLength(0);
    expect(relay.generations).toHaveLength(0);
    expect(repository.findExecutionLease("exl_service_1")).toBeUndefined();
    expect(repository.snapshot("spc_alpha").turns.find((t) => t.turnUid === "trn_agent")
      ?.status).toBe(TurnStatus.QUEUED);
    // Declined by this service before issuance, so the ledger never had to
    // reject it: a silent no-op, not a swallowed invariant error.
    expect(partFailures).toHaveLength(0);
  });

test("refuses a ContextManifest whose digest does not cover its own content", async () => {
    const repository = openPrepared();
    const observed: string[] = [];
    const manifestFailures: unknown[] = [];
    const relay = new InProcessWorkerRelay(echoHarness(observed));
    const service = new HostedAgentDispatchService(serviceOptions(
      repository,
      coordinatorFor(repository, relay),
      {
        onExecutionFailed: (error) => { manifestFailures.push(error); },
        prepareExecution: policy(repository, {
          mutate: (prepared) => ({
            ...prepared,
            contextManifest: create(ContextManifestSchema, {
              ...prepared.contextManifest,
              canonicalSha256: new Uint8Array(32).fill(0x11),
            }),
          }),
        }),
      },
    ));

    service.start();
    await service.stop();

    expect(observed).toHaveLength(0);
    expect(relay.generations).toHaveLength(0);
    expect(repository.findExecutionLease("exl_service_1")).toBeUndefined();
    expect(manifestFailures).toHaveLength(0);
  });

test("prefers durable AgentSession truth over a stale re-proposal", async () => {
    const repository = openPrepared();
    appendSecondAgentDispatch(repository);
    const observed: string[] = [];
    const relay = new InProcessWorkerRelay(echoHarness(observed));
    const service = new HostedAgentDispatchService(serviceOptions(
      repository,
      coordinatorFor(repository, relay),
      {
        // Always re-proposes the pristine STARTING session, even after the
        // first Turn bound a provider session ref durably. The service must
        // present the ledger's record, not this stale proposal.
        prepareExecution: (work) => {
          const prepared = policy(repository)(work);
          if (prepared === undefined) return undefined;
          return { ...prepared, agentSession: proposedSession() };
        },
      },
    ));

    service.start();
    await waitForCondition(() => observed.length === 2);
    await service.stop();

    const durable = repository.findAgentSession("ags_one");
    // The harness bound a provider session on the first Turn; re-presenting the
    // stale proposal would have been rejected as replacing session identity.
    expect(durable?.providerSessionRef).toBeDefined();
    const snapshot = repository.snapshot("spc_alpha");
    expect(snapshot.turns.find((t) => t.turnUid === "trn_agent")?.status)
      .toBe(TurnStatus.COMPLETED);
    expect(snapshot.turns.find((t) => t.turnUid === "trn_agent_two")?.status)
      .toBe(TurnStatus.COMPLETED);
  });

test("does not rerun a Turn a previous Host already completed", async () => {
    const repository = openPrepared();
    const first: string[] = [];
    const firstRelay = new InProcessWorkerRelay(echoHarness(first));
    const firstService = new HostedAgentDispatchService(
      serviceOptions(repository, coordinatorFor(repository, firstRelay)),
    );
    firstService.start();
    await waitForCondition(() => first.length === 1);
    await firstService.stop();

    const second: string[] = [];
    const restartFailures: unknown[] = [];
    const secondRelay = new InProcessWorkerRelay(echoHarness(second));
    const secondService = new HostedAgentDispatchService(serviceOptions(
      repository,
      coordinatorFor(repository, secondRelay),
      {
        allocateUid: (prefix) => `${prefix}_restarted`,
        onExecutionFailed: (error) => { restartFailures.push(error); },
      },
    ));
    secondService.start();
    await secondService.stop();

    expect(second).toHaveLength(0);
    expect(secondRelay.generations).toHaveLength(0);
    expect(restartFailures).toHaveLength(0);
    expect(repository.findExecutionLease("exl_restarted")).toBeUndefined();
  });
});
