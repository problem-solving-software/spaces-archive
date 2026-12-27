import { expect, test } from "bun:test";
import { clone, create, fromBinary, type MessageShape } from "@bufbuild/protobuf";
import {
  createHash,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  AnswerCommitMode,
  AskAnswerSchema,
  AskExpirySchema,
  AskKind,
  AskResolutionSchema,
  AskSchema,
  AskState,
  ContentPartSchema,
  ExecutionProfile,
  MonetaryAmountSchema,
  TextPartSchema,
  TurnSchema,
  TurnStatus,
  TurnUsageSchema,
  TurnPartAddedSchema,
  TurnPartDeltaSchema,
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
  ExecutionLeaseState,
  ExecutionNetworkMode,
  ExecutionObligationsSchema,
  HarnessFailureDetailSchema,
  HarnessOptionSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
  type ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  CommandSpecSchema,
  WorkAttemptSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  WorkEffectInvocationSchema,
  WorkEffectPhase,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  PublicSigningKeySchema,
  SigningAlgorithm,
  type PublicSigningKey,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  AcknowledgeAgentTurnAskResolutionResponseSchema,
  AcknowledgeExecutionLeaseInterruptionRequestSchema,
  AcknowledgeExecutionLeaseInterruptionResponseSchema,
  AgentTurnAskIntentSchema,
  AgentTurnProgressSchema,
  AgentTurnProviderBindingSchema,
  BindAgentSessionProviderResponseSchema,
  BindAgentTurnProviderResponseSchema,
  CompleteExecutionLeaseRequestSchema,
  CompleteExecutionLeaseResponseSchema,
  ConsumeExecutionLeaseResponseSchema,
  ExecutionInterruptionCleanupDisposition,
  ExecutionLeaseInterruptionSchema,
  PreparedAgentTurnAskResolutionSchema,
  ReportAgentTurnProgressResponseSchema,
  RequestAgentTurnAskResponseSchema,
  type RequestAgentTurnAskResponse,
  WorkerLeaseExchangeRequestSchema,
  WorkerLeaseExchangeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  ReportUsageResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  UsageAccountingSource,
  UsageAttributionRevisionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { workEffectOperationInputSha256 } from "../../host/src/work-effect-kernel.ts";
import {
  CODEX_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/codex-provider-profile.ts";
import { CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/installed-claude-code-profile.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ProductionWorkerRuntime,
  readHostExchangeResponse,
  type HarnessContext,
  type WorkerLeaseChannel,
  WorkerRuntimeError,
} from "./production-runtime.ts";
import { createProductionHarnessDispatcher } from "./production-harness-dispatch.ts";
import { PreEffectHarnessFailure } from "./pre-effect-harness-failure.ts";
import { HarnessExecutionFailure } from "./harness-execution-failure.ts";

const NOW = new Date("2026-07-16T04:00:00.000Z");
const DOMAIN = new TextEncoder().encode("spaces.v1/execution-lease\0");
const ed25519 = generateKeyPairSync("ed25519");

test("completes a typed post-bind provider-process failure", async () => {
  const signed = signedLease();
  const selected = agentSession();
  selected.providerSessionRef = "foreign-thread-existing";
  selected.providerSessionPersistence = AgentProviderSessionPersistence.EPHEMERAL;
  const runtime = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    harness() {
      throw HarnessExecutionFailure.providerProcessExited("turn", 17);
    },
    channel: channel(signed, [], undefined, materializedContext(), selected),
  });

  const result = await runtime.execute(canonicalProtoBytes(
    ExecutionLeaseSchema,
    signed,
  ));

  expect(result.agentTurn?.terminalStatus).toBe(TurnStatus.FAILED);
  expect(result.agentTurn?.error).toMatchObject({
    code: ErrorCode.UNAVAILABLE,
    retryable: true,
  });
  expect(result.agentTurn?.error?.details).toHaveLength(1);
});

test("an aborted Host exchange closes its channel before the pending read rejects", async () => {
  const controller = new AbortController();
  const timeout = new Error("acknowledgement deadline exceeded");
  let rejectRead!: (reason: unknown) => void;
  const read = new Promise<Uint8Array>((_resolve, reject) => {
    rejectRead = reject;
  });
  let closed = false;
  const pending = readHostExchangeResponse(
    () => read,
    () => {
      closed = true;
      rejectRead(timeout);
    },
    controller.signal,
  );

  controller.abort(timeout);

  await expect(pending).rejects.toBe(timeout);
  expect(closed).toBe(true);
});

test("latches exact interruption and acknowledges only after registered cleanup", async () => {
  const signed = signedLease();
  let enterHarness!: () => void;
  const harnessEntered = new Promise<void>((resolve) => { enterHarness = resolve; });
  let releaseCleanup!: () => void;
  const cleanupReleased = new Promise<void>((resolve) => { releaseCleanup = resolve; });
  let cleaned = false;
  const runtime = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    channel: channel(signed),
    harness: async (context) => {
      context.registerInterruptionCleanup(async () => {
        expect(context.interruptionSignal.aborted).toBe(true);
        await cleanupReleased;
        cleaned = true;
        return ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED;
      });
      enterHarness();
      await new Promise<void>((resolve) => {
        context.interruptionSignal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { text: "must not complete" };
    },
  });
  const execution = runtime.execute(canonicalProtoBytes(ExecutionLeaseSchema, signed), 42n);
  await harnessEntered;
  const control = create(ExecutionLeaseInterruptionSchema, {
    lease: signed,
    state: ExecutionLeaseState.REVOKED,
    reasonRef: "turn_cancelled",
    workerGeneration: 42n,
    forceAt: timestamp("2026-07-16T04:00:05.000Z"),
  });
  const frame = canonicalProtoBytes(ExecutionLeaseInterruptionSchema, control);
  const pendingAcknowledgement = runtime.interrupt(42n, frame);
  await Promise.resolve();
  expect(cleaned).toBe(false);
  releaseCleanup();
  const acknowledgement = await pendingAcknowledgement;
  expect(cleaned).toBe(true);
  const decoded = fromBinary(WorkerLeaseExchangeRequestSchema, acknowledgement);
  expect(decoded.request.case).toBe("acknowledgeInterruption");
  if (decoded.request.case !== "acknowledgeInterruption") throw new Error("missing ack");
  expect(decoded.request.value).toEqual(create(AcknowledgeExecutionLeaseInterruptionRequestSchema, {
    executionLeaseUid: signed.executionLeaseUid,
    interruptionSha256: sha256(frame),
    idempotencyKey: `worker-interrupt:42:${hex(sha256(frame))}`,
    cleanupDisposition: ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED,
  }));
  expect(await runtime.interrupt(42n, frame)).toEqual(acknowledgement);
  const changed = canonicalProtoBytes(ExecutionLeaseInterruptionSchema, create(
    ExecutionLeaseInterruptionSchema,
    { ...control, reasonRef: "host_shutdown" },
  ));
  await expect(runtime.interrupt(42n, changed)).rejects.toThrow(
    "EXECUTION_INTERRUPTION_CONFLICT",
  );
  await expect(execution).rejects.toThrow("EXECUTION_INTERRUPTED");
  runtime.confirmInterruption(42n, canonicalProtoBytes(
    WorkerLeaseExchangeResponseSchema,
    create(WorkerLeaseExchangeResponseSchema, {
      response: {
        case: "acknowledgeInterruption",
        value: create(AcknowledgeExecutionLeaseInterruptionResponseSchema, {
          lease: signed,
          state: ExecutionLeaseState.REVOKED,
          turn: create(TurnSchema, { turnUid: signed.turnUid! }),
          agentSession: agentSession(),
          committedSpaceLedgerSeq: 9n,
        }),
      },
    }),
  ));
});

test("interrupts a Work effect only after its command process group is reaped", async () => {
  const cwd = process.cwd();
  const invocation = create(WorkEffectInvocationSchema, {
    phase: WorkEffectPhase.PRECHECK,
    command: create(CommandSpecSchema, {
      command: "sleep 30 & wait",
      workingDirectoryPath: cwd,
      timeoutMs: 30_000n,
    }),
  });
  const limits = {
    maxCommandTimeoutMilliseconds: 60_000,
    maxVerificationCommands: 4,
    maxCommandResultBytes: 4_096,
  };
  const manifestCleared = create(ContextManifestSchema, {
    workspacePathPrefixes: [cwd],
    networkPolicy: { mode: ExecutionNetworkMode.NONE },
    canonicalSha256: new Uint8Array(),
  });
  const manifest = create(ContextManifestSchema, {
    ...manifestCleared,
    canonicalSha256: sha256(canonicalProtoBytes(ContextManifestSchema, manifestCleared)),
  });
  const executionAuthority = create(ExecutionAuthoritySchema, {
    workspacePathPrefixes: [cwd],
    process: { environmentKeyRefs: [] },
    networkPolicy: { mode: ExecutionNetworkMode.NONE },
    resources: { maximumWallTimeMs: 30_000n, maximumOutputBytes: 4_096n },
  });
  const signed = signedLease({
    purpose: ExecutionLeasePurpose.WORK_PRECHECK,
    workItemUid: "wrk_test",
    workAttemptUid: "wat_test",
    agentSessionUid: undefined,
    dispatchUid: undefined,
    turnUid: undefined,
    materializedContextSha256: undefined,
    operationInputSha256: workEffectOperationInputSha256(invocation, limits),
    contextManifest: manifest,
    contextManifestSha256: manifest.canonicalSha256,
    authority: executionAuthority,
    authoritySha256: sha256(canonicalProtoBytes(
      ExecutionAuthoritySchema,
      executionAuthority,
    )),
  });
  let consumed!: () => void;
  const commandStarted = new Promise<void>((resolve) => { consumed = resolve; });
  const runtime = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    channel: {
      exchange(request) {
        const exchange = fromBinary(WorkerLeaseExchangeRequestSchema, request);
        expect(exchange.request.case).toBe("consume");
        consumed();
        return canonicalProtoBytes(WorkerLeaseExchangeResponseSchema, create(
          WorkerLeaseExchangeResponseSchema,
          {
            response: {
              case: "consume",
              value: create(ConsumeExecutionLeaseResponseSchema, {
                lease: signed,
                state: ExecutionLeaseState.CONSUMED,
                consumedAt: timestamp("2026-07-16T04:00:00.000Z"),
                workEffectInvocation: invocation,
              }),
            },
          },
        ));
      },
    },
    workEffect: {
      ...limits,
      maximumCommandResultBytes: limits.maxCommandResultBytes,
      maximumCommandTimeoutMilliseconds: limits.maxCommandTimeoutMilliseconds,
      maximumVerificationCommands: limits.maxVerificationCommands,
      maximumOutputBytes: 4_096,
      terminationGraceMs: 25,
      async resolveEnvironment() { return {}; },
    },
  });
  const execution = runtime.execute(
    canonicalProtoBytes(ExecutionLeaseSchema, signed),
    73n,
  );
  await commandStarted;
  await Bun.sleep(20);
  const control = create(ExecutionLeaseInterruptionSchema, {
    lease: signed,
    state: ExecutionLeaseState.REVOKED,
    reasonRef: "dispatch_cancelled",
    workerGeneration: 73n,
    forceAt: timestamp("2026-07-16T04:00:05.000Z"),
  });
  const acknowledgementFrame = await runtime.interrupt(
    73n,
    canonicalProtoBytes(ExecutionLeaseInterruptionSchema, control),
  );
  const acknowledgement = fromBinary(
    WorkerLeaseExchangeRequestSchema,
    acknowledgementFrame,
  );
  expect(acknowledgement.request.case).toBe("acknowledgeInterruption");
  if (acknowledgement.request.case !== "acknowledgeInterruption") {
    throw new Error("expected Work interruption acknowledgement");
  }
  expect(acknowledgement.request.value.cleanupDisposition).toBe(
    ExecutionInterruptionCleanupDisposition.CHILDREN_REAPED,
  );
  await expect(execution).rejects.toThrow("EXECUTION_INTERRUPTED");
  runtime.confirmInterruption(73n, canonicalProtoBytes(
    WorkerLeaseExchangeResponseSchema,
    create(WorkerLeaseExchangeResponseSchema, {
      response: {
        case: "acknowledgeInterruption",
        value: create(AcknowledgeExecutionLeaseInterruptionResponseSchema, {
          lease: signed,
          state: ExecutionLeaseState.REVOKED,
          workAttempt: create(WorkAttemptSchema, { workAttemptUid: "wat_test" }),
        }),
      },
    }),
  ));
});

