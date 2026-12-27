import type { DescFile, DescService } from "@bufbuild/protobuf";

import { AskService, file_spaces_v1_ask_service } from "./gen/spaces/v1/ask_service_pb.ts";
import { AttentionService, file_spaces_v1_attention_service } from "./gen/spaces/v1/attention_service_pb.ts";
import { file_spaces_v1_attention_types } from "./gen/spaces/v1/attention_types_pb.ts";

import {
  AutonomyService,
  file_spaces_v1_autonomy_service,
} from "./gen/spaces/v1/autonomy_service_pb.ts";

import {
  ConversationService,
  file_spaces_v1_conversation_service,
} from "./gen/spaces/v1/conversation_service_pb.ts";
import { file_spaces_v1_conversation_types } from "./gen/spaces/v1/conversation_types_pb.ts";
import { file_spaces_v1_error } from "./gen/spaces/v1/error_pb.ts";
import { file_spaces_v1_event_envelope } from "./gen/spaces/v1/event_envelope_pb.ts";
import { file_spaces_v1_execution_types } from "./gen/spaces/v1/execution_types_pb.ts";
import { file_spaces_v1_frame } from "./gen/spaces/v1/frame_pb.ts";
import {
  AgentExecutionService,
  file_spaces_v1_harness_service,
  HarnessService,
} from "./gen/spaces/v1/harness_service_pb.ts";
import {
  file_spaces_v1_grant_service,
  GrantService,
} from "./gen/spaces/v1/grant_service_pb.ts";
import {
  file_spaces_v1_harness_permission_service,
  HarnessPermissionService,
} from "./gen/spaces/v1/harness_permission_service_pb.ts";
import {
  file_spaces_v1_health_service,
  HealthService,
} from "./gen/spaces/v1/health_service_pb.ts";
import { file_spaces_v1_identity } from "./gen/spaces/v1/identity_pb.ts";
import {
  file_spaces_v1_principal_service,
  PrincipalService,
} from "./gen/spaces/v1/principal_service_pb.ts";
import {
  file_spaces_v1_pairing_service,
  PairingClaimService,
  PairingService,
} from "./gen/spaces/v1/pairing_service_pb.ts";
import { file_spaces_v1_pairing_types } from "./gen/spaces/v1/pairing_types_pb.ts";
import {
  file_spaces_v1_resources,
  SpaceService,
} from "./gen/spaces/v1/resources_pb.ts";
import { file_spaces_v1_session } from "./gen/spaces/v1/session_pb.ts";
import {
  file_spaces_v1_stream_control,
  StreamControlService,
} from "./gen/spaces/v1/stream_control_pb.ts";
import { file_spaces_v1_stream_metadata } from "./gen/spaces/v1/stream_metadata_pb.ts";
import {
  file_spaces_v1_worker_lease_service,
  ProviderTurnCleanupService,
  WorkerLeaseService,
} from "./gen/spaces/v1/worker_lease_service_pb.ts";
import {
  file_spaces_v1_work_service,
  WorkService,
} from "./gen/spaces/v1/work_service_pb.ts";
import { file_spaces_v1_work_types } from "./gen/spaces/v1/work_types_pb.ts";
import {
  BudgetService,
  file_spaces_v1_usage_service,
  UsageService,
} from "./gen/spaces/v1/usage_service_pb.ts";
import { file_spaces_v1_usage_types } from "./gen/spaces/v1/usage_types_pb.ts";
import {
  ArtifactService,
  BundleService,
  file_spaces_v1_storage_service,
  MemoryService,
  TransferService,
} from "./gen/spaces/v1/storage_service_pb.ts";
import { file_spaces_v1_storage_types } from "./gen/spaces/v1/storage_types_pb.ts";
import { file_spaces_v1_voice_service, VoiceService } from "./gen/spaces/v1/voice_service_pb.ts";
import { file_spaces_v1_voice_types } from "./gen/spaces/v1/voice_types_pb.ts";

function indexUnique<T>(
  descriptors: readonly T[],
  keyOf: (descriptor: T) => string,
): ReadonlyMap<string, T> {
  const registry = new Map<string, T>();

  for (const descriptor of descriptors) {
    const key = keyOf(descriptor);
    if (registry.has(key)) {
      throw new Error(`duplicate protobuf descriptor: ${key}`);
    }
    registry.set(key, descriptor);
  }

  return registry;
}

export const spacesV1FileDescriptors = [
  file_spaces_v1_ask_service,
  file_spaces_v1_attention_service,
  file_spaces_v1_attention_types,
  file_spaces_v1_autonomy_service,
  file_spaces_v1_conversation_service,
  file_spaces_v1_conversation_types,
  file_spaces_v1_error,
  file_spaces_v1_event_envelope,
  file_spaces_v1_execution_types,
  file_spaces_v1_frame,
  file_spaces_v1_grant_service,
  file_spaces_v1_harness_permission_service,
  file_spaces_v1_harness_service,
  file_spaces_v1_health_service,
  file_spaces_v1_identity,
  file_spaces_v1_pairing_service,
  file_spaces_v1_pairing_types,
  file_spaces_v1_principal_service,
  file_spaces_v1_resources,
  file_spaces_v1_session,
  file_spaces_v1_storage_service,
  file_spaces_v1_storage_types,
  file_spaces_v1_stream_control,
  file_spaces_v1_stream_metadata,
  file_spaces_v1_usage_service,
  file_spaces_v1_usage_types,
  file_spaces_v1_voice_service,
  file_spaces_v1_voice_types,
  file_spaces_v1_work_service,
  file_spaces_v1_work_types,
  file_spaces_v1_worker_lease_service,
] as const satisfies readonly DescFile[];

export const spacesV1FileDescriptorRegistry = indexUnique(
  spacesV1FileDescriptors,
  (descriptor) => descriptor.name,
);

export const spacesV1ServiceDescriptors = [
  AgentExecutionService,
  ArtifactService,
  AskService,
  AttentionService,
  AutonomyService,
  BudgetService,
  BundleService,
  ConversationService,
  GrantService,
  HarnessPermissionService,
  HarnessService,
  HealthService,
  MemoryService,
  PairingClaimService,
  PairingService,
  PrincipalService,
  ProviderTurnCleanupService,
  SpaceService,
  StreamControlService,
  TransferService,
  UsageService,
  VoiceService,
  WorkService,
  WorkerLeaseService,
] as const satisfies readonly DescService[];

export const spacesV1ServiceDescriptorRegistry = indexUnique(
  spacesV1ServiceDescriptors,
  (descriptor) => descriptor.typeName,
);
