import { afterEach, describe, expect, test } from "bun:test";
import { create, type MessageShape } from "@bufbuild/protobuf";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  ContentPartSchema,
  ExecutionProfile,
  TextPartSchema,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentTurnProviderBindingSchema,
  ExecutionInterruptionCleanupDisposition,
  ExecutionLeaseInterruptionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionObligationsSchema,
  ExecutionNetworkMode,
  ExecutionLeaseSchema,
  MaterializedContentPartSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ReportUsageResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import { isolatedCodexEnvironment } from "./codex-app-server-adapter.ts";
import {
  createRestrictedCodexHarness,
  processArgumentVectorSha256,
  RESTRICTED_CODEX_FIXTURE_EXECUTABLE_REF,
} from "./codex-app-server-harness.ts";
import {
  type HarnessContext,
  type InterruptionCleanupHandler,
  WorkerRuntimeError,
} from "./production-runtime.ts";
import { PreEffectHarnessFailure } from "./pre-effect-harness-failure.ts";

const fixture = new URL("../fixtures/codex-execution-fixture.ts", import.meta.url).pathname;
const homes: string[] = [];

afterEach(async () => {
  await Promise.all(homes.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("restricted Codex app-server execution harness", () => {
  test("binds the fresh thread before one turn and commits one final text part", async () => {
    const { harness, context, evidence } = await setup("normal");
    const result = await harness(context);

    expect(evidence.binds).toEqual(["codex-thread-fixture"]);
    expect(evidence.turnBinds).toEqual(["codex-turn-fixture"]);
    expect(evidence.progress).toEqual([{
      case: "partAdded",
      text: "fixture output",
      providerEventRef: "codex-agent-message-fixture",
    }]);
    expect(result.text).toBe("fixture output");
    expect(result.finalParts).toHaveLength(1);
    expect(result.finalLeaseCumulativeUsage).toEqual(create(TurnUsageSchema));
    expect(await fixtureProcessCount()).toBe(0);
  });

  test("carries admitted effort on thread and turn requests", async () => {
    const { harness, context } = await setup("effort");
    await expect(harness(context)).resolves.toMatchObject({ text: "fixture output" });
  });

  test("fails closed when the thread reports a different effort", async () => {
    const { harness, context } = await setup("effort-mismatch");
    await expect(harness(context)).rejects.toMatchObject({ reasonRef: "provider_protocol_violation" });
  });

  test("reports pinned fresh-thread cumulative usage before accepting completion", async () => {
    const { harness, context, evidence } = await setup("usage");
    const result = await harness(context);

    expect(evidence.usage).toHaveLength(1);
    expect(evidence.usage[0]).toMatchObject({
      leaseCumulativeUsage: {
        promptTokenCount: 70n,
        completionTokenCount: 30n,
        cachedPromptTokenCount: 20n,
      },
      idempotencyKey: expect.stringMatching(/^codex-usage:[0-9a-f]{64}$/),
    });
    expect(evidence.usage[0]?.sourceEvidenceSha256).toHaveLength(32);
    expect(result.finalLeaseCumulativeUsage).toMatchObject({
      promptTokenCount: 70n,
      completionTokenCount: 30n,
      cachedPromptTokenCount: 20n,
    });
    expect(await fixtureProcessCount()).toBe(0);
  });

  test("deduplicates identical provider usage observations", async () => {
    const { harness, context, evidence } = await setup("usage-duplicate");
    const result = await harness(context);

    expect(evidence.usage).toHaveLength(1);
    expect(result.finalLeaseCumulativeUsage?.promptTokenCount).toBe(70n);
    expect(await fixtureProcessCount()).toBe(0);
  });

  test("does not accept terminal truth before the Host acknowledges usage", async () => {
    const prepared = await setup("usage");
    let release!: () => void;
    let reportStarted = false;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const original = prepared.context.reportProviderUsage!;
    Object.assign(prepared.context, {
      async reportProviderUsage(...args: Parameters<typeof original>) {
        reportStarted = true;
        await gate;
        return original(...args);
      },
    });
    let settled = false;
    const execution = Promise.resolve(prepared.harness(prepared.context)).finally(() => {
      settled = true;
    });
    while (!reportStarted) await Bun.sleep(1);
    await Bun.sleep(10);
    expect(settled).toBe(false);
    release();
    await execution;
    expect(settled).toBe(true);
    expect(await fixtureProcessCount()).toBe(0);
  });

  test("bounds usage acknowledgement waits before separately bounded child cleanup", async () => {
    const prepared = await setup("usage", {
      requestTimeoutMs: 200,
      shutdownGraceMs: 25,
    });
    const reportUsage = prepared.context.reportProviderUsage!;
    let durableCommitAttempted = false;
    Object.assign(prepared.context, {
      async reportProviderUsage(...args: Parameters<typeof reportUsage>) {
        await waitForAbort(args[3]);
        durableCommitAttempted = true;
        return reportUsage(...args);
      },
    });

    await expect(prepared.harness(prepared.context)).rejects.toMatchObject({
      reasonRef: "provider_unresponsive",
    });
    expect(durableCommitAttempted).toBe(false);
    expect(await fixtureProcessCount()).toBe(0);
  });

  test("accepts terminal truth after a usage cap response without initiating another effect", async () => {
    const prepared = await setup("usage");
    let providerGateChecks = 0;
    Object.assign(prepared.context, {
      requireProviderEffectAllowed() {
        providerGateChecks += 1;
        if (prepared.evidence.usage.length > 0) {
          throw new WorkerRuntimeError("EXECUTION_USAGE_STOP_REQUIRED");
        }
      },
    });
    const result = await prepared.harness(prepared.context);
    expect(result.text).toBe("fixture output");
    expect(providerGateChecks).toBe(2);
    expect(prepared.evidence.usage).toHaveLength(1);
    expect(await fixtureProcessCount()).toBe(0);
  });

  test.each([
    ["effectful-item", "provider_protocol_violation"],
    ["effectful-item-started", "provider_protocol_violation"],
    ["server-request", "server_request_declined"],
    ["posture-mismatch", "provider_protocol_violation"],
    ["wrong-thread", "provider_protocol_violation"],
    ["wrong-turn", "provider_protocol_violation"],
    ["terminal-mismatch", "provider_protocol_violation"],
    ["terminal-before-item", "provider_protocol_violation"],
    ["turn-bad-state", "provider_protocol_violation"],
    ["usage-regression", "provider_protocol_violation"],
    ["usage-wrong-thread", "provider_protocol_violation"],
    ["usage-wrong-turn", "provider_protocol_violation"],
    ["usage-invalid", "provider_protocol_violation"],
    ["usage-terminal-before", "provider_protocol_violation"],
  ])("fails closed on %s after the durable bind", async (mode, reasonRef) => {
    const { harness, context } = await setup(mode);
    await expect(harness(context)).rejects.toMatchObject({ reasonRef });
    expect(await fixtureProcessCount()).toBe(0);
  });

  test("attests a bounded unsupported-version failure before provider effects", async () => {
    const { harness, context, evidence } = await setup("version-unsupported");
    const execution = harness(context);
    await expect(execution).rejects.toBeInstanceOf(
      PreEffectHarnessFailure,
    );
    await expect(execution).rejects.toMatchObject({
      code: "HARNESS_VERSION_UNSUPPORTED",
    });
    expect(evidence.binds).toEqual([]);
    expect(evidence.turnBinds).toEqual([]);
    expect(evidence.progress).toEqual([]);
    expect(await fixtureProcessCount()).toBe(0);
  });

  test.each([
    ["malformed", "provider_protocol_violation"],
    ["oversize", "output_limit_exceeded"],
  ])("bounds hostile %s output", async (mode, reasonRef) => {
    const { harness, context } = await setup(mode, { maximumLineBytes: 1024 });
    await expect(harness(context)).rejects.toMatchObject({ reasonRef });
    expect(await fixtureProcessCount()).toBe(0);
  });

  test.each(["hang", "term-resistant"])("times out and reaps %s", async (mode) => {
    const { harness, context } = await setup(mode, {
      requestTimeoutMs: 25,
      shutdownGraceMs: 25,
    });
    await expect(harness(context)).rejects.toMatchObject({
      reasonRef: "provider_unresponsive",
    });
    expect(await fixtureProcessCount()).toBe(0);
  });

  test("maps a provider spawn exception without launching a child", async () => {
    const prepared = await setup("normal", {
      spawn: (() => {
        throw Object.assign(new Error("fixture spawn failure"), { code: "EAGAIN" });
      }) as typeof Bun.spawn,
    });
    await expect(prepared.harness(prepared.context)).rejects.toMatchObject({
      reasonRef: "provider_process_spawn_failed",
      phaseRef: "spawn",
    });
    expect(await fixtureProcessCount()).toBe(0);
  });

  test("maps a provider process death during a bound Turn and reaps it", async () => {
    const prepared = await setup("process-exit");
    await expect(prepared.harness(prepared.context)).rejects.toMatchObject({
      reasonRef: "provider_process_exited",
      phaseRef: "turn",
      childExitCode: 17,
    });
    expect(prepared.evidence.turnBinds).toEqual(["codex-turn-fixture"]);
    expect(await fixtureProcessCount()).toBe(0);
  });

  test("escalates a reaped child cleanup failure over successful provider output", async () => {
    const prepared = await setup("cleanup-failure");
    await expect(prepared.harness(prepared.context)).rejects.toMatchObject({
      reasonRef: "cleanup_failed",
      phaseRef: "cleanup",
    });
    expect(await fixtureProcessCount()).toBe(0);
  });

  test("maps output and token authority stops to exact resource details", async () => {
    const output = await setup("normal");
    Object.assign(output.context, { maximumOutputBytes: 4 });
    await expect(output.harness(output.context)).rejects.toMatchObject({
      reasonRef: "output_limit_exceeded",
      resourceLimitRef: "maximum_output_bytes",
    });

    const token = await setup("usage-next-effect");
    Object.assign(token.context, {
      requireProviderEffectAllowed() {
        if (token.evidence.usage.length > 0) {
          throw new WorkerRuntimeError("EXECUTION_USAGE_STOP_REQUIRED");
        }
      },
    });
    await expect(token.harness(token.context)).rejects.toMatchObject({
      reasonRef: "token_limit_exceeded",
      resourceLimitRef: "maximum_token_count",
    });

    const context = await setup("normal");
    context.context.lease.authority!.resources!.maximumContextBytes = 1n;
    await expect(context.harness(context.context)).rejects.toMatchObject({
      reasonRef: "context_limit_exceeded",
      resourceLimitRef: "maximum_context_bytes",
    });
    expect(await fixtureProcessCount()).toBe(0);
  });

  test("registered interruption cleanup reaps the direct child before acknowledging", async () => {
    const prepared = await setup("hang", { requestTimeoutMs: 1_000, shutdownGraceMs: 25 });
    const execution = prepared.harness(prepared.context);
    await Bun.sleep(10);
    if (prepared.evidence.interruptionCleanup === undefined) {
      throw new Error("cleanup handler was not registered");
    }
    const disposition = await prepared.evidence.interruptionCleanup(create(
      ExecutionLeaseInterruptionSchema,
    ));
    expect(disposition).toBe(ExecutionInterruptionCleanupDisposition.CHILDREN_REAPED);
    await expect(execution).rejects.toBeDefined();
    expect(await fixtureProcessCount()).toBe(0);
  });

  test("interruption cleanup settles an observed in-flight usage report before reaping", async () => {
    const prepared = await setup("usage-hang", {
      requestTimeoutMs: 1_000,
      shutdownGraceMs: 25,
    });
    let reportStarted = false;
    let settlementStarted = false;
    const attemptedKeys: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let releaseSettlement!: () => void;
    const settlementGate = new Promise<void>((resolve) => {
      releaseSettlement = resolve;
    });
    const original = prepared.context.reportProviderUsage!;
    Object.assign(prepared.context, {
      async reportProviderUsage(...args: Parameters<typeof original>) {
        attemptedKeys.push(args[1]);
        if (attemptedKeys.length === 1) {
          reportStarted = true;
          await gate;
          throw new WorkerRuntimeError("ORDINARY_USAGE_LOST_CUTOFF_RACE");
        }
        settlementStarted = true;
        await settlementGate;
        return original(...args);
      },
    });
    const execution = Promise.resolve(prepared.harness(prepared.context));
    while (!reportStarted) await Bun.sleep(1);
    if (prepared.evidence.interruptionCleanup === undefined) {
      throw new Error("cleanup handler was not registered");
    }
    let cleanupSettled = false;
    const cleanup = Promise.resolve(prepared.evidence.interruptionCleanup(create(
      ExecutionLeaseInterruptionSchema,
    ))).then((disposition) => {
      cleanupSettled = true;
      return disposition;
    });
    await Bun.sleep(10);
    expect(cleanupSettled).toBe(false);
    release();
    while (!settlementStarted) await Bun.sleep(1);
    expect(await fixtureProcessCount()).toBe(1);
    expect(cleanupSettled).toBe(false);
    releaseSettlement();
    expect(await cleanup).toBe(
      ExecutionInterruptionCleanupDisposition.CHILDREN_REAPED,
    );
    await expect(execution).rejects.toBeDefined();
    expect(attemptedKeys).toHaveLength(2);
    expect(attemptedKeys[0]).toMatch(/^codex-usage:[0-9a-f]{64}$/);
    expect(attemptedKeys[1]).toBe(`${attemptedKeys[0]}:settlement`);
    expect(prepared.evidence.usage).toHaveLength(1);
    expect(await fixtureProcessCount()).toBe(0);
  });

  test("rejects unsupported context and environment before child launch", async () => {
    const prepared = await setup("normal");
    const unsupported = {
      ...prepared.context,
      materializedContext: create(MaterializedExecutionContextSchema),
    };
    await expect(prepared.harness(unsupported)).rejects.toMatchObject({
      code: "HARNESS_CONTEXT_UNSUPPORTED",
    });

    const home = await temporaryHome();
    expect(() => createRestrictedCodexHarness({
      executablePath: process.execPath,
      fixturePath: fixture,
      fixtureMode: "normal",
      cwd: home,
      environment: { ...isolatedCodexEnvironment(home), OPENAI_API_KEY: "forbidden" },
    })).toThrow("HARNESS_ENVIRONMENT_FORBIDDEN");
    expect(() => createRestrictedCodexHarness({
      executablePath: "bun",
      fixturePath: fixture,
      fixtureMode: "normal",
      cwd: home,
      environment: isolatedCodexEnvironment(home),
    })).toThrow("HARNESS_EXECUTABLE_INVALID");
    expect(await fixtureProcessCount()).toBe(0);
  });

  test("rechecks private cwd and lease liveness before later effects", async () => {
    const dirty = await setup("normal");
    await writeFile(join(dirty.home, "sentinel"), "blocked");
    await expect(dirty.harness(dirty.context)).rejects.toMatchObject({
      code: "HARNESS_ENVIRONMENT_FORBIDDEN",
    });

    const expiring = await setup("normal");
    let checks = 0;
    Object.assign(expiring.context, {
      requireLeaseLive() {
        checks += 1;
        if (checks === 2) throw new WorkerRuntimeError("EXECUTION_LEASE_EXPIRED");
      },
    });
    await expect(expiring.harness(expiring.context)).rejects.toMatchObject({
      code: "EXECUTION_LEASE_EXPIRED",
    });
    expect(expiring.evidence.binds).toHaveLength(0);
    expect(await fixtureProcessCount()).toBe(0);
  });

  test("binds the complete argv with a reproducible domain-separated digest", () => {
    expect(Buffer.from(processArgumentVectorSha256([
      "/usr/bin/codex", "app-server", "--listen", "stdio://",
    ])).toString("hex")).toBe(
      "4b1e0945b555bfa800d1d6bbf568072957e48284f4ed3df0ea5c8c6bab79f600",
    );
    expect(() => processArgumentVectorSha256(["bad\0argument"])).toThrow(
      "HARNESS_EXECUTABLE_INVALID",
    );
    expect(() => processArgumentVectorSha256(["bad\ud800"])).toThrow(
      "HARNESS_EXECUTABLE_INVALID",
    );
    expect(Buffer.from(processArgumentVectorSha256(["bad\ufffd"])).toString("hex"))
      .not.toBe(Buffer.from(processArgumentVectorSha256(["bad"])).toString("hex"));
  });

  test.each([
    ["empty process authority", (context: HarnessContext) => {
      context.lease.authority!.process = undefined;
    }],
    ["wrong executable ref", (context: HarnessContext) => {
      context.lease.authority!.process!.executableRefs = ["openai.codex"];
    }],
    ["wrong argv digest", (context: HarnessContext) => {
      context.lease.authority!.process!.argumentVectorSha256s = [new Uint8Array(32)];
    }],
    ["zero child allowance", (context: HarnessContext) => {
      context.lease.authority!.process!.maximumChildProcessCount = 0;
    }],
    ["extra executable ref", (context: HarnessContext) => {
      context.lease.authority!.process!.executableRefs.push("extra");
    }],
    ["forbidden environment authority", (context: HarnessContext) => {
      context.lease.authority!.process!.environmentKeyRefs.push("OPENAI_API_KEY");
    }],
    ["network allowance", (context: HarnessContext) => {
      context.lease.authority!.networkPolicy!.mode = ExecutionNetworkMode.UNRESTRICTED;
    }],
    ["workspace alias", (context: HarnessContext) => {
      context.lease.contextManifest!.workspacePathPrefixes[0] += "/.";
    }],
    ["effect authority", (context: HarnessContext) => {
      context.lease.authority!.effectRefs.push("effect.shell");
    }],
    ["wall-time overclaim", (context: HarnessContext) => {
      context.lease.authority!.resources!.maximumWallTimeMs = 1n;
    }],
    ["missing output bound", (context: HarnessContext) => {
      context.lease.authority!.resources!.maximumOutputBytes = undefined;
    }],
    ["usage obligation without token cap", (context: HarnessContext) => {
      context.lease.authority!.obligations = create(ExecutionObligationsSchema, {
        reportUsage: true,
      });
    }],
    ["token cap without usage obligation", (context: HarnessContext) => {
      context.lease.authority!.resources!.maximumTokenCount = 100n;
    }],
    ["harness option smuggling", (context: HarnessContext) => {
      context.lease.contextManifest!.harnessOptions.push({
        $typeName: "spaces.v1.HarnessOption",
        optionRef: "smuggled",
        mediaTypeRef: "application/octet-stream",
        canonicalValue: new Uint8Array(),
        valueSha256: new Uint8Array(),
      });
    }],
  ])("rejects %s before child launch", async (_name, mutate) => {
    let spawnCalls = 0;
    const prepared = await setup("normal", {
      spawn: (() => {
        spawnCalls += 1;
        throw new Error("spawn must not be reached");
      }) as typeof Bun.spawn,
    });
    mutate(prepared.context);
    await expect(prepared.harness(prepared.context)).rejects.toMatchObject({
      code: "HARNESS_AUTHORITY_MISMATCH",
    });
    expect(spawnCalls).toBe(0);
  });
});

async function setup(
  mode: string,
  overrides: Partial<Parameters<typeof createRestrictedCodexHarness>[0]> = {},
) {
  const home = await temporaryHome();
  const evidence = {
    binds: [] as string[],
    turnBinds: [] as string[],
    progress: [] as Array<Record<string, unknown>>,
    usage: [] as Array<{
      leaseCumulativeUsage: MessageShape<typeof TurnUsageSchema>;
      idempotencyKey: string;
      sourceEvidenceSha256: Uint8Array;
    }>,
    interruptionCleanup: undefined as InterruptionCleanupHandler | undefined,
  };
  const command = [process.execPath, fixture, mode];
  const environment = isolatedCodexEnvironment(home);
  const environmentKeyRefs = Object.keys(environment).sort();
  const lease = create(ExecutionLeaseSchema, {
    executionLeaseUid: "exl_fixture",
    agentSessionUid: "ags_fixture",
    dispatchUid: "dsp_fixture",
    turnUid: "trn_output",
    participantUid: "prt_agent",
    workerRef: "spaces.worker.runtime-v1",
    executionProfile: ExecutionProfile.RESTRICTED,
    contextManifest: create(ContextManifestSchema, {
      turnUids: ["trn_input"],
      workspacePathPrefixes: [home],
      environmentKeyRefs,
      networkPolicy: { mode: ExecutionNetworkMode.NONE },
    }),
    authority: create(ExecutionAuthoritySchema, {
      workspacePathPrefixes: [home],
      networkPolicy: { mode: ExecutionNetworkMode.NONE },
      process: {
        executableRefs: [RESTRICTED_CODEX_FIXTURE_EXECUTABLE_REF],
        argumentVectorSha256s: [processArgumentVectorSha256(command)],
        environmentKeyRefs,
        maximumChildProcessCount: 1,
      },
      resources: {
        maximumOutputBytes: 4_096n,
        maximumContextBytes: 4_096n,
        ...(mode.startsWith("usage") ? { maximumTokenCount: 200n } : {}),
      },
      ...(mode.startsWith("usage")
        ? { obligations: { reportUsage: true } }
        : {}),
    }),
  });
  const agentSession = create(AgentSessionSchema, {
    agentSessionUid: "ags_fixture",
    agentUid: "agt_fixture",
    spaceUid: "spc_fixture",
    threadUid: "thr_fixture",
    harnessRef: "openai.codex-app-server",
    providerRef: "fixture-provider",
    modelRef: "fixture-model",
    ...(mode === "effort" || mode === "effort-mismatch" ? { reasoningEffortRef: "high" } : {}),
  });
  const materializedContext = create(MaterializedExecutionContextSchema, {
    inputTurnUid: "trn_input",
    turns: [create(MaterializedTurnSchema, {
      turnUid: "trn_input",
      participantUid: "prt_owner",
      threadUid: "thr_fixture",
      spaceUid: "spc_fixture",
      contentParts: [create(MaterializedContentPartSchema, {
        partIndex: 0,
        part: create(ContentPartSchema, {
          part: { case: "text", value: create(TextPartSchema, { text: "fixture input" }) },
        }),
      })],
    })],
  });
  const context: HarnessContext = {
    lease,
    agentSession,
    materializedContext,
    environment: {},
    maximumOutputBytes: 1024,
    acknowledgedProgressSeq: 0n,
    interruptionSignal: new AbortController().signal,
    registerInterruptionCleanup(handler) { evidence.interruptionCleanup = handler; },
    requireLeaseLive() {},
    requireProviderEffectAllowed() {},
    async bindAgentSessionProvider(
      providerSessionRef,
      _idempotencyKey,
      providerSessionPersistence,
    ) {
      evidence.binds.push(providerSessionRef);
      return create(AgentSessionSchema, {
        ...agentSession,
        providerSessionRef,
        providerSessionPersistence,
      });
    },
    async bindAgentTurnProvider(providerTurnRef) {
      evidence.turnBinds.push(providerTurnRef);
      return create(AgentTurnProviderBindingSchema, {
        turnUid: lease.turnUid!,
        agentSessionUid: lease.agentSessionUid!,
        providerSessionRef: "codex-thread-fixture",
        providerTurnRef,
        providerSessionPersistence: AgentProviderSessionPersistence.EPHEMERAL,
        establishingExecutionLeaseUid: lease.executionLeaseUid,
      });
    },
    async reportProgress(progress) {
      const value = progress.progress;
      evidence.progress.push({
        case: value.case,
        text: value.case === "partAdded" && value.value.part?.part.case === "text"
          ? value.value.part.part.value.text
          : undefined,
        providerEventRef: progress.providerEventRef,
      });
      return 1n;
    },
    async reportProviderUsage(
      leaseCumulativeUsage,
      idempotencyKey,
      sourceEvidenceSha256,
    ) {
      evidence.usage.push({
        leaseCumulativeUsage: create(TurnUsageSchema, leaseCumulativeUsage),
        idempotencyKey,
        sourceEvidenceSha256: new Uint8Array(sourceEvidenceSha256),
      });
      return create(ReportUsageResponseSchema);
    },
  };
  return {
    home,
    context,
    evidence,
    harness: createRestrictedCodexHarness({
      executablePath: process.execPath,
      fixturePath: fixture,
      fixtureMode: mode,
      cwd: home,
      environment,
      requestTimeoutMs: 1_000,
      shutdownGraceMs: 100,
      ...overrides,
    }),
  };
}

function waitForAbort(signal: AbortSignal | undefined): Promise<never> {
  if (signal === undefined) throw new Error("deadline AbortSignal is missing");
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

async function temporaryHome(): Promise<string> {
  const home = await realpath(await mkdtemp(join(tmpdir(), "spaces-codex-execution.")));
  homes.push(home);
  return home;
}

async function fixtureProcessCount(): Promise<number> {
  const result = Bun.spawnSync(["/bin/ps", "-axo", "command="], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error("ps failed");
  return new TextDecoder().decode(result.stdout)
    .split("\n")
    .filter((line) => line.includes(fixture) && !line.includes("bun test"))
    .length;
}
