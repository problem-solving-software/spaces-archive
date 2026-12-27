import {
  create,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  createHash,
} from "node:crypto";
import {
  mkdtemp,
  rm,
} from "node:fs/promises";
import {
  join,
} from "node:path";
import {
  tmpdir,
} from "node:os";
import {
  ContentPartSchema,
  DispatchCreatedSchema,
  DispatchSchema,
  DispatchStatus,
  DispatchTargetSchema,
  SpaceLedgerEventSchema,
  TextPartSchema,
  ThreadSchema,
  ThreadStatus,
  TurnPartAddedSchema,
  TurnSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  AgentSessionState,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
  type ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  AgentTurnProgressSchema,
  BindAgentSessionProviderRequestSchema,
  BindAgentTurnProviderRequestSchema,
  ConsumeExecutionLeaseRequestSchema,
  ReportAgentTurnProgressRequestSchema,
  RevokeExecutionLeaseRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  CODEX_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/codex-provider-profile.ts";
import {
  HOSTED_CODEX_HARNESS_REF,
  HOSTED_CODEX_PROVIDER_REF,
} from "./hosted-codex-execution-policy.ts";
import type {
  DurableHostSecurityStore,
} from "./durable-host-security.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  HostWorkerExecutionCoordinator,
} from "./host-worker-execution-coordinator.ts";
import type {
  NativeHostBridgeClient,
} from "./native-host-bridge.ts";
import {
  NativeHostWorkerRelay,
} from "./native-host-worker-relay.ts";
import {
  signedLiveCodexLease,
  waitForProviderTurnBinding,
} from "./x-native-host-worker-acceptance-group1.ts";

export const SIGNING_DOMAIN = new TextEncoder().encode("spaces.v1/execution-lease\0");

export const INSTALLED_CODEX_PATH = "/Applications/ChatGPT.app/Contents/Resources/codex";

export const LIVE_CODEX_MODEL_REF = "gpt-5.6-sol";

export async function runLiveCodexAcceptance(
  bridge: NativeHostBridgeClient,
  security: DurableHostSecurityStore,
  ledgerPath: string,
): Promise<void> {
  const workspace = await mkdtemp(join(tmpdir(), "spaces-live-codex."));
  try {
    await runLiveCodexCancellation(bridge, security, `${ledgerPath}-cancel`, workspace);
    await runLiveCodexCompletion(bridge, security, `${ledgerPath}-complete`, workspace);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

export async function runLiveCodexCancellation(
  bridge: NativeHostBridgeClient,
  security: DurableHostSecurityStore,
  ledgerPath: string,
  workspace: string,
): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const outcome = await runLiveCodexCancellationAttempt(
      bridge,
      security,
      `${ledgerPath}-attempt-${attempt + 1}`,
      workspace,
    );
    if (liveCancellationNextAction(attempt, outcome) === "accept") return;
  }
}

