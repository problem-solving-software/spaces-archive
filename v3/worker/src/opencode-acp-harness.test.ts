import { afterEach, describe, expect, test } from "bun:test";
import { create, type MessageShape } from "@bufbuild/protobuf";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ContentPartSchema, ExecutionProfile, TextPartSchema, TurnUsageSchema }
  from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ExecutionInterruptionCleanupDisposition, ExecutionLeaseInterruptionSchema }
  from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  AgentProviderSessionPersistence, AgentSessionSchema, ContextManifestSchema,
  ExecutionAuthoritySchema, ExecutionLeaseSchema, ExecutionNetworkMode,
  MaterializedContentPartSchema, MaterializedExecutionContextSchema, MaterializedTurnSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { ReportUsageResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  createOpenCodeAcpHarness, OPENCODE_ACP_ENVIRONMENT_KEY_REFS,
  OPENCODE_ACP_FIXTURE_EXECUTABLE_REF,
  opencodeAcpArgumentVectorSha256,
  opencodeAcpCommand, opencodeAcpEnvironment,
} from "./opencode-acp-harness.ts";
import { processArgumentVectorSha256 } from "../../shared/ts/installed-codex-profile.ts";
import { claudeCodeArgumentVectorSha256 } from "../../shared/ts/claude-code-command.ts";
import { type HarnessContext, type InterruptionCleanupHandler, WorkerRuntimeError }
  from "./production-runtime.ts";

