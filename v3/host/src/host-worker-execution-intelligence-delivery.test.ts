import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import {
  TurnStatus,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ErrorCode, ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  AgentTurnCompletionSchema,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  type ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { ReportUsageRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  CompleteExecutionLeaseRequestSchema,
  ConsumeExecutionLeaseRequestSchema,
  WorkerLeaseExchangeRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { NOW, executionFor, path, seed } from "./durable-budget-admission-helpers.ts";
import {
  createTwoLaneDispatch,
  createTwoLaneLeaseExecution,
  twoLanePolicy,
} from "./durable-intelligence-turn-fencing-helpers.ts";
import { intelligenceBudgetSession } from "./durable-intelligence-turn-budget-helpers.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import type { DurableLedgerDiagnosticSink } from "./durable-ledger-diagnostics.ts";
import { HostWorkerExecutionCoordinator } from "./host-worker-execution-coordinator.ts";
import {
  exchangeRequest,
  sha256,
  type WorkerRelay,
} from "./host-worker-execution-test-support.ts";
import { HostedIntelligenceTurnRunner } from "./hosted-intelligence-turn-runner.ts";
import { bindNativeIntelligenceAccountingCapSiblingDelivery } from "./native-intelligence-composition.ts";
import {
  inertRelay,
  recoveryRepository,
} from "./host-worker-execution-recovery-helpers.ts";

function setup(diagnosticSink?: DurableLedgerDiagnosticSink) {
  const databasePath = path();
  const repository = new DurableSpaceLedgerRepository(
    databasePath,
    () => new Date(NOW),
    {
      budgetAdmissionRuntimePolicy: twoLanePolicy(),
      ...(diagnosticSink === undefined ? {} : { diagnosticSink }),
    },
  );
  seed(repository);
  const fixture = createTwoLaneDispatch(repository);
  const reporter = createTwoLaneLeaseExecution(
    fixture,
    "exl_exchange_fm_sibling",
  );
  repository.startIntelligenceAgentTurn(
    intelligenceBudgetSession(fixture.intelligenceTurnUid),
    fixture.intelligenceTurnUid,
    executionFor(
      fixture.dispatchUid,
      fixture.inputTurnUid,
      fixture.intelligenceTurnUid,
    ).context,
    1n,
    NOW,
  );
  repository.issueAgentTurnExecutionLease(
    reporter.lease,
    reporter.session,
    reporter.context,
  );
  return { databasePath, fixture, reporter, repository };
}

const usage = create(TurnUsageSchema, { promptTokenCount: 30n });
const evidence = new Uint8Array(32).fill(0x68);

class UsageRelay implements WorkerRelay {
  readonly responses: Uint8Array[] = [];
  aborts = 0;
  #requests: Uint8Array[];

  constructor(lease: ExecutionLease, idempotencyKey: string, replay: boolean) {
    const report = canonicalProtoBytes(
      WorkerLeaseExchangeRequestSchema,
      create(WorkerLeaseExchangeRequestSchema, {
        request: {
          case: "reportUsage",
          value: create(ReportUsageRequestSchema, {
            executionLeaseUid: lease.executionLeaseUid,
            leaseCumulativeUsage: usage,
            sourceEvidenceSha256: evidence,
            idempotencyKey,
          }),
        },
      }),
    );
    const completion = create(AgentTurnCompletionSchema, {
      terminalStatus: TurnStatus.COMPLETED,
      finalParts: [],
    });
    this.#requests = [
      exchangeRequest("consume", create(ConsumeExecutionLeaseRequestSchema, {
        executionLeaseUid: lease.executionLeaseUid,
        workerRef: lease.workerRef,
        nonce: lease.nonce,
        hostSignature: lease.hostSignature,
      })),
      report,
      ...(replay ? [report] : []),
      exchangeRequest("complete", create(CompleteExecutionLeaseRequestSchema, {
        executionLeaseUid: lease.executionLeaseUid,
        resultSha256: sha256(canonicalProtoBytes(
          AgentTurnCompletionSchema,
          completion,
        )),
        idempotencyKey: `${idempotencyKey}-complete`,
        agentTurn: completion,
        finalLeaseCumulativeUsage: usage,
      })),
    ];
  }

  start(): Uint8Array {
    return this.#requests.shift()!;
  }

  advance(_generation: bigint, response: Uint8Array): Uint8Array {
    this.responses.push(Uint8Array.from(response));
    return this.#requests.shift()!;
  }

  interrupt(): never {
    throw new Error("unreachable");
  }

  finish(_generation: bigint, response: Uint8Array): Uint8Array {
    this.responses.push(Uint8Array.from(response));
    return new Uint8Array();
  }

  abort(): Uint8Array {
    this.aborts += 1;
    return new Uint8Array();
  }
}

test("exact ReportUsage replay returns committed truth without redelivering an FM fence", async () => {
  const scenario = setup();
  let deliveries = 0;
  const relay = new UsageRelay(
    scenario.reporter.lease,
    "exchange-fm-replay",
    true,
  );
  const coordinator = new HostWorkerExecutionCoordinator(
    scenario.repository,
    relay,
  );
  coordinator.setIntelligenceCancellationDelivery((turnUid, reasonRef) => {
    deliveries += 1;
    if (deliveries === 1) expect(relay.responses).toHaveLength(2);
    expect(turnUid).toBe(scenario.fixture.intelligenceTurnUid);
    expect(reasonRef).toBe("accounting_cap_exceeded");
  });
  try {
    const result = await coordinator.execute(canonicalProtoBytes(
      ExecutionLeaseSchema,
      scenario.reporter.lease,
    ));
    expect(result.outcome).toBe("completed");
    expect(deliveries).toBe(1);
    expect(relay.responses[1]).toEqual(relay.responses[2]);
    expect(relay.aborts).toBe(0);
  } finally {
    scenario.repository.close();
  }
});

test("restart recovery redelivers a fenced running Intelligence target", () => {
  const delivered: Array<readonly [string, string]> = [];
  const repository = recoveryRepository({
    listPendingIntelligenceTurnCancellations: () => [{
      turnUid: "trn_fenced_restart",
      reasonRef: "accounting_cap_exceeded" as const,
    }],
  } as unknown as Partial<DurableSpaceLedgerRepository>);
  const coordinator = new HostWorkerExecutionCoordinator(
    repository,
    inertRelay(),
  );
  coordinator.setIntelligenceCancellationDelivery((turnUid, reasonRef) => {
    delivered.push([turnUid, reasonRef]);
  });

  expect(coordinator.recoverPendingInterruptions()).toBe(1);
  expect(delivered).toEqual([[
    "trn_fenced_restart",
    "accounting_cap_exceeded",
  ]]);
});

test("an FM delivery failure cannot crash-reconcile the reporting lease", async () => {
  const diagnostics: unknown[] = [];
  const deliveryError = new Error("runner registry unavailable");
  const scenario = setup((record) => diagnostics.push(record));
  const relay = new UsageRelay(
    scenario.reporter.lease,
    "exchange-fm-throw",
    false,
  );
  const coordinator = new HostWorkerExecutionCoordinator(
    scenario.repository,
    relay,
  );
  coordinator.setIntelligenceCancellationDelivery(() => {
    throw deliveryError;
  });
  try {
    const result = await coordinator.execute(canonicalProtoBytes(
      ExecutionLeaseSchema,
      scenario.reporter.lease,
    ));
    expect(result.outcome).toBe("completed");
    expect(scenario.repository.findExecutionLease(
      scenario.reporter.lease.executionLeaseUid,
    )?.state).toBe(ExecutionLeaseState.COMPLETED);
    expect(diagnostics).toHaveLength(1);
    const diagnostic = diagnostics[0] as { error: Error };
    expect(diagnostic.error.message).toContain(deliveryError.message);
    expect(diagnostic.error.cause).toBe(deliveryError);
  } finally {
    scenario.repository.close();
  }
});

test("a real coordinator cancels a registered FM runner after lease overrun", async () => {
  const scenario = setup();
  let resolvePrompt!: () => void;
  const runner = new HostedIntelligenceTurnRunner({
    bridge: {
      prompt: () => new Promise((resolve) => {
        resolvePrompt = () => resolve({ outcome: "INTERNAL" });
      }),
    },
    ledger: {
      started: () => {},
      part: () => {},
      completed: () => {},
      failed: (reason) => scenario.repository.failIntelligenceAgentTurn(
        scenario.fixture.intelligenceTurnUid,
        1n,
        create(ErrorSchema, { code: ErrorCode.CANCELLED, message: reason }),
        TurnStatus.CANCELLED,
        NOW,
      ),
    },
  });
  const runningTurns = new Map([[scenario.fixture.intelligenceTurnUid, runner]]);
  const running = runner.run({
    turnUid: scenario.fixture.intelligenceTurnUid,
    modelRef: "apple.default",
    prompt: "pending",
  });
  const relay = new UsageRelay(
    scenario.reporter.lease,
    "exchange-fm-real-runner",
    false,
  );
  const coordinator = new HostWorkerExecutionCoordinator(
    scenario.repository,
    relay,
  );
  bindNativeIntelligenceAccountingCapSiblingDelivery(
    scenario.repository,
    coordinator,
    runningTurns,
  );
  try {
    await coordinator.execute(canonicalProtoBytes(
      ExecutionLeaseSchema,
      scenario.reporter.lease,
    ));
    expect(scenario.repository.snapshot("spc_alpha").turns.find(
      ({ turnUid }) => turnUid === scenario.fixture.intelligenceTurnUid,
    )?.status).toBe(TurnStatus.CANCELLED);
    const database = new Database(scenario.databasePath, { readonly: true });
    expect(database.query(
      `SELECT COUNT(*) AS count FROM budget_charge_entries
       WHERE intelligence_turn_uid = ?`,
    ).get(scenario.fixture.intelligenceTurnUid)).toEqual({ count: 0 });
    expect(database.query(
      `SELECT COUNT(*) AS count FROM dispatch_aggregate_charge_entries
       WHERE intelligence_turn_uid = ?`,
    ).get(scenario.fixture.intelligenceTurnUid)).toEqual({ count: 0 });
    database.close(false);
  } finally {
    resolvePrompt();
    await running;
    scenario.repository.close();
  }
});
