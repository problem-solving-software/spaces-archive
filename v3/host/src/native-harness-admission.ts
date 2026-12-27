import { HOSTED_CODEX_HARNESS_REF } from "./hosted-codex-execution-policy.ts";
import { HOSTED_CLAUDE_CODE_HARNESS_REF } from "./hosted-claude-code-execution-policy.ts";
import { createHostedCodexExecutionPolicy } from "./hosted-codex-execution-policy.ts";
import { createHostedClaudeCodeExecutionPolicy } from "./hosted-claude-code-execution-policy.ts";
import type { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import type { DurableUidAllocator } from "./durable-uid-allocator.ts";
import type { NativeHostedCodexActivation } from "./native-hosted-codex-activation.ts";
import type { HostedAgentIdentity } from "./durable-host-security-types.ts";
import type { NativeConversationDispatchOptions } from "./native-conversation-runtime.ts";
import type { HostedAgentDispatchWork, PreparedHostedAgentExecution } from "./hosted-agent-dispatch-service.ts";
import { ParticipantKind } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type { NativeClaudeCodeAccountConfiguration } from "./native-claude-code-account-composition.ts";

type PreparationWork = Parameters<NonNullable<NativeConversationDispatchOptions["prepareExecution"]>>[0];
type Preparation = (work: PreparationWork) => PreparedHostedAgentExecution | undefined;

/** Native binding; execution readiness must be supplied by its volatile account/activation owner. */
export interface NativeHostedClaudeCodeConfiguration {
  readonly identity: HostedAgentIdentity;
  readonly workspacePath?: string;
  readonly modelRef?: string;
  readonly installedClaudeCodeSeal?: Uint8Array;
  readonly executionReady?: () => boolean;
  readonly account?: NativeClaudeCodeAccountConfiguration;
}

export function nativeClaudeCodeExecutionReady(
  configuration: NativeHostedClaudeCodeConfiguration | undefined,
): boolean | undefined {
  if (configuration?.executionReady === undefined) return undefined;
  return configuration.workspacePath !== undefined && configuration.modelRef !== undefined
    && configuration.executionReady();
}

export const NATIVE_HOSTED_HARNESS_REFS = [HOSTED_CODEX_HARNESS_REF, HOSTED_CLAUDE_CODE_HARNESS_REF] as const;

export function createNativeHarnessPreparation(input: {
  readonly repository: DurableSpaceLedgerRepository;
  readonly uidAllocator: DurableUidAllocator;
  readonly now: () => Date;
  readonly codex?: { readonly identity: HostedAgentIdentity; readonly activation?: NativeHostedCodexActivation; readonly workspacePath?: string };
  readonly claudeCode?: { readonly identity: HostedAgentIdentity; readonly workspacePath?: string; readonly modelRef?: string };
  readonly codexReady: () => boolean;
  /** Claude account truth and activation are an independent gate. */
  readonly claudeCodeReady?: () => boolean;
}) {
  const prepareCodex = input.codex?.activation === undefined ? undefined : createHostedCodexExecutionPolicy({
    repository: input.repository, agentUid: input.codex.activation.agentUid, modelRef: input.codex.activation.modelRef,
    executablePreflight: input.codex.activation.executablePreflight, workspacePath: input.codex.workspacePath!,
    allocateUid: () => input.uidAllocator.mint("ags"), now: input.now,
  });
  const prepareClaude = input.claudeCode?.workspacePath === undefined || input.claudeCode.modelRef === undefined
    ? undefined
    : createHostedClaudeCodeExecutionPolicy({
      repository: input.repository, agentUid: input.claudeCode.identity.agentUid,
      modelRef: input.claudeCode.modelRef, workspacePath: input.claudeCode.workspacePath,
      allocateUid: () => input.uidAllocator.mint("ags"), now: input.now,
    });
  return createNativeHarnessAdmission({
    codexReady: () => prepareCodex !== undefined && input.codexReady(),
    claudeCodeReady: () => prepareClaude !== undefined && (input.claudeCodeReady?.() ?? false),
    ...(input.codex === undefined ? {} : { codexAgentUid: input.codex.identity.agentUid }),
    ...(input.claudeCode === undefined ? {} : { claudeCodeAgentUid: input.claudeCode.identity.agentUid }),
    resolveTargetAgentUid: (participantUid) => {
      const participant = input.repository.findParticipant(participantUid);
      return participant?.kind === ParticipantKind.HOSTED_AGENT ? participant.agentUid : undefined;
    },
    prepareCodex: prepareCodex as Preparation,
    ...(prepareClaude === undefined ? {} : { prepareClaude }),
  });
}

export function createNativeHarnessAdmission(input: {
  readonly codexReady: () => boolean;
  readonly claudeCodeReady?: () => boolean;
  readonly codexAgentUid?: string;
  readonly claudeCodeAgentUid?: string;
  readonly resolveTargetAgentUid: (participantUid: string) => string | undefined;
  readonly prepareCodex: Preparation;
  readonly prepareClaude?: Preparation;
}) {
  return (work: HostedAgentDispatchWork) => {
    const participantUid = work?.targetTurn?.participantUid;
    if (participantUid === undefined) return undefined;
    const agentUid = input.resolveTargetAgentUid(participantUid);
    const codexOwnsTarget = input.codexAgentUid !== undefined && input.codexAgentUid === agentUid;
    const claudeOwnsTarget = input.claudeCodeAgentUid !== undefined && input.claudeCodeAgentUid === agentUid;
    if (codexOwnsTarget === claudeOwnsTarget) return undefined;
    if (codexOwnsTarget) return input.codexReady() ? input.prepareCodex(work) : undefined;
    return (input.claudeCodeReady?.() ?? false) ? input.prepareClaude?.(work) : undefined;
  };
}