export async function runLiveCodexCancellationAttempt(
  bridge: NativeHostBridgeClient,
  security: DurableHostSecurityStore,
  ledgerPath: string,
  workspace: string,
): Promise<"completed" | "interrupted"> {
  const ledger = new DurableSpaceLedgerRepository(ledgerPath);
  try {
    prepareLedger(ledger);
    const context = liveMaterializedContext(
      "Explain the alphabet without using tools.",
    );
    const lease = signedLiveCodexLease(security, workspace, context);
    ledger.issueAgentTurnExecutionLease(lease, liveAgentSession(), context);
    const coordinator = new HostWorkerExecutionCoordinator(
      ledger,
      new NativeHostWorkerRelay(bridge),
    );
    const execution = coordinator.execute(canonicalProtoBytes(ExecutionLeaseSchema, lease));
    await waitForProviderTurnBinding(ledger, lease.turnUid!);
    const forceAt = timestampFromDate(new Date(Date.now() + 5_000));
    const request = create(RevokeExecutionLeaseRequestSchema, {
      executionLeaseUid: lease.executionLeaseUid,
      reasonRef: "live_acceptance_cancel",
    });
    const cancellation = coordinator.interruptAgentTurn(
      request,
      ExecutionLeaseState.REVOKED,
      forceAt,
    );
    const cancellationSettled = cancellation.then(
      () => undefined,
      () => undefined,
    );
    const executionSettled = execution.then(
      () => undefined,
      () => undefined,
    );
    const forceRequired = await Promise.race([
      cancellationSettled.then(() => false),
      executionSettled.then(() => false),
      waitUntilDate(new Date(timestampMilliseconds(forceAt) + 50)).then(() => true),
    ]);
    if (forceRequired) {
      await coordinator.forceInterruptedGenerationForSupervisorCleanup(
        lease.executionLeaseUid,
        1n,
      );
    }
    const result = await execution;
    if (result.outcome === "completed") {
      requireProjection(ledger, TurnStatus.COMPLETED, DispatchStatus.COMPLETED);
      requireAcceptance(
        ledger.findAgentTurnProviderBinding(lease.turnUid!) !== undefined,
        "LIVE_CANCEL_COMPLETION_PROVIDER_TURN_NOT_STARTED",
      );
      return "completed";
    }
    requireProjection(ledger, TurnStatus.CANCELLED, DispatchStatus.FAILED);
    requireAcceptance(
      ledger.findAgentTurnProviderBinding(lease.turnUid!) !== undefined,
      "LIVE_CANCEL_PROVIDER_TURN_NOT_STARTED",
    );
    return "interrupted";
  } finally {
    ledger.close();
  }
}

export function liveCancellationNextAction(
  attempt: number,
  outcome: "completed" | "interrupted",
): "retry" | "accept" {
  return outcome === "completed" && attempt === 0 ? "retry" : "accept";
}

export async function runLiveCodexCompletion(
  bridge: NativeHostBridgeClient,
  security: DurableHostSecurityStore,
  ledgerPath: string,
  workspace: string,
): Promise<void> {
  const ledger = new DurableSpaceLedgerRepository(ledgerPath);
  try {
    prepareLedger(ledger);
    const context = liveMaterializedContext(
      "Reply with exactly SPACES_LIVE_OK and do not use any tools.",
    );
    const lease = signedLiveCodexLease(security, workspace, context);
    ledger.issueAgentTurnExecutionLease(lease, liveAgentSession(), context);
    const result = await new HostWorkerExecutionCoordinator(
      ledger,
      new NativeHostWorkerRelay(bridge),
    ).execute(canonicalProtoBytes(ExecutionLeaseSchema, lease));
    requireAcceptance(result.outcome === "completed", "LIVE_COMPLETION_RESULT_INVALID");
    requireProjection(ledger, TurnStatus.COMPLETED, DispatchStatus.COMPLETED);
    const turn = ledger.snapshot("spc_acceptance").turns.find((value) =>
      value.turnUid === "trn_acceptance"
    );
    requireAcceptance(
      turn !== undefined &&
        isExactLiveCompletionText(completionText(ledger, "trn_acceptance")),
      "LIVE_COMPLETION_TEXT_INVALID",
    );
    requireAcceptance(
      turn.usage !== undefined && turn.usage.promptTokenCount > 0n &&
        turn.usage.completionTokenCount > 0n,
      "LIVE_USAGE_MISSING",
    );
    requireAcceptance(
      ledger.findAgentSession("ags_acceptance")?.state === AgentSessionState.READY &&
        ledger.findAgentTurnProviderBinding(lease.turnUid!) !== undefined,
      "LIVE_DURABLE_BINDING_INVALID",
    );
  } finally {
    ledger.close();
  }
}

