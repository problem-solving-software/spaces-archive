import { describe, expect, test } from "bun:test";

import {
  AcceptVoiceHandoffResponseSchema,
  AcknowledgeAgentTurnAskResolutionRequestSchema,
  AcknowledgeExecutionLeaseInterruptionResponseSchema,
  AgentTurnAskIntentSchema,
  AnswerAskRequestSchema,
  AskAnswerSchema,
  AskSchema,
  AutonomyApprovalVariantSchema,
  AutonomyEnvelopeSchema,
  AutonomySessionSchema,
  BeginVoiceMemoSaveResponseSchema,
  CommitPttResponseSchema,
  ConsumeExecutionLeaseResponseSchema,
  DispatchAggregateUsageCapExceededSchema,
  ExecutionAuthoritySchema,
  HarnessDescriptorSchema,
  InvalidCursorSchema,
  RaiseAskRequestSchema,
  RegisterWatchRequestSchema,
  ReportUsageResponseSchema,
  PreparedAgentTurnAskResolutionSchema,
  RequestAgentTurnAskRequestSchema,
  RotateClientKeyRequestSchema,
  VoiceFailureReason,
  VoiceFailureSchema,
  WorkerLeaseExchangeRequestSchema,
  WorkerLeaseExchangeResponseSchema,
  WorkEffectInvocationSchema,
  spacesV1FileDescriptorRegistry,
  spacesV1FileDescriptors,
  spacesV1ServiceDescriptorRegistry,
} from "../src/index.ts";

const expectedFiles = [
      "spaces/v1/ask_service",
      "spaces/v1/attention_service",
      "spaces/v1/attention_types",
      "spaces/v1/autonomy_service",
      "spaces/v1/conversation_service",
      "spaces/v1/conversation_types",
      "spaces/v1/error",
      "spaces/v1/event_envelope",
      "spaces/v1/execution_types",
      "spaces/v1/frame",
      "spaces/v1/grant_service",
      "spaces/v1/harness_permission_service",
      "spaces/v1/harness_service",
      "spaces/v1/health_service",
      "spaces/v1/identity",
      "spaces/v1/pairing_service",
      "spaces/v1/pairing_types",
      "spaces/v1/principal_service",
      "spaces/v1/resources",
      "spaces/v1/session",
      "spaces/v1/storage_service",
      "spaces/v1/storage_types",
      "spaces/v1/stream_control",
      "spaces/v1/stream_metadata",
      "spaces/v1/usage_service",
      "spaces/v1/usage_types",
      "spaces/v1/voice_service",
      "spaces/v1/voice_types",
      "spaces/v1/work_service",
      "spaces/v1/work_types",
      "spaces/v1/worker_lease_service"
    ];

