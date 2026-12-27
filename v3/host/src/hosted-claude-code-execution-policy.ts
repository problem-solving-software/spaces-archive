import { create } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import {
  AgentProviderSessionPersistence, AgentSessionSchema, AgentSessionState,
  ContextManifestSchema, ExecutionAuthoritySchema, ExecutionNetworkMode,
  ExecutionNetworkPolicySchema, ProcessAuthoritySchema, ResourceAuthoritySchema,
  MaterializedExecutionContextSchema, MaterializedTurnSchema, MaterializedContentPartSchema,
  type ContextManifest, type ExecutionAuthority, type MaterializedExecutionContext,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { ExecutionProfile } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  CLAUDE_CODE_EXECUTABLE_PATH,
  CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
  INSTALLED_CLAUDE_CODE_MAXIMUM_WALL_TIME_MS,
} from "../../shared/ts/installed-claude-code-profile.ts";
import {
  CLAUDE_CODE_EXECUTABLE_DESTINATION_REF,
  CLAUDE_CODE_EXECUTABLE_REF,
  CLAUDE_CODE_ENVIRONMENT_KEY_REFS,
  CLAUDE_CODE_HARNESS_REF,
  claudeCodeArgumentVectorSha256,
  claudeCodeCommand,
} from "../../shared/ts/claude-code-command.ts";
import { ParticipantKind } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { hostedCodexContextManifest, hostedCodexExecutionAuthority } from "./hosted-codex-execution-policy.ts";
import type { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import type { HostedAgentDispatchWork, PreparedHostedAgentExecution } from "./hosted-agent-dispatch-service.ts";

export const HOSTED_CLAUDE_CODE_HARNESS_REF = CLAUDE_CODE_HARNESS_REF;
export const HOSTED_CLAUDE_CODE_PROVIDER_REF = "anthropic";
export const HOSTED_CLAUDE_CODE_ENVIRONMENT_KEY_REFS = CLAUDE_CODE_ENVIRONMENT_KEY_REFS;

const destinationRefs = [CLAUDE_CODE_EXECUTABLE_DESTINATION_REF];
const maximumOutputBytes = 4_096n;
const maximumContextBytes = 4_096n;
const maximumTokenCount = 16_384n;

export function hostedClaudeCodeContextManifest(inputTurnUid: string, workspacePath: string): ContextManifest {
  const base = hostedCodexContextManifest(inputTurnUid, workspacePath);
  const cleared = create(ContextManifestSchema, {
    ...base,
    environmentKeyRefs: [...HOSTED_CLAUDE_CODE_ENVIRONMENT_KEY_REFS],
    networkPolicy: create(ExecutionNetworkPolicySchema, { mode: ExecutionNetworkMode.ALLOW_LIST, destinationRefs }),
    canonicalSha256: new Uint8Array(),
  });
  return create(ContextManifestSchema, {
    ...cleared,
    canonicalSha256: sha256(canonicalProtoBytes(ContextManifestSchema, cleared)),
  });
}

export function hostedClaudeCodeExecutionAuthority(
  workspacePath: string,
  modelRef: string,
  resumeSessionRef?: string,
): ExecutionAuthority {
  const command = claudeCodeCommand({
    executablePath: CLAUDE_CODE_EXECUTABLE_PATH, modelRef, persistent: true,
    resumeSessionRef,
  });
  const base = hostedCodexExecutionAuthority(workspacePath, CLAUDE_CODE_EXECUTABLE_PATH);
  return create(ExecutionAuthoritySchema, {
    ...base,
    networkPolicy: create(ExecutionNetworkPolicySchema, { mode: ExecutionNetworkMode.ALLOW_LIST, destinationRefs }),
    process: create(ProcessAuthoritySchema, {
      executableRefs: [CLAUDE_CODE_EXECUTABLE_REF],
      argumentVectorSha256s: [claudeCodeArgumentVectorSha256(command)],
      environmentKeyRefs: [...HOSTED_CLAUDE_CODE_ENVIRONMENT_KEY_REFS],
      secretHandleRefs: [], maximumChildProcessCount: 1,
    }),
    resources: create(ResourceAuthoritySchema, {
      ...base.resources,
      maximumWallTimeMs: INSTALLED_CLAUDE_CODE_MAXIMUM_WALL_TIME_MS,
      maximumOutputBytes,
      maximumContextBytes,
      maximumTokenCount,
    }),
  });
}

export interface HostedClaudeCodeExecutionPolicyOptions {
  readonly repository: DurableSpaceLedgerRepository;
  readonly agentUid: string;
  readonly modelRef: string;
  readonly workspacePath: string;
  readonly allocateUid: (prefix: "ags") => string;
  readonly now?: () => Date;
}

export function createHostedClaudeCodeExecutionPolicy(options: HostedClaudeCodeExecutionPolicyOptions):
  (work: HostedAgentDispatchWork) => PreparedHostedAgentExecution | undefined {
  if (options.agentUid.length === 0 || options.modelRef.length === 0) {
    throw new TypeError("hosted Claude Code policy requires exact agent and model refs");
  }
  const now = options.now ?? (() => new Date());
  return (work) => {
    const participant = options.repository.findParticipant(work.targetTurn.participantUid);
    if (participant?.kind !== ParticipantKind.HOSTED_AGENT || participant.agentUid !== options.agentUid) return undefined;
    if (work.inputTurn.parts.length !== 1 || work.inputTurn.parts[0]?.part.case !== "text") return undefined;
    const durableSessionUid = options.repository.findAgentTurnExecution?.(work.targetTurn.turnUid)
      ?.currentExecutionLease?.lease.agentSessionUid;
    const modelRef = work.dispatch?.requestedModelRef ?? options.modelRef;
    const durableSession = durableSessionUid === undefined
      ? undefined : options.repository.findAgentSession(durableSessionUid);
    if (durableSession !== undefined && durableSession.modelRef !== modelRef) return undefined;
    const durableProviderSessionRef = durableSession?.providerSessionRef;
    const authority = hostedClaudeCodeExecutionAuthority(
      options.workspacePath, modelRef, durableProviderSessionRef,
    );
    const at = now();
    const timestamp = { seconds: BigInt(Math.floor(at.getTime() / 1_000)) };
    const materializedContext: MaterializedExecutionContext = create(MaterializedExecutionContextSchema, {
      inputTurnUid: work.inputTurn.turnUid,
      turns: [create(MaterializedTurnSchema, {
        turnUid: work.inputTurn.turnUid, participantUid: work.inputTurn.participantUid,
        threadUid: work.inputTurn.threadUid, spaceUid: work.inputTurn.spaceUid,
        contentParts: [create(MaterializedContentPartSchema, { partIndex: 0, part: work.inputTurn.parts[0]! })],
      })],
    });
    return {
      agentSession: create(AgentSessionSchema, {
        agentSessionUid: options.allocateUid("ags"), agentUid: options.agentUid,
        participantUid: work.targetTurn.participantUid, spaceUid: work.targetTurn.spaceUid,
        threadUid: work.targetTurn.threadUid, harnessRef: HOSTED_CLAUDE_CODE_HARNESS_REF,
        providerRef: HOSTED_CLAUDE_CODE_PROVIDER_REF, modelRef,
        state: AgentSessionState.STARTING, providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
        providerStateRef: CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF, createdAt: timestamp, updatedAt: timestamp,
        ...(durableProviderSessionRef === undefined ? {} : { providerSessionRef: durableProviderSessionRef }),
      }),
      materializedContext,
      contextManifest: hostedClaudeCodeContextManifest(work.inputTurn.turnUid, options.workspacePath),
      authority, executionProfile: ExecutionProfile.RESTRICTED, authorizingGrantUids: [],
    };
  };
}

function sha256(bytes: Uint8Array): Uint8Array { return createHash("sha256").update(bytes).digest(); }