export function prepareLedger(ledger: DurableSpaceLedgerRepository): void {
  const owner = create(ParticipantSchema, {
    participantUid: "prt_acceptance_owner",
    principalUid: "pri_acceptance_owner",
    kind: ParticipantKind.HUMAN,
    displayName: "Acceptance Owner",
    createdAt: timestamp(-60),
  });
  const agent = create(ParticipantSchema, {
    participantUid: "prt_acceptance_agent",
    principalUid: "pri_acceptance_agent",
    agentUid: "agt_acceptance",
    kind: ParticipantKind.HOSTED_AGENT,
    displayName: "Acceptance Agent",
    createdAt: timestamp(-60),
  });
  const thread = create(ThreadSchema, {
    threadUid: "thr_acceptance",
    spaceUid: "spc_acceptance",
    title: "Acceptance",
    status: ThreadStatus.ACTIVE,
    createdByParticipantUid: owner.participantUid,
    createdAt: timestamp(-60),
    updatedAt: timestamp(-60),
  });
  ledger.createSpace({
    space: create(SpaceSchema, {
      spaceUid: "spc_acceptance",
      name: "Host Worker Acceptance",
      status: SpaceStatus.ACTIVE,
      defaultThreadUid: thread.threadUid,
      createdByParticipantUid: owner.participantUid,
      createdAt: timestamp(-60),
      updatedAt: timestamp(-60),
    }),
    defaultThread: thread,
    creator: owner,
  });
  ledger.admitParticipant("spc_acceptance", agent);
  const input = create(TurnSchema, {
    turnUid: "trn_acceptance_input",
    spaceUid: "spc_acceptance",
    threadUid: "thr_acceptance",
    participantUid: owner.participantUid,
    dispatchUid: "dsp_acceptance",
    rootTurnUid: "trn_acceptance_input",
    status: TurnStatus.COMPLETED,
    createdAt: timestamp(-50),
    completedAt: timestamp(-50),
  });
  const target = create(TurnSchema, {
    turnUid: "trn_acceptance",
    spaceUid: "spc_acceptance",
    threadUid: "thr_acceptance",
    participantUid: agent.participantUid,
    dispatchUid: "dsp_acceptance",
    rootTurnUid: input.turnUid,
    replyToTurnUid: input.turnUid,
    status: TurnStatus.QUEUED,
    createdAt: timestamp(-49),
  });
  const dispatch = create(DispatchSchema, {
    dispatchUid: "dsp_acceptance",
    spaceUid: "spc_acceptance",
    threadUid: "thr_acceptance",
    inputTurnUid: input.turnUid,
    status: DispatchStatus.RUNNING,
    targets: [create(DispatchTargetSchema, {
      participantUid: agent.participantUid,
      turnUid: target.turnUid,
      turnStatus: target.status,
    })],
    createdAt: timestamp(-50),
  });
  ledger.append("spc_acceptance", {
    participantUid: owner.participantUid,
    event: create(SpaceLedgerEventSchema, {
      event: {
        case: "dispatchCreated",
        value: create(DispatchCreatedSchema, { dispatch, inputTurn: input, targetTurns: [target] }),
      },
    }),
  });
}

export function prepareResumableCrash(
  ledger: DurableSpaceLedgerRepository,
  lease: ExecutionLease,
): void {
  ledger.consumeExecutionLease(create(ConsumeExecutionLeaseRequestSchema, {
    executionLeaseUid: lease.executionLeaseUid,
    workerRef: lease.workerRef,
    nonce: lease.nonce,
    hostSignature: lease.hostSignature,
  }));
  ledger.bindAgentSessionProvider(create(BindAgentSessionProviderRequestSchema, {
    executionLeaseUid: lease.executionLeaseUid,
    providerSessionRef: "test-only-provider-session-v1",
    idempotencyKey: "acceptance-bind:ags_acceptance",
    providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
  }));
  ledger.bindAgentTurnProvider(create(BindAgentTurnProviderRequestSchema, {
    executionLeaseUid: lease.executionLeaseUid,
    providerTurnRef: "test-only-provider-turn-v1",
    idempotencyKey: `acceptance-turn-bind:${lease.turnUid}`,
  }));
  ledger.reportAgentTurnProgress(create(ReportAgentTurnProgressRequestSchema, {
    executionLeaseUid: lease.executionLeaseUid,
    progressSeq: 1n,
    progress: create(AgentTurnProgressSchema, {
      progress: {
        case: "partAdded",
        value: create(TurnPartAddedSchema, {
          turnUid: lease.turnUid!,
          partIndex: 0,
          part: create(ContentPartSchema, {
            part: { case: "text", value: create(TextPartSchema, { text: "res" }) },
          }),
        }),
      },
    }),
  }));
  ledger.disconnectResumableAgentTurnExecution(
    lease.executionLeaseUid,
    create(ErrorSchema, {
      code: ErrorCode.UNAVAILABLE,
      message: "test-only packaged predecessor crash",
      retryable: true,
    }),
  );
}