const expectedServices = new Map<string, string[]>([
    ["spaces.v1.AgentExecutionService", ["ListAgentSessions","GetAgentSession","InterruptAgentSession","ForkAgentSession"]],
    ["spaces.v1.ArtifactService", ["CreateArtifact","GetArtifact","ListArtifacts","ArchiveArtifact","BeginArtifactUpload","BeginArtifactDownload","GetStoreStatus"]],
    ["spaces.v1.AskService", ["RaiseAsk","AnswerAsk","CancelAsk","GetAsk","ListAsks"]],
    ["spaces.v1.AttentionService", ["ReportPresence"]],
    ["spaces.v1.AutonomyService", ["GetAutonomySession","ListAutonomySessions","RevokeAutonomySession"]],
    ["spaces.v1.BudgetService", ["GetBudget","ListBudgets","CreateBudget","UpdateBudget","ArchiveBudget","PreflightBudget"]],
    ["spaces.v1.BundleService", ["ExportSpace","ImportSpace"]],
    ["spaces.v1.ConversationService", ["OpenConversationSnapshot","CreateThread","GetThread","ListThreads","UpdateThread","CreateDispatch","RegenerateTurn","CancelTurn","CancelDispatch","GetTurn","GetDispatch","ListTurns","ListDispatches","SetAnnotation","ListAnnotations","SetReadCursor","ListReadCursors"]],
    ["spaces.v1.GrantService", ["ListGrants","GetGrant","CreateGrant","RevokeGrant","EvaluateGrant","GetSecurityProfile","ListGrantAudit"]],
    ["spaces.v1.HarnessPermissionService", ["ListExecutionGrants","GetExecutionGrant","CreateExecutionGrant","RevokeExecutionGrant"]],
    ["spaces.v1.HarnessService", ["ListHarnesses","ProbeHarness","BeginHarnessAuthentication","CancelHarnessAuthentication",
      "SetHarnessAccountSource"]],
    ["spaces.v1.HealthService", ["GetHealth"]],
    ["spaces.v1.MemoryService", ["WriteMemoryEntry","GetMemoryEntry","QueryMemory","ArchiveMemoryEntry"]],
    ["spaces.v1.PairingClaimService", ["SubmitPairingClaim","FinalizePairing"]],
    ["spaces.v1.PairingService", ["BeginPairing","GetPairing","ApprovePairing","RejectPairing","ListClients","RevokeClient","RotateClientKey","RegisterPushHandle","RegisterWatch","RelayWatch"]],
    ["spaces.v1.PrincipalService", ["ListPrincipals","GetPrincipal","AddPrincipalKey","RemovePrincipalKey","DisablePrincipal"]],
    ["spaces.v1.ProviderTurnCleanupService", ["RecordAgentTurnProviderTerminal","RecordAgentTurnProviderUsage"]],
    ["spaces.v1.SpaceService", ["CreateSpace","GetSpace","ListSpaces","UpdateSpace","DeleteSpace","ListParticipants"]],
    ["spaces.v1.StreamControlService", ["Subscribe","Unsubscribe"]],
    ["spaces.v1.TransferService", ["GetTransfer","SendChunk","CommitTransfer","AbortTransfer"]],
    ["spaces.v1.UsageService", ["GetUsageAttribution","ListUsageAttributions","GetUsageTotals","ReportUsage"]],
    ["spaces.v1.VoiceService", ["BeginPtt","CommitPtt","CancelPtt","GetVoiceCall","ListVoiceCalls","BeginVoiceMemoSave","PlanSpeech","InterruptSpeech","CreateVoiceHandoff","AcceptVoiceHandoff"]],
    ["spaces.v1.WorkService", ["CreateWorkItem","GetWorkItem","ListWorkItems","UpdateWorkItem","StartWorkItem","PauseWorkItem","ResumeWorkItem","CancelWorkItem","GetWorkAttempt","ListWorkAttempts","CreateBridge","GetBridge","ListBridges","UpdateBridge","PauseBridge","ResumeBridge","DeleteBridge","ListWorkSnapshot","ReportWorkEffectResult","ReportBridgeDeliveryResult"]],
    ["spaces.v1.WorkerLeaseService", ["ConsumeExecutionLease","BindAgentSessionProvider","BindAgentTurnProvider","ReportAgentTurnProgress","RequestAgentTurnAsk","AcknowledgeAgentTurnAskResolution","CompleteExecutionLease","RevokeExecutionLease","AcknowledgeExecutionLeaseInterruption"]],
]);