test("rejects Work lease purposes that do not exactly match the invocation phase", async () => {
  const cwd = process.cwd();
  const limits = {
    maxCommandTimeoutMilliseconds: 60_000,
    maxVerificationCommands: 4,
    maxCommandResultBytes: 4_096,
  };
  for (const mismatch of [
    {
      purpose: ExecutionLeasePurpose.WORK_PRECHECK,
      phase: WorkEffectPhase.VERIFICATION,
      verificationCommandIndex: 0,
    },
    {
      purpose: ExecutionLeasePurpose.WORK_VERIFICATION,
      phase: WorkEffectPhase.PRECHECK,
      verificationCommandIndex: undefined,
    },
  ] as const) {
    const invocation = create(WorkEffectInvocationSchema, {
      phase: mismatch.phase,
      verificationCommandIndex: mismatch.verificationCommandIndex,
      command: create(CommandSpecSchema, {
        command: "exit 0",
        workingDirectoryPath: cwd,
        timeoutMs: 2_000n,
      }),
    });
    const manifestCleared = create(ContextManifestSchema, {
      workspacePathPrefixes: [cwd],
      networkPolicy: { mode: ExecutionNetworkMode.NONE },
      canonicalSha256: new Uint8Array(),
    });
    const manifest = create(ContextManifestSchema, {
      ...manifestCleared,
      canonicalSha256: sha256(canonicalProtoBytes(ContextManifestSchema, manifestCleared)),
    });
    const executionAuthority = create(ExecutionAuthoritySchema, {
      workspacePathPrefixes: [cwd],
      process: { environmentKeyRefs: [] },
      networkPolicy: { mode: ExecutionNetworkMode.NONE },
      resources: { maximumWallTimeMs: 2_000n, maximumOutputBytes: 4_096n },
    });
    const signed = signedLease({
      purpose: mismatch.purpose,
      workItemUid: "wrk_test",
      workAttemptUid: "wat_test",
      agentSessionUid: undefined,
      dispatchUid: undefined,
      turnUid: undefined,
      materializedContextSha256: undefined,
      operationInputSha256: workEffectOperationInputSha256(invocation, limits),
      contextManifest: manifest,
      contextManifestSha256: manifest.canonicalSha256,
      authority: executionAuthority,
      authoritySha256: sha256(canonicalProtoBytes(
        ExecutionAuthoritySchema,
        executionAuthority,
      )),
    });
    let exchanges = 0;
    let environmentResolutions = 0;
    const runtime = new ProductionWorkerRuntime({
      workerRef: "worker_local",
      hostSigningKey: ed25519PublicKey(ed25519.publicKey),
      now: () => NOW,
      channel: {
        exchange() {
          exchanges += 1;
          return canonicalProtoBytes(WorkerLeaseExchangeResponseSchema, create(
            WorkerLeaseExchangeResponseSchema,
            {
              response: {
                case: "consume",
                value: create(ConsumeExecutionLeaseResponseSchema, {
                  lease: signed,
                  state: ExecutionLeaseState.CONSUMED,
                  consumedAt: timestamp("2026-07-16T04:00:00.000Z"),
                  workEffectInvocation: invocation,
                }),
              },
            },
          ));
        },
      },
      workEffect: {
        ...limits,
        maximumCommandResultBytes: limits.maxCommandResultBytes,
        maximumCommandTimeoutMilliseconds: limits.maxCommandTimeoutMilliseconds,
        maximumVerificationCommands: limits.maxVerificationCommands,
        maximumOutputBytes: 4_096,
        terminationGraceMs: 25,
        async resolveEnvironment() {
          environmentResolutions += 1;
          return {};
        },
      },
    });

    await expect(runtime.execute(canonicalProtoBytes(ExecutionLeaseSchema, signed)))
      .rejects.toThrow("WORK_EFFECT_PURPOSE_PHASE_MISMATCH");
    expect(exchanges).toBe(1);
    expect(environmentResolutions).toBe(0);
  }
});

test("retries an ordinary usage cutoff loser as settlement before interruption acknowledgement", async () => {
  const executionAuthority = authority(["ALLOWED_VALUE"]);
  executionAuthority.resources!.maximumTokenCount = 100n;
  executionAuthority.obligations = create(ExecutionObligationsSchema, {
    reportUsage: true,
  });
  const signed = signedLease({ authority: executionAuthority });
  const selectedSession = agentSession();
  const boundSession = clone(AgentSessionSchema, selectedSession);
  boundSession.providerSessionRef = "provider-session-settlement";
  boundSession.providerSessionPersistence =
    AgentProviderSessionPersistence.EPHEMERAL;
  const providerTurnBinding = create(AgentTurnProviderBindingSchema, {
    turnUid: signed.turnUid!,
    agentSessionUid: signed.agentSessionUid!,
    establishingExecutionLeaseUid: signed.executionLeaseUid,
    providerSessionRef: boundSession.providerSessionRef,
    providerTurnRef: "provider-turn-settlement",
    providerSessionPersistence:
      AgentProviderSessionPersistence.EPHEMERAL,
    boundAt: timestamp("2026-07-16T04:00:00.000Z"),
  });
  const usage = create(TurnUsageSchema, {
    promptTokenCount: 60n,
    completionTokenCount: 40n,
  });
  const evidence = new Uint8Array(32).fill(0x51);
  let harnessEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    harnessEntered = resolve;
  });
  let settlementObserved!: () => void;
  const observed = new Promise<void>((resolve) => {
    settlementObserved = resolve;
  });
  let ordinaryObserved!: () => void;
  const ordinaryEntered = new Promise<void>((resolve) => {
    ordinaryObserved = resolve;
  });
  let releaseOrdinary!: () => void;
  const ordinaryReleased = new Promise<void>((resolve) => {
    releaseOrdinary = resolve;
  });
  let releaseSettlement!: () => void;
  const settlementReleased = new Promise<void>((resolve) => {
    releaseSettlement = resolve;
  });
  let ordinaryFailure: unknown;
  const runtime = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    async harness(context) {
      await context.bindAgentSessionProvider(
        boundSession.providerSessionRef!,
        "bind-provider:settlement",
        AgentProviderSessionPersistence.EPHEMERAL,
      );
      await context.bindAgentTurnProvider(
        providerTurnBinding.providerTurnRef,
        "bind-turn:settlement",
      );
      const ordinaryReport = context.reportProviderUsage!(
        usage,
        "usage:ordinary",
        evidence,
      );
      context.registerInterruptionCleanup(async () => {
        try {
          await ordinaryReport;
        } catch (error) {
          ordinaryFailure = error;
        }
        await context.reportProviderUsage!(
          usage,
          "usage:ordinary:settlement",
          evidence,
        );
        return ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED;
      });
      harnessEntered();
      await new Promise<void>((resolve) => {
        context.interruptionSignal.addEventListener("abort", () => resolve(), {
          once: true,
        });
      });
      return { text: "must not complete" };
    },
    channel: {
      exchange(frame) {
        const exchange = fromBinary(WorkerLeaseExchangeRequestSchema, frame);
        if (exchange.request.case === "consume") {
          return canonicalProtoBytes(
            WorkerLeaseExchangeResponseSchema,
            create(WorkerLeaseExchangeResponseSchema, {
              response: {
                case: "consume",
                value: create(ConsumeExecutionLeaseResponseSchema, {
                  lease: signed,
                  consumedAt: timestamp("2026-07-16T04:00:00.000Z"),
                  state: ExecutionLeaseState.CONSUMED,
                  agentSession: selectedSession,
                  materializedContext: materializedContext(),
                  acknowledgedTurn: acknowledgedTurn(),
                }),
              },
            }),
          );
        }
        if (exchange.request.case === "bindProvider") {
          return canonicalProtoBytes(
            WorkerLeaseExchangeResponseSchema,
            create(WorkerLeaseExchangeResponseSchema, {
              response: {
                case: "bindProvider",
                value: create(BindAgentSessionProviderResponseSchema, {
                  agentSession: boundSession,
                }),
              },
            }),
          );
        }
        if (exchange.request.case === "bindTurnProvider") {
          return canonicalProtoBytes(
            WorkerLeaseExchangeResponseSchema,
            create(WorkerLeaseExchangeResponseSchema, {
              response: {
                case: "bindTurnProvider",
                value: create(BindAgentTurnProviderResponseSchema, {
                  binding: providerTurnBinding,
                }),
              },
            }),
          );
        }
        if (exchange.request.case !== "reportUsage") {
          throw new Error(`unexpected exchange ${exchange.request.case}`);
        }
        if (!exchange.request.value.settlementAfterRevocation) {
          expect(exchange.request.value).toMatchObject({
            executionLeaseUid: signed.executionLeaseUid,
            leaseCumulativeUsage: usage,
            settlementAfterRevocation: false,
            idempotencyKey: "usage:ordinary",
          });
          ordinaryObserved();
          return ordinaryReleased.then(() => {
            throw new WorkerRuntimeError("ORDINARY_USAGE_LOST_CUTOFF_RACE");
          });
        }
        expect(exchange.request.value).toMatchObject({
          executionLeaseUid: signed.executionLeaseUid,
          leaseCumulativeUsage: usage,
          settlementAfterRevocation: true,
          idempotencyKey: "usage:ordinary:settlement",
        });
        expect(exchange.request.value.sourceEvidenceSha256).toEqual(evidence);
        settlementObserved();
        return settlementReleased.then(() =>
          canonicalProtoBytes(
            WorkerLeaseExchangeResponseSchema,
            create(WorkerLeaseExchangeResponseSchema, {
              response: {
                case: "reportUsage",
                value: create(ReportUsageResponseSchema, {
                  attribution: create(UsageAttributionRevisionSchema, {
                    turnUid: signed.turnUid!,
                    usageRevisionCount: 1,
                    spaceUid: boundSession.spaceUid,
                    threadUid: boundSession.threadUid,
                    participantUid: signed.participantUid,
                    dispatchUid: signed.dispatchUid,
                    executionLeaseUid: signed.executionLeaseUid,
                    providerRef: boundSession.providerRef,
                    modelRef: boundSession.modelRef,
                    cumulativeUsage: usage,
                    tokenSource: UsageAccountingSource.PROVIDER_REPORTED,
                    sourceEvidenceSha256: evidence,
                    occurredAt: timestamp("2026-07-16T04:00:00.000Z"),
                    accountedAt: timestamp("2026-07-16T04:00:01.000Z"),
                    terminal: false,
                  }),
                  stopRequired: true,
                }),
              },
            }),
          )
        );
      },
    },
  });
  const execution = runtime.execute(
    canonicalProtoBytes(ExecutionLeaseSchema, signed),
    43n,
  );
  const executionFailure = execution.catch((error: unknown) => error);
  await entered;
  await ordinaryEntered;
  const control = create(ExecutionLeaseInterruptionSchema, {
    lease: signed,
    state: ExecutionLeaseState.REVOKED,
    reasonRef: "turn_cancelled",
    workerGeneration: 43n,
    forceAt: timestamp("2026-07-16T04:00:05.000Z"),
  });
  const frame = canonicalProtoBytes(ExecutionLeaseInterruptionSchema, control);
  let acknowledged = false;
  const pendingAcknowledgement = runtime.interrupt(43n, frame).then((value) => {
    acknowledged = true;
    return value;
  });
  releaseOrdinary();
  await observed;
  expect(acknowledged).toBe(false);
  releaseSettlement();
  const acknowledgement = fromBinary(
    WorkerLeaseExchangeRequestSchema,
    await pendingAcknowledgement,
  );
  expect(acknowledgement.request.case).toBe("acknowledgeInterruption");
  expect(ordinaryFailure).toMatchObject({
    code: "ORDINARY_USAGE_LOST_CUTOFF_RACE",
  });
  expect(await executionFailure).toMatchObject({ code: "EXECUTION_INTERRUPTED" });
});

