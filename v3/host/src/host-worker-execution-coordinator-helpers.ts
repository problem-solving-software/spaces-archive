import {
  afterEach,
  cleanupCoordinatorTestDirectories,
  realpathSync,
} from "./host-worker-execution-test-support.ts";

export async function bundledFixture(root: string, source: string): Promise<string> {
  // Bun 1.4 caches TypeScript execution below $HOME/Library. Bundle this
  // multi-generation fixture so the child cannot mutate the exact provider root.
  const result = await Bun.build({
    entrypoints: [source],
    outdir: root,
    naming: "codex-execution-fixture.js",
    target: "bun",
    format: "esm",
  });
  if (!result.success || result.outputs.length !== 1) {
    throw new Error("failed to bundle persistent Codex execution fixture");
  }
  return realpathSync(result.outputs[0]!.path);
}

afterEach(cleanupCoordinatorTestDirectories);

// Re-export for split test files.
export {
  AgentProviderSessionPersistence,
  AgentSessionState,
  AgentTurnHeartbeatSchema,
  AgentTurnProgressSchema,
  CODEX_PERSISTENT_PROVIDER_STATE_REF,
  CompleteExecutionLeaseRequestSchema,
  ConsumeExecutionLeaseRequestSchema,
  ContentPartSchema,
  DispatchStatus,
  DurableSpaceLedgerRepository,
  ErrorCode,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  ExecutionProfile,
  HarnessFailureDetailSchema,
  HostWorkerExecutionCoordinator,
  InProcessWorkerRelay,
  InvalidRelay,
  NOW,
  PERSISTENT_CODEX_FIXTURE_EXECUTABLE_REF,
  TEST_INSTALLED_CODEX_SEAL,
  TEST_INSTALLED_CODEX_SEAL_SHA256,
  ReportUsageResponseSchema,
  ScriptedRelay,
  TextPartSchema,
  TurnPartAddedSchema,
  TurnPartDeltaSchema,
  TurnStatus,
  TurnUsageSchema,
  WorkerLaunchProfile,
  afterEach,
  appendFourthAgentDispatch,
  appendSecondAgentDispatch,
  appendThirdAgentDispatch,
  canonicalProtoBytes,
  cleanupCoordinatorTestDirectories,
  codexFixtureProcessCount,
  create,
  createError,
  createPersistentCodexFixtureHarness,
  createRestrictedCodexHarness,
  databasePath,
  deferred,
  describe,
  directories,
  exchangeRequest,
  expect,
  fourthMaterializedContext,
  fourthTurnLease,
  fromBinary,
  isolatedCodexEnvironment,
  join,
  materializedContext,
  mkdirSync,
  mkdtempSync,
  openPrepared,
  prepare,
  projection,
  realpathSync,
  requireCompletedResult,
  secondMaterializedContext,
  secondTurnLease,
  session,
  signedLease,
  signedRecoveryLease,
  signedUsageLease,
  test,
  thirdMaterializedContext,
  thirdTurnLease,
  tmpdir,
  type WorkerRelay,
} from "./host-worker-execution-test-support.ts";
