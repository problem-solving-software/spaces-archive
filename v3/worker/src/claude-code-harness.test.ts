import { afterEach, describe, expect, test } from "bun:test";
import { create, type MessageShape } from "@bufbuild/protobuf";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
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
  CLAUDE_CODE_ENVIRONMENT_KEY_REFS, CLAUDE_CODE_EXECUTABLE_REF,
  CLAUDE_CODE_PROVIDER_NETWORK_DESTINATION_REF, claudeCodeArgumentVectorSha256, claudeCodeCommand,
  createClaudeCodeHarness,
} from "./claude-code-harness.ts";
import { type HarnessContext, type InterruptionCleanupHandler, WorkerRuntimeError }
  from "./production-runtime.ts";
import { type VerifiedClaudeCodeSpawnAddon, type VerifiedClaudeCodeSpawnRequest }
  from "./verified-claude-code-spawn.ts";
import { INSTALLED_CLAUDE_CODE_PINNED_CDHASH_HEX } from "./installed-claude-code-seal.ts";

const fixture = new URL("./fixtures/claude-code-fixture.ts", import.meta.url).pathname;
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("restricted Claude Code execution harness", () => {
  test("binds the fresh ephemeral session, streams one part, and reports usage", async () => {
    const { harness, context, evidence } = await setup("normal");
    const result = await harness(context);
    expect(evidence.binds).toEqual([{
      providerSessionRef: "claude-session-fixture",
      persistence: AgentProviderSessionPersistence.EPHEMERAL,
      idempotencyKey: "claude-code-bind:ags_fixture",
    }]);
    expect(evidence.progress).toEqual([
      { partIndex: 0, text: "fixture output", providerEventRef: "msg_fixture" },
    ]);
    expect(result.text).toBe("fixture output");
    expect(result.finalParts).toHaveLength(1);
    expect(evidence.usage).toHaveLength(1);
    expect(evidence.usage[0]).toMatchObject({
      leaseCumulativeUsage: {
        promptTokenCount: 70n,
        completionTokenCount: 30n,
        cachedPromptTokenCount: 20n,
      },
      idempotencyKey: expect.stringMatching(/^claude-code-usage:[0-9a-f]{64}$/),
    });
    expect(evidence.usage[0]?.sourceEvidenceSha256).toHaveLength(32);
    expect(result.finalLeaseCumulativeUsage).toMatchObject({ promptTokenCount: 70n });
    expect(await fixtureProcessCount()).toBe(0);
  });
  test("persistent sessions require verified spawn before any fixture process", async () => {
    const { harness, context, evidence } = await setup("normal", {}, "persistent");
    await expect(harness(context)).rejects.toMatchObject({ code: "HARNESS_VERIFIED_SPAWN_REQUIRED" });
    expect(evidence.binds).toEqual([]);
    expect(await fixtureProcessCount()).toBe(0);
  });
  test("binds a persistent session with the Host-selected state ref", async () => {
    const prepared = await verifiedSetup("normal", "persistent");
    await prepared.harness(prepared.context);
    expect(prepared.requests).toEqual([{
      pathHint: process.execPath, identity: sealedRequestIdentity,
      providerHome: prepared.profileRoot, workspace: prepared.cwd, modelRef: "fixture-model",
    }]);
    expect(prepared.evidence.binds).toEqual([{
      providerSessionRef: "claude-session-fixture",
      persistence: AgentProviderSessionPersistence.PERSISTENT,
      idempotencyKey: "claude-code-bind:ags_fixture",
    }]);
    expect(prepared.context.agentSession.providerStateRef).toBe("fixture-state");
    expect(await fixtureProcessCount()).toBe(0);
    await expectHarnessHasNoChildProcessImport();
  });
  test("resumes an already-bound persistent session without rebinding", async () => {
    const prepared = await verifiedSetup("resume", "resume");
    expect((await prepared.harness(prepared.context)).text).toBe("fixture output");
    expect(prepared.requests[0]).toMatchObject({
      pathHint: process.execPath, providerHome: prepared.profileRoot, workspace: prepared.cwd,
      modelRef: "fixture-model", resumeSessionRef: "claude-session-fixture",
    });
    expect(prepared.evidence.binds).toEqual([]);
    expect(prepared.evidence.usage).toHaveLength(1);
    expect(await fixtureProcessCount()).toBe(0);
    await expectHarnessHasNoChildProcessImport();
  });
  test("reports assistant messages in order as successive parts", async () => {
    const { harness, context, evidence } = await setup("progress-order");
    const result = await harness(context);
    expect(evidence.progress).toEqual([
      { partIndex: 0, text: "first part", providerEventRef: "msg_first" },
      { partIndex: 1, text: "fixture output", providerEventRef: "msg_fixture" },
    ]);
    expect(result.finalParts).toHaveLength(2);
    expect(result.text).toBe("fixture output");
  });
  test.each([
    ...["malformed", "unknown-event", "unknown-system", "tool-use", "result-error",
      "text-mismatch", "result-first", "session-mismatch", "no-usage", "usage-invalid"]
      .map((mode) => [mode, "provider_protocol_violation"]),
    ["oversize", "output_limit_exceeded"],
  ])("fails closed on %s", async (mode, reasonRef) => {
    const { harness, context } = await setup(mode);
    await expect(harness(context)).rejects.toMatchObject({ reasonRef });
    expect(await fixtureProcessCount()).toBe(0);
  });
  test("a resumed persistent session cannot bypass verified spawn", async () => {
    const { harness, context, evidence } = await setup("resume-mismatch", {}, "resume");
    await expect(harness(context)).rejects.toMatchObject({ code: "HARNESS_VERIFIED_SPAWN_REQUIRED" });
    expect(evidence.binds).toEqual([]);
  });
  test("rejects a resumed session whose init names another session", async () => {
    const prepared = await verifiedSetup("resume-mismatch", "resume");
    await expect(prepared.harness(prepared.context)).rejects.toMatchObject({
      reasonRef: "provider_protocol_violation", phaseRef: "session",
    });
    expect(prepared.requests[0]).toMatchObject({
      pathHint: process.execPath, providerHome: prepared.profileRoot, workspace: prepared.cwd,
      modelRef: "fixture-model", resumeSessionRef: "claude-session-fixture",
    });
    expect(prepared.evidence.binds).toEqual([]);
    expect(await fixtureProcessCount()).toBe(0);
    await expectHarnessHasNoChildProcessImport();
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
  test("maps a spawn failure without a child", async () => {
    const { harness, context } = await setup("normal", {
      executablePath: fixture, fixtureScriptPath: undefined,
    });
    await expect(harness(context)).rejects.toMatchObject({
      reasonRef: "provider_process_spawn_failed",
      phaseRef: "spawn",
    });
  });
  test("maps a provider death before init with its exit code", async () => {
    const { harness, context } = await setup("process-exit");
    await expect(harness(context)).rejects.toMatchObject({
      reasonRef: "provider_process_exited",
      phaseRef: "initialize",
      childExitCode: 17,
    });
  });
  test("interruption signal reaps the whole process group", async () => {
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
  test("registered interruption cleanup reaps the child before acknowledging", async () => {
    const prepared = await setup("hang", { requestTimeoutMs: 1_000, shutdownGraceMs: 25 });
    const execution = prepared.harness(prepared.context);
    while (prepared.evidence.interruptionCleanup === undefined) await Bun.sleep(1);
    const disposition = await prepared.evidence.interruptionCleanup(create(
      ExecutionLeaseInterruptionSchema,
    ));
    expect(disposition).toBe(ExecutionInterruptionCleanupDisposition.CHILDREN_REAPED);
    await expect(execution).rejects.toBeDefined();
    expect(await fixtureProcessCount()).toBe(0);
  });
  test("maps output and context caps to exact resource details", async () => {
    const output = await setup("normal");
    Object.assign(output.context, { maximumOutputBytes: 4 });
    await expect(output.harness(output.context)).rejects.toMatchObject({
      reasonRef: "output_limit_exceeded",
      resourceLimitRef: "maximum_output_bytes",
    });
    const context = await setup("normal");
    context.context.lease.authority!.resources!.maximumContextBytes = 1n;
    await expect(context.harness(context.context)).rejects.toMatchObject({
      reasonRef: "context_limit_exceeded",
      resourceLimitRef: "maximum_context_bytes",
    });
  });
  test("rejects unsupported profiles, sessions, and contexts before launch", async () => {
    const native = await setup("normal");
    native.context.lease.executionProfile = ExecutionProfile.NATIVE;
    await expect(native.harness(native.context)).rejects.toMatchObject({
      code: "HARNESS_EXECUTION_PROFILE_UNSUPPORTED",
    });
    const ephemeralResume = await setup("resume");
    ephemeralResume.context.agentSession.providerSessionRef = "claude-session-fixture";
    await expect(ephemeralResume.harness(ephemeralResume.context)).rejects.toMatchObject({
      code: "HARNESS_EXECUTION_PROFILE_UNSUPPORTED",
    });
    const prepared = await setup("normal");
    await expect(prepared.harness({
      ...prepared.context,
      materializedContext: create(MaterializedExecutionContextSchema),
    })).rejects.toMatchObject({ code: "HARNESS_CONTEXT_UNSUPPORTED" });
    expect(prepared.evidence.binds).toEqual([]);
    expect(await fixtureProcessCount()).toBe(0);
  });
  test.each([
    ["wrong executable ref", (c: HarnessContext) =>
      c.lease.authority!.process!.executableRefs = ["openai.codex-app-server"]],
    ["wrong argv digest", (c: HarnessContext) =>
      c.lease.authority!.process!.argumentVectorSha256s = [new Uint8Array(32)]],
    ["network denied", (c: HarnessContext) => c.lease.authority!.networkPolicy!.mode = ExecutionNetworkMode.NONE],
    ["environment widened", (c: HarnessContext) => c.lease.authority!.process!.environmentKeyRefs.push("ANTHROPIC_API_KEY")],
    ["effect authority", (c: HarnessContext) => c.lease.authority!.effectRefs.push("effect.shell")],
    ["token cap without usage obligation", (c: HarnessContext) => c.lease.authority!.obligations = undefined],
    ["workspace alias", (c: HarnessContext) => c.lease.contextManifest!.workspacePathPrefixes[0] += "/."],
  ])("rejects %s before child launch", async (_name, mutate) => {
    const prepared = await setup("normal");
    mutate(prepared.context);
    await expect(prepared.harness(prepared.context)).rejects
      .toMatchObject({ code: "HARNESS_AUTHORITY_MISMATCH" });
    expect(prepared.evidence.binds).toEqual([]);
  });
  test("refuses non-canonical executables and incomplete profiles", async () => {
    const prepared = await setup("normal");
    expect(() => createClaudeCodeHarness({
      executablePath: "bun", fixtureScriptPath: fixture,
      profileRoot: prepared.profileRoot, cwd: prepared.profileRoot,
    })).toThrow("HARNESS_EXECUTABLE_INVALID");
    const resumed = await setup("resume", {}, "resume");
    resumed.context.agentSession.modelRef = "bad\0model";
    const failure = await Promise.resolve()
      .then(() => resumed.harness(resumed.context))
      .then(() => undefined, (error: unknown) => error);
    // The shared command error must be translated at the Worker boundary; an untranslated
    // ClaudeCodeCommandError carries the same code but would surface as WORKER_RUNTIME_INTERNAL.
    expect(failure).toBeInstanceOf(WorkerRuntimeError);
    expect(failure).toMatchObject({ code: "HARNESS_EXECUTABLE_INVALID" });
    await rm(join(prepared.profileRoot, "tmp"), { recursive: true });
    expect(() => prepared.build()).toThrow("HARNESS_PROFILE_UNSAFE");
  });
  test.each([
    ["world-readable profile root (0755)", "profile_root", (root: string) => chmod(root, 0o755)],
    ["group-writable config dir (0770)", "config_dir", (root: string) =>
      chmod(join(root, ".claude"), 0o770)],
    ["symlinked config dir", "config_dir", async (root: string) => {
      await rm(join(root, ".claude"), { recursive: true });
      await mkdir(join(root, "elsewhere"), { mode: 0o700 });
      await writeFile(join(root, "elsewhere", "fixture-mode"), "hang");
      await symlink(join(root, "elsewhere"), join(root, ".claude"));
    }],
    ["world-writable TMPDIR (0777)", "temporary_dir", (root: string) =>
      chmod(join(root, "tmp"), 0o777)],
  ])("refuses an unsafe profile (%s) at creation and before spawn", async (_n, roleRef, mutate) => {
    // A wrong owner cannot be simulated without root; every happy path exercises the uid check.
    const prepared = await setup("hang");
    await mutate(prepared.profileRoot);
    const creationError = thrownBy(prepared.build);
    expect(creationError).toMatchObject({ code: "HARNESS_PROFILE_UNSAFE", roleRef });
    expect((creationError as Error).message).not.toContain(prepared.profileRoot);
    await expect(prepared.harness(prepared.context)).rejects.toMatchObject({
      code: "HARNESS_PROFILE_UNSAFE",
      roleRef,
    });
    expect(prepared.evidence.binds).toEqual([]);
    expect(prepared.evidence.interruptionCleanup).toBeUndefined();
    expect(await fixtureProcessCount()).toBe(0);
  });
  test("pins the bidirectional stream-json argv", () => {
    expect(claudeCodeCommand({
      executablePath: "/opt/homebrew/bin/claude",
      modelRef: "claude-x",
      persistent: true,
      resumeSessionRef: "ses_1",
    })).toEqual([
      "/opt/homebrew/bin/claude", "--print", "--input-format", "stream-json",
      "--output-format", "stream-json", "--verbose", "--replay-user-messages",
      "--permission-prompt-tool", "stdio", "--permission-mode", "default",
      "--strict-mcp-config", "--disable-slash-commands", "--setting-sources", "user",
      "--safe-mode", "--model", "claude-x", "--resume", "ses_1",
    ]);
    expect(claudeCodeCommand({ executablePath: "/opt/homebrew/bin/claude",
      modelRef: "claude-x", persistent: false })).toContain("--no-session-persistence");
    const digest = claudeCodeArgumentVectorSha256(["a", "", "b"]);
    expect(digest).toHaveLength(32);
    expect(digest).not.toEqual(claudeCodeArgumentVectorSha256(["a", "b"]));
    expect(digest).toEqual(claudeCodeArgumentVectorSha256(["a", "", "b"]));
    expect(() => claudeCodeArgumentVectorSha256(["bad\0"])).toThrow("HARNESS_EXECUTABLE_INVALID");
    expect(() => claudeCodeArgumentVectorSha256(["bad\ud800"])).toThrow("HARNESS_EXECUTABLE_INVALID");
    expect(() => claudeCodeArgumentVectorSha256([])).toThrow("HARNESS_EXECUTABLE_INVALID");
  });
});

async function setup(
  mode: string,
  overrides: Partial<Parameters<typeof createClaudeCodeHarness>[0]> = {},
  session: "ephemeral" | "persistent" | "resume" = "ephemeral",
  interruptionSignal: AbortSignal = new AbortController().signal,
) {
  const root = await temporaryRoot();
  const profileRoot = join(root, "profile");
  const cwd = join(root, "workspace");
  await mkdir(join(profileRoot, ".claude"), { recursive: true, mode: 0o700 });
  await mkdir(join(profileRoot, "tmp"), { recursive: true, mode: 0o700 });
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  await writeFile(join(profileRoot, ".claude", "fixture-mode"), mode);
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
  const command = claudeCodeCommand({
    executablePath: overrides.executablePath ?? process.execPath,
    fixtureScriptPath: "fixtureScriptPath" in overrides ? overrides.fixtureScriptPath : fixture,
    modelRef: "fixture-model",
    persistent,
    resumeSessionRef: session === "resume" ? "claude-session-fixture" : undefined,
  });
  const environmentKeyRefs = [...CLAUDE_CODE_ENVIRONMENT_KEY_REFS];
  const networkPolicy = {
    mode: ExecutionNetworkMode.ALLOW_LIST,
    destinationRefs: [CLAUDE_CODE_PROVIDER_NETWORK_DESTINATION_REF],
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
        executableRefs: [CLAUDE_CODE_EXECUTABLE_REF],
        argumentVectorSha256s: [claudeCodeArgumentVectorSha256(command)],
        environmentKeyRefs, maximumChildProcessCount: 1,
      },
      resources: { maximumOutputBytes: 4_096n, maximumContextBytes: 4_096n,
        maximumTokenCount: 200n },
      obligations: { reportUsage: true },
    }),
  });
  const agentSession = create(AgentSessionSchema, {
    agentSessionUid: "ags_fixture", agentUid: "agt_fixture", spaceUid: "spc_fixture",
    threadUid: "thr_fixture", harnessRef: "anthropic.claude-code",
    providerRef: "fixture-provider", modelRef: "fixture-model",
    ...(persistent ? { providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
      providerStateRef: "fixture-state" } : {}),
    ...(session === "resume" ? { providerSessionRef: "claude-session-fixture" } : {}),
  });
  const materializedContext = create(MaterializedExecutionContextSchema, {
    inputTurnUid: "trn_input",
    turns: [create(MaterializedTurnSchema, {
      turnUid: "trn_input", participantUid: "prt_owner",
      threadUid: "thr_fixture", spaceUid: "spc_fixture",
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
        partIndex: value.case === "partAdded" ? value.value.partIndex : undefined,
        text: value.case === "partAdded" && value.value.part?.part.case === "text"
          ? value.value.part.part.value.text
          : undefined,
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
  const build = () => createClaudeCodeHarness({
    executablePath: process.execPath, fixtureScriptPath: fixture, profileRoot, cwd,
    requestTimeoutMs: 1_000, shutdownGraceMs: 100, ...overrides,
  });
  return { context, evidence, profileRoot, cwd, build, harness: build() };
}
const sealedIdentity = {
  cdhash: Uint8Array.from(Buffer.from(INSTALLED_CLAUDE_CODE_PINNED_CDHASH_HEX, "hex")),
  device: 11n, inode: 12n, size: 13n, modificationSeconds: 14n, modificationNanoseconds: 15n,
};
const sealedRequestIdentity = {
  cdhash: sealedIdentity.cdhash,
  device: "11", inode: "12", size: "13", modificationSeconds: "14", modificationNanoseconds: "15",
};
async function verifiedSetup(mode: string, session: "persistent" | "resume") {
  const requests: VerifiedClaudeCodeSpawnRequest[] = [];
  let interrupt: () => void = () => undefined;
  let terminate: () => void = () => undefined;
  let exited = Promise.resolve(0);
  const addon: VerifiedClaudeCodeSpawnAddon = {
    spawnVerifiedInstalledClaudeCode(request) {
      requests.push(request);
      return { handle: {}, stdin: 101, stdout: 102, stderr: 103 };
    },
    interrupt: () => (interrupt(), 0),
    terminate: () => (terminate(), 0),
    wait: async () => ({ exited: true, code: await exited, signal: 0 }),
  };
  const prepared = await setup(mode, { verifiedSpawn: {
    sealedIdentity, addon, closeDescriptor: () => undefined,
    adaptStreams: () => {
      const request = requests.at(-1)!;
      const command = claudeCodeCommand({
        executablePath: process.execPath, fixtureScriptPath: fixture,
        modelRef: request.modelRef, persistent: true,
        ...(request.resumeSessionRef === undefined ? {} : { resumeSessionRef: request.resumeSessionRef }),
      });
      const child = Bun.spawn([...command], {
        cwd: request.workspace,
        env: {
          CLAUDE_CONFIG_DIR: join(request.providerHome, ".claude"), HOME: request.providerHome,
          LANG: "C", NO_COLOR: "1", PATH: "/usr/bin:/bin", TMPDIR: join(request.providerHome, "tmp"),
        },
        stdin: "pipe", stdout: "pipe", stderr: "pipe",
      });
      interrupt = () => child.kill("SIGINT");
      terminate = () => child.kill("SIGKILL");
      exited = child.exited;
      return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr };
    },
  } }, session);
  return { ...prepared, requests };
}
async function expectHarnessHasNoChildProcessImport(): Promise<void> {
  expect(await Bun.file(new URL("./claude-code-harness.ts", import.meta.url)).text())
    .not.toContain("node:child_process");
}
async function temporaryRoot(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "spaces-claude-code-execution.")));
  roots.push(root);
  return root;
}
function processCommands(): string[] {
  const result = Bun.spawnSync(["/bin/ps", "-axo", "command="], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error("ps failed");
  return new TextDecoder().decode(result.stdout).split("\n");
}
async function fixtureProcessCount(): Promise<number> {
  return processCommands()
    .filter((line) => line.includes(fixture) && !line.includes("bun test"))
    .length;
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