export function agentSession(recovery: boolean) {
  return create(AgentSessionSchema, {
    agentSessionUid: recovery ? "ags_acceptance_recovery" : "ags_acceptance",
    agentUid: "agt_acceptance",
    participantUid: "prt_acceptance_agent",
    spaceUid: "spc_acceptance",
    threadUid: "thr_acceptance",
    harnessRef: "harness.acceptance",
    providerRef: "provider.acceptance",
    modelRef: "model.acceptance",
    state: AgentSessionState.READY,
    providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
    providerStateRef: "spaces.acceptance.provider-state.v1",
    createdAt: timestamp(-40),
    updatedAt: timestamp(-40),
  });
}

export function liveAgentSession() {
  return create(AgentSessionSchema, {
    ...agentSession(false),
    harnessRef: HOSTED_CODEX_HARNESS_REF,
    providerRef: HOSTED_CODEX_PROVIDER_REF,
    modelRef: LIVE_CODEX_MODEL_REF,
    providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
    providerStateRef: CODEX_PERSISTENT_PROVIDER_STATE_REF,
  });
}

export function materializedContext(recovery: boolean) {
  const inputTurnUid = recovery
    ? "trn_acceptance_recovery_input"
    : "trn_acceptance_input";
  return create(MaterializedExecutionContextSchema, {
    inputTurnUid,
    turns: [create(MaterializedTurnSchema, {
      turnUid: inputTurnUid,
      participantUid: "prt_acceptance_owner",
      threadUid: "thr_acceptance",
      spaceUid: "spc_acceptance",
    })],
  });
}

export function liveMaterializedContext(prompt: string) {
  const context = materializedContext(false);
  context.turns[0]!.contentParts = [{
    $typeName: "spaces.v1.MaterializedContentPart",
    partIndex: 0,
    part: create(ContentPartSchema, {
      part: { case: "text", value: create(TextPartSchema, { text: prompt }) },
    }),
  }];
  return context;
}

export function requireProjection(
  ledger: DurableSpaceLedgerRepository,
  turnStatus: TurnStatus,
  dispatchStatus: DispatchStatus,
): void {
  const snapshot = ledger.snapshot("spc_acceptance");
  requireAcceptance(
    snapshot.turns.find((turn) => turn.turnUid === "trn_acceptance")?.status === turnStatus &&
      snapshot.dispatches[0]?.status === dispatchStatus,
    "HOST_WORKER_PROJECTION_INVALID",
  );
}

export function completionText(
  ledger: DurableSpaceLedgerRepository,
  turnUid: string,
): string | undefined {
  const turn = ledger.snapshot("spc_acceptance").turns.find((value) => value.turnUid === turnUid);
  return turn?.parts[0]?.part.case === "text" ? turn.parts[0].part.value.text : undefined;
}

export function isExactLiveCompletionText(text: string | undefined): boolean {
  return text === "SPACES_LIVE_OK";
}

export function timestamp(offsetSeconds: number) {
  const nowSeconds = Math.floor(Date.now() / 1_000);
  return create(TimestampSchema, { seconds: BigInt(nowSeconds + offsetSeconds) });
}

export function timestampFromDate(value: Date) {
  const milliseconds = value.getTime();
  const seconds = Math.floor(milliseconds / 1_000);
  return create(TimestampSchema, {
    seconds: BigInt(seconds),
    nanos: (milliseconds - seconds * 1_000) * 1_000_000,
  });
}

export async function waitUntilDate(deadline: Date): Promise<void> {
  while (Date.now() < deadline.getTime()) await Bun.sleep(10);
}

export function timestampMilliseconds(value: { seconds: bigint; nanos: number }): number {
  return Number(value.seconds) * 1_000 + Math.ceil(value.nanos / 1_000_000);
}

export function sha256(bytes: Uint8Array): Uint8Array {
  return createHash("sha256").update(bytes).digest();
}

export function concat(...values: readonly Uint8Array[]): Uint8Array {
  return Buffer.concat(values.map((value) => Buffer.from(value)));
}

export function requireAcceptance(condition: boolean, code: string): asserts condition {
  if (!condition) throw new Error(code);
}
