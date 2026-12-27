

import {
  clone,
  create,
  toBinary,
} from "@bufbuild/protobuf";
import {
  AnySchema,
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  createHash,
} from "node:crypto";
import {
  mkdtempSync,
} from "node:fs";
import {
  tmpdir,
} from "node:os";
import {
  join,
} from "node:path";
import {
  AskKind,
  ContentPartSchema,
  DispatchCreatedSchema,
  DispatchSchema,
  DispatchStatus,
  DispatchTargetSchema,
  GrantDecision,
  GrantLevel,
  MonetaryAmountSchema,
  SecurityProfileSchema,
  SpaceLedgerEventSchema,
  TextPartSchema,
  ThreadSchema,
  ThreadStatus,
  TurnSchema,
  TurnStatus,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  AgentSessionState,
  AgentTurnCompletionSchema,
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  ExecutionObligationsSchema,
  HarnessFailureDetailSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
  ResourceAuthoritySchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  PrincipalKind,
  PrincipalSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  AgentTurnAskIntentSchema,
  AgentTurnProviderSessionDisposition,
  AgentTurnProviderTerminalOutcome,
  AgentTurnProviderTerminalSource,
  BindAgentTurnProviderRequestSchema,
  CompleteExecutionLeaseRequestSchema,
  ConsumeExecutionLeaseRequestSchema,
  RequestAgentTurnAskRequestSchema,
  RevokeExecutionLeaseRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  ReportUsageRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  ProviderTerminalEvidenceValidatorRegistry,
} from "./provider-terminal-evidence.ts";

import {
  encodeNativeWorkerAbsenceProof,
} from "./native-worker-absence.ts";
import {
  NativeHostWorkerRelay,
} from "./native-host-worker-relay.ts";
import {
  HostUsagePricingCatalog,
} from "./host-usage-pricing.ts";

import {
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  principalAuthorizationChangeDigestSha256,
} from "./principal-authorization-feed.ts";

import {
  AUTONOMY_HOST_UID,
  autonomyAuthorityFixture,
} from "./x-durable-execution-lease-test-helpers-group0.ts";
import {
  autonomyRepositoryOptions,
} from "./x-durable-execution-lease-test-helpers-group0.ts";

export const NOW = new Date("2026-07-16T06:00:00.000Z");

export const AUTONOMY_ASK_UID = transportTestUid("ask", 951);

export const AUTONOMY_GRANT_UID = transportTestUid("grt", 951);

export const GRANT_ACTOR_PRINCIPAL_UID = transportTestUid("pri", 1_150);

export const GRANT_ACTOR_PARTICIPANT_UID = transportTestUid("prt", 1_151);

export const directories: string[] = [];

export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function generationTeardownProof(
  generation: bigint,
  requestSha256: Uint8Array,
): Uint8Array {
  const proof = new Uint8Array(40);
  new DataView(proof.buffer).setBigUint64(0, generation, false);
  proof.set(requestSha256, 8);
  return proof;
}

export function ts(offsetSeconds = 0n) {
  return create(TimestampSchema, { seconds: 1_784_181_600n + offsetSeconds });
}

export function open(clock: () => Date = () => NOW) {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-lease-"));
  directories.push(directory);
  return new DurableSpaceLedgerRepository(join(directory, "host.sqlite3"), clock);
}

export function pricingCatalog() {
  return new HostUsagePricingCatalog({
    entries: [{
      harnessRef: "harness.test",
      providerRef: "provider.test",
      modelRef: "model.test",
      currencyRef: "USD",
      validFrom: ts(-1n),
      validBefore: ts(120n),
      uncachedPromptMicrosPerMillionTokens: 1_000_000n,
      cachedPromptMicrosPerMillionTokens: 500_000n,
      completionMicrosPerMillionTokens: 2_000_000n,
      policyRef: "pricing.test/v1",
      policyRevisionSha256: new Uint8Array(32).fill(7),
    }],
  });
}