test("executes a canonical Ed25519 lease only after consume and returns a typed completion", async () => {
  const signed = signedLease();
  const events: string[] = [];
  let completedRequest: Uint8Array | undefined;
  const runtime = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    environment: { ALLOWED_VALUE: "visible", AMBIENT_SECRET: "hidden" },
    harness(context) {
      events.push("harness");
      expect(context.environment).toEqual({ ALLOWED_VALUE: "visible" });
      expect(context.environment.AMBIENT_SECRET).toBeUndefined();
      return {
        text: "deterministic result",
        finalLeaseCumulativeUsage: create(TurnUsageSchema, {
          promptTokenCount: 2n,
          completionTokenCount: 3n,
        }),
      };
    },
    channel: channel(signed, events, (request) => { completedRequest = request; }),
  });

  const result = await runtime.execute(canonicalProtoBytes(ExecutionLeaseSchema, signed));

  expect(events).toEqual(["consume", "harness", "complete"]);
  expect(result.agentTurn?.terminalStatus).toBe(3);
  expect(result.finalLeaseCumulativeUsage?.promptTokenCount).toBe(2n);
  expect(result.finalLeaseCumulativeUsage?.completionTokenCount).toBe(3n);
  expect(result.resultSha256).toEqual(sha256(canonicalProtoBytes(
    AgentTurnCompletionSchema,
    result.agentTurn!,
  )));
  expect(completedRequest).toBeDefined();
  expect(fromBinary(CompleteExecutionLeaseRequestSchema, completedRequest!)).toEqual(result);
});

test("awaits Host-estimated cost acknowledgement and latches exact-cap stop before another provider effect", async () => {
  const executionAuthority = authority(["ALLOWED_VALUE"]);
  executionAuthority.resources!.maximumCost = create(MonetaryAmountSchema, {
    currencyRef: "USD",
    amountMicros: 190n,
  });
  executionAuthority.obligations = create(ExecutionObligationsSchema, {
    reportUsage: true,
  });
  const signed = signedLease({ authority: executionAuthority });
  const selectedSession = agentSession();
  const boundSession = clone(AgentSessionSchema, selectedSession);
  boundSession.providerSessionRef = "provider-session-usage";
  boundSession.providerSessionPersistence =
    AgentProviderSessionPersistence.EPHEMERAL;
  const providerTurnBinding = create(AgentTurnProviderBindingSchema, {
    turnUid: signed.turnUid!,
    agentSessionUid: signed.agentSessionUid!,
    establishingExecutionLeaseUid: signed.executionLeaseUid,
    providerSessionRef: boundSession.providerSessionRef,
    providerTurnRef: "provider-turn-usage",
    providerSessionPersistence:
      AgentProviderSessionPersistence.EPHEMERAL,
    boundAt: timestamp("2026-07-16T04:00:00.000Z"),
  });
  const evidence = new Uint8Array(32).fill(0x77);
  const reportedUsage = create(TurnUsageSchema, {
    promptTokenCount: 70n,
    completionTokenCount: 60n,
  });
  const acknowledgedUsage = create(TurnUsageSchema, {
    promptTokenCount: 70n,
    completionTokenCount: 60n,
    cost: { currencyRef: "USD", amountMicros: 190n },
  });
  const events: string[] = [];
  let reportObserved!: () => void;
  const reportWasObserved = new Promise<void>((resolve) => {
    reportObserved = resolve;
  });
  let resolveReport!: (frame: Uint8Array) => void;
  const reportResponse = new Promise<Uint8Array>((resolve) => {
    resolveReport = resolve;
  });
  const runtime = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    harness: async (context) => {
      await context.bindAgentSessionProvider(
        boundSession.providerSessionRef!,
        "bind-provider:usage",
        AgentProviderSessionPersistence.EPHEMERAL,
      );
      await context.bindAgentTurnProvider(
        providerTurnBinding.providerTurnRef,
        "bind-turn:usage",
      );
      events.push("provider-effect-one");
      const pending = context.reportProviderUsage!(
        reportedUsage,
        "usage:one",
        evidence,
      );
      events.push("report-awaiting");
      await pending;
      events.push("report-acknowledged");
      expect(() => context.requireProviderEffectAllowed!()).toThrow(
        "EXECUTION_USAGE_STOP_REQUIRED",
      );
      events.push("provider-effect-blocked");
      return {
        text: "usage complete",
        finalLeaseCumulativeUsage: reportedUsage,
      };
    },
    channel: {
      exchange(frame) {
        const exchange = fromBinary(WorkerLeaseExchangeRequestSchema, frame);
        if (exchange.request.case === "consume") {
          events.push("consume");
          return canonicalProtoBytes(
            WorkerLeaseExchangeResponseSchema,
            create(WorkerLeaseExchangeResponseSchema, {
              response: {
                case: "consume",
                value: create(ConsumeExecutionLeaseResponseSchema, {
                  lease: signed,
                  consumedAt: timestamp("2026-07-16T04:00:00.000Z"),
                  state: ExecutionLeaseState.CONSUMED,
                  agentSession: selectedSession,
                  materializedContext: materializedContext(),
                  acknowledgedTurn: acknowledgedTurn(),
                }),
              },
            }),
          );
        }
        if (exchange.request.case === "bindProvider") {
          events.push("bind-provider");
          return canonicalProtoBytes(
            WorkerLeaseExchangeResponseSchema,
            create(WorkerLeaseExchangeResponseSchema, {
              response: {
                case: "bindProvider",
                value: create(BindAgentSessionProviderResponseSchema, {
                  agentSession: boundSession,
                }),
              },
            }),
          );
        }
        if (exchange.request.case === "bindTurnProvider") {
          events.push("bind-turn");
          return canonicalProtoBytes(
            WorkerLeaseExchangeResponseSchema,
            create(WorkerLeaseExchangeResponseSchema, {
              response: {
                case: "bindTurnProvider",
                value: create(BindAgentTurnProviderResponseSchema, {
                  binding: providerTurnBinding,
                }),
              },
            }),
          );
        }
        if (exchange.request.case === "reportUsage") {
          events.push("usage-request");
          expect(exchange.request.value).toMatchObject({
            executionLeaseUid: signed.executionLeaseUid,
            leaseCumulativeUsage: {
              promptTokenCount: 70n,
              completionTokenCount: 60n,
            },
            idempotencyKey: "usage:one",
          });
          expect(exchange.request.value.sourceEvidenceSha256).toEqual(evidence);
          reportObserved();
          return reportResponse;
        }
        if (exchange.request.case === "complete") {
          events.push("complete");
          const completed = completionResponse(
            signed,
            exchange.request.value,
            boundSession,
          );
          completed.turn.usage = clone(TurnUsageSchema, acknowledgedUsage);
          return canonicalProtoBytes(
            WorkerLeaseExchangeResponseSchema,
            create(WorkerLeaseExchangeResponseSchema, {
              response: {
                case: "complete",
                value: create(
                  CompleteExecutionLeaseResponseSchema,
                  completed,
                ),
              },
            }),
          );
        }
        throw new Error(`unexpected exchange ${exchange.request.case}`);
      },
    },
  });

  const execution = runtime.execute(
    canonicalProtoBytes(ExecutionLeaseSchema, signed),
  );
  await reportWasObserved;
  expect(events).toEqual([
    "consume",
    "bind-provider",
    "bind-turn",
    "provider-effect-one",
    "usage-request",
    "report-awaiting",
  ]);
  resolveReport(canonicalProtoBytes(
    WorkerLeaseExchangeResponseSchema,
    create(WorkerLeaseExchangeResponseSchema, {
      response: {
        case: "reportUsage",
        value: create(ReportUsageResponseSchema, {
          attribution: create(UsageAttributionRevisionSchema, {
            turnUid: signed.turnUid!,
            usageRevisionCount: 1,
            spaceUid: boundSession.spaceUid,
            threadUid: boundSession.threadUid,
            participantUid: signed.participantUid,
            dispatchUid: signed.dispatchUid,
            executionLeaseUid: signed.executionLeaseUid,
            providerRef: boundSession.providerRef,
            modelRef: boundSession.modelRef,
            cumulativeUsage: acknowledgedUsage,
            tokenSource: UsageAccountingSource.PROVIDER_REPORTED,
            costSource: UsageAccountingSource.HOST_ESTIMATED,
            sourceEvidenceSha256: evidence,
            occurredAt: timestamp("2026-07-16T04:00:00.000Z"),
            accountedAt: timestamp("2026-07-16T04:00:00.000Z"),
            terminal: false,
          }),
          stopRequired: true,
        }),
      },
    }),
  ));
  await expect(execution).resolves.toMatchObject({
    finalLeaseCumulativeUsage: {
      promptTokenCount: 70n,
      completionTokenCount: 60n,
    },
  });
  expect(events).toEqual([
    "consume",
    "bind-provider",
    "bind-turn",
    "provider-effect-one",
    "usage-request",
    "report-awaiting",
    "report-acknowledged",
    "provider-effect-blocked",
    "complete",
  ]);
});

