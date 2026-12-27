import { create } from "@bufbuild/protobuf";
import {
  AgentProviderSessionPersistence, AgentSessionSchema, AgentSessionState,
  ContextManifestSchema, ExecutionAuthoritySchema, ExecutionNetworkMode,
  MaterializedContentPartSchema, MaterializedExecutionContextSchema, MaterializedTurnSchema,
  type MaterializedExecutionContext,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { ExecutionProfile, type Turn } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ParticipantKind } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type { HostedAgentDispatchWork, PreparedHostedAgentExecution } from "./hosted-agent-dispatch-service.ts";
import { selectIntelligenceContextWindow } from "./intelligence-context-window.ts";
import { assembleIntelligencePrompt, intelligenceContextDigest, type IntelligencePromptParticipant } from "./intelligence-prompt-assembly.ts";

export const HOSTED_INTELLIGENCE_HARNESS_REF = "apple.foundation-models";
export const HOSTED_INTELLIGENCE_PROVIDER_REF = "apple";
export const HOSTED_INTELLIGENCE_MAXIMUM_CONTEXT_BYTES = 65_536n;
export const HOSTED_INTELLIGENCE_MAXIMUM_OUTPUT_BYTES = 262_144n;
export const HOSTED_INTELLIGENCE_MAXIMUM_WALL_TIME_MS = 120_000n;

export interface HostedIntelligenceExecutionPolicyOptions {
  readonly repository: {
    findParticipant(participantUid: string): { kind: ParticipantKind; agentUid?: string; displayName?: string } | undefined;
    listPriorTurns?: (inputTurn: Turn) => readonly Turn[];
  };
  readonly agentUid: string;
  readonly modelRef: string;
  readonly allocateUid: (prefix: "ags") => string;
  readonly now?: () => Date;
}

export function createHostedIntelligenceExecutionPolicy(
  options: HostedIntelligenceExecutionPolicyOptions,
): (work: HostedAgentDispatchWork) => PreparedHostedAgentExecution | undefined {
  if (!options.agentUid || !options.modelRef) throw new TypeError("Foundation Models policy requires explicit identity");
  const now = options.now ?? (() => new Date());
  return (work) => {
    const participant = options.repository.findParticipant(work.targetTurn.participantUid);
    if (participant?.kind !== ParticipantKind.HOSTED_AGENT || participant.agentUid !== options.agentUid) return undefined;
    let windowTurns = [...selectIntelligenceContextWindow(work.inputTurn, options.repository.listPriorTurns?.(work.inputTurn) ?? [])];
    let prompt = assembleIntelligencePrompt(work.inputTurn, windowTurns, {
      participant: (participantUid): IntelligencePromptParticipant | undefined => {
        const value = options.repository.findParticipant(participantUid);
        return value === undefined ? undefined : { role: value.kind === ParticipantKind.HOSTED_AGENT ? "agent" : "participant", displayName: value.displayName ?? participantUid };
      },
    });
    while (new TextEncoder().encode(prompt).byteLength > Number(HOSTED_INTELLIGENCE_MAXIMUM_CONTEXT_BYTES) && windowTurns.length > 0) {
      windowTurns = windowTurns.slice(1);
      prompt = assembleIntelligencePrompt(work.inputTurn, windowTurns, {
        participant: (participantUid): IntelligencePromptParticipant | undefined => {
          const value = options.repository.findParticipant(participantUid);
          return value === undefined ? undefined : { role: value.kind === ParticipantKind.HOSTED_AGENT ? "agent" : "participant", displayName: value.displayName ?? participantUid };
        },
      });
    }
    if (new TextEncoder().encode(prompt).byteLength > Number(HOSTED_INTELLIGENCE_MAXIMUM_CONTEXT_BYTES)) {
      throw new HostedIntelligenceContextError(Number(HOSTED_INTELLIGENCE_MAXIMUM_CONTEXT_BYTES));
    }
    const materializedContext = materialize(work.inputTurn, windowTurns);
    if (materializedContext === undefined) return undefined;
    const createdAt = createTimestamp(now());
    const manifest = create(ContextManifestSchema, { turnUids: windowTurns.map((turn) => turn.turnUid).concat(work.inputTurn.turnUid), canonicalSha256: new Uint8Array() });
    const authority = create(ExecutionAuthoritySchema, {
      networkPolicy: { mode: ExecutionNetworkMode.NONE },
      resources: { maximumWallTimeMs: HOSTED_INTELLIGENCE_MAXIMUM_WALL_TIME_MS, maximumOutputBytes: HOSTED_INTELLIGENCE_MAXIMUM_OUTPUT_BYTES, maximumContextBytes: HOSTED_INTELLIGENCE_MAXIMUM_CONTEXT_BYTES },
    });
    return {
      agentSession: create(AgentSessionSchema, { agentSessionUid: options.allocateUid("ags"), agentUid: options.agentUid, participantUid: work.targetTurn.participantUid, spaceUid: work.targetTurn.spaceUid, threadUid: work.targetTurn.threadUid, harnessRef: HOSTED_INTELLIGENCE_HARNESS_REF, providerRef: HOSTED_INTELLIGENCE_PROVIDER_REF, modelRef: options.modelRef, state: AgentSessionState.STARTING, providerSessionPersistence: AgentProviderSessionPersistence.EPHEMERAL, createdAt, updatedAt: createdAt }),
      materializedContext,
      contextManifest: create(ContextManifestSchema, { ...manifest, canonicalSha256: intelligenceContextDigest(manifest, prompt) }),
      contextManifestPromptText: prompt,
      authority,
      executionProfile: ExecutionProfile.RESTRICTED,
      authorizingGrantUids: [],
    };
  };
}

export class HostedIntelligenceContextError extends Error {
  readonly code = "INTELLIGENCE_PROMPT_TOO_LARGE";
  constructor(readonly maximumBytes: number) {
    super(`Foundation Models prompt exceeds ${maximumBytes} UTF-8 byte bound`);
    this.name = "HostedIntelligenceContextError";
  }
}

function materialize(inputTurn: Turn, windowTurns: readonly Turn[]): MaterializedExecutionContext | undefined {
  if (inputTurn.parts.length !== 1 || inputTurn.parts[0]?.part.case !== "text") return undefined;
  const turns = windowTurns.map((turn) => create(MaterializedTurnSchema, {
    turnUid: turn.turnUid,
    participantUid: turn.participantUid,
    threadUid: turn.threadUid,
    spaceUid: turn.spaceUid,
    contentParts: turn.parts.flatMap((part, partIndex) => part.part.case === "text" || part.part.case === "markdown" ? [create(MaterializedContentPartSchema, { partIndex, part })] : []),
  }));
  turns.push(create(MaterializedTurnSchema, { turnUid: inputTurn.turnUid, participantUid: inputTurn.participantUid, threadUid: inputTurn.threadUid, spaceUid: inputTurn.spaceUid, contentParts: [create(MaterializedContentPartSchema, { partIndex: 0, part: inputTurn.parts[0] })] }));
  return create(MaterializedExecutionContextSchema, { inputTurnUid: inputTurn.turnUid, turns });
}

function createTimestamp(at: Date) { return { $typeName: "google.protobuf.Timestamp" as const, seconds: BigInt(Math.floor(at.getTime() / 1000)), nanos: 0 }; }