const fixture = new URL("./fixtures/opencode-acp-fixture.ts", import.meta.url).pathname;
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("restricted OpenCode ACP execution harness", () => {
  test("binds the fresh ephemeral session, streams one part as deltas, and reports usage", async () => {
    const { harness, context, evidence } = await setup("normal");
    const result = await harness(context);
    expect(evidence.binds).toEqual([{
      providerSessionRef: "ses_fixture",
      persistence: AgentProviderSessionPersistence.EPHEMERAL,
      idempotencyKey: "opencode-acp-bind:ags_fixture",
    }]);
    expect(evidence.progress).toEqual([
      { kind: "partAdded", partIndex: 0, text: "fixture", providerEventRef: "msg_fixture#0" },
      { kind: "partDelta", partIndex: 0, text: " output", providerEventRef: "msg_fixture#1" },
    ]);
    expect(result.text).toBe("fixture output");
    expect(result.finalParts).toHaveLength(1);
    expect(result.finalParts?.[0]?.part).toMatchObject({ case: "text", value: { text: "fixture output" } });
    expect(evidence.usage).toHaveLength(1);
    expect(evidence.usage[0]).toMatchObject({
      leaseCumulativeUsage: { promptTokenCount: 70n, completionTokenCount: 35n, cachedPromptTokenCount: 20n },
      idempotencyKey: expect.stringMatching(/^opencode-acp-usage:[0-9a-f]{64}$/),
    });
    expect(evidence.usage[0]?.leaseCumulativeUsage.cost).toBeUndefined();
    expect(result.finalLeaseCumulativeUsage).toMatchObject({ promptTokenCount: 70n });
    expect(await fixtureProcessCount()).toBe(0);
  });
  test("a new messageId opens the next part index", async () => {
    const { harness, context, evidence } = await setup("two-messages");
    const result = await harness(context);
    expect(evidence.progress.map((entry) => [entry.kind, entry.partIndex, entry.providerEventRef])).toEqual([
      ["partAdded", 0, "msg_a#0"], ["partDelta", 0, "msg_a#1"], ["partAdded", 1, "msg_b#0"],
    ]);
    expect(result.finalParts).toHaveLength(2);
    expect(result.text).toBe("first partfixture output");
    expect(await fixtureProcessCount()).toBe(0);
  });
  test("refuses persistent sessions in the fixture half", async () => {
    const { harness, context, evidence } = await setup("normal", {}, "persistent");
    await expect(harness(context)).rejects.toMatchObject({ code: "HARNESS_EXECUTION_PROFILE_UNSUPPORTED" });
    expect(evidence.binds).toEqual([]);
    expect(await fixtureProcessCount()).toBe(0);
  });
  test.each([
    ...["malformed", "unknown-update", "thought-only", "model-mismatch",
      "no-usage", "usage-invalid"].map((mode) => [mode, "provider_protocol_violation"]),
    ["refusal", "provider_process_exited"], ["auth-error", "provider_process_exited"],
    ["rpc-error", "provider_process_exited"],
    ["wrong-protocol-version", "harness_compatibility_mismatch"],
    ["wrong-version", "harness_compatibility_mismatch"],
    ["permission-request", "server_request_declined"],
    ["fs-request", "server_request_declined"],
    ["tool-call", "server_request_declined"],
    ["max-tokens", "provider_process_exited"],
    ["oversize", "output_limit_exceeded"],
  ])("fails closed on %s", async (mode, reasonRef) => {
    const { harness, context } = await setup(mode);
    await expect(harness(context)).rejects.toMatchObject({ reasonRef });
    expect(await fixtureProcessCount()).toBe(0);
  });
  test("names the closed cause codes for effects, auth, and token caps", async () => {
    const effect = await setup("permission-request");
    await expect(effect.harness(effect.context)).rejects.toMatchObject({
      phaseRef: "turn", cause: { code: "HARNESS_EFFECT_ITEM_FORBIDDEN" },
    });
    const auth = await setup("auth-error");
    await expect(auth.harness(auth.context)).rejects.toMatchObject({
      cause: { code: "HARNESS_AUTH_REQUIRED" },
    });
    const tokens = await setup("max-tokens");
    await expect(tokens.harness(tokens.context)).rejects.toMatchObject({
      reasonRef: "provider_process_exited", phaseRef: "completion",
    });
    expect(tokens.evidence.usage).toEqual([]);
    expect(await fixtureProcessCount()).toBe(0);
  });
  test("escalates a stderr flood over otherwise successful output", async () => {
    const { harness, context } = await setup("stderr-flood", { maximumStderrBytes: 8_192 });
    await expect(harness(context)).rejects.toMatchObject({ reasonRef: "cleanup_failed" });
    expect(await fixtureProcessCount()).toBe(0);
  });
  test.each(["hang", "term-resistant"])("times out and reaps %s", async (mode) => {
    const { harness, context } = await setup(mode, { requestTimeoutMs: 25, shutdownGraceMs: 25 });
    await expect(harness(context)).rejects.toMatchObject({ reasonRef: "provider_unresponsive" });
    expect(await fixtureProcessCount()).toBe(0);
  });
  test("bounds the whole turn by wall time", async () => {
    const { harness, context } = await setup("hang", { wallTimeMs: 30, shutdownGraceMs: 25 });
    await expect(harness(context)).rejects.toMatchObject({ reasonRef: "provider_unresponsive" });
    expect(await fixtureProcessCount()).toBe(0);
  });
  test("maps a provider death before initialize with its exit code", async () => {
    const { harness, context } = await setup("process-exit");
    await expect(harness(context)).rejects.toMatchObject({
      reasonRef: "provider_process_exited", phaseRef: "initialize", childExitCode: 17,
    });
  });
  test("interruption cancels the session and reaps the whole process group", async () => {
    const controller = new AbortController();
    const { harness, context } = await setup("hang-with-child", {
      requestTimeoutMs: 2_000, shutdownGraceMs: 50,
    }, "ephemeral", controller.signal);
    const execution = harness(context);
    while (await sleepChildCount() === 0) await Bun.sleep(5);
    expect(await fixtureProcessCount()).toBe(1);
    controller.abort();
    await expect(execution).rejects.toMatchObject({ code: "EXECUTION_INTERRUPTED" });
    expect(await fixtureProcessCount()).toBe(0);
    expect(await sleepChildCount()).toBe(0);
  });
  test("a provider that ignores session/cancel is still reaped on interruption", async () => {
    const controller = new AbortController();
    const { harness, context, evidence } = await setup("cancel-late", {
      requestTimeoutMs: 2_000, shutdownGraceMs: 50,
    }, "ephemeral", controller.signal);
    const execution = harness(context);
    while (evidence.progress.length === 0) await Bun.sleep(5);
    controller.abort();
    await expect(execution).rejects.toMatchObject({ code: "EXECUTION_INTERRUPTED" });
    expect(await fixtureProcessCount()).toBe(0);
  });
  test("registered interruption cleanup reaps the child before acknowledging", async () => {
    const prepared = await setup("hang", { requestTimeoutMs: 1_000, shutdownGraceMs: 25 });
    const execution = prepared.harness(prepared.context);
    while (prepared.evidence.interruptionCleanup === undefined) await Bun.sleep(1);
    const disposition = await prepared.evidence.interruptionCleanup(create(ExecutionLeaseInterruptionSchema));
    expect(disposition).toBe(ExecutionInterruptionCleanupDisposition.CHILDREN_REAPED);
    await expect(execution).rejects.toBeDefined();
    expect(await fixtureProcessCount()).toBe(0);
  });
  test("maps output and context caps to exact resource details", async () => {
    const output = await setup("normal");
    Object.assign(output.context, { maximumOutputBytes: 4 });
    await expect(output.harness(output.context)).rejects.toMatchObject({
      reasonRef: "output_limit_exceeded", resourceLimitRef: "maximum_output_bytes",
    });
    const context = await setup("normal");
    context.context.lease.authority!.resources!.maximumContextBytes = 1n;
    await expect(context.harness(context.context)).rejects.toMatchObject({
      reasonRef: "context_limit_exceeded", resourceLimitRef: "maximum_context_bytes",
    });
    expect(await fixtureProcessCount()).toBe(0);
  });
  test.each([
    ["NATIVE profile", (c: HarnessContext) => { c.lease.executionProfile = ExecutionProfile.NATIVE; },
      "HARNESS_EXECUTION_PROFILE_UNSUPPORTED"],
    ["ephemeral resume", (c: HarnessContext) => { c.agentSession.providerSessionRef = "ses_fixture"; },
      "HARNESS_EXECUTION_PROFILE_UNSUPPORTED"],
    ["credential-free Zen provider", (c: HarnessContext) => {
      c.agentSession.providerRef = "opencode"; c.agentSession.modelRef = "opencode/big-pickle";
    }, "HARNESS_PROVIDER_FORBIDDEN"],
    ["model outside the provider", (c: HarnessContext) => { c.agentSession.modelRef = "other/model"; },
      "HARNESS_MODEL_MISMATCH"],
    ["empty context", (c: HarnessContext) => {
      Object.assign(c, { materializedContext: create(MaterializedExecutionContextSchema) });
    }, "HARNESS_CONTEXT_UNSUPPORTED"],
  ])("rejects %s before launch", async (_name, mutate, code) => {
    const prepared = await setup("normal");
    mutate(prepared.context);
    await expect(prepared.harness(prepared.context)).rejects.toMatchObject({ code });
    expect(prepared.evidence.binds).toEqual([]);
    expect(await fixtureProcessCount()).toBe(0);
  });
  test.each([
    ["wrong executable ref", (c: HarnessContext) =>
      c.lease.authority!.process!.executableRefs = ["anthropic.claude-code"]],
    ["wrong argv digest", (c: HarnessContext) =>
      c.lease.authority!.process!.argumentVectorSha256s = [new Uint8Array(32)]],
    ["network authority", (c: HarnessContext) => c.lease.authority!.networkPolicy!.destinationRefs.push("network.example")],
    ["credential key widened", (c: HarnessContext) =>
      c.lease.authority!.process!.environmentKeyRefs.push("OPENCODE_API_KEY")],
    ["auth content widened", (c: HarnessContext) =>
      c.lease.contextManifest!.environmentKeyRefs.push("OPENCODE_AUTH_CONTENT")],
    ["tool authority", (c: HarnessContext) => c.lease.authority!.tools.push({ toolRef: "bash" } as never)],
    ["effect authority", (c: HarnessContext) => c.lease.authority!.effectRefs.push("effect.shell")],
    ["mcp server", (c: HarnessContext) => c.lease.contextManifest!.mcpServerRefs.push("mcp.fixture")],
    ["token cap without usage obligation", (c: HarnessContext) => c.lease.authority!.obligations = undefined],
    ["workspace alias", (c: HarnessContext) => c.lease.contextManifest!.workspacePathPrefixes[0] += "/."],
  ])("rejects %s before child launch", async (_name, mutate) => {
    const prepared = await setup("normal");
    mutate(prepared.context);
    await expect(prepared.harness(prepared.context)).rejects.toMatchObject({ code: "HARNESS_AUTHORITY_MISMATCH" });
    expect(prepared.evidence.binds).toEqual([]);
  });
  test("refuses unsafe private directories", async () => {
    const prepared = await setup("normal");
    await chmod(prepared.profileRoot, 0o770);
    const creationError = thrownBy(prepared.build);
    expect(creationError).toMatchObject({ code: "HARNESS_PROFILE_UNSAFE" });
    await chmod(prepared.profileRoot, 0o700);
    await rm(join(prepared.profileRoot, "tmp"), { recursive: true });
    expect(thrownBy(prepared.build)).toMatchObject({ code: "HARNESS_PROFILE_UNSAFE", roleRef: "temporary_dir" });
    expect(prepared.evidence.binds).toEqual([]);
    expect(await fixtureProcessCount()).toBe(0);
  });
  test("pins the ACP argv, the environment, and the digest framing", () => {
    expect(opencodeAcpCommand({ cwd: "/ws" })[1]).toContain("opencode-acp-fixture.ts");
    const environment = opencodeAcpEnvironment({ profileRoot: "/p" });
    expect(Object.keys(environment)).toEqual([...OPENCODE_ACP_ENVIRONMENT_KEY_REFS]);
    expect([...OPENCODE_ACP_ENVIRONMENT_KEY_REFS]).toEqual([...OPENCODE_ACP_ENVIRONMENT_KEY_REFS].sort());
    expect(OPENCODE_ACP_ENVIRONMENT_KEY_REFS).not.toContain("OPENCODE_API_KEY");
    expect(OPENCODE_ACP_ENVIRONMENT_KEY_REFS).not.toContain("OPENCODE_AUTH_CONTENT");
    expect(environment).toMatchObject({
      HOME: "/p", TMPDIR: "/p/tmp", PATH: "/usr/bin:/bin",
    });
    const vector = ["--tools", ""];
    const codexDigest = processArgumentVectorSha256(vector);
    const claudeDigest = claudeCodeArgumentVectorSha256(vector);
    const opencodeDigest = opencodeAcpArgumentVectorSha256(vector);
    expect(codexDigest).toHaveLength(32);
    expect(claudeDigest).toEqual(codexDigest);
    expect(opencodeDigest).toEqual(codexDigest);
    for (const invalid of [[], ["bad\0"], ["\ud800"]]) {
      for (const digest of [
        processArgumentVectorSha256,
        claudeCodeArgumentVectorSha256,
        opencodeAcpArgumentVectorSha256,
      ]) expect(() => digest(invalid)).toThrow("HARNESS_EXECUTABLE_INVALID");
    }
  });
  test.each([
    ["empty executable registry authority", []],
    ["wrong executable registry authority", ["anthropic.claude-code"]],
  ])("refuses %s before spawn", async (_name, executableRefs) => {
    const prepared = await setup("normal");
    prepared.context.lease.authority!.process!.executableRefs = executableRefs;
    await expect(prepared.harness(prepared.context)).rejects.toMatchObject({ code: "HARNESS_AUTHORITY_MISMATCH" });
    expect(prepared.evidence.binds).toEqual([]);
    expect(await fixtureProcessCount()).toBe(0);
  });
  test("refuses an unregistered exact executable ref before spawn", async () => {
    const prepared = await setup("normal", { executableRegistry: {} });
    await expect(prepared.harness(prepared.context)).rejects.toMatchObject({ code: "HARNESS_EXECUTABLE_INVALID" });
    expect(prepared.evidence.binds).toEqual([]);
    expect(await fixtureProcessCount()).toBe(0);
  });
});