test("rejects nonzero terminal counts that bypass structured provider usage reporting", async () => {
  const executionAuthority = authority(["ALLOWED_VALUE"]);
  executionAuthority.obligations = create(ExecutionObligationsSchema, {
    reportUsage: true,
  });
  const signed = signedLease({ authority: executionAuthority });
  let completes = 0;
  const runtime = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    harness: () => ({
      text: "unproven usage",
      finalLeaseCumulativeUsage: create(TurnUsageSchema, {
        promptTokenCount: 1n,
      }),
    }),
    channel: channel(signed, [], () => {
      completes += 1;
    }),
  });

  await expect(runtime.execute(
    canonicalProtoBytes(ExecutionLeaseSchema, signed),
  )).rejects.toThrow("FINAL_PROVIDER_USAGE_NOT_ACKNOWLEDGED");
  expect(completes).toBe(0);
});

test.each([
  [
    "HARNESS_NOT_INSTALLED",
    ErrorCode.CAPABILITY_UNAVAILABLE,
    "Codex is unavailable",
    "harness_not_installed",
  ],
  [
    "HARNESS_VERSION_UNSUPPORTED",
    ErrorCode.UNSUPPORTED_VERSION,
    "Codex version is unsupported",
    "harness_compatibility_mismatch",
  ],
  [
    "HARNESS_CAPABILITY_MISSING",
    ErrorCode.CAPABILITY_UNAVAILABLE,
    "Codex capability is unavailable",
    "harness_capability_missing",
  ],
] as const)(
  "completes an exact zero-effect %s failure without leaking its cause",
  async (failureCode, publicCode, message, reasonRef) => {
    const signed = signedLease();
    let completedRequest: Uint8Array | undefined;
    const runtime = new ProductionWorkerRuntime({
      workerRef: "worker_local",
      hostSigningKey: ed25519PublicKey(ed25519.publicKey),
      now: () => NOW,
      harness() {
        throw PreEffectHarnessFailure.proven(failureCode);
      },
      channel: channel(signed, [], (request) => { completedRequest = request; }),
    });

    const result = await runtime.execute(
      canonicalProtoBytes(ExecutionLeaseSchema, signed),
    );

    expect(result.agentTurn).toMatchObject({
      terminalStatus: TurnStatus.FAILED,
      error: { code: publicCode, message, retryable: false },
    });
    const detail = result.agentTurn?.error?.details[0];
    expect(detail?.typeUrl).toBe(
      "type.googleapis.com/spaces.v1.HarnessFailureDetail",
    );
    expect(fromBinary(HarnessFailureDetailSchema, detail!.value)).toMatchObject({
      failureReasonRef: reasonRef,
      harnessRef: "harness.test",
      agentSessionUid: "ags_test",
      executionPhaseRef: "discovery",
    });
    expect(result.finalProgressSeq).toBe(0n);
    expect(result.finalLeaseCumulativeUsage).toMatchObject({
      promptTokenCount: 0n,
      completionTokenCount: 0n,
    });
    expect(result.idempotencyKey).toBe(`complete:${signed.executionLeaseUid}`);
    expect(result.resultSha256).toEqual(sha256(canonicalProtoBytes(
      AgentTurnCompletionSchema,
      result.agentTurn!,
    )));
    expect(fromBinary(
      CompleteExecutionLeaseRequestSchema,
      completedRequest!,
    )).toEqual(result);
  },
);

test("an interruption latched before pre-effect classification emits no failed completion", async () => {
  const signed = signedLease();
  let entered!: () => void;
  const harnessEntered = new Promise<void>((resolve) => { entered = resolve; });
  let completes = 0;
  const runtime = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    harness: async (context) => {
      context.registerInterruptionCleanup(
        () => ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED,
      );
      entered();
      await new Promise<void>((resolve) => {
        context.interruptionSignal.addEventListener(
          "abort",
          () => resolve(),
          { once: true },
        );
      });
      throw PreEffectHarnessFailure.proven("HARNESS_VERSION_UNSUPPORTED");
    },
    channel: channel(signed, [], () => { completes += 1; }),
  });
  const execution = runtime.execute(
    canonicalProtoBytes(ExecutionLeaseSchema, signed),
    42n,
  );
  await harnessEntered;
  const control = create(ExecutionLeaseInterruptionSchema, {
    lease: signed,
    state: ExecutionLeaseState.REVOKED,
    reasonRef: "turn_cancelled",
    workerGeneration: 42n,
    forceAt: timestamp("2026-07-16T04:00:05.000Z"),
  });
  await runtime.interrupt(
    42n,
    canonicalProtoBytes(ExecutionLeaseInterruptionSchema, control),
  );
  await expect(execution).rejects.toThrow("EXECUTION_INTERRUPTED");
  expect(completes).toBe(0);
});

test("rejects a structured failure claim after provider session effects", async () => {
  const signed = signedLease();
  const selected = agentSession();
  selected.providerSessionRef = "foreign-thread-existing";
  selected.providerSessionPersistence = AgentProviderSessionPersistence.EPHEMERAL;
  let completes = 0;
  const runtime = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    harness() {
      throw PreEffectHarnessFailure.proven("HARNESS_VERSION_UNSUPPORTED");
    },
    channel: channel(
      signed,
      [],
      () => { completes += 1; },
      materializedContext(),
      selected,
    ),
  });

  await expect(runtime.execute(canonicalProtoBytes(
    ExecutionLeaseSchema,
    signed,
  ))).rejects.toThrow("PRE_EFFECT_FAILURE_PROOF_INVALID");
  expect(completes).toBe(0);
});

test("accepts the Apple-profile P-256/SHA-256 Host signature path", async () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const signed = signedLease({}, pair.privateKey, "p256");
  const runtime = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: p256PublicKey(pair.publicKey),
    now: () => NOW,
    harness: () => ({ text: "p256-ok" }),
    channel: channel(signed),
  });
  await expect(runtime.execute(canonicalProtoBytes(ExecutionLeaseSchema, signed))).resolves.toBeDefined();
});

test("rejects replay before a second harness effect", async () => {
  const signed = signedLease();
  let effects = 0;
  const runtime = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    harness() { effects += 1; return { text: "ok" }; },
    channel: channel(signed),
  });
  const frame = canonicalProtoBytes(ExecutionLeaseSchema, signed);
  await runtime.execute(frame);
  await expect(runtime.execute(frame)).rejects.toThrow("EXECUTION_LEASE_REPLAYED");
  expect(effects).toBe(1);
});

test("rejects signature and digest tampering before consume or harness", async () => {
  for (const lease of [
    create(ExecutionLeaseSchema, { ...signedLease(), turnUid: "trn_tampered" }),
    create(ExecutionLeaseSchema, {
      ...signedLease(),
      authoritySha256: new Uint8Array(32).fill(0xaa),
    }),
    create(ExecutionLeaseSchema, {
      ...signedLease(),
      contextManifestSha256: new Uint8Array(32).fill(0xbb),
    }),
  ]) {
    let effects = 0;
    let consumes = 0;
    const runtime = new ProductionWorkerRuntime({
      workerRef: "worker_local",
      hostSigningKey: ed25519PublicKey(ed25519.publicKey),
      now: () => NOW,
      harness() { effects += 1; return { text: "forbidden" }; },
      channel: {
        exchange() { consumes += 1; throw new Error("unreachable"); },
      },
    });
    await expect(runtime.execute(canonicalProtoBytes(ExecutionLeaseSchema, lease))).rejects.toThrow();
    expect(consumes).toBe(0);
    expect(effects).toBe(0);
  }
});

test("rejects expiry, future issuance, and Worker binding before effects", async () => {
  const cases = [
    signedLease({ expiresAt: timestamp("2026-07-16T03:59:59.000Z") }),
    signedLease({ issuedAt: timestamp("2026-07-16T04:00:01.000Z") }),
    signedLease({ workerRef: "worker_other" }),
  ];
  for (const signed of cases) {
    let effects = 0;
    const runtime = new ProductionWorkerRuntime({
      workerRef: "worker_local",
      hostSigningKey: ed25519PublicKey(ed25519.publicKey),
      now: () => NOW,
      harness() { effects += 1; return { text: "forbidden" }; },
      channel: channel(signed),
    });
    await expect(runtime.execute(canonicalProtoBytes(ExecutionLeaseSchema, signed))).rejects.toThrow();
    expect(effects).toBe(0);
  }
});

test("purpose-closes AGENT_TURN identity and operation fields", async () => {
  const deviations: Partial<ExecutionLease>[] = [
    { purpose: ExecutionLeasePurpose.WORK_PRECHECK },
    { agentSessionUid: undefined },
    { dispatchUid: undefined },
    { turnUid: undefined },
    { workAttemptUid: "wat_test" },
    { bridgeUid: "brg_test" },
    { operationInputSha256: new Uint8Array(32) },
  ];
  for (const deviation of deviations) {
    const signed = signedLease(deviation);
    let effects = 0;
    const runtime = new ProductionWorkerRuntime({
      workerRef: "worker_local",
      hostSigningKey: ed25519PublicKey(ed25519.publicKey),
      now: () => NOW,
      harness() { effects += 1; return { text: "forbidden" }; },
      channel: channel(signed),
    });
    await expect(runtime.execute(canonicalProtoBytes(ExecutionLeaseSchema, signed)))
      .rejects.toThrow("EXECUTION_LEASE_PURPOSE_MISMATCH");
    expect(effects).toBe(0);
  }
});

test("deny-by-default environment rejects a manifest key outside process authority", async () => {
  const manifest = contextManifest(["UNAUTHORIZED"]);
  const signed = signedLease({ contextManifest: manifest });
  let effects = 0;
  const runtime = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    environment: { UNAUTHORIZED: "must-not-pass" },
    harness() { effects += 1; return { text: "forbidden" }; },
    channel: channel(signed),
  });
  await expect(runtime.execute(canonicalProtoBytes(ExecutionLeaseSchema, signed)))
    .rejects.toThrow("EXECUTION_ENVIRONMENT_SCOPE_DEVIATION");
  expect(effects).toBe(0);
});

test("reserved Worker control environment never reaches a harness", async () => {
  const key = "SPACES_CODEX_PROVIDER_HOME";
  const manifest = contextManifest([key]);
  const signed = signedLease({
    contextManifest: manifest,
    authority: authority([key]),
  });
  let effects = 0;
  const runtime = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    environment: { [key]: "/private/provider" },
    harness() { effects += 1; return { text: "forbidden" }; },
    channel: channel(signed),
  });
  await expect(runtime.execute(canonicalProtoBytes(ExecutionLeaseSchema, signed)))
    .rejects.toThrow("EXECUTION_ENVIRONMENT_SCOPE_DEVIATION");
  expect(effects).toBe(0);
});

test("bounds input frames and deterministic output without completing the lease", async () => {
  const signed = signedLease({
    authority: authority(["ALLOWED_VALUE"], 8n),
  });
  let completes = 0;
  const runtime = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    harness() { return { text: "too much output" }; },
    channel: channel(signed, [], () => { completes += 1; }),
  });
  await expect(runtime.execute(canonicalProtoBytes(ExecutionLeaseSchema, signed)))
    .rejects.toThrow("EXECUTION_OUTPUT_LIMIT_EXCEEDED");
  expect(completes).toBe(0);

  const bounded = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    maximumFrameBytes: 8,
    channel: channel(signed),
  });
  await expect(bounded.execute(new Uint8Array(9)))
    .rejects.toThrow("EXECUTION_FRAME_LIMIT_EXCEEDED");
  await expect(bounded.execute(new Uint8Array(1), 0n))
    .rejects.toThrow("INVALID_WORKER_GENERATION");
  await expect(bounded.execute(new Uint8Array(1), 0x1_0000_0000_0000_0000n))
    .rejects.toThrow("INVALID_WORKER_GENERATION");
});

