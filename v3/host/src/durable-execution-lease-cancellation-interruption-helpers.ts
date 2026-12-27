import {
  type InstalledCodexSeal,
} from "../../shared/ts/installed-codex-seal.ts";

export const INSTALLED_CODEX_SEAL: InstalledCodexSeal = {
  cdHash: new Uint8Array(20).fill(0x5a),
  device: 11n,
  inode: 12n,
  size: 13n,
  modificationTimeSeconds: 14n,
  modificationTimeNanoseconds: 15n,
};

// Re-export for split test files.
export {
  describe,
  expect,
  test,
} from "bun:test";
export {
  AcknowledgeExecutionLeaseInterruptionRequestSchema,
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  AgentSessionState,
  AgentTurnExecutionLeaseRaceError,
  AgentTurnHeartbeatSchema,
  AgentTurnProgressSchema,
  BindAgentSessionProviderRequestSchema,
  ContentPartSchema,
  Database,
  DispatchStatus,
  DurableSpaceLedgerRepository,
  ErrorCode,
  ExecutionInterruptionCleanupDisposition,
  ExecutionLeaseState,
  HarnessFailureDetailSchema,
  NOW,
  ReportAgentTurnProgressRequestSchema,
  SpaceLedgerEventSchema,
  TextPartSchema,
  TimestampSchema,
  TurnPartAddedSchema,
  TurnStatus,
  clone,
  completion,
  consume,
  create,
  directories,
  fromBinary,
  join,
  lease,
  materializedContext,
  mkdtempSync,
  open,
  prepare,
  revoke,
  session,
  tmpdir,
  toBinary,
  ts,
} from "./durable-execution-lease-test-helpers.ts";
export {
  encodeInstalledCodexSeal,
  installedCodexSealSha256,
  type InstalledCodexSeal,
} from "../../shared/ts/installed-codex-seal.ts";
export {
  CODEX_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/codex-provider-profile.ts";