async function setup(
  mode: string,
  overrides: Partial<Parameters<typeof createOpenCodeAcpHarness>[0]> = {},
  session: "ephemeral" | "persistent" | "resume" = "ephemeral",
  interruptionSignal: AbortSignal = new AbortController().signal,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "spaces-opencode-acp-execution.")));
  roots.push(root);
  const profileRoot = join(root, "profile");
  const cwd = join(root, "workspace");
  await mkdir(join(profileRoot, "tmp"), { recursive: true, mode: 0o700 });
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  await writeFile(join(profileRoot, "tmp", "fixture-mode"), mode);
  const evidence = {
    binds: [] as Array<Record<string, unknown>>,
    progress: [] as Array<Record<string, unknown>>,
    usage: [] as Array<{
      leaseCumulativeUsage: MessageShape<typeof TurnUsageSchema>;
      idempotencyKey: string;
      sourceEvidenceSha256: Uint8Array;
    }>,
    interruptionCleanup: undefined as InterruptionCleanupHandler | undefined,
  };
  const persistent = session !== "ephemeral";
  const command = opencodeAcpCommand({ cwd });
  const environmentKeyRefs = [...OPENCODE_ACP_ENVIRONMENT_KEY_REFS];
  const networkPolicy = {
    mode: ExecutionNetworkMode.NONE,
    destinationRefs: [],
  };
  const lease = create(ExecutionLeaseSchema, {
    executionLeaseUid: "exl_fixture", agentSessionUid: "ags_fixture",
    dispatchUid: "dsp_fixture", turnUid: "trn_output", participantUid: "prt_agent",
    workerRef: "spaces.worker.runtime-v1",
    executionProfile: ExecutionProfile.RESTRICTED,
    contextManifest: create(ContextManifestSchema, {
      turnUids: ["trn_input"], workspacePathPrefixes: [cwd], environmentKeyRefs, networkPolicy,
    }),
    authority: create(ExecutionAuthoritySchema, {
      workspacePathPrefixes: [cwd], networkPolicy,
      process: {
        executableRefs: [OPENCODE_ACP_FIXTURE_EXECUTABLE_REF],
        argumentVectorSha256s: [opencodeAcpArgumentVectorSha256(command)],
        environmentKeyRefs, maximumChildProcessCount: 1,
      },
      resources: { maximumOutputBytes: 4_096n, maximumContextBytes: 4_096n, maximumTokenCount: 200n },
      obligations: { reportUsage: true },
    }),
  });
  const agentSession = create(AgentSessionSchema, {
    agentSessionUid: "ags_fixture", agentUid: "agt_fixture", spaceUid: "spc_fixture",
    threadUid: "thr_fixture", harnessRef: "opencode.acp-fixture",
    providerRef: "anthropic", modelRef: "anthropic/claude-fixture",
    ...(persistent ? { providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
      providerStateRef: "fixture-state" } : {}),
    ...(session === "resume" ? { providerSessionRef: "ses_fixture" } : {}),
  });
  const materializedContext = create(MaterializedExecutionContextSchema, {
    inputTurnUid: "trn_input",
    turns: [create(MaterializedTurnSchema, {
      turnUid: "trn_input", participantUid: "prt_owner", threadUid: "thr_fixture", spaceUid: "spc_fixture",
      contentParts: [create(MaterializedContentPartSchema, {
        partIndex: 0, part: create(ContentPartSchema, {
          part: { case: "text", value: create(TextPartSchema, { text: "fixture input" }) },
        }),
      })],
    })],
  });
  const context: HarnessContext = {
    lease, agentSession, materializedContext, environment: {}, maximumOutputBytes: 1024,
    acknowledgedProgressSeq: 0n, interruptionSignal,
    registerInterruptionCleanup(handler) { evidence.interruptionCleanup = handler; },
    requireLeaseLive() {},
    requireProviderEffectAllowed() {},
    async bindAgentSessionProvider(providerSessionRef, idempotencyKey, persistence) {
      evidence.binds.push({ providerSessionRef, persistence, idempotencyKey });
      return create(AgentSessionSchema, {
        ...agentSession, providerSessionRef, providerSessionPersistence: persistence,
      });
    },
    async bindAgentTurnProvider() { throw new WorkerRuntimeError("UNEXPECTED_TURN_BIND"); },
    async reportProgress(progress) {
      const value = progress.progress;
      evidence.progress.push({
        kind: value.case,
        partIndex: value.case === "partAdded" || value.case === "partDelta" ? value.value.partIndex : undefined,
        text: value.case === "partAdded" && value.value.part?.part.case === "text"
          ? value.value.part.part.value.text
          : value.case === "partDelta" ? value.value.appendText : undefined,
        providerEventRef: progress.providerEventRef,
      });
      return 1n;
    },
    async reportProviderUsage(leaseCumulativeUsage, idempotencyKey, sourceEvidenceSha256) {
      evidence.usage.push({
        leaseCumulativeUsage: create(TurnUsageSchema, leaseCumulativeUsage),
        idempotencyKey, sourceEvidenceSha256: new Uint8Array(sourceEvidenceSha256),
      });
      return create(ReportUsageResponseSchema);
    },
  };
  const build = () => createOpenCodeAcpHarness({
    profileRoot, cwd,
    executableRegistry: { [OPENCODE_ACP_FIXTURE_EXECUTABLE_REF]: process.execPath },
    requestTimeoutMs: 1_000, shutdownGraceMs: 100, ...overrides,
  });
  return { context, evidence, profileRoot, cwd, build, harness: build() };
}
function processCommands(): string[] {
  const result = Bun.spawnSync(["/bin/ps", "-axo", "command="], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error("ps failed");
  return new TextDecoder().decode(result.stdout).split("\n");
}
async function fixtureProcessCount(): Promise<number> {
  return processCommands().filter((line) => line.includes(fixture) && !line.includes("bun test")).length;
}
async function sleepChildCount(): Promise<number> {
  return processCommands().filter((line) => line.trim() === "/bin/sleep 2147483").length;
}
function thrownBy(operation: () => unknown): unknown {
  try {
    operation();
  } catch (error) {
    return error;
  }
  return undefined;
}
