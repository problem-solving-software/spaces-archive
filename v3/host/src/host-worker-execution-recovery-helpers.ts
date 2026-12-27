import {
  DurableSpaceLedgerRepository,
  NOW,
  afterEach,
  cleanupCoordinatorTestDirectories,
  type WorkerRelay,
} from "./host-worker-execution-test-support.ts";

export function recoveryRepository(
  overrides: Partial<DurableSpaceLedgerRepository> = {},
): DurableSpaceLedgerRepository {
  return {
    trustedNow: () => NOW,
    materializeExpiredAutonomySessions: () => [],
    materializeExpiredGrantAuthority: () => ({
      grantAuditEnvelopes: [],
      expiredGrantUids: [],
      leaseCutoffs: [],
      recoverySuccessorCutoffs: [],
      pendingGenerationTeardowns: [],
    }),
    listPendingExecutionLeaseInterruptions: () => [],
    listPendingBudgetConsumedLeaseSupersessions: () => [],
    listPendingAccountingCapSiblingSuspensions: () => [],
    listPendingIntelligenceTurnCancellations: () => [],
    listPendingAutonomyGenerationTeardowns: () => [],
    listPendingGrantGenerationTeardowns: () => [],
    listPendingGrantExpiryGenerationTeardowns: () => [],
    listPendingRecoverySuccessorGenerationTeardowns: () => [],
    listPendingBudgetPreconsumeGenerationTeardowns: () => [],
    ...overrides,
  } as unknown as DurableSpaceLedgerRepository;
}

export function inertRelay(): WorkerRelay {
  return {
    start() { throw new Error("unreachable"); },
    advance() { throw new Error("unreachable"); },
    interrupt() { throw new Error("unreachable"); },
    finish() { throw new Error("unreachable"); },
    abort() { throw new Error("unreachable"); },
  };
}

afterEach(cleanupCoordinatorTestDirectories);

// Re-export for split test files.
export {
  DurableSpaceLedgerRepository,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  ExecutionLeaseInterruptionSchema,
  HostWorkerExecutionCoordinator,
  InProcessWorkerRelay,
  InvalidRelay,
  ManualDeadlineScheduler,
  NOW,
  NativeHostWorkerRelay,
  afterEach,
  canonicalProtoBytes,
  cleanupCoordinatorTestDirectories,
  create,
  databasePath,
  deferred,
  describe,
  drainMicrotasks,
  expect,
  materializedContext,
  prepare,
  requireCompletedResult,
  RevokeExecutionLeaseRequestSchema,
  session,
  signedLease,
  test,
  timestamp,
  type ExecutionLease,
  type WorkerRelay,
} from "./host-worker-execution-test-support.ts";
