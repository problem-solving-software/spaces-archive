

import type {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";



export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

export function repositoryIdentity(): DurableSpaceLedgerRepository {
  return {} as DurableSpaceLedgerRepository;
}

// Re-export for split test files.
export {
  create,
} from "@bufbuild/protobuf";
export {
  DurationSchema,
} from "@bufbuild/protobuf/wkt";
export {
  describe,
  expect,
  test,
} from "bun:test";
export type {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
export {
  CapabilitySchema,
  LimitsSchema,
  PrincipalKind,
  PrincipalSchema,
  PublicSigningKeySchema,
  ServerHelloSchema,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
export {
  HealthState,
} from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
export {
  principalAuthorizationChangeDigestSha256,
} from "./principal-authorization-feed.ts";
export {
  bindPrincipalAuthorizationGrantAskController,
  bindRecoveredAgentTurnAskController,
  bindRecoveredAutonomySessionRevocationController,
  bindRecoveredBudgetUpdateController,
  bindRecoveredGrantRevocationController,
  bindRecoveredPrincipalReadController,
  bindRecoveredWireAskController,
  composeRecoveredHostRuntime,
  ownRecoveredHostListenerLifecycle,
  preparePrincipalAuthorizationGrantAskController,
  serveRecoveredSpacesWebSocket,
  type HostRecoveredRuntimeLifecycle,
  type HostStartupRecovery,
} from "./host-runtime-composition.ts";
export type {
  HostRouterConfiguration,
} from "./host-router.ts";
export type {
  DurableHostSecurityStore,
} from "./durable-host-security.ts";
export {
  DurablePrincipalAuthorizationCoordinator,
} from "./principal-authorization-coordinator.ts";
export {
  DurableWireAskController,
} from "./durable-wire-ask-controller.ts";
export {
  createAgentTurnAskRuntime,
  HostWorkerExecutionCoordinator,
  type WorkerRelay,
} from "./host-worker-execution-coordinator.ts";
export {
  openPrepared,
} from "./host-worker-execution-test-support.ts";
