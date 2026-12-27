import { spacesV1ServiceDescriptors } from "../../sdk/ts/src/index.ts";

export type HostMethodCapabilityDisposition =
  | readonly ["capability", name: string, version: number]
  | readonly ["control"]
  | readonly ["private"]
  | readonly ["unavailable"]
  | readonly ["deny"];

/** Exhaustive, reviewed admission policy for the complete generated Host method surface. */
export const HOST_METHOD_CAPABILITY_POLICY = {
  "spaces.v1.AgentExecutionService.ListAgentSessions": ["unavailable"],
  "spaces.v1.AgentExecutionService.GetAgentSession": ["unavailable"],
  "spaces.v1.AgentExecutionService.InterruptAgentSession": ["unavailable"],
  "spaces.v1.AgentExecutionService.ForkAgentSession": ["unavailable"],
  "spaces.v1.ArtifactService.CreateArtifact": ["capability", "core.artifacts", 1],
  "spaces.v1.ArtifactService.GetArtifact": ["capability", "core.artifacts", 1],
  "spaces.v1.ArtifactService.ListArtifacts": ["capability", "core.artifacts", 1],
  "spaces.v1.ArtifactService.ArchiveArtifact": ["capability", "core.artifacts", 1],
  "spaces.v1.ArtifactService.BeginArtifactUpload": ["capability", "core.artifacts", 1],
  "spaces.v1.ArtifactService.BeginArtifactDownload": ["capability", "core.artifacts", 1],
  "spaces.v1.ArtifactService.GetStoreStatus": ["capability", "core.artifacts", 1],
  "spaces.v1.AskService.RaiseAsk": ["capability", "core.asks", 1],
  "spaces.v1.AskService.AnswerAsk": ["capability", "core.asks", 1],
  "spaces.v1.AskService.CancelAsk": ["capability", "core.asks", 1],
  "spaces.v1.AskService.GetAsk": ["capability", "core.asks", 1],
  "spaces.v1.AskService.ListAsks": ["capability", "core.asks", 1],
  "spaces.v1.AttentionService.ReportPresence": ["capability", "core.attention", 1],
  "spaces.v1.AutonomyService.GetAutonomySession": ["capability", "core.grants", 1],
  "spaces.v1.AutonomyService.ListAutonomySessions": ["capability", "core.grants", 1],
  "spaces.v1.AutonomyService.RevokeAutonomySession": ["capability", "core.grants", 1],
  "spaces.v1.BudgetService.GetBudget": ["capability", "core.budgets", 1],
  "spaces.v1.BudgetService.ListBudgets": ["capability", "core.budgets", 1],
  "spaces.v1.BudgetService.CreateBudget": ["capability", "core.budgets", 1],
  "spaces.v1.BudgetService.UpdateBudget": ["capability", "core.budgets", 1],
  "spaces.v1.BudgetService.ArchiveBudget": ["capability", "core.budgets", 1],
  "spaces.v1.BudgetService.PreflightBudget": ["capability", "core.budgets", 1],
  "spaces.v1.BundleService.ExportSpace": ["capability", "core.bundles", 1],
  "spaces.v1.BundleService.ImportSpace": ["capability", "core.bundles", 1],
  "spaces.v1.ConversationService.OpenConversationSnapshot": ["capability", "core.conversation", 1],
  "spaces.v1.ConversationService.CreateThread": ["capability", "core.conversation", 1],
  "spaces.v1.ConversationService.GetThread": ["capability", "core.conversation", 1],
  "spaces.v1.ConversationService.ListThreads": ["capability", "core.conversation", 1],
  "spaces.v1.ConversationService.UpdateThread": ["capability", "core.conversation", 1],
  "spaces.v1.ConversationService.CreateDispatch": ["capability", "core.conversation", 1],
  "spaces.v1.ConversationService.RegenerateTurn": ["capability", "core.conversation", 1],
  "spaces.v1.ConversationService.CancelTurn": ["capability", "core.conversation", 1],
  "spaces.v1.ConversationService.CancelDispatch": ["capability", "core.conversation", 1],
  "spaces.v1.ConversationService.GetTurn": ["capability", "core.conversation", 1],
  "spaces.v1.ConversationService.GetDispatch": ["capability", "core.conversation", 1],
  "spaces.v1.ConversationService.ListTurns": ["capability", "core.conversation", 1],
  "spaces.v1.ConversationService.ListDispatches": ["capability", "core.conversation", 1],
  "spaces.v1.ConversationService.SetAnnotation": ["capability", "core.conversation", 1],
  "spaces.v1.ConversationService.ListAnnotations": ["capability", "core.conversation", 1],
  "spaces.v1.ConversationService.SetReadCursor": ["capability", "core.conversation", 1],
  "spaces.v1.ConversationService.ListReadCursors": ["capability", "core.conversation", 1],
  "spaces.v1.GrantService.ListGrants": ["capability", "core.grants", 1],
  "spaces.v1.GrantService.GetGrant": ["capability", "core.grants", 1],
  "spaces.v1.GrantService.CreateGrant": ["capability", "core.grants", 1],
  "spaces.v1.GrantService.RevokeGrant": ["capability", "core.grants", 1],
  "spaces.v1.GrantService.EvaluateGrant": ["capability", "core.grants", 1],
  "spaces.v1.GrantService.GetSecurityProfile": ["capability", "core.grants", 1],
  "spaces.v1.GrantService.ListGrantAudit": ["capability", "core.grants", 1],
  "spaces.v1.HarnessService.ListHarnesses": ["capability", "profile.harness", 1],
  "spaces.v1.HarnessPermissionService.ListExecutionGrants": ["capability", "profile.harness.permissions", 1],
  "spaces.v1.HarnessPermissionService.GetExecutionGrant": ["capability", "profile.harness.permissions", 1],
  "spaces.v1.HarnessPermissionService.CreateExecutionGrant": ["capability", "profile.harness.permissions", 1],
  "spaces.v1.HarnessPermissionService.RevokeExecutionGrant": ["capability", "profile.harness.permissions", 1],
  "spaces.v1.HarnessService.ProbeHarness": ["capability", "profile.harness", 1],
  "spaces.v1.HarnessService.BeginHarnessAuthentication": ["capability", "profile.harness", 1],
  "spaces.v1.HarnessService.CancelHarnessAuthentication": ["capability", "profile.harness", 1],
  "spaces.v1.HarnessService.SetHarnessAccountSource": ["capability", "profile.harness", 1],
  "spaces.v1.HealthService.GetHealth": ["capability", "core.health", 1],
  "spaces.v1.MemoryService.WriteMemoryEntry": ["capability", "core.memory", 1],
  "spaces.v1.MemoryService.GetMemoryEntry": ["capability", "core.memory", 1],
  "spaces.v1.MemoryService.QueryMemory": ["capability", "core.memory", 1],
  "spaces.v1.MemoryService.ArchiveMemoryEntry": ["capability", "core.memory", 1],
  "spaces.v1.PairingClaimService.SubmitPairingClaim": ["deny"],
  "spaces.v1.PairingClaimService.FinalizePairing": ["deny"],
  "spaces.v1.PairingService.BeginPairing": ["unavailable"],
  "spaces.v1.PairingService.GetPairing": ["unavailable"],
  "spaces.v1.PairingService.ApprovePairing": ["unavailable"],
  "spaces.v1.PairingService.RejectPairing": ["unavailable"],
  "spaces.v1.PairingService.ListClients": ["unavailable"],
  "spaces.v1.PairingService.RevokeClient": ["unavailable"],
  "spaces.v1.PairingService.RotateClientKey": ["unavailable"],
  "spaces.v1.PairingService.RegisterPushHandle": ["unavailable"],
  "spaces.v1.PairingService.RegisterWatch": ["unavailable"],
  "spaces.v1.PairingService.RelayWatch": ["unavailable"],
  "spaces.v1.PrincipalService.ListPrincipals": ["capability", "core.grants", 1],
  "spaces.v1.PrincipalService.GetPrincipal": ["capability", "core.grants", 1],
  "spaces.v1.PrincipalService.AddPrincipalKey": ["capability", "core.grants", 1],
  "spaces.v1.PrincipalService.RemovePrincipalKey": ["capability", "core.grants", 1],
  "spaces.v1.PrincipalService.DisablePrincipal": ["capability", "core.grants", 1],
  "spaces.v1.ProviderTurnCleanupService.RecordAgentTurnProviderTerminal": ["private"],
  "spaces.v1.ProviderTurnCleanupService.RecordAgentTurnProviderUsage": ["private"],
  "spaces.v1.SpaceService.CreateSpace": ["capability", "core.conversation", 1],
  "spaces.v1.SpaceService.GetSpace": ["capability", "core.conversation", 1],
  "spaces.v1.SpaceService.ListSpaces": ["capability", "core.conversation", 1],
  "spaces.v1.SpaceService.UpdateSpace": ["capability", "core.conversation", 1],
  "spaces.v1.SpaceService.DeleteSpace": ["capability", "core.conversation", 1],
  "spaces.v1.SpaceService.ListParticipants": ["capability", "core.conversation", 1],
  "spaces.v1.StreamControlService.Subscribe": ["control"],
  "spaces.v1.StreamControlService.Unsubscribe": ["control"],
  "spaces.v1.TransferService.GetTransfer": ["capability", "core.transfer", 1],
  "spaces.v1.TransferService.SendChunk": ["capability", "core.transfer", 1],
  "spaces.v1.TransferService.CommitTransfer": ["capability", "core.transfer", 1],
  "spaces.v1.TransferService.AbortTransfer": ["capability", "core.transfer", 1],
  "spaces.v1.UsageService.GetUsageAttribution": ["capability", "profile.usage", 1],
  "spaces.v1.UsageService.ListUsageAttributions": ["capability", "profile.usage", 1],
  "spaces.v1.UsageService.GetUsageTotals": ["capability", "profile.usage", 1],
  "spaces.v1.UsageService.ReportUsage": ["private"],
  "spaces.v1.VoiceService.BeginPtt": ["capability", "profile.voice", 1],
  "spaces.v1.VoiceService.CommitPtt": ["capability", "profile.voice", 1],
  "spaces.v1.VoiceService.CancelPtt": ["capability", "profile.voice", 1],
  "spaces.v1.VoiceService.GetVoiceCall": ["capability", "profile.voice", 1],
  "spaces.v1.VoiceService.ListVoiceCalls": ["unavailable"],
  "spaces.v1.VoiceService.BeginVoiceMemoSave": ["unavailable"],
  "spaces.v1.VoiceService.PlanSpeech": ["unavailable"],
  "spaces.v1.VoiceService.InterruptSpeech": ["unavailable"],
  "spaces.v1.VoiceService.CreateVoiceHandoff": ["unavailable"],
  "spaces.v1.VoiceService.AcceptVoiceHandoff": ["unavailable"],
  "spaces.v1.WorkService.CreateWorkItem": ["capability", "profile.work", 1],
  "spaces.v1.WorkService.GetWorkItem": ["capability", "profile.work", 1],
  "spaces.v1.WorkService.ListWorkItems": ["capability", "profile.work", 1],
  "spaces.v1.WorkService.UpdateWorkItem": ["capability", "profile.work", 1],
  "spaces.v1.WorkService.StartWorkItem": ["capability", "profile.work", 1],
  "spaces.v1.WorkService.PauseWorkItem": ["capability", "profile.work", 1],
  "spaces.v1.WorkService.ResumeWorkItem": ["capability", "profile.work", 1],
  "spaces.v1.WorkService.CancelWorkItem": ["capability", "profile.work", 1],
  "spaces.v1.WorkService.GetWorkAttempt": ["capability", "profile.work", 1],
  "spaces.v1.WorkService.ListWorkAttempts": ["capability", "profile.work", 1],
  "spaces.v1.WorkService.CreateBridge": ["capability", "profile.bridges", 1],
  "spaces.v1.WorkService.GetBridge": ["capability", "profile.bridges", 1],
  "spaces.v1.WorkService.ListBridges": ["capability", "profile.bridges", 1],
  "spaces.v1.WorkService.UpdateBridge": ["capability", "profile.bridges", 1],
  "spaces.v1.WorkService.PauseBridge": ["capability", "profile.bridges", 1],
  "spaces.v1.WorkService.ResumeBridge": ["capability", "profile.bridges", 1],
  "spaces.v1.WorkService.DeleteBridge": ["capability", "profile.bridges", 1],
  "spaces.v1.WorkService.ListWorkSnapshot": ["capability", "profile.work", 1],
  "spaces.v1.WorkService.ReportWorkEffectResult": ["private"],
  "spaces.v1.WorkService.ReportBridgeDeliveryResult": ["private"],
  "spaces.v1.WorkerLeaseService.ConsumeExecutionLease": ["private"],
  "spaces.v1.WorkerLeaseService.BindAgentSessionProvider": ["private"],
  "spaces.v1.WorkerLeaseService.BindAgentTurnProvider": ["private"],
  "spaces.v1.WorkerLeaseService.ReportAgentTurnProgress": ["private"],
  "spaces.v1.WorkerLeaseService.RequestAgentTurnAsk": ["private"],
  "spaces.v1.WorkerLeaseService.AcknowledgeAgentTurnAskResolution": ["private"],
  "spaces.v1.WorkerLeaseService.CompleteExecutionLease": ["private"],
  "spaces.v1.WorkerLeaseService.RevokeExecutionLease": ["private"],
  "spaces.v1.WorkerLeaseService.AcknowledgeExecutionLeaseInterruption": ["private"],
} as const satisfies Readonly<Record<string, HostMethodCapabilityDisposition>>;

