import { describe, expect, test } from "bun:test";
import {
  create,
} from "@bufbuild/protobuf";
import {
  chmod,
} from "node:fs/promises";
import {
  join,
} from "node:path";
import {
  AgentProviderSessionPersistence,
  ExecutionNetworkMode,
  ExecutionNetworkPolicySchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { ExecutionProfile } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CODEX_PROVIDER_NETWORK_DESTINATION_REF,
  createInstalledCodexHarness,
  INSTALLED_CODEX_EXECUTABLE_REF,
  INSTALLED_CODEX_MAXIMUM_WALL_TIME_MS,
  installedCodexCommand,
  processArgumentVectorSha256,
} from "./codex-app-server-harness.ts";
import {
  CODEX_LOCAL_USER_PROVIDER_STATE_REF,
  installedCodexProviderGovernedCommand,
} from "../../shared/ts/installed-codex-profile.ts";
import type {
  HarnessContext,
} from "./production-runtime.ts";
import {
  fixture,
  fixtureProcessCount,
  installedFixtureSeams,
  setup,
  waitFor,
  waitForAbort,
} from "./codex-persistent-app-server-harness-helpers.ts";

describe("fresh persistent Codex fixture harness", () => {
test("resumes the durable provider thread and acknowledges its baseline before the new Turn", async () => {
    const prepared = await setup("resume-usage");
    const result = await prepared.harness(prepared.context);

    expect(prepared.evidence.events).toEqual([
      "bind-turn-request",
      "bind-turn-ack",
      "usage:0/0/0",
      "progress",
      "usage:20/15/10",
    ]);
    expect(prepared.evidence.events).not.toContain("bind-session-request");
    expect(prepared.evidence.usage).toHaveLength(2);
    expect(result.finalLeaseCumulativeUsage).toMatchObject({
      promptTokenCount: 20n,
      completionTokenCount: 15n,
      cachedPromptTokenCount: 10n,
    });
    expect(prepared.context.agentSession.providerSessionRef).toBe(
      "codex-thread-fixture",
    );
    expect(await fixtureProcessCount()).toBe(0);
  });

test("pins installed execution argv, provider-only network, and disabled effect tools", async () => {
    const prepared = await setup("normal");
    const command = installedCodexCommand(process.execPath);
    prepared.context.lease.contextManifest!.networkPolicy = create(ExecutionNetworkPolicySchema, {
      mode: ExecutionNetworkMode.ALLOW_LIST,
      destinationRefs: [CODEX_PROVIDER_NETWORK_DESTINATION_REF],
    });
    prepared.context.lease.authority!.networkPolicy = create(ExecutionNetworkPolicySchema, {
      mode: ExecutionNetworkMode.ALLOW_LIST,
      destinationRefs: [CODEX_PROVIDER_NETWORK_DESTINATION_REF],
    });
    prepared.context.lease.authority!.process!.executableRefs = [INSTALLED_CODEX_EXECUTABLE_REF];
    prepared.context.lease.authority!.process!.argumentVectorSha256s = [
      processArgumentVectorSha256(command),
    ];
    prepared.context.lease.authority!.resources!.maximumWallTimeMs =
      INSTALLED_CODEX_MAXIMUM_WALL_TIME_MS;
    const seams = installedFixtureSeams(
      fixture,
      "installed-normal",
      prepared.environment,
      prepared.workspace,
    );
    const harness = createInstalledCodexHarness({
      executablePath: process.execPath,
      cwd: prepared.workspace,
      environment: prepared.environment,
      requestTimeoutMs: 1_000,
      shutdownGraceMs: 100,
      ...seams,
    });

    const result = await harness(prepared.context);
    // The pinned argv is still what the signed authority is validated against;
    // it is simply no longer what starts the child.
    expect(seams.observedRequest?.pathHint).toBe(process.execPath);
    expect(command).toContain("features.shell_tool=false");
    expect(command).toContain("features.unified_exec=false");
    expect(command).toContain("mcp_servers={}");
    expect(result.text).toBe("fixture output");
  });

test("provider-governed installed execution reaches only the marked local native launch", async () => {
    const prepared = await setup("normal");
    delete (prepared.environment as { LC_ALL?: string }).LC_ALL;
    const environmentKeys = Object.keys(prepared.environment).sort();
    prepared.context.lease.executionProfile = ExecutionProfile.PROVIDER_GOVERNED;
    prepared.context.lease.contextManifest!.environmentKeyRefs = environmentKeys;
    prepared.context.lease.contextManifest!.networkPolicy = create(ExecutionNetworkPolicySchema, {
      mode: ExecutionNetworkMode.ALLOW_LIST,
      destinationRefs: [CODEX_PROVIDER_NETWORK_DESTINATION_REF],
    });
    prepared.context.lease.authority!.networkPolicy = create(ExecutionNetworkPolicySchema, {
      mode: ExecutionNetworkMode.ALLOW_LIST,
      destinationRefs: [CODEX_PROVIDER_NETWORK_DESTINATION_REF],
    });
    prepared.context.lease.authority!.process!.environmentKeyRefs = environmentKeys;
    prepared.context.lease.authority!.process!.executableRefs = [INSTALLED_CODEX_EXECUTABLE_REF];
    prepared.context.lease.authority!.process!.argumentVectorSha256s = [
      processArgumentVectorSha256(installedCodexProviderGovernedCommand(process.execPath)),
    ];
    prepared.context.lease.authority!.resources!.maximumWallTimeMs =
      INSTALLED_CODEX_MAXIMUM_WALL_TIME_MS;
    prepared.context.agentSession.providerStateRef = CODEX_LOCAL_USER_PROVIDER_STATE_REF;
    const seams = installedFixtureSeams(
      fixture, "installed-normal", prepared.environment, prepared.workspace,
    );
    const harness = createInstalledCodexHarness({
      executablePath: process.execPath, cwd: prepared.workspace,
      environment: prepared.environment, requestTimeoutMs: 1_000,
      shutdownGraceMs: 100, ...seams,
    });
    await expect(harness(prepared.context)).rejects.toMatchObject({
      reasonRef: "provider_process_exited",
    });
    expect(seams.observedRequest).toMatchObject({
      providerHome: prepared.workspace,
      executionProfile: "provider_governed",
    });
  });

test("bounds an installed Turn's durable session bind within its signed wall authority", async () => {
    const prepared = await setup("normal");
    const command = installedCodexCommand(process.execPath);
    prepared.context.lease.contextManifest!.networkPolicy = create(ExecutionNetworkPolicySchema, {
      mode: ExecutionNetworkMode.ALLOW_LIST,
      destinationRefs: [CODEX_PROVIDER_NETWORK_DESTINATION_REF],
    });
    prepared.context.lease.authority!.networkPolicy = create(ExecutionNetworkPolicySchema, {
      mode: ExecutionNetworkMode.ALLOW_LIST,
      destinationRefs: [CODEX_PROVIDER_NETWORK_DESTINATION_REF],
    });
    prepared.context.lease.authority!.process!.executableRefs = [INSTALLED_CODEX_EXECUTABLE_REF];
    prepared.context.lease.authority!.process!.argumentVectorSha256s = [
      processArgumentVectorSha256(command),
    ];
    prepared.context.lease.authority!.resources!.maximumWallTimeMs =
      INSTALLED_CODEX_MAXIMUM_WALL_TIME_MS;
    const realDateNow = Date.now;
    let now = realDateNow();
    let leaseChecks = 0;
    let bindCalled = false;
    Object.assign(prepared.context, {
      requireLeaseLive() {
        leaseChecks += 1;
        if (leaseChecks === 4) now += Number(INSTALLED_CODEX_MAXIMUM_WALL_TIME_MS);
      },
      async bindAgentSessionProvider() {
        bindCalled = true;
        throw new Error("bind must not start after the signed wall deadline");
      },
    });
    const harness = createInstalledCodexHarness({
      executablePath: process.execPath,
      cwd: prepared.workspace,
      environment: prepared.environment,
      requestTimeoutMs: 1_000,
      shutdownGraceMs: 25,
      ...installedFixtureSeams(
        fixture,
        "installed-normal",
        prepared.environment,
        prepared.workspace,
      ),
    });

    Date.now = () => now;
    try {
      await expect(harness(prepared.context)).rejects.toMatchObject({
        reasonRef: "provider_unresponsive",
      });
    } finally {
      Date.now = realDateNow;
    }
    expect(bindCalled).toBe(false);
    expect(await fixtureProcessCount()).toBe(0);
  });

test("awaits exact persistent session and Turn binds before later effects", async () => {
    const prepared = await setup("normal", { deferBinds: true });
    const execution = prepared.harness(prepared.context);

    await waitFor(() => prepared.evidence.events.includes("bind-session-request"));
    expect(prepared.evidence.events).toEqual(["bind-session-request"]);
    expect(prepared.evidence.progress).toHaveLength(0);
    prepared.evidence.releaseSessionBind?.();

    await waitFor(() => prepared.evidence.events.includes("bind-turn-request"));
    expect(prepared.evidence.events).toEqual([
      "bind-session-request",
      "bind-session-ack",
      "bind-turn-request",
    ]);
    expect(prepared.evidence.progress).toHaveLength(0);
    prepared.evidence.releaseTurnBind?.();

    const result = await execution;
    expect(prepared.evidence.events).toEqual([
      "bind-session-request",
      "bind-session-ack",
      "bind-turn-request",
      "bind-turn-ack",
      "progress",
    ]);
    expect(prepared.evidence.sessionPersistence).toBe(
      AgentProviderSessionPersistence.PERSISTENT,
    );
    expect(prepared.evidence.progress).toEqual(["fixture output"]);
    expect(result.text).toBe("fixture output");
    expect(result.finalParts).toHaveLength(1);
    expect(await fixtureProcessCount()).toBe(0);
  });

test("bounds durable session binding, Turn binding, and progress reporting waits", async () => {
    const sessionBind = await setup("normal", { requestTimeoutMs: 200 });
    const bindSession = sessionBind.context.bindAgentSessionProvider;
    let sessionCommitAttempted = false;
    Object.assign(sessionBind.context, {
      async bindAgentSessionProvider(...args: Parameters<typeof bindSession>) {
        await waitForAbort(args[3]);
        sessionCommitAttempted = true;
        return bindSession(...args);
      },
    });
    await expect(sessionBind.harness(sessionBind.context)).rejects.toMatchObject({
      reasonRef: "provider_unresponsive",
    });
    expect(sessionCommitAttempted).toBe(false);
    expect(await fixtureProcessCount()).toBe(0);

    const turnBind = await setup("normal", { requestTimeoutMs: 200 });
    const bindTurn = turnBind.context.bindAgentTurnProvider;
    let turnCommitAttempted = false;
    Object.assign(turnBind.context, {
      async bindAgentTurnProvider(...args: Parameters<typeof bindTurn>) {
        await waitForAbort(args[2]);
        turnCommitAttempted = true;
        return bindTurn(...args);
      },
    });
    await expect(turnBind.harness(turnBind.context)).rejects.toMatchObject({
      reasonRef: "provider_unresponsive",
    });
    expect(turnCommitAttempted).toBe(false);
    expect(await fixtureProcessCount()).toBe(0);

    const progress = await setup("normal", { requestTimeoutMs: 200 });
    const reportProgress = progress.context.reportProgress;
    let progressCommitAttempted = false;
    Object.assign(progress.context, {
      async reportProgress(...args: Parameters<typeof reportProgress>) {
        await waitForAbort(args[1]);
        progressCommitAttempted = true;
        return reportProgress(...args);
      },
    });
    await expect(progress.harness(progress.context)).rejects.toMatchObject({
      reasonRef: "provider_unresponsive",
    });
    expect(progressCommitAttempted).toBe(false);
    expect(await fixtureProcessCount()).toBe(0);
  });

test("uses a separate exact private provider profile and ignores hostile context env", async () => {
    let childEnvironment: Readonly<Record<string, string>> | undefined;
    const prepared = await setup("normal", {
      spawn: ((...args: unknown[]) => {
        const command = args[0] as string[];
        const spawnOptions = args[1] as Parameters<typeof Bun.spawn>[0] & {
          env: Readonly<Record<string, string>>;
        };
        childEnvironment = spawnOptions.env;
        return Bun.spawn(command, spawnOptions);
      }) as typeof Bun.spawn,
    });
    Object.assign(prepared.context, {
      environment: {
        HOME: "/attacker",
        CODEX_HOME: "/attacker/.codex",
        PATH: "/attacker/bin",
        OPENAI_API_KEY: "synthetic-forbidden",
        CODEX_ACCESS_TOKEN: "synthetic-forbidden",
        SPACES_CODEX_EXECUTABLE: "/attacker/codex",
      },
    });

    await prepared.harness(prepared.context);
    expect(Object.keys(childEnvironment ?? {}).sort()).toEqual([
      "CODEX_HOME",
      "HOME",
      "LANG",
      "LC_ALL",
      "NO_COLOR",
      "PATH",
      "TMPDIR",
    ]);
    expect(childEnvironment).toMatchObject({
      HOME: prepared.providerHome,
      CODEX_HOME: join(prepared.providerHome, ".codex"),
      TMPDIR: join(prepared.providerHome, "tmp"),
      PATH: "/usr/bin:/bin",
    });
    expect(JSON.stringify(childEnvironment)).not.toContain("synthetic-forbidden");
    expect(prepared.workspace).not.toBe(prepared.providerHome);
    expect(await fixtureProcessCount()).toBe(0);
  });

test.each([
    ["ephemeral session", (context: HarnessContext) => {
      context.agentSession.providerSessionPersistence =
        AgentProviderSessionPersistence.EPHEMERAL;
      context.agentSession.providerStateRef = undefined;
    }],
    ["missing state ref", (context: HarnessContext) => {
      context.agentSession.providerStateRef = undefined;
    }],
    ["changed state ref", (context: HarnessContext) => {
      context.agentSession.providerStateRef = "spaces.provider-state.changed.v1";
    }],
    ["wrong harness", (context: HarnessContext) => {
      context.agentSession.harnessRef = "harness.other";
    }],
    ["wrong provider", (context: HarnessContext) => {
      context.agentSession.providerRef = "provider.other";
    }],
  ])("rejects %s before fixture spawn", async (_name, mutate) => {
    let spawnCalls = 0;
    const prepared = await setup("normal", {
      spawn() {
        spawnCalls += 1;
        throw new Error("spawn must not be reached");
      },
    });
    mutate(prepared.context);
    await expect(prepared.harness(prepared.context)).rejects.toMatchObject({
      code: "HARNESS_EXECUTION_PROFILE_UNSUPPORTED",
    });
    expect(spawnCalls).toBe(0);
    expect(prepared.evidence.events).toHaveLength(0);
  });

test("revalidates exact private profile modes before spawn", async () => {
    let spawnCalls = 0;
    const prepared = await setup("normal", {
      spawn() {
        spawnCalls += 1;
        throw new Error("spawn must not be reached");
      },
    });
    await chmod(join(prepared.providerHome, ".codex"), 0o755);
    await expect(prepared.harness(prepared.context)).rejects.toMatchObject({
      code: "HARNESS_ENVIRONMENT_FORBIDDEN",
    });
    expect(spawnCalls).toBe(0);
    expect(prepared.evidence.events).toHaveLength(0);
  });

test.each([
    ["thread-ephemeral", "provider_protocol_violation"],
    ["effectful-item-started", "provider_protocol_violation"],
    ["server-request", "server_request_declined"],
    ["wrong-thread", "provider_protocol_violation"],
    ["malformed", "provider_protocol_violation"],
  ])("fails closed on persistent %s", async (mode, reasonRef) => {
    const prepared = await setup(mode);
    await expect(prepared.harness(prepared.context)).rejects.toMatchObject({ reasonRef });
    expect(prepared.evidence.progress).toHaveLength(0);
    expect(await fixtureProcessCount()).toBe(0);
  });

test.each([
    ["resume-rejected", "provider_session_resume_rejected"],
    ["resume-thread-not-found", "provider_session_not_found"],
  ])("maps %s through the structured failure registry", async (mode, reasonRef) => {
    const prepared = await setup(mode);
    await expect(prepared.harness(prepared.context)).rejects.toMatchObject({
      reasonRef,
      phaseRef: "session",
    });
    expect(prepared.evidence.events).toHaveLength(0);
    expect(await fixtureProcessCount()).toBe(0);
  });

test("rejects a resumed provider cumulative regression after the durable baseline", async () => {
    const prepared = await setup("resume-usage-regression");
    await expect(prepared.harness(prepared.context)).rejects.toMatchObject({
      reasonRef: "provider_protocol_violation",
      phaseRef: "completion",
    });
    expect(prepared.evidence.usage).toHaveLength(2);
    expect(prepared.evidence.usage[0]).toMatchObject({
      promptTokenCount: 0n,
      completionTokenCount: 0n,
    });
    expect(prepared.evidence.usage[1]).toMatchObject({
      promptTokenCount: 20n,
      completionTokenCount: 15n,
    });
    expect(await fixtureProcessCount()).toBe(0);
  });

test.each(["hang", "term-resistant"])("bounds and reaps persistent %s", async (mode) => {
    const prepared = await setup(mode, {
      requestTimeoutMs: 25,
      shutdownGraceMs: 25,
    });
    await expect(prepared.harness(prepared.context)).rejects.toMatchObject({
      reasonRef: "provider_unresponsive",
    });
    expect(await fixtureProcessCount()).toBe(0);
  });
});