export function prepare(
  repository: DurableSpaceLedgerRepository,
  options: {
    readonly sibling?: boolean;
    readonly autonomySessionUid?: string;
    readonly beforeDispatch?: () => void;
  } = {},
) {
  const owner = create(ParticipantSchema, {
    participantUid: "prt_owner",
    principalUid: "pri_00000000000070008000000000000001",
    kind: ParticipantKind.HUMAN,
    displayName: "Owner",
    createdAt: ts(),
  });
  const agent = create(ParticipantSchema, {
    participantUid: "prt_agent",
    principalUid: "pri_00000000000070008000000000000004",
    agentUid: "agt_agent",
    kind: ParticipantKind.HOSTED_AGENT,
    displayName: "Agent",
    createdAt: ts(),
  });
  const sibling = create(ParticipantSchema, {
    participantUid: "prt_sibling",
    principalUid: "pri_00000000000070008000000000000006",
    agentUid: "agt_sibling",
    kind: ParticipantKind.HOSTED_AGENT,
    displayName: "Sibling",
    createdAt: ts(),
  });
  const thread = create(ThreadSchema, {
    threadUid: "thr_main",
    spaceUid: "spc_alpha",
    title: "Main",
    status: ThreadStatus.ACTIVE,
    createdByParticipantUid: owner.participantUid,
    createdAt: ts(),
    updatedAt: ts(),
  });
  repository.createSpace({
    space: create(SpaceSchema, {
      spaceUid: "spc_alpha",
      name: "Alpha",
      status: SpaceStatus.ACTIVE,
      defaultThreadUid: thread.threadUid,
      createdByParticipantUid: owner.participantUid,
      createdAt: ts(),
      updatedAt: ts(),
    }),
    defaultThread: thread,
    creator: owner,
  });
  repository.admitParticipant("spc_alpha", agent);
  if (options.sibling) repository.admitParticipant("spc_alpha", sibling);
  options.beforeDispatch?.();
  const input = create(TurnSchema, {
    turnUid: "turn_input",
    spaceUid: "spc_alpha",
    threadUid: "thr_main",
    participantUid: owner.participantUid,
    dispatchUid: "dsp_one",
    rootTurnUid: "turn_input",
    status: TurnStatus.COMPLETED,
    createdAt: ts(1n),
    completedAt: ts(1n),
  });
  const target = create(TurnSchema, {
    turnUid: "turn_agent",
    spaceUid: "spc_alpha",
    threadUid: "thr_main",
    participantUid: agent.participantUid,
    dispatchUid: "dsp_one",
    rootTurnUid: "turn_input",
    replyToTurnUid: "turn_input",
    status: TurnStatus.QUEUED,
    createdAt: ts(2n),
  });
  const siblingTarget = create(TurnSchema, {
    turnUid: "turn_sibling",
    spaceUid: "spc_alpha",
    threadUid: "thr_main",
    participantUid: sibling.participantUid,
    dispatchUid: "dsp_one",
    rootTurnUid: "turn_input",
    replyToTurnUid: "turn_input",
    status: TurnStatus.QUEUED,
    createdAt: ts(2n),
  });
  const targets = [
    create(DispatchTargetSchema, {
      participantUid: agent.participantUid,
      turnUid: target.turnUid,
      turnStatus: target.status,
    }),
    ...(options.sibling
      ? [create(DispatchTargetSchema, {
        participantUid: sibling.participantUid,
        turnUid: siblingTarget.turnUid,
        turnStatus: siblingTarget.status,
      })]
      : []),
  ];
  const dispatch = create(DispatchSchema, {
    dispatchUid: "dsp_one",
    spaceUid: "spc_alpha",
    threadUid: "thr_main",
    inputTurnUid: input.turnUid,
    status: DispatchStatus.RUNNING,
    targets,
    createdAt: ts(1n),
    ...(options.autonomySessionUid === undefined
      ? {}
      : { autonomySessionUid: options.autonomySessionUid }),
  });
  repository.append("spc_alpha", {
    participantUid: owner.participantUid,
    event: create(SpaceLedgerEventSchema, {
      event: {
        case: "dispatchCreated",
        value: create(DispatchCreatedSchema, {
          dispatch,
          inputTurn: input,
          targetTurns: [target, ...(options.sibling ? [siblingTarget] : [])],
        }),
      },
    }),
  });
}

