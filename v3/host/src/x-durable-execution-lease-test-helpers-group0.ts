

import {
  clone,
  create,
} from "@bufbuild/protobuf";
import {
  createHash,
} from "node:crypto";

import {
  AnswerCommitMode,
  ApprovalDetailSchema,
  AskExpiryBehavior,
  AskKind,
  AskOptionSchema,
  AskRaisedEventSchema,
  AskSchema,
  AskState,
  AutonomyAnswerDetailSchema,
  AutonomyApprovalSchema,
  AutonomyApprovalVariantSchema,
  AutonomyEnvelopeSchema,
  AutonomyMode,
  AutonomySessionSchema,
  AutonomyState,
  CapabilityAllowanceSchema,
  ContentPartSchema,
  ExecutionProfile,
  GrantDecision,
  GrantLevel,
  GrantSchema,
  GrantScopeSchema,
  SpaceLedgerEventSchema,
  TextPartSchema,
  UserPresenceAssertionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";

import {
  AgentProviderSessionPersistence,
  ExecutionAuthoritySchema,
  ExecutionNetworkMode,
  ExecutionNetworkPolicySchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  AgentTurnProgressSchema,
  AgentTurnProviderBindingSchema,
  AgentTurnProviderSessionDisposition,
  AgentTurnProviderTerminalOutcome,
  AgentTurnProviderTerminalSource,
  BindAgentSessionProviderRequestSchema,
  ReportAgentTurnProgressRequestSchema,
  RecordAgentTurnProviderTerminalRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  ProviderTerminalEvidenceValidatorRegistry,
  verifyProviderTerminalEvidence,
} from "./provider-terminal-evidence.ts";

import {
  encodeNativeWorkerAbsenceProof,
} from "./native-worker-absence.ts";
import {
  NativeHostWorkerRelay,
} from "./native-host-worker-relay.ts";

import type {
  AutonomyLeaseAuthorityResolver,
} from "./autonomy-lease-authority.ts";
import {
  autonomyApprovalSubjectSha256,
} from "./autonomy-approval.ts";
import {
  transportTestUid,
} from "./transport-test-fixture.ts";

import {
  AUTONOMY_ASK_UID,
  AUTONOMY_GRANT_UID,
  NOW,
  bindProviderTurn,
  consume,
  lease,
  materializedContext,
  prepare,
  recoverySuccessor,
  session,
  ts,
} from "./x-durable-execution-lease-test-helpers-group1.ts";

export const AUTONOMY_HOST_UID = transportTestUid("host", 951);

export const AUTONOMY_CLIENT_UID = transportTestUid("clt", 951);

export const AUTONOMY_SESSION_UID = transportTestUid("aut", 951);

export function autonomyAuthorityFixture(idleTimeoutMs = 120_000n) {
  const envelope = create(AutonomyEnvelopeSchema, {
    capabilityAllowances: [create(CapabilityAllowanceSchema, {
      capability: "host.files",
      maximumLevel: GrantLevel.WRITE,
      scopes: [create(GrantScopeSchema, {
        scope: { case: "pathPrefix", value: "/work" },
      })],
    })],
    serviceRefs: ["mcp.files"],
    networkDomainRefs: ["api.example.test"],
    authorizedEffects: [{
      $typeName: "spaces.v1.MissionEffect",
      effectRef: "file.write",
      targetRef: "/work",
      irreversible: false,
    }],
    executionProfile: ExecutionProfile.RESTRICTED,
    idleTimeoutMs,
  });
  const missionDigest = new Uint8Array(32).fill(4);
  const assertionDigest = new Uint8Array(32).fill(6);
  const grant = create(GrantSchema, {
    grantUid: AUTONOMY_GRANT_UID,
    capability: "host.files",
    level: GrantLevel.WRITE,
    decision: GrantDecision.ALLOW,
    principalUid: "pri_00000000000070008000000000000004",
    participantUid: "prt_agent",
    scope: create(GrantScopeSchema, {
      scope: { case: "pathPrefix", value: "/work" },
    }),
    expiresAt: ts(90n),
    createdAt: ts(),
    createdByPrincipalUid: "pri_00000000000070008000000000000001",
    reason: `autonomy approval ${AUTONOMY_ASK_UID} ${AUTONOMY_SESSION_UID}`,
  });
  const autonomySession = create(AutonomySessionSchema, {
    autonomySessionUid: AUTONOMY_SESSION_UID,
    authorizingPrincipalUid: "pri_00000000000070008000000000000001",
    delegatePrincipalUid: "pri_00000000000070008000000000000004",
    delegateParticipantUid: "prt_agent",
    spaceUid: "spc_alpha",
    threadUid: "thr_main",
    mode: AutonomyMode.BALANCED,
    missionDigestSha256: missionDigest,
    missionSummary: "Edit files in /work",
    envelope,
    grantUids: [grant.grantUid],
    state: AutonomyState.ACTIVE,
    createdAt: ts(),
    expiresAt: ts(90n),
    lastActivityAt: ts(),
    answeringClientUid: AUTONOMY_CLIENT_UID,
    authorizationMethodRef: "spaces.user-presence/approval-key",
    authorizationAssertionSha256: assertionDigest,
  });
  const token = lease(ts(60n));
  token.autonomySessionUid = autonomySession.autonomySessionUid;
  token.autonomyEnvelopeSha256 = createHash("sha256")
    .update(canonicalProtoBytes(AutonomyEnvelopeSchema, envelope))
    .digest();
  token.missionDigestSha256 = missionDigest;
  token.approvalAskUid = AUTONOMY_ASK_UID;
  token.approvalClientUid = AUTONOMY_CLIENT_UID;
  token.approvalAssertionSha256 = assertionDigest;
  token.authorizingGrantUids = [grant.grantUid];
  token.executionProfile = ExecutionProfile.RESTRICTED;
  const authority = clone(ExecutionAuthoritySchema, token.authority!);
  authority.capabilityAllowances = envelope.capabilityAllowances.map((value) =>
    clone(CapabilityAllowanceSchema, value)
  );
  authority.workspacePathPrefixes = ["/work/project"];
  authority.mcpServerRefs = ["mcp.files"];
  authority.networkPolicy = create(ExecutionNetworkPolicySchema, {
    mode: ExecutionNetworkMode.ALLOW_LIST,
    destinationRefs: ["api.example.test"],
  });
  authority.effectRefs = ["file.write"];
  token.authority = authority;
  token.authoritySha256 = createHash("sha256")
    .update(canonicalProtoBytes(ExecutionAuthoritySchema, authority))
    .digest();
  let evaluationRevisionSha256 = new Uint8Array(32).fill(8);
  const resolver: AutonomyLeaseAuthorityResolver = {
    resolve: () => ({
      session: clone(AutonomySessionSchema, autonomySession),
      authorizingGrants: [clone(GrantSchema, grant)],
      approvalAskUid: AUTONOMY_ASK_UID,
      evaluationRevisionSha256:
        new Uint8Array(evaluationRevisionSha256),
    }),
  };
  return {
    token,
    resolver,
    autonomySession,
    grant,
    changeRevision: () => {
      evaluationRevisionSha256 = new Uint8Array(32).fill(9);
    },
    restoreRevision: () => {
      evaluationRevisionSha256 = new Uint8Array(32).fill(8);
    },
  };
}

export function autonomyRepositoryOptions(
  fixture: ReturnType<typeof autonomyAuthorityFixture>,
) {
  return {
    autonomyLeaseAuthorityResolver: fixture.resolver,
    autonomyHostUid: AUTONOMY_HOST_UID,
    autonomyAuthorityUid: (prefix: "aut" | "grt") =>
      prefix === "aut" ? AUTONOMY_SESSION_UID : AUTONOMY_GRANT_UID,
    autonomyApprovalPolicy: {
      authorize: () => ({
        evaluationRevisionSha256: new Uint8Array(32).fill(8),
      }),
    },
  };
}

export function createDurableAutonomyAuthority(
  repository: DurableSpaceLedgerRepository,
  fixture: ReturnType<typeof autonomyAuthorityFixture>,
): void {
  const variant = create(AutonomyApprovalVariantSchema, {
    optionKey: "approve",
    mode: fixture.autonomySession.mode,
    envelope: fixture.autonomySession.envelope,
    expiresAt: fixture.autonomySession.expiresAt,
    envelopeDigestSha256: new Uint8Array(createHash("sha256")
      .update(canonicalProtoBytes(
        AutonomyEnvelopeSchema,
        fixture.autonomySession.envelope!,
      ))
      .digest()),
  });
  const approval = create(AutonomyApprovalSchema, {
    delegatePrincipalUid: fixture.autonomySession.delegatePrincipalUid,
    delegateParticipantUid: fixture.autonomySession.delegateParticipantUid,
    spaceUid: fixture.autonomySession.spaceUid,
    threadUid: fixture.autonomySession.threadUid,
    missionDigestSha256: fixture.autonomySession.missionDigestSha256,
    missionSummary: fixture.autonomySession.missionSummary,
    variants: [variant],
    challengeNonce: new Uint8Array(32).fill(5),
  });
  repository.append("spc_alpha", {
    participantUid: "prt_agent",
    event: create(SpaceLedgerEventSchema, {
      event: {
        case: "askRaised",
        value: create(AskRaisedEventSchema, {
          ask: create(AskSchema, {
            askUid: AUTONOMY_ASK_UID,
            spaceUid: "spc_alpha",
            askingParticipantUid: "prt_agent",
            kind: AskKind.APPROVAL,
            state: AskState.PENDING,
            prompt: "Approve bounded file mission?",
            body: "Approve the exact file mission envelope.",
            options: [
              create(AskOptionSchema, {
                optionKey: "approve",
                label: "Approve",
              }),
              create(AskOptionSchema, {
                optionKey: "deny",
                label: "Deny",
              }),
            ],
            timeoutMs: 120_000n,
            expiryBehavior: AskExpiryBehavior.FAIL,
            expiresAt: ts(120n),
            commitMode: AnswerCommitMode.FORK_RESUME,
            detail: {
              case: "approval",
              value: create(ApprovalDetailSchema, {
                approval: { case: "autonomy", value: approval },
              }),
            },
            createdAt: ts(),
            threadUid: "thr_main",
          }),
        }),
      },
    }),
  });
  const assertion = create(UserPresenceAssertionSchema, {
    clientUid: AUTONOMY_CLIENT_UID,
    challengeNonce: approval.challengeNonce,
    approvalDigestSha256:
      fixture.autonomySession.authorizationAssertionSha256!,
    signature: new Uint8Array(64).fill(7),
  });
  repository.answerAutonomyAskIdempotent(
    create(AnswerAskRequestSchema, {
      askUid: AUTONOMY_ASK_UID,
      selectedOptionKey: "approve",
      idempotencyKey: "durable-autonomy-lease-fixture",
      detail: {
        case: "autonomy",
        value: create(AutonomyAnswerDetailSchema, {
          userPresenceAssertion: assertion,
        }),
      },
    }),
    "pri_00000000000070008000000000000001",
    "prt_owner",
    AUTONOMY_CLIENT_UID,
    () => ({
      approvalDigestSha256:
        new Uint8Array(fixture.autonomySession.authorizationAssertionSha256!),
      subjectDigestSha256: autonomyApprovalSubjectSha256(
        approval,
        variant,
        "approve",
      ),
      challengeNonceSha256: new Uint8Array(createHash("sha256")
        .update(approval.challengeNonce)
        .digest()),
      securityRevisionSha256: new Uint8Array(32).fill(7),
      authorizationMethodRef:
        fixture.autonomySession.authorizationMethodRef,
      hostUid: AUTONOMY_HOST_UID,
      clientUid: AUTONOMY_CLIENT_UID,
      principalUid: "pri_00000000000070008000000000000001",
      askUid: AUTONOMY_ASK_UID,
      selectedOptionKey: "approve",
    }),
    NOW,
  );
}

export async function prepareAutonomyRecoverySuccessor(
  repository: DurableSpaceLedgerRepository,
  fixture: ReturnType<typeof autonomyAuthorityFixture>,
  evidenceSchemaSha256: Uint8Array,
  registry: ProviderTerminalEvidenceValidatorRegistry,
  assembleProof = true,
) {
  prepare(repository, {
    autonomySessionUid: fixture.autonomySession.autonomySessionUid,
    beforeDispatch: () => createDurableAutonomyAuthority(repository, fixture),
  });
  const predecessor = fixture.token;
  repository.issueAgentTurnExecutionLease(
    predecessor,
    session(AgentProviderSessionPersistence.PERSISTENT),
    materializedContext(),
  );
  const predecessorGeneration =
    repository.allocateExecutionLeaseWorkerGeneration(
      predecessor.executionLeaseUid,
    );
  repository.consumeExecutionLease(consume(predecessor));
  repository.bindAgentSessionProvider(
    create(BindAgentSessionProviderRequestSchema, {
      executionLeaseUid: predecessor.executionLeaseUid,
      providerSessionRef: "foreign-thread-autonomy-recovery",
      idempotencyKey: "bind-autonomy-recovery-session",
      providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
    }),
  );
  bindProviderTurn(
    repository,
    predecessor,
    "foreign-turn-autonomy-recovery",
  );
  const prefix = create(ContentPartSchema, {
    part: {
      case: "text",
      value: create(TextPartSchema, { text: "retained prefix" }),
    },
  });
  repository.reportAgentTurnProgress(
    create(ReportAgentTurnProgressRequestSchema, {
      executionLeaseUid: predecessor.executionLeaseUid,
      progressSeq: 1n,
      progress: create(AgentTurnProgressSchema, {
        progress: {
          case: "partAdded",
          value: {
            $typeName: "spaces.v1.TurnPartAdded",
            turnUid: predecessor.turnUid!,
            partIndex: 0,
            part: prefix,
          },
        },
      }),
    }),
  );
  const startedAt = repository.snapshot("spc_alpha").turns
    .find(({ turnUid }) => turnUid === predecessor.turnUid)!.startedAt;
  repository.disconnectResumableAgentTurnExecution(
    predecessor.executionLeaseUid,
    create(ErrorSchema, {
      code: ErrorCode.UNAVAILABLE,
      message: "autonomy recovery fixture",
      retryable: true,
    }),
  );
  const successor = recoverySuccessor(predecessor);
  successor.expiresAt = ts(60n);
  repository.issueCompatibleAgentTurnSuccessorLease(successor);
  if (!assembleProof) {
    return { predecessor, successor, predecessorGeneration, prefix, startedAt };
  }
  const relay = new NativeHostWorkerRelay({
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
  repository.recordNativeWorkerAbsence({
    predecessorExecutionLeaseUid: predecessor.executionLeaseUid,
    successorExecutionLeaseUid: successor.executionLeaseUid,
    absence: await relay.proveAbsence(predecessorGeneration),
    idempotencyKey: "autonomy-recovery-native-absence",
  });
  const binding = repository.findAgentTurnProviderBinding(
    predecessor.turnUid!,
  )!;
  const evidence = new TextEncoder().encode(JSON.stringify({
    thread: binding.providerSessionRef,
    turn: binding.providerTurnRef,
    terminal: true,
  }));
  repository.recordAgentTurnProviderTerminal(verifyProviderTerminalEvidence(
    create(RecordAgentTurnProviderTerminalRequestSchema, {
      predecessorExecutionLeaseUid: predecessor.executionLeaseUid,
      providerTurnBindingSha256: createHash("sha256")
        .update(canonicalProtoBytes(AgentTurnProviderBindingSchema, binding))
        .digest(),
      terminalSource:
        AgentTurnProviderTerminalSource.TERMINAL_OBSERVATION,
      outcome: AgentTurnProviderTerminalOutcome.CANCELLED,
      sessionDisposition:
        AgentTurnProviderSessionDisposition.NOT_PROVEN_REUSABLE,
      validatorRef: "spaces.test.autonomy-recovery-terminal.v1",
      evidenceSchemaSha256,
      evidenceSha256: createHash("sha256").update(evidence).digest(),
      evidence,
      observedAt: ts(),
      idempotencyKey: "autonomy-recovery-provider-terminal",
    }),
    binding,
    "harness.test",
    "provider.test",
    registry,
  ));
  const proof = repository.recordRecoverySuccessorCleanupProof(
    successor.executionLeaseUid,
    "autonomy-recovery-combined-proof",
  );
  return {
    predecessor,
    successor,
    predecessorGeneration,
    prefix,
    startedAt,
    proof,
  };
}
