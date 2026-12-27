import type { HostObservationReader } from "./host-observation-reader.ts";
import { startObservationAttentionUpdates } from "./observation-attention-updates.ts";

import {
  EvaluateGrantResponse_DenyCause,
  GrantDecision as GrantDecisionValue,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { DurableHostSecurityStore } from "./durable-host-security.ts";
import type {
  HostedAgentIdentity,
  HostSecurityIdentity,
} from "./durable-host-security-types.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { DurableUidAllocator } from "./durable-uid-allocator.ts";
import { DurableWireAskController } from "./durable-wire-ask-controller.ts";
import {
  createAgentTurnAskRuntime,
} from "./host-worker-execution-coordinator.ts";
import {
  serveRecoveredSpacesWebSocket,
} from "./host-runtime-composition.ts";
import type { HostAuthorizationPolicy } from "./host-router.ts";
import {
  HostedAgentExecutionRuntime,
} from "./hosted-agent-execution-runtime.ts";
import type { HostedAgentDispatchServiceOptions } from "./hosted-agent-dispatch-service.ts";
import type { NativeWorkerBridge } from "./native-host-worker-relay.ts";
import { createNativeConversationHarness, requireNativeHarnessEnrollmentBundle, type NativeHarnessEnrollmentBundle } from "./native-conversation-harness-factory.ts";
import { NATIVE_HOSTED_HARNESS_REFS, createNativeHarnessPreparation, nativeClaudeCodeExecutionReady, type NativeHostedClaudeCodeConfiguration } from "./native-harness-admission.ts";
import type { NativeHarnessAuthorizationAdapter } from "./native-harness-authorization.ts";
import { createNativeHarnessProductionAuthorization } from "./native-harness-ledger-authorization.ts";
import { nativeHarnessGrantAuthority } from "./native-harness-grant-authority.ts";
import { HOSTED_CODEX_HARNESS_REF } from "./hosted-codex-execution-policy.ts";
import { HOSTED_INTELLIGENCE_HARNESS_REF } from "./hosted-intelligence-execution-policy.ts";
import {
  bindNativeIntelligenceAccountingCapSiblingDelivery,
  createNativeIntelligenceComposition,
} from "./native-intelligence-composition.ts";
import type { NativeHostIntelligenceBridge } from "./native-host-intelligence-bridge.ts";
import type { NativeHostedCodexActivation } from "./native-hosted-codex-activation.ts";
import { HostWorkerTurnCancellationController } from "./host-worker-turn-cancellation.ts";
import type { HostedIntelligenceTurnRunner } from "./hosted-intelligence-turn-runner.ts";
import { assembleNativeHostedParticipants, requireHostedCodexConfiguration } from "./native-hosted-participants.ts";
import type { NativeRemoteSessionFactory } from "./native-remote-session-factory.ts";
import { NATIVE_CONVERSATION_MAX_FRAME_BYTES, webSocketConfiguration } from "./native-conversation-server-configuration.ts";
import { HostedProviderReadiness } from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
const SERVED_CAPABILITIES = new Set([
  "core.conversation",
  "core.asks",
  "core.attention",
  "core.health",
]);

export const NATIVE_CODEX_HARNESS_REFS = [HOSTED_CODEX_HARNESS_REF, HOSTED_INTELLIGENCE_HARNESS_REF] as const;
export type NativeConversationDispatchOptions = Omit<
  HostedAgentDispatchServiceOptions,
  "repository" | "coordinator"
>;
export interface NativeConversationRuntimePaths {
  readonly ledgerPath: string;
  readonly uidStatePath: string;
}
export interface NativeConversationRuntimeOptions {
  readonly pairingHealth?: () => import("./host-router.ts").HostHealthReading | undefined;
  readonly bridge: NativeWorkerBridge;
  readonly security: DurableHostSecurityStore;
  readonly identity: HostSecurityIdentity;
  readonly paths: NativeConversationRuntimePaths;
  readonly observationReader?: HostObservationReader;
  readonly workerRef?: string;
  readonly harnessAuthorization?: NativeHarnessAuthorizationAdapter;
  readonly harnessEnrollment?: NativeHarnessEnrollmentBundle;
  readonly now?: () => Date;
  readonly hostedCodex?: {
    readonly identity: HostedAgentIdentity;
    readonly activation?: NativeHostedCodexActivation;
    readonly workspacePath?: string;
  };
  readonly hostedClaudeCode?: NativeHostedClaudeCodeConfiguration;
  readonly hostedIntelligence?: {
    readonly agentUid: string;
    readonly modelRef: string;
    readonly participant: HostedAgentIdentity["participant"];
  };
  readonly intelligenceBridge?: Pick<NativeHostIntelligenceBridge, "prompt" | "availability">;
  readonly remoteSessions?: NativeRemoteSessionFactory;
  readonly factories?: NativeConversationRuntimeFactories;
}
export interface NativeConversationRuntimeFactories {
  readonly repository?: (
    path: string,
    now: () => Date,
    requiredParticipants: readonly HostedAgentIdentity["participant"][],
  ) => DurableSpaceLedgerRepository;
  readonly uidAllocator?: (path: string, now: () => Date) => DurableUidAllocator;
  readonly hostedAgentRuntime?: (input: {
    readonly bridge: NativeWorkerBridge;
    readonly repository: DurableSpaceLedgerRepository;
    readonly uidAllocator: DurableUidAllocator;
    readonly security: DurableHostSecurityStore;
    readonly now: () => Date;
    readonly dispatch: NativeConversationDispatchOptions;
    readonly installedCodexSeal?: Uint8Array;
    readonly installedClaudeCodeSeal?: Uint8Array;
    readonly beforeDispatchStart?: () => void | Promise<void>;
  }) => HostedAgentExecutionRuntime;
  readonly serve?: typeof serveRecoveredSpacesWebSocket;
}
export interface NativeConversationRuntimeAddress {
  readonly port: number;
}
export interface NativeConversationRuntime {
  start(): Promise<NativeConversationRuntimeAddress>;
  waitForFailure(): Promise<never>;
  stop(): Promise<void>;
}
export interface NativeConversationEndpointPublication {
  remove(): void;
}

export function waitForNativeConversationTermination(
  parentClosure: Promise<void>,
  runtime: NativeConversationRuntime,
): Promise<void> {
  return Promise.race([parentClosure, runtime.waitForFailure()]);
}

export async function stopNativeConversationAndWithdrawEndpoint(
  runtime: NativeConversationRuntime,
  endpoint: NativeConversationEndpointPublication,
): Promise<void> {
  try {
    await runtime.stop();
  } finally {
    endpoint.remove();
  }
}

/**
 * Minimal native Host composition for the local conversation client.
 *
 * This is intentionally a closed surface: it owns conversation, public Ask,
 * attention, and health only. The execution policy is fail-closed until a
 * trusted Codex activation is supplied; then it serves exactly that durable
 * hosted participant under the existing restricted policy.
 */
export function createNativeConversationRuntime(
  options: NativeConversationRuntimeOptions,
): NativeConversationRuntime {
  const now = options.now ?? (() => new Date());
  const hostedCodex = requireHostedCodexConfiguration(options.hostedCodex);
  requireNativeHarnessEnrollmentBundle(hostedCodex?.activation, options.harnessEnrollment, options.bridge);
  const requiredParticipants = [options.identity.localOwnerParticipant, ...assembleNativeHostedParticipants(hostedCodex, options.hostedIntelligence)];
  if (options.hostedClaudeCode !== undefined) requiredParticipants.push(options.hostedClaudeCode.identity.participant);
  const repository = options.factories?.repository?.(
    options.paths.ledgerPath,
    now,
    requiredParticipants,
  ) ?? new DurableSpaceLedgerRepository(options.paths.ledgerPath, now, {
    requiredParticipants,
    grantEvaluatorAuthority: nativeHarnessGrantAuthority(options.identity.localOwnerPrincipal.principalUid),
    grantAuditEventMaxFrameBytes: NATIVE_CONVERSATION_MAX_FRAME_BYTES,
  });
  const production = createNativeHarnessProductionAuthorization({
    repository,
    security: options.security,
    ownerPrincipalUid: options.identity.localOwnerPrincipal.principalUid,
  });
  const principalAuthorizationCoordinator = production.coordinator;
  const productionHarnessAuthorization = options.harnessAuthorization ?? production.authorization;
  const uidAllocator = options.factories?.uidAllocator?.(options.paths.uidStatePath, now) ??
    new DurableUidAllocator(options.paths.uidStatePath, {
      nowMilliseconds: () => now().getTime(),
    });
  const enrollmentProjection = options.bridge as NativeWorkerBridge & {
    codexProfileBootstrap?: { readonly state: number; readonly reason: number };
    claudeProfileObservation?: { readonly state: number; readonly reason: number };
  };
  const enrollmentRuntime = createNativeConversationHarness({
    bridge: options.bridge,
    ledgerPath: options.paths.ledgerPath,
    hostUid: options.identity.hostUid,
    ownerPrincipalUid: options.identity.localOwnerPrincipal.principalUid,
    sealSha256: hostedCodex?.activation?.installedCodexSealSha256 ?? new Uint8Array(32),
    installationTrusted: hostedCodex?.activation !== undefined,
    targetAgentUids: new Map([
      ...(hostedCodex === undefined ? [] : [["openai.codex-app-server", [hostedCodex.identity.agentUid]] as const]),
      ...(options.hostedClaudeCode === undefined ? [] : [["anthropic.claude-code", [options.hostedClaudeCode.identity.agentUid]] as const]),
    ]),
    ...(enrollmentProjection.codexProfileBootstrap === undefined ? {} : {
      codexProfileBootstrap: enrollmentProjection.codexProfileBootstrap,
    }),
    authorization: productionHarnessAuthorization,
    ...(options.hostedClaudeCode?.account === undefined ? {} : {
      claude: {
        account: options.hostedClaudeCode.account,
        ...(enrollmentProjection.claudeProfileObservation === undefined ? {} : {
          observation: enrollmentProjection.claudeProfileObservation,
        }),
      },
    }),
    ...(options.harnessEnrollment === undefined ? {} : options.harnessEnrollment),
  });
  const claudeAccount = enrollmentRuntime?.claudeAccount;
  if (claudeAccount !== undefined && options.hostedClaudeCode !== undefined) {
    options = { ...options, hostedClaudeCode: {
      ...options.hostedClaudeCode, executionReady: () => enrollmentRuntime?.claudeExecutionReady === true,
    } };
  }
  const beforeDispatchStart = async () => { await enrollmentRuntime?.refreshClaudeAccount(); };
  const wireAskController = new DurableWireAskController(repository);
  const prepareExecution = createNativeHarnessPreparation({
    repository, uidAllocator, now,
    ...(hostedCodex === undefined ? {} : { codex: hostedCodex }),
    ...(options.hostedClaudeCode === undefined ? {} : { claudeCode: options.hostedClaudeCode }),
    codexReady: () => enrollmentRuntime?.executionReady === true,
    claudeCodeReady: () => nativeClaudeCodeExecutionReady(options.hostedClaudeCode) === true,
  });
  const intelligenceTurns = new Map<string, HostedIntelligenceTurnRunner>();
  const runIntelligenceTurn = options.hostedIntelligence === undefined || options.intelligenceBridge === undefined ? undefined : createNativeIntelligenceComposition({ repository, agentUid: options.hostedIntelligence.agentUid, modelRef: options.hostedIntelligence.modelRef, bridge: options.intelligenceBridge, allocateUid: () => uidAllocator.mint("ags"), now, runningTurns: intelligenceTurns });
  const dispatch: NativeConversationDispatchOptions = {
    allowedHarnessRefs: options.hostedClaudeCode === undefined
      ? NATIVE_CODEX_HARNESS_REFS
      : Array.from(new Set([...NATIVE_HOSTED_HARNESS_REFS, HOSTED_INTELLIGENCE_HARNESS_REF])),
    workerRef: options.workerRef ?? "native-worker",
    now,
    allocateUid: (prefix) => uidAllocator.mint(prefix),
    signExecutionLease: (payload) => options.security.signWithHostIdentity(payload),
    prepareExecution,
    ...(runIntelligenceTurn === undefined ? {} : { runIntelligenceTurn }),
  };
  const hostedAgentRuntime = options.factories?.hostedAgentRuntime?.({
    beforeDispatchStart,
    bridge: options.bridge,
    repository,
    uidAllocator,
    security: options.security,
    now,
    dispatch,
    ...(hostedCodex?.activation === undefined
      ? {}
      : { installedCodexSeal: hostedCodex.activation.installedCodexSeal }),
    ...(options.hostedClaudeCode?.installedClaudeCodeSeal === undefined ? {}
      : { installedClaudeCodeSeal: options.hostedClaudeCode.installedClaudeCodeSeal }),
  }) ?? new HostedAgentExecutionRuntime({
    beforeDispatchStart,
    bridge: options.bridge,
    ...(hostedCodex?.activation === undefined
      ? {}
      : { installedCodexSeal: hostedCodex.activation.installedCodexSeal }),
    ...(options.hostedClaudeCode?.installedClaudeCodeSeal === undefined ? {}
      : { installedClaudeCodeSeal: options.hostedClaudeCode.installedClaudeCodeSeal }),
    repository,
    coordinatorOptions: {
      agentTurnAskRuntime: createAgentTurnAskRuntime(() => uidAllocator.mint("ask")),
    },
    dispatch,
  });
  if (runIntelligenceTurn !== undefined) {
    bindNativeIntelligenceAccountingCapSiblingDelivery(
      repository,
      hostedAgentRuntime.coordinator,
      intelligenceTurns,
    );
  }
  const serve = options.factories?.serve ?? serveRecoveredSpacesWebSocket;

  let listener: Awaited<ReturnType<typeof serveRecoveredSpacesWebSocket>>["listener"] | undefined;
  let address: NativeConversationRuntimeAddress | undefined;
  let lifecycle: "NEW" | "STARTING" | "STARTED" | "STOPPING" | "STOPPED" | "FAILED" = "NEW";
  let startPromise: Promise<NativeConversationRuntimeAddress> | undefined;
  let stopping: Promise<void> | undefined;
  let resourcesClosed = false;
  let rejectRuntimeFailure!: (error: unknown) => void;
  const runtimeFailure = new Promise<never>((_resolve, reject) => {
    rejectRuntimeFailure = reject;
  });
  void runtimeFailure.catch(() => {});
  const unsubscribeRuntimeFailure = hostedAgentRuntime.onRuntimeFailed((error) => {
    rejectRuntimeFailure(error);
  });
  let securityClosed = false;
  const unsubscribeSecurityClosure = options.security.observeClosure(() => {
    securityClosed = true;
    rejectRuntimeFailure(new Error("native Host security authority closed"));
  });
  const unsubscribeReadiness = enrollmentRuntime?.observeExecutionReady(() => {
    if (lifecycle !== "STARTED") return;
    try { hostedAgentRuntime.retryPendingDispatches(); }
    catch (error) { rejectRuntimeFailure(error); }
  });
  const unsubscribeClaudeReadiness = claudeAccount?.runtime.observeExecutionReady(() => {
    if (lifecycle !== "STARTED") return;
    try { hostedAgentRuntime.retryPendingDispatches(); }
    catch (error) { rejectRuntimeFailure(error); }
  });
  let stopObservationUpdates = () => {};

  const closeResources = (): void => {
    if (resourcesClosed) return;
    resourcesClosed = true;
    unsubscribeRuntimeFailure();
    unsubscribeSecurityClosure();
    unsubscribeReadiness?.();
    unsubscribeClaudeReadiness?.();
    claudeAccount?.close();
    stopObservationUpdates();
    options.remoteSessions?.close();
    repository.close();
    uidAllocator.close();
  };

  const runtime: NativeConversationRuntime = {
    start() {
      if (securityClosed) return Promise.reject(new Error("native Host security authority closed"));
      if (lifecycle === "STARTED" && address !== undefined) return startPromise!;
      if (lifecycle === "STARTING") return startPromise!;
      if (lifecycle === "STOPPING") return Promise.reject(new Error("native conversation runtime is stopping"));
      if (lifecycle === "STOPPED" || lifecycle === "FAILED") {
        return Promise.reject(new Error("native conversation runtime is no longer restartable"));
      }
      lifecycle = "STARTING";
      startPromise = (async () => {
        try {
          try {
            await enrollmentRuntime?.start();
          } catch {
            // Enrollment is optional. A failed recovery/probe withdraws only
            // profile.harness; the coordination core remains usable.
            enrollmentRuntime?.stop();
          }
          if (securityClosed) throw new Error("native Host security authority closed");
          const authorization = createNativeConversationAuthorization(
            options.identity,
            enrollmentRuntime?.offerProfileHarness === true,
          );
          if (options.observationReader !== undefined) {
            stopObservationUpdates = startObservationAttentionUpdates(options.observationReader, {
              clock: now, changed: () => { repository.advanceAttentionSequence(); },
              failed: rejectRuntimeFailure,
            });
          }
          const serverConfiguration = webSocketConfiguration(
            options,
            repository,
            uidAllocator,
            authorization,
            now,
            enrollmentRuntime?.offerProfileHarness === true
              ? enrollmentRuntime.service
              : undefined,
            () => hostedCodex?.activation === undefined ? HostedProviderReadiness.UNAVAILABLE
              : enrollmentRuntime?.executionReady === true ? HostedProviderReadiness.READY
              : HostedProviderReadiness.UNKNOWN,
          );
          const served = await serve({
            ...serverConfiguration,
            routerConfiguration: {
              ...serverConfiguration.routerConfiguration,
              executionCancellation: new HostWorkerTurnCancellationController(
                repository,
                hostedAgentRuntime.coordinator,
                intelligenceTurns,
              ),
            },
            principalAuthorizationCoordinator,
            wireAskController,
            hostedAgentRuntime,
          });
          if (securityClosed) {
            await served.listener.stop(true);
            throw new Error("native Host security authority closed");
          }
          const boundPort = served.listener.port;
          if (boundPort === undefined || !Number.isSafeInteger(boundPort) || boundPort < 1) {
            await served.listener.stop(true);
            throw new Error("native conversation listener did not bind an ephemeral port");
          }
          const boundAddress = { port: boundPort as number };
          options.remoteSessions?.bind(served.router, serverConfiguration.frameUid);
          listener = served.listener;
          address = boundAddress;
          lifecycle = "STARTED";
          return boundAddress;
        } catch (error) {
          lifecycle = "FAILED";
          address = undefined;
          await hostedAgentRuntime.stop().catch(() => {});
          enrollmentRuntime?.stop();
          await enrollmentRuntime?.closeStore();
          closeResources();
          throw error;
        }
      })();
      return startPromise;
    },
    waitForFailure() {
      return runtimeFailure;
    },
    stop() {
      claudeAccount?.runtime.stop();
      unsubscribeClaudeReadiness?.();
      unsubscribeReadiness?.();
      if (stopping !== undefined) return stopping;
      if (lifecycle === "NEW" || lifecycle === "FAILED") {
        enrollmentRuntime?.stop();
        stopping = Promise.resolve(enrollmentRuntime?.closeStore()).then(() => {
          closeResources(); lifecycle = "STOPPED";
        });
        return stopping;
      }
      if (lifecycle === "STOPPED") return Promise.resolve();
      lifecycle = "STOPPING";
      stopping = (async () => {
        try {
          await startPromise?.catch(() => {});
          if (listener !== undefined) {
            await listener.stop(true);
          } else {
            await hostedAgentRuntime.stop();
          }
        } finally {
          listener = undefined;
          enrollmentRuntime?.stop();
          await enrollmentRuntime?.closeStore();
          closeResources();
          address = undefined;
          lifecycle = "STOPPED";
        }
      })();
      return stopping;
    },
  };
  return runtime;
}

export function createNativeConversationAuthorization(
  identity: HostSecurityIdentity,
  includeHarness = false,
): HostAuthorizationPolicy {
  const owner = identity.localOwnerPrincipal.principalUid;
  const servedCapabilities = includeHarness
    ? new Set([...SERVED_CAPABILITIES, "profile.harness", "profile.harness.permissions"])
    : SERVED_CAPABILITIES;
  return {
    grantCapability(principalUid, capability) {
      return principalUid === owner && servedCapabilities.has(capability.name);
    },
    authorize(request) {
      if (request.principalUid === owner && servedCapabilities.has(request.capability)) {
        return { allowed: true };
      }
      return {
        allowed: false,
        decision: GrantDecisionValue.DENY,
        denyCause: EvaluateGrantResponse_DenyCause.DEFAULT,
      };
    },
  };
}