describe("integrated spaces.v1 descriptor registry", () => {
  test("pins the spec 12 VoiceFailure detail identity and numbering", () => {
    expect(VoiceFailureSchema.typeName).toBe("spaces.v1.VoiceFailure");
    expect(VoiceFailureSchema.fields.map((field) => [field.number, field.name])).toEqual([
      [1, "reason"],
    ]);
    expect([
      VoiceFailureReason.UNSPECIFIED,
      VoiceFailureReason.PERMISSION_REQUIRED,
      VoiceFailureReason.CAPTURE_LIMIT_EXCEEDED,
      VoiceFailureReason.AUDIO_ROUTE_UNAVAILABLE,
      VoiceFailureReason.TRANSCRIPTION_FAILED,
      VoiceFailureReason.EMPTY_TRANSCRIPT,
      VoiceFailureReason.ROUTE_CONFIRMATION_REQUIRED,
      VoiceFailureReason.ROUTE_ANCHOR_REQUIRED,
      VoiceFailureReason.ROUTE_INVALID,
      VoiceFailureReason.CALL_ALREADY_COMMITTED,
      VoiceFailureReason.RAW_AUDIO_EXPIRED,
      VoiceFailureReason.HANDOFF_INVALID,
      VoiceFailureReason.PLAYBACK_INTERRUPTED,
    ]).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  test("registers every generated file exactly once", () => {
    expect(spacesV1FileDescriptors.map((descriptor) => descriptor.name)).toEqual(
      expectedFiles,
    );
    expect([...spacesV1FileDescriptorRegistry.keys()]).toEqual(expectedFiles);
    expect(spacesV1FileDescriptorRegistry.size).toBe(expectedFiles.length);
  });

  test("registers every generated service and exact method set", () => {
    expect([...spacesV1ServiceDescriptorRegistry.keys()]).toEqual([
      ...expectedServices.keys(),
    ]);
    for (const [serviceName, methodNames] of expectedServices) {
      expect(
        spacesV1ServiceDescriptorRegistry
          .get(serviceName)
          ?.methods.map((method) => method.name),
      ).toEqual(methodNames);
    }
  });

  test("pins the privacy-shaped harness effective expiry at field 10", () => {
    const expiry = HarnessDescriptorSchema.fields.find(
      (candidate) => candidate.number === 10,
    );
    expect(expiry?.name).toBe("effective_expires_at");
    expect(expiry?.fieldKind).toBe("message");
  });

  test("mounts every reviewed cross-spec seam at its exact wire field", () => {
    expect(InvalidCursorSchema.typeName).toBe("spaces.v1.InvalidCursor");
    expect(InvalidCursorSchema.fields).toHaveLength(0);
    const seams = [
      [ExecutionAuthoritySchema, 1, "capability_allowances", "spaces.v1.CapabilityAllowance"],
      [AutonomyEnvelopeSchema, 6, "execution_profile", undefined],
      [AutonomySessionSchema, 22, "approved_budget_binding", "spaces.v1.ApprovedBudgetBinding"],
      [AutonomyApprovalVariantSchema, 6, "approved_budget_binding", "spaces.v1.ApprovedBudgetBinding"],
      [AskSchema, 20, "approval", "spaces.v1.ApprovalDetail"],
      [AskSchema, 21, "budget", "spaces.v1.BudgetDetail"],
      [RaiseAskRequestSchema, 20, "approval", "spaces.v1.ApprovalDetail"],
      [RaiseAskRequestSchema, 21, "budget", "spaces.v1.BudgetDetail"],
      [AnswerAskRequestSchema, 10, "grant", "spaces.v1.GrantAnswerDetail"],
      [AnswerAskRequestSchema, 11, "autonomy", "spaces.v1.AutonomyAnswerDetail"],
      [AskAnswerSchema, 10, "autonomy", "spaces.v1.AutonomyResolutionDetail"],
      [AskAnswerSchema, 11, "budget", "spaces.v1.BudgetResolutionDetail"],
      [RotateClientKeyRequestSchema, 4, "remote_user_presence", "spaces.v1.UserPresenceAssertion"],
      [RegisterWatchRequestSchema, 6, "user_presence", "spaces.v1.UserPresenceAssertion"],
      [CommitPttResponseSchema, 2, "routing_ask", "spaces.v1.Ask"],
      [BeginVoiceMemoSaveResponseSchema, 2, "transfer", "spaces.v1.Transfer"],
      [AcceptVoiceHandoffResponseSchema, 3, "pending_ask", "spaces.v1.Ask"],
      [ConsumeExecutionLeaseResponseSchema, 7, "acknowledged_turn", "spaces.v1.Turn"],
      [ConsumeExecutionLeaseResponseSchema, 9, "work_effect_invocation", "spaces.v1.WorkEffectInvocation"],
      [WorkEffectInvocationSchema, 3, "verification_command_index", undefined],
      [WorkerLeaseExchangeRequestSchema, 7, "report_usage", "spaces.v1.ReportUsageRequest"],
      [WorkerLeaseExchangeRequestSchema, 8, "report_work_effect_result", "spaces.v1.ReportWorkEffectResultRequest"],
      [WorkerLeaseExchangeRequestSchema, 9, "request_ask", "spaces.v1.RequestAgentTurnAskRequest"],
      [WorkerLeaseExchangeRequestSchema, 10, "acknowledge_ask_resolution", "spaces.v1.AcknowledgeAgentTurnAskResolutionRequest"],
      [WorkerLeaseExchangeResponseSchema, 7, "report_usage", "spaces.v1.ReportUsageResponse"],
      [WorkerLeaseExchangeResponseSchema, 8, "report_work_effect_result", "spaces.v1.ReportWorkEffectResultResponse"],
      [WorkerLeaseExchangeResponseSchema, 9, "request_ask", "spaces.v1.RequestAgentTurnAskResponse"],
      [WorkerLeaseExchangeResponseSchema, 10, "acknowledge_ask_resolution", "spaces.v1.AcknowledgeAgentTurnAskResolutionResponse"],
      [AgentTurnAskIntentSchema, 9, "extension", "spaces.v1.ExtensionDetail"],
      [RequestAgentTurnAskRequestSchema, 2, "acknowledged_progress_seq", undefined],
      [PreparedAgentTurnAskResolutionSchema, 7, "runtime_binding_sha256", undefined],
      [PreparedAgentTurnAskResolutionSchema, 8, "delivery_sha256", undefined],
      [AcknowledgeAgentTurnAskResolutionRequestSchema, 3, "delivery_sha256", undefined],
      [AcknowledgeExecutionLeaseInterruptionResponseSchema, 6, "work_attempt", "spaces.v1.WorkAttempt"],
      [ReportUsageResponseSchema, 4, "dispatch_aggregate_usage_cap_exceeded", "spaces.v1.DispatchAggregateUsageCapExceeded"],
      [DispatchAggregateUsageCapExceededSchema, 3, "violations", "spaces.v1.DispatchAggregateUsageCapViolation"],
    ] as const;

    for (const [schema, number, name, messageType] of seams) {
      const field = schema.fields.find((candidate) => candidate.number === number);
      expect(field?.name).toBe(name);
      expect(field?.message?.typeName).toBe(messageType);
    }
  });
});