export function session(
  providerSessionPersistence = AgentProviderSessionPersistence.UNSPECIFIED,
) {
  return create(AgentSessionSchema, {
    agentSessionUid: "ags_one",
    agentUid: "agt_agent",
    participantUid: "prt_agent",
    spaceUid: "spc_alpha",
    threadUid: "thr_main",
    harnessRef: "harness.test",
    providerRef: "provider.test",
    modelRef: "model.test",
    state: AgentSessionState.READY,
    providerSessionPersistence,
    ...(providerSessionPersistence === AgentProviderSessionPersistence.PERSISTENT
      ? { providerStateRef: "spaces.test.provider-state.v1" }
      : {}),
    createdAt: ts(),
    updatedAt: ts(),
  });
}

export function lease(expiresAt = ts(60n)) {
  const context = materializedContext();
  const contextManifest = create(ContextManifestSchema, { turnUids: ["turn_input"] });
  contextManifest.canonicalSha256 = createHash("sha256")
    .update(canonicalProtoBytes(ContextManifestSchema, contextManifest))
    .digest();
  const authority = create(ExecutionAuthoritySchema, {
    resources: create(ResourceAuthoritySchema, { maximumContextBytes: 4096n }),
  });
  const authoritySha256 = createHash("sha256")
    .update(canonicalProtoBytes(ExecutionAuthoritySchema, authority))
    .digest();
  return create(ExecutionLeaseSchema, {
    executionLeaseUid: "exl_one",
    workerRef: "worker.test",
    principalUid: "pri_00000000000070008000000000000004",
    participantUid: "prt_agent",
    agentSessionUid: "ags_one",
    dispatchUid: "dsp_one",
    turnUid: "turn_agent",
    contextManifestSha256: contextManifest.canonicalSha256,
    nonce: new Uint8Array(32).fill(1),
    issuedAt: ts(),
    expiresAt,
    hostSignature: new Uint8Array(64).fill(5),
    contextManifest,
    authority,
    authoritySha256,
    purpose: ExecutionLeasePurpose.AGENT_TURN,
    materializedContextSha256: createHash("sha256")
      .update(canonicalProtoBytes(MaterializedExecutionContextSchema, context))
      .digest(),
  });
}

export function usageLease(maximumTokenCount = 1_000n) {
  const value = lease();
  const authority = clone(ExecutionAuthoritySchema, value.authority!);
  authority.resources = create(ResourceAuthoritySchema, {
    maximumContextBytes: authority.resources?.maximumContextBytes,
    maximumTokenCount,
  });
  authority.obligations = create(ExecutionObligationsSchema, {
    reportUsage: true,
  });
  value.authority = authority;
  value.authoritySha256 = createHash("sha256")
    .update(canonicalProtoBytes(ExecutionAuthoritySchema, value.authority))
    .digest();
  return value;
}

export function pricedUsageLease(maximumCostMicros = 1_000n) {
  const value = usageLease();
  const authority = clone(ExecutionAuthoritySchema, value.authority!);
  authority.resources = create(ResourceAuthoritySchema, {
    maximumContextBytes: authority.resources?.maximumContextBytes,
    maximumTokenCount: authority.resources?.maximumTokenCount,
    maximumCost: create(MonetaryAmountSchema, {
      currencyRef: "USD",
      amountMicros: maximumCostMicros,
    }),
  });
  value.authority = authority;
  value.authoritySha256 = createHash("sha256")
    .update(canonicalProtoBytes(ExecutionAuthoritySchema, authority))
    .digest();
  return value;
}

export function materializedContext() {
  return create(MaterializedExecutionContextSchema, {
    inputTurnUid: "turn_input",
    turns: [create(MaterializedTurnSchema, {
      turnUid: "turn_input",
      participantUid: "prt_owner",
      threadUid: "thr_main",
      spaceUid: "spc_alpha",
    })],
  });
}

export function consume(value = lease()) {
  return create(ConsumeExecutionLeaseRequestSchema, {
    executionLeaseUid: value.executionLeaseUid,
    workerRef: value.workerRef,
    nonce: value.nonce,
    hostSignature: value.hostSignature,
  });
}

export function agentTurnAskRequest(
  idempotencyKey = "worker-ask-one",
  prompt = "Choose a path",
) {
  return create(RequestAgentTurnAskRequestSchema, {
    executionLeaseUid: "exl_one",
    acknowledgedProgressSeq: 0n,
    intent: create(AgentTurnAskIntentSchema, {
      kind: AskKind.QUESTION,
      prompt,
      allowsFreeText: true,
    }),
    idempotencyKey,
  });
}