test("a harness failure produces no completion and leaves no retained harness context", async () => {
  const signed = signedLease();
  let retained: HarnessContext | undefined;
  let completes = 0;
  const runtime = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    harness(context) { retained = context; throw new Error("test harness failed"); },
    channel: channel(signed, [], () => { completes += 1; }),
  });
  await expect(runtime.execute(canonicalProtoBytes(ExecutionLeaseSchema, signed)))
    .rejects.toThrow("test harness failed");
  retained = undefined;
  expect(retained).toBeUndefined();
  expect(completes).toBe(0);
});

test("rejects reordered and range-inconsistent materialized context before harness", async () => {
  const cleared = create(ContextManifestSchema, {
    turnUids: ["trn_history", "trn_input"],
    canonicalSha256: new Uint8Array(),
  });
  const manifest = create(ContextManifestSchema, {
    ...cleared,
    canonicalSha256: sha256(canonicalProtoBytes(ContextManifestSchema, cleared)),
  });
  const validTurns = ["trn_history", "trn_input"].map((turnUid) =>
    create(MaterializedTurnSchema, {
      turnUid,
      participantUid: "prt_owner",
      threadUid: "thr_test",
      spaceUid: "spc_test",
    })
  );
  const reordered = create(MaterializedExecutionContextSchema, {
    inputTurnUid: "trn_input",
    turns: [validTurns[1]!, validTurns[0]!],
  });
  const signed = signedLease({
    contextManifest: manifest,
    contextManifestSha256: manifest.canonicalSha256,
    materializedContextSha256: sha256(
      canonicalProtoBytes(MaterializedExecutionContextSchema, reordered),
    ),
  });
  let effects = 0;
  const runtime = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    harness() { effects += 1; return { text: "forbidden" }; },
    channel: channel(signed, [], undefined, reordered),
  });

  await expect(runtime.execute(canonicalProtoBytes(ExecutionLeaseSchema, signed)))
    .rejects.toThrow("EXECUTION_CONTEXT_BINDING_MISMATCH");
  expect(effects).toBe(0);
});

test("reconciles acknowledged add and delta progress with an explicit final snapshot", async () => {
  const signed = signedLease();
  let completed: MessageShape<typeof CompleteExecutionLeaseRequestSchema> | undefined;
  let currentSession = agentSession();
  const channel: WorkerLeaseChannel = {
    exchange(bytes) {
      const request = fromBinary(WorkerLeaseExchangeRequestSchema, bytes);
      switch (request.request.case) {
        case "consume":
          return canonicalProtoBytes(WorkerLeaseExchangeResponseSchema, create(
            WorkerLeaseExchangeResponseSchema,
            { response: { case: "consume", value: create(ConsumeExecutionLeaseResponseSchema, {
              lease: signed,
              consumedAt: timestamp("2026-07-16T04:00:00.000Z"),
              state: ExecutionLeaseState.CONSUMED,
              agentSession: currentSession,
              materializedContext: materializedContext(),
              acknowledgedTurn: acknowledgedTurn(),
            }) } },
          ));
        case "bindProvider": {
          const bound = agentSession();
          bound.providerSessionRef = request.request.value.providerSessionRef;
          bound.providerSessionPersistence =
            request.request.value.providerSessionPersistence;
          currentSession = bound;
          return canonicalProtoBytes(WorkerLeaseExchangeResponseSchema, create(
            WorkerLeaseExchangeResponseSchema,
            { response: { case: "bindProvider", value: create(
              BindAgentSessionProviderResponseSchema,
              { agentSession: bound },
            ) } },
          ));
        }
        case "reportProgress":
          return canonicalProtoBytes(WorkerLeaseExchangeResponseSchema, create(
            WorkerLeaseExchangeResponseSchema,
            { response: { case: "reportProgress", value: create(
              ReportAgentTurnProgressResponseSchema,
              { acknowledgedProgressSeq: request.request.value.progressSeq, acknowledgedAt: timestamp("2026-07-16T04:00:00.000Z") },
            ) } },
          ));
        case "complete":
          completed = request.request.value;
          return canonicalProtoBytes(WorkerLeaseExchangeResponseSchema, create(
            WorkerLeaseExchangeResponseSchema,
            { response: { case: "complete", value: create(
              CompleteExecutionLeaseResponseSchema,
              completionResponse(signed, request.request.value, currentSession),
            ) } },
          ));
        default:
          throw new Error("unexpected exchange");
      }
    },
  };
  const finalPart = create(ContentPartSchema, {
    part: { case: "text", value: create(TextPartSchema, { text: "hello world" }) },
  });
  const runtime = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    channel,
    async harness(context) {
      await context.bindAgentSessionProvider(
        "foreign-thread",
        "bind-one",
        AgentProviderSessionPersistence.EPHEMERAL,
      );
      await context.reportProgress(create(AgentTurnProgressSchema, {
        progress: { case: "partAdded", value: create(TurnPartAddedSchema, {
          turnUid: "trn_test",
          partIndex: 0,
          part: create(ContentPartSchema, {
            part: { case: "text", value: create(TextPartSchema, { text: "hello" }) },
          }),
        }) },
      }));
      await context.reportProgress(create(AgentTurnProgressSchema, {
        progress: { case: "partDelta", value: create(TurnPartDeltaSchema, {
          turnUid: "trn_test",
          partIndex: 0,
          appendText: " world",
        }) },
      }));
      return { text: "hello world", finalParts: [finalPart] };
    },
  });

  await runtime.execute(canonicalProtoBytes(ExecutionLeaseSchema, signed));
  expect(completed?.finalProgressSeq).toBe(2n);
  expect(completed?.agentTurn?.finalParts).toEqual([finalPart]);
});

test("rejects provider binding acknowledgements that change persistent profile truth", async () => {
  for (const mutate of [
    (bound: ReturnType<typeof agentSession>) => {
      bound.providerSessionPersistence = AgentProviderSessionPersistence.EPHEMERAL;
      bound.providerStateRef = undefined;
    },
    (bound: ReturnType<typeof agentSession>) => {
      bound.providerStateRef = "spaces.provider-state.changed.v1";
    },
  ]) {
    const signed = signedLease();
    const selected = agentSession();
    selected.providerSessionPersistence = AgentProviderSessionPersistence.PERSISTENT;
    selected.providerStateRef = "spaces.provider-state.test.v1";
    let exchanges = 0;
    const mismatchingChannel: WorkerLeaseChannel = {
      exchange(bytes) {
        exchanges += 1;
        const request = fromBinary(WorkerLeaseExchangeRequestSchema, bytes);
        if (request.request.case === "consume") {
          return canonicalProtoBytes(WorkerLeaseExchangeResponseSchema, create(
            WorkerLeaseExchangeResponseSchema,
            { response: { case: "consume", value: create(
              ConsumeExecutionLeaseResponseSchema,
              {
                lease: signed,
                consumedAt: timestamp("2026-07-16T04:00:00.000Z"),
                state: ExecutionLeaseState.CONSUMED,
                agentSession: selected,
                materializedContext: materializedContext(),
                acknowledgedTurn: acknowledgedTurn(),
              },
            ) } },
          ));
        }
        if (request.request.case === "bindProvider") {
          const bound = create(AgentSessionSchema, {
            ...selected,
            providerSessionRef: request.request.value.providerSessionRef,
          });
          mutate(bound);
          return canonicalProtoBytes(WorkerLeaseExchangeResponseSchema, create(
            WorkerLeaseExchangeResponseSchema,
            { response: { case: "bindProvider", value: create(
              BindAgentSessionProviderResponseSchema,
              { agentSession: bound },
            ) } },
          ));
        }
        throw new Error("unexpected exchange");
      },
    };
    const runtime = new ProductionWorkerRuntime({
      workerRef: "worker_local",
      hostSigningKey: ed25519PublicKey(ed25519.publicKey),
      now: () => NOW,
      channel: mismatchingChannel,
      async harness(context) {
        await context.bindAgentSessionProvider(
          "foreign-thread",
          "bind-persistent",
          AgentProviderSessionPersistence.PERSISTENT,
        );
        return { text: "must not complete" };
      },
    });

    await expect(
      runtime.execute(canonicalProtoBytes(ExecutionLeaseSchema, signed)),
    ).rejects.toThrow("PROVIDER_SESSION_BINDING_MISMATCH");
    expect(exchanges).toBe(2);
  }
});

test("binds the native Codex profile to the consumed durable session before harness effects", async () => {
  const signed = signedLease();
  const persistentCodex = agentSession();
  persistentCodex.harnessRef = "openai.codex-app-server";
  persistentCodex.providerRef = "openai";
  persistentCodex.providerSessionPersistence =
    AgentProviderSessionPersistence.PERSISTENT;
  persistentCodex.providerStateRef = CODEX_PERSISTENT_PROVIDER_STATE_REF;
  const persistentClaude = agentSession();
  persistentClaude.harnessRef = "anthropic.claude-code";
  persistentClaude.providerRef = "anthropic";
  persistentClaude.providerSessionPersistence = AgentProviderSessionPersistence.PERSISTENT;
  persistentClaude.providerStateRef = CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF;

  for (const [session, nativeProviderStateRef] of [
    [persistentCodex, "spaces.provider-state.codex.changed.v1"],
    [persistentCodex, undefined],
    [persistentClaude, undefined],
  ] as const) {
    let effects = 0;
    const runtime = new ProductionWorkerRuntime({
      workerRef: "worker_local",
      hostSigningKey: ed25519PublicKey(ed25519.publicKey),
      now: () => NOW,
      channel: channel(signed, [], undefined, materializedContext(), session),
      ...(nativeProviderStateRef === undefined ? {} : {
        nativeProviderStateRefs: { "openai.codex-app-server": nativeProviderStateRef },
      }),
      harness() {
        effects += 1;
        return { text: "must not run" };
      },
    });
    await expect(runtime.execute(
      canonicalProtoBytes(ExecutionLeaseSchema, signed),
    )).rejects.toThrow(
      nativeProviderStateRef === undefined
        ? "NATIVE_PROVIDER_PROFILE_MISMATCH"
        : "NATIVE_PROVIDER_PROFILE_INVALID",
    );
    expect(effects).toBe(0);
  }

  let reached = 0;
  const matching = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    nativeProviderStateRefs: { "openai.codex-app-server": CODEX_PERSISTENT_PROVIDER_STATE_REF },
    channel: channel(signed, [], undefined, materializedContext(), persistentCodex),
    harness() {
      reached += 1;
      throw new Error("MATCHING_NATIVE_PROFILE_REACHED_HARNESS");
    },
  });
  await expect(matching.execute(
    canonicalProtoBytes(ExecutionLeaseSchema, signed),
  )).rejects.toThrow("MATCHING_NATIVE_PROFILE_REACHED_HARNESS");
  expect(reached).toBe(1);

  const ordinary = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    nativeProviderStateRefs: { "openai.codex-app-server": CODEX_PERSISTENT_PROVIDER_STATE_REF },
    channel: channel(signed),
    harness() {
      throw new Error("must not run");
    },
  });
  await expect(ordinary.execute(
    canonicalProtoBytes(ExecutionLeaseSchema, signed),
  )).rejects.toThrow("NATIVE_PROVIDER_PROFILE_MISMATCH");
});

