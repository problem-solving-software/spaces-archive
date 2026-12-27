import { create } from "@bufbuild/protobuf";
import { randomBytes } from "node:crypto";
import {
  CapabilitySchema,
  LimitsSchema,
  ServerHelloSchema,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  StreamCapabilitySchema,
  StreamDeliveryClass,
  StreamKind,
  StreamRetentionMode,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import type { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import type { DurableUidAllocator } from "./durable-uid-allocator.ts";
import type { HostAuthorizationPolicy } from "./host-router.ts";
import type { HarnessHostService } from "./harness-router-delegate.ts";
import { createNativeIntelligenceHealthProvider } from "./native-intelligence-health.ts";
import { nativeClaudeCodeExecutionReady } from "./native-harness-admission.ts";
import type { NativeConversationRuntimeOptions } from "./native-conversation-runtime.ts";
import type { RecoveredSpacesWebSocketServerConfiguration } from "./host-runtime-composition.ts";
import { HostedProviderReadiness } from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
import { ListHarnessesRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/harness_service_pb.ts";

export const NATIVE_CONVERSATION_MAX_FRAME_BYTES = 1_048_576;

export function webSocketConfiguration(
  options: NativeConversationRuntimeOptions,
  repository: DurableSpaceLedgerRepository,
  uidAllocator: DurableUidAllocator,
  authorization: HostAuthorizationPolicy,
  now: () => Date,
  harnessService?: HarnessHostService,
  codexReadiness?: () => HostedProviderReadiness,
): Omit<RecoveredSpacesWebSocketServerConfiguration, "hostedAgentRuntime" | "principalAuthorizationCoordinator" | "wireAskController"> {
  const template = create(ServerHelloSchema, {
    hostUid: options.identity.hostUid, hostDisplayName: "Spaces Host", minRevision: 1, maxRevision: 1,
    capabilities: [
      create(CapabilitySchema, { name: "core.conversation", version: 1, streams: [create(StreamCapabilitySchema, {
        kind: StreamKind.SPACE_LEDGER, deliveryClass: StreamDeliveryClass.LOSSLESS,
        retentionFloor: { mode: StreamRetentionMode.COMPLETE_HISTORY }, maxQueueEvents: 256, maxQueueBytes: 1_048_576n,
      })], limits: { max_page_size: 100n } }),
      create(CapabilitySchema, { name: "core.asks", version: 1, limits: {
        max_pending_asks_per_space: BigInt(repository.askStorageLimits().maxPendingAsksPerSpace),
        max_pending_asks_host_wide: BigInt(repository.askStorageLimits().maxPendingAsksHostWide),
        max_ask_page_size: BigInt(repository.askStorageLimits().maxAskPageSize),
      } }),
      create(CapabilitySchema, { name: "core.attention", version: 1, streams: [create(StreamCapabilitySchema, {
        kind: StreamKind.ATTENTION, deliveryClass: StreamDeliveryClass.SNAPSHOT,
        retentionFloor: { mode: StreamRetentionMode.CURRENT_SNAPSHOT }, maxQueueEvents: 1, maxQueueBytes: 1_048_576n,
      })], limits: {
        max_attention_agents: 64n, max_attention_agent_activities: 64n, max_attention_humans: 64n,
        max_attention_threads: 64n, max_attention_read_cursors: 64n, max_attention_recent_results: 64n,
        ...(options.observationReader === undefined ? {} : { max_attention_observed_sessions: 64n }),
      } }),
      create(CapabilitySchema, { name: "core.health", version: 1 }),
      ...(harnessService === undefined ? [] : [
        create(CapabilitySchema, { name: "profile.harness", version: 1 }),
        create(CapabilitySchema, { name: "profile.harness.permissions", version: 1,
          limits: { max_grant_page_size: BigInt(repository.maxGrantPageSize()) } }),
      ]),
    ],
    limits: create(LimitsSchema, { maxFrameBytes: NATIVE_CONVERSATION_MAX_FRAME_BYTES, pingInterval: { seconds: 30n }, handshakeDeadline: { seconds: 10n }, maxInflightRequests: 16, maxSubscriptions: 16 }),
    authSigningAlgorithms: [SigningAlgorithm.ED25519, SigningAlgorithm.P256_SHA256],
  });
  return {
    routerConfiguration: {
      serverHello: options.security.serverHello(template), repository, trustStore: options.security, authorization,
      challenge: () => randomBytes(32), cursorKey: randomBytes(32), uid: (prefix) => uidAllocator.mint(prefix), clock: now,
      ...(options.observationReader === undefined ? {} : { observationReader: options.observationReader }),
      ...(harnessService === undefined ? {} : { harnessService }),
      admitDispatchModel: (modelRef, targets, reasoningEffortRef) => {
        const agentUid = targets[0]?.agentUid;
        if (agentUid === undefined || targets.some(target => target.agentUid !== agentUid)) return false;
        const harnessRef = agentUid === options.hostedCodex?.identity.agentUid ? "openai.codex-app-server"
          : agentUid === options.hostedClaudeCode?.identity.agentUid ? "anthropic.claude-code" : undefined;
        if (harnessRef === undefined || harnessService?.supportsModel?.(harnessRef, modelRef) !== true) return false;
        if (reasoningEffortRef === undefined) return true;
        try {
          const listed = harnessService.listHarnesses(
            create(ListHarnessesRequestSchema, { limit: 0xffffffff }),
            {
              principalUid: options.identity.localOwnerPrincipal.principalUid,
              sessionUid: options.identity.hostUid,
            },
          );
          const model = listed.harnesses
            .find(harness => harness.harnessRef === harnessRef)
            ?.models.find(candidate => candidate.modelRef === modelRef);
          return model?.reasoningEffortRefs.includes(reasoningEffortRef) === true;
        } catch {
          return false;
        }
      },
      healthProvider: createNativeIntelligenceHealthProvider({
        ...(options.pairingHealth ? { pairingHealth: options.pairingHealth } : {}), hostedCodex: options.hostedCodex,
        codexReadiness, hostedClaudeCode: options.hostedClaudeCode,
        claudeCodeReadiness: () => nativeClaudeCodeExecutionReady(options.hostedClaudeCode) === true ? HostedProviderReadiness.READY
          : options.hostedClaudeCode?.executionReady === undefined ? HostedProviderReadiness.UNKNOWN : HostedProviderReadiness.UNAVAILABLE,
        ...(options.hostedIntelligence === undefined ? {} : { hostedIntelligence: options.hostedIntelligence }),
        ...(options.intelligenceBridge === undefined ? {} : { intelligenceBridge: options.intelligenceBridge }),
      }),
    },
    frameUid: () => uidAllocator.mint("frm"), port: 0,
  };
}