export function bindProviderTurn(
  repository: DurableSpaceLedgerRepository,
  value = lease(),
  providerTurnRef = "foreign-turn-test-only",
) {
  return repository.bindAgentTurnProvider(create(BindAgentTurnProviderRequestSchema, {
    executionLeaseUid: value.executionLeaseUid,
    providerTurnRef,
    idempotencyKey: `bind-turn:${value.turnUid}`,
  }));
}

export function nativeAbsenceRelay() {
  return new NativeHostWorkerRelay({
    workerStart() {
      throw new Error("unreachable");
    },
    workerAdvance() {
      throw new Error("unreachable");
    },
    workerInterrupt() {
      throw new Error("unreachable");
    },
    workerFinish() {
      throw new Error("unreachable");
    },
    workerAbort() {
      throw new Error("unreachable");
    },
    workerProveAbsence(generation) {
      return encodeNativeWorkerAbsenceProof(generation);
    },
  });
}

export function completion(text = "done") {
  const agentTurn = create(AgentTurnCompletionSchema, {
    terminalStatus: TurnStatus.COMPLETED,
    finalParts: [create(ContentPartSchema, {
      part: { case: "text", value: create(TextPartSchema, { text }) },
    })],
  });
  return create(CompleteExecutionLeaseRequestSchema, {
    executionLeaseUid: "exl_one",
    resultSha256: createHash("sha256")
      .update(canonicalProtoBytes(AgentTurnCompletionSchema, agentTurn))
      .digest(),
    agentTurn,
    finalLeaseCumulativeUsage: create(TurnUsageSchema, {
      promptTokenCount: 3n,
      completionTokenCount: 2n,
    }),
    idempotencyKey: "completion-one",
    finalProgressSeq: 0n,
  });
}

export function usageReport(
  promptTokenCount: bigint,
  completionTokenCount: bigint,
  idempotencyKey: string,
) {
  return create(ReportUsageRequestSchema, {
    executionLeaseUid: "exl_one",
    leaseCumulativeUsage: create(TurnUsageSchema, {
      promptTokenCount,
      completionTokenCount,
    }),
    sourceEvidenceSha256: new Uint8Array(32).fill(9),
    idempotencyKey,
  });
}

export function preEffectFailureCompletion() {
  return harnessFailureCompletion(
    "harness_compatibility_mismatch",
    ErrorCode.UNSUPPORTED_VERSION,
    "Codex version is unsupported",
    false,
    "discovery",
  );
}

export function harnessFailureCompletion(
  reasonRef: string,
  code: ErrorCode,
  message: string,
  retryable: boolean,
  phaseRef: string,
  resourceLimitRef?: string,
  childExitCode?: number,
) {
  const detail = create(HarnessFailureDetailSchema, {
    failureReasonRef: reasonRef,
    harnessRef: "harness.test",
    agentSessionUid: "ags_one",
    executionPhaseRef: phaseRef,
    resourceLimitRef,
    childExitCode,
  });
  const agentTurn = create(AgentTurnCompletionSchema, {
    terminalStatus: TurnStatus.FAILED,
    error: create(ErrorSchema, {
      code,
      message,
      retryable,
      details: [create(AnySchema, {
        typeUrl: "type.googleapis.com/spaces.v1.HarnessFailureDetail",
        value: toBinary(HarnessFailureDetailSchema, detail),
      })],
    }),
  });
  return create(CompleteExecutionLeaseRequestSchema, {
    executionLeaseUid: "exl_one",
    resultSha256: createHash("sha256")
      .update(canonicalProtoBytes(AgentTurnCompletionSchema, agentTurn))
      .digest(),
    agentTurn,
    finalLeaseCumulativeUsage: create(TurnUsageSchema, {
      promptTokenCount: 0n,
      completionTokenCount: 0n,
    }),
    idempotencyKey: "complete:exl_one",
    finalProgressSeq: 0n,
  });
}

export function revoke(reasonRef = "turn_cancelled") {
  return create(RevokeExecutionLeaseRequestSchema, {
    executionLeaseUid: "exl_one",
    reasonRef,
  });
}