export function assertHostMethodCapabilityPolicy(
  policy: Readonly<Record<string, HostMethodCapabilityDisposition>>,
  generatedMethods: readonly string[],
): void {
  const generated = new Set(generatedMethods);
  for (const method of generated) {
    if (policy[method] === undefined) {
      throw new Error(`Host method capability policy missing generated method: ${method}`);
    }
  }
  for (const method of Object.keys(policy)) {
    if (!generated.has(method)) {
      throw new Error(`Host method capability policy contains unknown method: ${method}`);
    }
    const required = HOST_METHOD_CAPABILITY_POLICY[
      method as keyof typeof HOST_METHOD_CAPABILITY_POLICY
    ];
    if (
      required?.[0] === "capability" && required[1].startsWith("core.") &&
      JSON.stringify(policy[method]) !== JSON.stringify(required)
    ) {
      throw new Error(`Host method mandatory capability changed: ${method}`);
    }
  }
}

export function dispositionForHostMethod(
  method: string,
): HostMethodCapabilityDisposition {
  return HOST_METHOD_CAPABILITY_POLICY[
    method as keyof typeof HOST_METHOD_CAPABILITY_POLICY
  ] ?? ["deny"];
}

const generatedHostMethods = spacesV1ServiceDescriptors.flatMap((service) =>
  service.methods.map((method) => `${service.typeName}.${method.name}`)
);
assertHostMethodCapabilityPolicy(HOST_METHOD_CAPABILITY_POLICY, generatedHostMethods);