test("rejects a consumed Turn binding from a different persistent profile", async () => {
  const signed = signedLease({ predecessorExecutionLeaseUid: "exl_predecessor" });
  const selected = agentSession();
  selected.providerSessionRef = "foreign-thread";
  selected.providerSessionPersistence = AgentProviderSessionPersistence.PERSISTENT;
  selected.providerStateRef = "spaces.provider-state.test.v1";
  let effects = 0;
  const runtime = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    harness() {
      effects += 1;
      return { text: "must not run" };
    },
    channel: {
      exchange(bytes) {
        const request = fromBinary(WorkerLeaseExchangeRequestSchema, bytes);
        if (request.request.case !== "consume") throw new Error("unexpected exchange");
        return canonicalProtoBytes(WorkerLeaseExchangeResponseSchema, create(
          WorkerLeaseExchangeResponseSchema,
          { response: { case: "consume", value: create(
            ConsumeExecutionLeaseResponseSchema,
            {
              lease: signed,
              consumedAt: timestamp("2026-07-16T04:00:00.000Z"),
              state: ExecutionLeaseState.CONSUMED,
              agentSession: selected,
              materializedContext: materializedContext(),
              acknowledgedTurn: acknowledgedTurn(),
              providerTurnBinding: create(AgentTurnProviderBindingSchema, {
                turnUid: signed.turnUid!,
                agentSessionUid: signed.agentSessionUid!,
                providerSessionRef: selected.providerSessionRef!,
                providerTurnRef: "foreign-turn",
                providerSessionPersistence:
                  AgentProviderSessionPersistence.PERSISTENT,
                providerStateRef: "spaces.provider-state.changed.v1",
                establishingExecutionLeaseUid: "exl_predecessor",
                boundAt: timestamp("2026-07-16T04:00:00.000Z"),
              }),
            },
          ) } },
        ));
      },
    },
  });

  await expect(
    runtime.execute(canonicalProtoBytes(ExecutionLeaseSchema, signed)),
  ).rejects.toThrow("PROVIDER_TURN_BINDING_MISMATCH");
  expect(effects).toBe(0);
});

test("the exact signed acceptance option crashes after consume and before harness effect", async () => {
  const value = new TextEncoder().encode("true");
  const cleared = create(ContextManifestSchema, {
    turnUids: ["trn_input"],
    environmentKeyRefs: ["ALLOWED_VALUE"],
    harnessOptions: [create(HarnessOptionSchema, {
      optionRef: "spaces.acceptance.crash-after-consume.v1",
      mediaTypeRef: "application/json",
      canonicalValue: value,
      valueSha256: sha256(value),
    })],
    canonicalSha256: new Uint8Array(),
  });
  const manifest = create(ContextManifestSchema, {
    ...cleared,
    canonicalSha256: sha256(canonicalProtoBytes(ContextManifestSchema, cleared)),
  });
  const signed = signedLease({ contextManifest: manifest });
  let effects = 0;
  let completes = 0;
  const runtime = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    harness: async (context) => {
      const result = await createProductionHarnessDispatcher()(context);
      effects += 1;
      return result;
    },
    channel: channel(signed, [], () => { completes += 1; }, materializedContext(), acceptanceSession()),
  });

  await expect(runtime.execute(canonicalProtoBytes(ExecutionLeaseSchema, signed)))
    .rejects.toThrow("ACCEPTANCE_CRASH_AFTER_CONSUME");
  expect(effects).toBe(0);
  expect(completes).toBe(0);
});