export function recoverySuccessor(
  predecessor: ReturnType<typeof lease>,
  overrides: Partial<ReturnType<typeof lease>> = {},
) {
  return create(ExecutionLeaseSchema, {
    ...predecessor,
    executionLeaseUid: "exl_two",
    nonce: new Uint8Array(32).fill(2),
    issuedAt: ts(),
    expiresAt: ts(120n),
    hostSignature: new Uint8Array(64).fill(6),
    predecessorExecutionLeaseUid: predecessor.executionLeaseUid,
    ...overrides,
  });
}

export function grantRevocationRepositoryOptions(
  fixture: ReturnType<typeof autonomyAuthorityFixture>,
) {
  return {
    ...autonomyRepositoryOptions(fixture),
    grantEvaluatorAuthority: {
      localOwnerPrincipalUid: GRANT_ACTOR_PRINCIPAL_UID,
      securityProfile: create(SecurityProfileSchema, {
        profileRef: "sandboxed",
        displayName: "Sandboxed",
        sandboxRequired: true,
      }),
      capabilityRegistry: [{
        capability: "profile.work/1",
        grantable: true,
        levels: [GrantLevel.READ, GrantLevel.WRITE, GrantLevel.EXECUTE],
        scopeKinds: ["hostWide", "spaceUid"] as const,
        defaultDecision: GrantDecision.DENY as const,
      }, {
        capability: "core.grants/1",
        grantable: true,
        levels: [GrantLevel.WRITE],
        scopeKinds: ["hostWide"] as const,
        defaultDecision: GrantDecision.DENY as const,
      }],
    },
  };
}

export function activateGrantRevocationActor(
  repository: DurableSpaceLedgerRepository,
): void {
  const principal = create(PrincipalSchema, {
    principalUid: GRANT_ACTOR_PRINCIPAL_UID,
    kind: PrincipalKind.HUMAN,
    displayName: "Grant owner",
    localOwner: true,
  });
  const unsigned = {
    seq: 1,
    hostUid: AUTONOMY_HOST_UID,
    principalUid: GRANT_ACTOR_PRINCIPAL_UID,
    principal,
    localOwner: true,
    disabledAt: undefined,
    kind: "created" as const,
    previousDigestSha256: new Uint8Array(32),
    committedAt: NOW,
  };
  repository.activatePrincipalAuthorizationMirror(
    repository.applyPrincipalAuthorizationChanges([{
      ...unsigned,
      rowDigestSha256: principalAuthorizationChangeDigestSha256(unsigned),
    }])!,
  );
}

export function admitGrantRevocationActor(
  repository: DurableSpaceLedgerRepository,
): void {
  repository.admitParticipant(
    "spc_alpha",
    create(ParticipantSchema, {
      participantUid: GRANT_ACTOR_PARTICIPANT_UID,
      kind: ParticipantKind.HUMAN,
      displayName: "Grant owner",
      principalUid: GRANT_ACTOR_PRINCIPAL_UID,
      createdAt: ts(),
    }),
  );
}

export function recoverySuccessorEvidenceRegistry() {
  const evidenceSchemaSha256 = createHash("sha256")
    .update("spaces.test/autonomy-recovery-terminal/v1")
    .digest();
  return {
    evidenceSchemaSha256,
    registry: new ProviderTerminalEvidenceValidatorRegistry([{
      validatorRef: "spaces.test.autonomy-recovery-terminal.v1",
      evidenceSchemaSha256,
      validate({ binding, evidence }) {
        const value = JSON.parse(new TextDecoder().decode(evidence)) as {
          thread: string;
          turn: string;
          terminal: boolean;
        };
        if (
          value.thread !== binding.providerSessionRef ||
          value.turn !== binding.providerTurnRef ||
          value.terminal !== true
        ) {
          throw new Error("autonomy recovery evidence correlation failed");
        }
        return {
          terminalSource:
            AgentTurnProviderTerminalSource.TERMINAL_OBSERVATION,
          outcome: AgentTurnProviderTerminalOutcome.CANCELLED,
          sessionDisposition:
            AgentTurnProviderSessionDisposition.NOT_PROVEN_REUSABLE,
        };
      },
    }]),
  };
}