test("the inherited length-prefixed production entrypoint completes and closes cleanly", async () => {
  const current = new Date();
  const signed = signedLease({
    issuedAt: timestamp(new Date(current.getTime() - 60_000).toISOString()),
    expiresAt: timestamp(new Date(current.getTime() + 60_000).toISOString()),
  });
  const publicKey = ed25519PublicKey(ed25519.publicKey);
  const child = Bun.spawn(
    [process.execPath, new URL("./production-entrypoint.ts", import.meta.url).pathname],
    {
      cwd: new URL("../../", import.meta.url).pathname,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        SPACES_WORKER_REF: "worker_local",
        SPACES_WORKER_GENERATION: "42",
        SPACES_HOST_SIGNING_ALGORITHM: "ed25519",
        SPACES_HOST_PUBLIC_KEY_HEX: Buffer.from(publicKey.publicKey).toString("hex"),
        AMBIENT_SECRET: "not-authorized",
        ALLOWED_VALUE: "visible",
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const stdout = new FrameReader(child.stdout.getReader());
  child.stdin.write(frame(canonicalProtoBytes(ExecutionLeaseSchema, signed)));
  child.stdin.flush();

  const consumeExchange = fromBinary(WorkerLeaseExchangeRequestSchema, await stdout.read());
  expect(consumeExchange.request.case).toBe("consume");
  const consume = consumeExchange.request.value!;
  expect(consume.executionLeaseUid).toBe("exl_test");
  child.stdin.write(frame(canonicalProtoBytes(WorkerLeaseExchangeResponseSchema, create(
    WorkerLeaseExchangeResponseSchema,
    { response: { case: "consume", value: create(ConsumeExecutionLeaseResponseSchema, {
      lease: signed,
      consumedAt: timestamp("2026-07-16T04:00:00.000Z"),
      state: ExecutionLeaseState.CONSUMED,
      agentSession: acceptanceSession(),
      materializedContext: materializedContext(),
      acknowledgedTurn: acknowledgedTurn(),
    }) } },
  ))));
  child.stdin.flush();

  const completeExchange = fromBinary(WorkerLeaseExchangeRequestSchema, await stdout.read());
  expect(completeExchange.request.case).toBe("complete");
  if (completeExchange.request.case !== "complete") throw new Error("missing complete request");
  const complete = completeExchange.request.value!;
  expect(complete.executionLeaseUid).toBe("exl_test");
  expect(complete.agentTurn?.terminalStatus).toBe(3);
  child.stdin.write(frame(canonicalProtoBytes(WorkerLeaseExchangeResponseSchema, create(
    WorkerLeaseExchangeResponseSchema,
    { response: { case: "complete", value: create(
      CompleteExecutionLeaseResponseSchema,
      completionResponse(signed, complete, acceptanceSession()),
    ) } },
  ))));
  child.stdin.end();

  expect(await child.exited).toBe(0);
  expect(await new Response(child.stderr).text()).toBe("");
  expect(await stdout.done()).toBe(true);
});

test("the production entrypoint rejects a partial native provider profile before reading a lease", async () => {
  const publicKey = ed25519PublicKey(ed25519.publicKey);
  const child = Bun.spawn(
    [process.execPath, new URL("./production-entrypoint.ts", import.meta.url).pathname],
    {
      cwd: new URL("../../", import.meta.url).pathname,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        SPACES_WORKER_REF: "worker_local",
        SPACES_WORKER_GENERATION: "42",
        SPACES_HOST_SIGNING_ALGORITHM: "ed25519",
        SPACES_HOST_PUBLIC_KEY_HEX: Buffer.from(publicKey.publicKey).toString("hex"),
        SPACES_CODEX_PROVIDER_STATE_REF: CODEX_PERSISTENT_PROVIDER_STATE_REF,
        SPACES_CODEX_PROVIDER_HOME: "/private/provider",
        SPACES_CODEX_EXECUTABLE:
          "/Applications/ChatGPT.app/Contents/Resources/codex",
        TMPDIR: "/private/provider/tmp",
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  child.stdin.end();
  expect(await child.exited).toBe(1);
  expect(await new Response(child.stderr).text()).toBe(
    "WORKER_PROVIDER_PROFILE_INVALID\n",
  );
});

function signedLease(
  overrides: Partial<ExecutionLease> = {},
  privateKey: KeyObject = ed25519.privateKey,
  algorithm: "ed25519" | "p256" = "ed25519",
): ExecutionLease {
  const manifest = overrides.contextManifest ?? contextManifest(["ALLOWED_VALUE"]);
  const executionAuthority = overrides.authority ?? authority(["ALLOWED_VALUE"]);
  const context = materializedContext();
  // Spread only lease fields: the message envelope keys must not enter the init shape.
  const { $typeName: _typeName, $unknown: _unknown, ...leaseOverrides } = overrides;
  const unsigned = create(ExecutionLeaseSchema, {
    executionLeaseUid: "exl_test",
    workerRef: "worker_local",
    principalUid: "pri_test",
    participantUid: "prt_test",
    agentSessionUid: "ags_test",
    dispatchUid: "dsp_test",
    turnUid: "trn_test",
    executionProfile: ExecutionProfile.NATIVE,
    contextManifestSha256: manifest.canonicalSha256,
    nonce: new Uint8Array(32).fill(0x44),
    issuedAt: timestamp("2026-07-16T03:59:00.000Z"),
    expiresAt: timestamp("2026-07-16T04:01:00.000Z"),
    contextManifest: manifest,
    authority: executionAuthority,
    authoritySha256: sha256(canonicalProtoBytes(ExecutionAuthoritySchema, executionAuthority)),
    authorizingGrantUids: ["grt_test"],
    purpose: ExecutionLeasePurpose.AGENT_TURN,
    materializedContextSha256: sha256(
      canonicalProtoBytes(MaterializedExecutionContextSchema, context),
    ),
    ...leaseOverrides,
    hostSignature: new Uint8Array(),
  });
  const payload = concat(DOMAIN, canonicalProtoBytes(ExecutionLeaseSchema, unsigned));
  const signature = algorithm === "ed25519"
    ? sign(null, payload, privateKey)
    : sign("sha256", payload, { key: privateKey, dsaEncoding: "ieee-p1363" });
  return create(ExecutionLeaseSchema, { ...unsigned, hostSignature: signature });
}

function contextManifest(environmentKeyRefs: string[]) {
  const cleared = create(ContextManifestSchema, {
    turnUids: ["trn_input"],
    environmentKeyRefs,
    canonicalSha256: new Uint8Array(),
  });
  return create(ContextManifestSchema, {
    ...cleared,
    canonicalSha256: sha256(canonicalProtoBytes(ContextManifestSchema, cleared)),
  });
}

function authority(environmentKeyRefs: string[], maximumOutputBytes?: bigint) {
  return create(ExecutionAuthoritySchema, {
    process: { environmentKeyRefs },
    resources: {
      maximumContextBytes: 4_096n,
      ...(maximumOutputBytes === undefined ? {} : { maximumOutputBytes }),
    },
  });
}

function channel(
  signed: ExecutionLease,
  events: string[] = [],
  completed?: (request: Uint8Array) => void,
  context = materializedContext(),
  session = agentSession(),
): WorkerLeaseChannel {
  return {
    exchange(request) {
      const exchange = fromBinary(WorkerLeaseExchangeRequestSchema, request);
      if (exchange.request.case === "consume") {
      events.push("consume");
      const decoded = exchange.request.value;
      expect(decoded.executionLeaseUid).toBe(signed.executionLeaseUid);
      expect(decoded.workerRef).toBe(signed.workerRef);
      expect(decoded.nonce).toEqual(signed.nonce);
      expect(decoded.hostSignature).toEqual(signed.hostSignature);
      return canonicalProtoBytes(WorkerLeaseExchangeResponseSchema, create(
        WorkerLeaseExchangeResponseSchema,
        { response: { case: "consume", value: create(ConsumeExecutionLeaseResponseSchema, {
          lease: signed,
          consumedAt: timestamp("2026-07-16T04:00:00.000Z"),
          state: ExecutionLeaseState.CONSUMED,
          agentSession: session,
          materializedContext: context,
          acknowledgedTurn: acknowledgedTurn(),
        }) } },
      ));
      }
      if (exchange.request.case !== "complete") throw new Error("unexpected exchange");
      events.push("complete");
      completed?.(canonicalProtoBytes(CompleteExecutionLeaseRequestSchema, exchange.request.value));
      return canonicalProtoBytes(WorkerLeaseExchangeResponseSchema, create(
        WorkerLeaseExchangeResponseSchema,
        { response: { case: "complete", value: create(
          CompleteExecutionLeaseResponseSchema,
          completionResponse(signed, exchange.request.value, session),
        ) } },
      ));
    },
  };
}

function completionResponse(
  signed: ExecutionLease,
  request: MessageShape<typeof CompleteExecutionLeaseRequestSchema>,
  runningSession: ReturnType<typeof agentSession>,
) {
  const completion = request.agentTurn!;
  const turn = acknowledgedTurn();
  turn.status = completion.terminalStatus;
  turn.parts = completion.finalParts.map((part) => clone(ContentPartSchema, part));
  turn.error = completion.error === undefined
    ? undefined
    : clone(ErrorSchema, completion.error);
  turn.usage = clone(TurnUsageSchema, request.finalLeaseCumulativeUsage!);
  const readySession = clone(AgentSessionSchema, runningSession);
  readySession.state = AgentSessionState.READY;
  readySession.lastError = undefined;
  return {
    lease: signed,
    state: ExecutionLeaseState.COMPLETED,
    turn,
    agentSession: readySession,
    committedSpaceLedgerSeq: 9n,
  };
}

function agentSession() {
  return create(AgentSessionSchema, {
    agentSessionUid: "ags_test",
    agentUid: "agt_test",
    participantUid: "prt_test",
    spaceUid: "spc_test",
    threadUid: "thr_test",
    harnessRef: "harness.test",
    providerRef: "provider.test",
    modelRef: "model.test",
    state: AgentSessionState.RUNNING,
    createdAt: timestamp("2026-07-16T03:59:00.000Z"),
    updatedAt: timestamp("2026-07-16T04:00:00.000Z"),
  });
}

function acceptanceSession() {
  const session = agentSession();
  session.harnessRef = "harness.acceptance";
  session.providerRef = "provider.acceptance";
  session.modelRef = "model.acceptance";
  return session;
}

function materializedContext() {
  return create(MaterializedExecutionContextSchema, {
    inputTurnUid: "trn_input",
    turns: [create(MaterializedTurnSchema, {
      turnUid: "trn_input",
      participantUid: "prt_owner",
      threadUid: "thr_test",
      spaceUid: "spc_test",
    })],
  });
}

function acknowledgedTurn() {
  return create(TurnSchema, {
    turnUid: "trn_test",
    spaceUid: "spc_test",
    threadUid: "thr_test",
    participantUid: "prt_test",
    dispatchUid: "dsp_test",
    rootTurnUid: "trn_input",
    status: TurnStatus.RUNNING,
    createdAt: timestamp("2026-07-16T03:59:00.000Z"),
    startedAt: timestamp("2026-07-16T04:00:00.000Z"),
  });
}

function timestamp(iso: string) {
  const milliseconds = Date.parse(iso);
  return create(TimestampSchema, {
    seconds: BigInt(Math.floor(milliseconds / 1000)),
    nanos: (milliseconds % 1000) * 1_000_000,
  });
}

function ed25519PublicKey(key: KeyObject): PublicSigningKey {
  const der = key.export({ format: "der", type: "spki" });
  return create(PublicSigningKeySchema, {
    algorithm: SigningAlgorithm.ED25519,
    publicKey: der.subarray(der.byteLength - 32),
  });
}

function p256PublicKey(key: KeyObject): PublicSigningKey {
  const jwk = key.export({ format: "jwk" });
  if (jwk.x === undefined || jwk.y === undefined) throw new Error("missing P-256 coordinates");
  return create(PublicSigningKeySchema, {
    algorithm: SigningAlgorithm.P256_SHA256,
    publicKey: concat(Uint8Array.of(4), base64Url(jwk.x), base64Url(jwk.y)),
  });
}

function base64Url(value: string): Uint8Array {
  return Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

function sha256(bytes: Uint8Array): Uint8Array {
  return createHash("sha256").update(bytes).digest();
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function concat(...values: readonly Uint8Array[]): Uint8Array {
  return Buffer.concat(values.map((value) => Buffer.from(value)));
}

function frame(payload: Uint8Array): Uint8Array {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.byteLength);
  return concat(header, payload);
}

class FrameReader {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  #pending: Uint8Array = new Uint8Array();

  constructor(reader: ReadableStreamDefaultReader<Uint8Array>) {
    this.#reader = reader;
  }

  async read(): Promise<Uint8Array> {
    const header = await this.#exactly(4);
    const length = Buffer.from(header).readUInt32BE(0);
    return this.#exactly(length);
  }

  async done(): Promise<boolean> {
    if (this.#pending.byteLength !== 0) return false;
    return (await this.#reader.read()).done;
  }

  async #exactly(length: number): Promise<Uint8Array> {
    while (this.#pending.byteLength < length) {
      const next = await this.#reader.read();
      if (next.done) throw new Error("unexpected worker stdout EOF");
      this.#pending = concat(this.#pending, next.value);
    }
    const result = this.#pending.slice(0, length);
    this.#pending = this.#pending.slice(length);
    return result;
  }
}

// ---- Agent-Turn Ask fail-closed response validation -----------------------
// The Host holds the Turn across an Ask, so a malformed or mis-bound Ask
// response must stop the harness rather than resume it on unverified truth.

interface AskExchangeOverrides {
  readonly prepared?: (
    prepared: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>,
  ) => void;
  readonly acknowledgement?: (
    acknowledgement: MessageShape<
      typeof AcknowledgeAgentTurnAskResolutionResponseSchema
    >,
  ) => void;
  readonly preparedResponse?: () => Uint8Array;
}

const ASK_DELIVERY_SHA256 = new Uint8Array(32).fill(0x7a);
const ASK_RUNTIME_BINDING_SHA256 = new Uint8Array(32).fill(0x7b);

function askIntent() {
  return create(AgentTurnAskIntentSchema, {
    kind: AskKind.QUESTION,
    prompt: "Which recovery path should this agent use?",
    allowsFreeText: true,
  });
}

function preparedAskResolution(signed: ExecutionLease) {
  return create(PreparedAgentTurnAskResolutionSchema, {
    askUid: "ask_test",
    executionLeaseUid: signed.executionLeaseUid,
    workerGeneration: 1n,
    state: AskState.ANSWERED,
    resolution: create(AskResolutionSchema, {
      outcome: {
        case: "answer",
        value: create(AskAnswerSchema, {
          selectedOptionKey: "cold_snapshot",
          answeringParticipantUid: "prt_owner",
          committedMode: AnswerCommitMode.IN_PLACE,
        }),
      },
      resolvedAt: timestamp("2026-07-16T04:00:10.000Z"),
    }),
    committedMode: AnswerCommitMode.IN_PLACE,
    runtimeBindingSha256: ASK_RUNTIME_BINDING_SHA256,
    deliverySha256: ASK_DELIVERY_SHA256,
    preparedAt: timestamp("2026-07-16T04:00:10.000Z"),
  });
}

function answeredAsk(signed: ExecutionLease, session = agentSession()) {
  return create(AskSchema, {
    askUid: "ask_test",
    spaceUid: session.spaceUid,
    threadUid: session.threadUid,
    turnUid: signed.turnUid,
    dispatchUid: signed.dispatchUid,
    askingParticipantUid: signed.participantUid,
    kind: AskKind.QUESTION,
    state: AskState.ANSWERED,
    prompt: "Which recovery path should this agent use?",
    commitMode: AnswerCommitMode.IN_PLACE,
    resolution: preparedAskResolution(signed).resolution,
    createdAt: timestamp("2026-07-16T04:00:05.000Z"),
  });
}

/** A channel whose Ask exchange succeeds unless a mutation makes it malformed. */
function askChannel(
  signed: ExecutionLease,
  overrides: AskExchangeOverrides = {},
  session = agentSession(),
): WorkerLeaseChannel {
  return {
    exchange(request) {
      const exchange = fromBinary(WorkerLeaseExchangeRequestSchema, request);
      if (exchange.request.case === "consume") {
        return canonicalProtoBytes(
          WorkerLeaseExchangeResponseSchema,
          create(WorkerLeaseExchangeResponseSchema, {
            response: {
              case: "consume",
              value: create(ConsumeExecutionLeaseResponseSchema, {
                lease: signed,
                consumedAt: timestamp("2026-07-16T04:00:00.000Z"),
                state: ExecutionLeaseState.CONSUMED,
                agentSession: session,
                materializedContext: materializedContext(),
                acknowledgedTurn: acknowledgedTurn(),
              }),
            },
          }),
        );
      }
      if (exchange.request.case === "requestAsk") {
        if (overrides.preparedResponse !== undefined) {
          return overrides.preparedResponse();
        }
        const prepared = preparedAskResolution(signed);
        overrides.prepared?.(prepared);
        return canonicalProtoBytes(
          WorkerLeaseExchangeResponseSchema,
          create(WorkerLeaseExchangeResponseSchema, {
            response: {
              case: "requestAsk",
              value: create(RequestAgentTurnAskResponseSchema, {
                preparedResolution: prepared,
              }),
            },
          }),
        );
      }
      if (exchange.request.case === "acknowledgeAskResolution") {
        const acknowledgement = create(
          AcknowledgeAgentTurnAskResolutionResponseSchema,
          {
            ask: answeredAsk(signed, session),
            agentSession: session,
            committedSpaceLedgerSeq: 11n,
            acknowledgedAt: timestamp("2026-07-16T04:00:11.000Z"),
          },
        );
        overrides.acknowledgement?.(acknowledgement);
        return canonicalProtoBytes(
          WorkerLeaseExchangeResponseSchema,
          create(WorkerLeaseExchangeResponseSchema, {
            response: {
              case: "acknowledgeAskResolution",
              value: acknowledgement,
            },
          }),
        );
      }
      if (exchange.request.case !== "complete") {
        throw new Error(`unexpected exchange ${exchange.request.case}`);
      }
      return canonicalProtoBytes(
        WorkerLeaseExchangeResponseSchema,
        create(WorkerLeaseExchangeResponseSchema, {
          response: {
            case: "complete",
            value: create(
              CompleteExecutionLeaseResponseSchema,
              completionResponse(signed, exchange.request.value, session),
            ),
          },
        }),
      );
    },
  };
}

/** Runs one Ask-raising harness and reports whether the harness resumed. */
async function runAskHarness(
  overrides: AskExchangeOverrides = {},
): Promise<{ resumed: boolean; result: Promise<unknown> }> {
  const signed = signedLease();
  const state = { resumed: false };
  const runtime = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    async harness(context) {
      await context.requestAsk!(askIntent(), "ask:one");
      // Reached only when every fail-closed check accepted the response.
      state.resumed = true;
      return { text: "ask complete" };
    },
    channel: askChannel(signed, overrides),
  });
  const result = runtime.execute(canonicalProtoBytes(ExecutionLeaseSchema, signed));
  return { resumed: state.resumed, result };
}

test("an exact Agent-Turn Ask response resumes the harness", async () => {
  const signed = signedLease();
  let resumed = false;
  let observed: RequestAgentTurnAskResponse | undefined;
  const runtime = new ProductionWorkerRuntime({
    workerRef: "worker_local",
    hostSigningKey: ed25519PublicKey(ed25519.publicKey),
    now: () => NOW,
    async harness(context) {
      observed = await context.requestAsk!(askIntent(), "ask:one");
      resumed = true;
      return { text: "ask complete" };
    },
    channel: askChannel(signed),
  });

  await runtime.execute(canonicalProtoBytes(ExecutionLeaseSchema, signed));

  expect(resumed).toBe(true);
  expect(observed?.preparedResolution?.askUid).toBe("ask_test");
  expect(observed?.preparedResolution?.state).toBe(AskState.ANSWERED);
});

test.each([
  ["an empty ask uid", (p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>) => {
    p.askUid = "";
  }],
  ["a foreign execution lease", (p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>) => {
    p.executionLeaseUid = "exl_other";
  }],
  ["a mismatched worker generation", (p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>) => {
    p.workerGeneration = 2n;
  }],
  ["a short delivery digest", (p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>) => {
    p.deliverySha256 = new Uint8Array(16).fill(0x7a);
  }],
  ["a short runtime binding digest", (p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>) => {
    p.runtimeBindingSha256 = new Uint8Array(8).fill(0x7b);
  }],
  ["a non-final pending state", (p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>) => {
    p.state = AskState.PENDING;
  }],
  ["an unspecified state", (p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>) => {
    p.state = AskState.UNSPECIFIED;
  }],
  ["a missing resolution", (p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>) => {
    p.resolution = undefined;
  }],
  ["a missing resolved_at", (p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>) => {
    p.resolution!.resolvedAt = undefined;
  }],
  ["a missing prepared_at", (p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>) => {
    p.preparedAt = undefined;
  }],
  ["an untyped ask uid", (p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>) => {
    p.askUid = "trn_test";
  }],
  ["a bare ask uid prefix", (p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>) => {
    p.askUid = "ask_";
  }],
  ["a fork-resume committed mode", (p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>) => {
    p.committedMode = AnswerCommitMode.FORK_RESUME;
  }],
  ["an unspecified committed mode", (p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>) => {
    p.committedMode = AnswerCommitMode.UNSPECIFIED;
  }],
  ["an ANSWERED state carrying an expiry outcome", (
    p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>,
  ) => {
    p.resolution!.outcome = {
      case: "expiry",
      value: create(AskExpirySchema, { appliedDefaultOptionKey: "cold_snapshot" }),
    };
  }],
  ["an EXPIRED state carrying an answer outcome", (
    p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>,
  ) => {
    p.state = AskState.EXPIRED;
  }],
  ["a CANCELLED state carrying an answer outcome", (
    p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>,
  ) => {
    p.state = AskState.CANCELLED;
  }],
  ["an empty resolution outcome", (
    p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>,
  ) => {
    p.resolution!.outcome = { case: undefined };
  }],
  ["an answer whose committed mode contradicts the prepared mode", (
    p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>,
  ) => {
    (p.resolution!.outcome.value as MessageShape<typeof AskAnswerSchema>).committedMode =
      AnswerCommitMode.FORK_RESUME;
  }],
  ["a resolved_at before prepared_at", (
    p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>,
  ) => {
    p.resolution!.resolvedAt = timestamp("2026-07-16T03:59:30.000Z");
  }],
  ["a negative prepared_at", (
    p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>,
  ) => {
    p.preparedAt = create(TimestampSchema, { seconds: -1n, nanos: 0 });
  }],
  ["an out-of-range prepared_at nanos", (
    p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>,
  ) => {
    p.preparedAt = create(TimestampSchema, { seconds: 1n, nanos: 1_000_000_000 });
  }],
  ["an out-of-range resolved_at nanos", (
    p: MessageShape<typeof PreparedAgentTurnAskResolutionSchema>,
  ) => {
    p.resolution!.resolvedAt = create(TimestampSchema, { seconds: 1n, nanos: -1 });
  }],
])("a prepared Ask response with %s fails closed", async (_label, mutate) => {
  const run = await runAskHarness({ prepared: mutate });
  await expect(run.result).rejects.toThrow("INVALID_AGENT_TURN_ASK_RESPONSE");
  expect(run.resumed).toBe(false);
});

test("an Ask acknowledged under a different uid than prepared fails closed", async () => {
  // The prepared resolution is well formed, so only acknowledgement identity
  // can catch the Host acknowledging some other Ask.
  const run = await runAskHarness({
    prepared: (prepared) => {
      prepared.askUid = "ask_other";
    },
  });
  await expect(run.result).rejects.toThrow(
    "INVALID_AGENT_TURN_ASK_ACKNOWLEDGEMENT",
  );
  expect(run.resumed).toBe(false);
});

test("a prepared Ask response with no prepared resolution fails closed", async () => {
  const run = await runAskHarness({
    preparedResponse: () =>
      canonicalProtoBytes(
        WorkerLeaseExchangeResponseSchema,
        create(WorkerLeaseExchangeResponseSchema, {
          response: {
            case: "requestAsk",
            value: create(RequestAgentTurnAskResponseSchema, {}),
          },
        }),
      ),
  });
  await expect(run.result).rejects.toThrow("INVALID_AGENT_TURN_ASK_RESPONSE");
  expect(run.resumed).toBe(false);
});

test("a mis-cased Ask response fails closed", async () => {
  const signed = signedLease();
  const run = await runAskHarness({
    preparedResponse: () =>
      canonicalProtoBytes(
        WorkerLeaseExchangeResponseSchema,
        create(WorkerLeaseExchangeResponseSchema, {
          response: {
            case: "acknowledgeAskResolution",
            value: create(AcknowledgeAgentTurnAskResolutionResponseSchema, {
              ask: answeredAsk(signed),
            }),
          },
        }),
      ),
  });
  await expect(run.result).rejects.toThrow("INVALID_AGENT_TURN_ASK_RESPONSE");
  expect(run.resumed).toBe(false);
});

test.each([
  ["a foreign ask uid", (a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>) => {
    a.ask!.askUid = "ask_other";
  }],
  ["a missing Ask", (a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>) => {
    a.ask = undefined;
  }],
  ["a still-pending Ask", (a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>) => {
    a.ask!.state = AskState.PENDING;
  }],
  ["an unspecified Ask state", (a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>) => {
    a.ask!.state = AskState.UNSPECIFIED;
  }],
  ["a foreign AgentSession", (a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>) => {
    a.agentSession!.agentSessionUid = "ags_other";
  }],
  ["a missing AgentSession", (a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>) => {
    a.agentSession = undefined;
  }],
  ["a zero ledger seq", (a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>) => {
    a.committedSpaceLedgerSeq = 0n;
  }],
  ["a missing acknowledged_at", (a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>) => {
    a.acknowledgedAt = undefined;
  }],
  ["an Ask state differing from the prepared state", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    // Final, but not the state the Worker was prepared to apply.
    a.ask!.state = AskState.CANCELLED;
  }],
  ["a missing Ask resolution", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    a.ask!.resolution = undefined;
  }],
  ["an Ask resolution differing from the prepared resolution", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    (a.ask!.resolution!.outcome.value as MessageShape<typeof AskAnswerSchema>)
      .selectedOptionKey = "hot_restore";
  }],
  ["an Ask resolution answered by a different Participant", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    (a.ask!.resolution!.outcome.value as MessageShape<typeof AskAnswerSchema>)
      .answeringParticipantUid = "prt_other";
  }],
  ["an Ask resolved at a different instant than prepared", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    a.ask!.resolution!.resolvedAt = timestamp("2026-07-16T04:00:12.000Z");
  }],
  ["an Ask bound to a foreign Space", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    a.ask!.spaceUid = "spc_other";
  }],
  ["an Ask bound to a foreign Thread", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    a.ask!.threadUid = "thr_other";
  }],
  ["an Ask bound to a foreign Turn", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    a.ask!.turnUid = "trn_other";
  }],
  ["an Ask with no Turn binding", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    a.ask!.turnUid = undefined;
  }],
  ["an Ask bound to a foreign Dispatch", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    a.ask!.dispatchUid = "dsp_other";
  }],
  ["an Ask attributed to a foreign asking Participant", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    a.ask!.askingParticipantUid = "prt_other";
  }],
  ["an Ask committed under a fork-resume mode", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    a.ask!.commitMode = AnswerCommitMode.FORK_RESUME;
  }],
  ["an AgentSession that is not RUNNING", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    a.agentSession!.state = AgentSessionState.WAITING_ASK;
  }],
  ["an AgentSession bound to a foreign Space", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    a.agentSession!.spaceUid = "spc_other";
  }],
  ["an AgentSession bound to a foreign Thread", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    a.agentSession!.threadUid = "thr_other";
  }],
  ["an AgentSession bound to a foreign Participant", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    a.agentSession!.participantUid = "prt_other";
  }],
  ["an AgentSession bound to a foreign Agent", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    a.agentSession!.agentUid = "agt_other";
  }],
  ["an AgentSession swapped to a foreign harness", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    a.agentSession!.harnessRef = "harness.other";
  }],
  ["an AgentSession swapped to a foreign provider", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    a.agentSession!.providerRef = "provider.other";
  }],
  ["an AgentSession swapped to a foreign model", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    a.agentSession!.modelRef = "model.other";
  }],
  ["an AgentSession swapped to a foreign provider session", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    a.agentSession!.providerSessionRef = "provider-session-other";
  }],
  ["a negative acknowledged_at", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    a.acknowledgedAt = create(TimestampSchema, { seconds: -1n, nanos: 0 });
  }],
  ["an acknowledged_at preceding prepared_at", (
    a: MessageShape<typeof AcknowledgeAgentTurnAskResolutionResponseSchema>,
  ) => {
    a.acknowledgedAt = timestamp("2026-07-16T04:00:09.000Z");
  }],
])(
  "an Ask acknowledgement with %s fails closed",
  async (_label, mutate) => {
    const run = await runAskHarness({ acknowledgement: mutate });
    await expect(run.result).rejects.toThrow(
      "INVALID_AGENT_TURN_ASK_ACKNOWLEDGEMENT",
    );
    expect(run.resumed).toBe(false);
  },
);
