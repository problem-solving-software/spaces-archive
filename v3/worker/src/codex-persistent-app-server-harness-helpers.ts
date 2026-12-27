import {
  afterEach,
} from "bun:test";
import {
  create,
  type MessageShape,
} from "@bufbuild/protobuf";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
} from "node:fs/promises";
import {
  join,
} from "node:path";
import {
  tmpdir,
} from "node:os";
import type {
  InstalledCodexSealedIdentity,
} from "./installed-codex-seal.ts";
import {
  ContentPartSchema,
  ExecutionProfile,
  TextPartSchema,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentTurnProviderBindingSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionLeaseSchema,
  ExecutionNetworkMode,
  MaterializedContentPartSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  CODEX_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/codex-provider-profile.ts";
import {
  createPersistentCodexFixtureHarness,
  PERSISTENT_CODEX_FIXTURE_EXECUTABLE_REF,
  processArgumentVectorSha256,
} from "./codex-app-server-harness.ts";
import type {
  HarnessContext,
} from "./production-runtime.ts";
import type {
  InstalledCodexHarnessOptions,
} from "./codex-app-server-harness.ts";
import type {
  VerifiedCodexSpawnAddon,
} from "./verified-codex-spawn.ts";
import {
  ReportUsageResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";

export const fixture = new URL(
  "../fixtures/codex-execution-fixture.ts",
  import.meta.url,
).pathname;

export const roots: string[] = [];

export function installedFixtureSeams(
  fixturePath: string,
  mode: string,
  fixtureEnvironment: Readonly<Record<string, string>>,
  fixtureCwd: string,
): {
  readonly sealedIdentity: InstalledCodexSealedIdentity;
  readonly verifiedSpawnAddon: VerifiedCodexSpawnAddon;
  readonly adaptVerifiedStreams: NonNullable<
    InstalledCodexHarnessOptions["adaptVerifiedStreams"]
  >;
  readonly lifecycle: string[];
  observedRequest?: { pathHint: string; providerHome: string; executionProfile?: string };
} {
  const lifecycle: string[] = [];
  let child: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
  const state: {
    sealedIdentity: InstalledCodexSealedIdentity;
    verifiedSpawnAddon: VerifiedCodexSpawnAddon;
    adaptVerifiedStreams: NonNullable<
      InstalledCodexHarnessOptions["adaptVerifiedStreams"]
    >;
    lifecycle: string[];
    observedRequest?: { pathHint: string; providerHome: string; executionProfile?: string };
  } = {
    // The Host-admitted seal, supplied exactly as operation 17 delivers it.
    sealedIdentity: {
      cdhash: new Uint8Array(20).fill(3),
      device: 16777233n,
      inode: 29023053n,
      size: 212613840n,
      modificationSeconds: 1787220203n,
      modificationNanoseconds: 77215589n,
    },
    lifecycle,
    verifiedSpawnAddon: {
      spawnVerifiedInstalledCodex(request) {
        state.observedRequest = {
          pathHint: request.pathHint,
          providerHome: request.providerHome,
          ...(request.executionProfile === undefined
            ? {}
            : { executionProfile: request.executionProfile }),
        };
        // The fixture still needs the restricted environment it asserts on.
        // Production does not pass one: the addon builds the child's
        // environment itself from the sealed profile.
        child = Bun.spawn([process.execPath, fixturePath, mode], {
          cwd: fixtureCwd,
          env: fixtureEnvironment,
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        });
        return { handle: {}, stdin: 0, stdout: 1, stderr: 2 };
      },
      interrupt: () => {
        lifecycle.push("interrupt");
        return 0;
      },
      terminate: () => {
        lifecycle.push("terminate");
        child?.kill("SIGTERM");
        return 0;
      },
      wait: () => {
        lifecycle.push("wait");
        child?.kill("SIGKILL");
        return { exited: true, code: 0, signal: 0 };
      },
    },
    adaptVerifiedStreams: () => {
      if (child === undefined) throw new Error("fixture not spawned");
      return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr };
    },
  };
  return state;
}

export interface SetupOptions {
  readonly deferBinds?: boolean;
  readonly requestTimeoutMs?: number;
  readonly shutdownGraceMs?: number;
  readonly spawn?: typeof Bun.spawn;
}

export async function setup(mode: string, options: SetupOptions = {}) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "spaces-codex-persistent.")),
  );
  roots.push(root);
  const workspace = join(root, "workspace");
  const providerHome = join(root, "provider");
  await mkdir(workspace, { mode: 0o700 });
  await mkdir(providerHome, { mode: 0o700 });
  await mkdir(join(providerHome, ".codex"), { mode: 0o700 });
  await mkdir(join(providerHome, "tmp"), { mode: 0o700 });
  const environment = {
    HOME: providerHome,
    CODEX_HOME: join(providerHome, ".codex"),
    PATH: "/usr/bin:/bin",
    TMPDIR: join(providerHome, "tmp"),
    LANG: "C",
    LC_ALL: "C",
    NO_COLOR: "1",
  };
  const command = [process.execPath, fixture, `persistent-${mode}`];
  const environmentKeyRefs = Object.keys(environment).sort();
  const lease = create(ExecutionLeaseSchema, {
    executionLeaseUid: "exl_persistent_fixture",
    agentSessionUid: "ags_persistent_fixture",
    dispatchUid: "dsp_persistent_fixture",
    turnUid: "trn_persistent_output",
    participantUid: "prt_agent",
    workerRef: "spaces.worker.runtime-v1",
    executionProfile: ExecutionProfile.RESTRICTED,
    contextManifest: create(ContextManifestSchema, {
      turnUids: ["trn_input"],
      workspacePathPrefixes: [workspace],
      environmentKeyRefs,
      networkPolicy: { mode: ExecutionNetworkMode.NONE },
    }),
    authority: create(ExecutionAuthoritySchema, {
      workspacePathPrefixes: [workspace],
      networkPolicy: { mode: ExecutionNetworkMode.NONE },
      process: {
        executableRefs: [PERSISTENT_CODEX_FIXTURE_EXECUTABLE_REF],
        argumentVectorSha256s: [processArgumentVectorSha256(command)],
        environmentKeyRefs,
        maximumChildProcessCount: 1,
      },
      resources: {
        maximumOutputBytes: 4_096n,
        maximumContextBytes: 4_096n,
        ...(mode.includes("usage") ? { maximumTokenCount: 1_000n } : {}),
      },
      ...(mode.includes("usage") ? { obligations: { reportUsage: true } } : {}),
    }),
  });
  const agentSession = create(AgentSessionSchema, {
    agentSessionUid: lease.agentSessionUid!,
    agentUid: "agt_fixture",
    participantUid: "prt_agent",
    spaceUid: "spc_fixture",
    threadUid: "thr_fixture",
    harnessRef: "openai.codex-app-server",
    providerRef: "openai",
    modelRef: "fixture-model",
    providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
    providerStateRef: CODEX_PERSISTENT_PROVIDER_STATE_REF,
    ...(mode.startsWith("resume-")
      ? { providerSessionRef: "codex-thread-fixture" }
      : {}),
  });
  const materializedContext = create(MaterializedExecutionContextSchema, {
    inputTurnUid: "trn_input",
    turns: [create(MaterializedTurnSchema, {
      turnUid: "trn_input",
      participantUid: "prt_owner",
      threadUid: agentSession.threadUid,
      spaceUid: agentSession.spaceUid,
      contentParts: [create(MaterializedContentPartSchema, {
        partIndex: 0,
        part: create(ContentPartSchema, {
          part: {
            case: "text",
            value: create(TextPartSchema, { text: "fixture input" }),
          },
        }),
      })],
    })],
  });
  const evidence = {
    events: [] as string[],
    progress: [] as string[],
    usage: [] as Array<MessageShape<typeof TurnUsageSchema>>,
    sessionPersistence: AgentProviderSessionPersistence.UNSPECIFIED,
    releaseSessionBind: undefined as (() => void) | undefined,
    releaseTurnBind: undefined as (() => void) | undefined,
  };
  const sessionGate = deferred();
  const turnGate = deferred();
  if (options.deferBinds) {
    evidence.releaseSessionBind = sessionGate.resolve;
    evidence.releaseTurnBind = turnGate.resolve;
  } else {
    sessionGate.resolve();
    turnGate.resolve();
  }
  const context: HarnessContext = {
    lease,
    agentSession,
    materializedContext,
    environment: {},
    maximumOutputBytes: 1_024,
    acknowledgedProgressSeq: 0n,
    interruptionSignal: new AbortController().signal,
    registerInterruptionCleanup() {},
    requireLeaseLive() {},
    async bindAgentSessionProvider(
      providerSessionRef,
      _idempotencyKey,
      persistence,
    ) {
      evidence.events.push("bind-session-request");
      evidence.sessionPersistence = persistence;
      await sessionGate.promise;
      evidence.events.push("bind-session-ack");
      return create(AgentSessionSchema, {
        ...agentSession,
        providerSessionRef,
        providerSessionPersistence: persistence,
      });
    },
    async bindAgentTurnProvider(providerTurnRef) {
      evidence.events.push("bind-turn-request");
      await turnGate.promise;
      evidence.events.push("bind-turn-ack");
      return create(AgentTurnProviderBindingSchema, {
        turnUid: lease.turnUid!,
        agentSessionUid: lease.agentSessionUid!,
        providerSessionRef: "codex-thread-fixture",
        providerTurnRef,
        providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
        providerStateRef: CODEX_PERSISTENT_PROVIDER_STATE_REF,
        establishingExecutionLeaseUid: lease.executionLeaseUid,
      });
    },
    async reportProgress(progress) {
      evidence.events.push("progress");
      const value = progress.progress;
      if (value.case === "partAdded" && value.value.part?.part.case === "text") {
        evidence.progress.push(value.value.part.part.value.text);
      }
      return 1n;
    },
    async reportProviderUsage(usage) {
      const captured = create(TurnUsageSchema, usage);
      evidence.usage.push(captured);
      evidence.events.push(
        `usage:${captured.promptTokenCount}/${captured.completionTokenCount}/${captured.cachedPromptTokenCount ?? 0n}`,
      );
      return create(ReportUsageResponseSchema);
    },
  };
  return {
    context,
    evidence,
    providerHome,
    environment,
    workspace,
    harness: createPersistentCodexFixtureHarness({
      executablePath: process.execPath,
      fixturePath: fixture,
      fixtureMode: `persistent-${mode}`,
      cwd: workspace,
      providerHome,
      environment,
      requestTimeoutMs: options.requestTimeoutMs ?? 1_000,
      shutdownGraceMs: options.shutdownGraceMs ?? 100,
      ...(options.spawn === undefined ? {} : { spawn: options.spawn }),
    }),
  };
}

export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export function waitForAbort(signal: AbortSignal | undefined): Promise<never> {
  if (signal === undefined) throw new Error("deadline AbortSignal is missing");
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

export async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await Bun.sleep(5);
  }
  throw new Error("timed out waiting for fixture evidence");
}

export async function fixtureProcessCount(): Promise<number> {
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

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

// Re-export for split test files.
export {
  afterEach,
  describe,
  expect,
  test,
} from "bun:test";
export {
  create,
  type MessageShape,
} from "@bufbuild/protobuf";
export {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
} from "node:fs/promises";
export {
  join,
} from "node:path";
export {
  tmpdir,
} from "node:os";
export type {
  InstalledCodexSealedIdentity,
} from "./installed-codex-seal.ts";
export {
  ContentPartSchema,
  ExecutionProfile,
  TextPartSchema,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  AgentTurnProviderBindingSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
export {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionLeaseSchema,
  ExecutionNetworkMode,
  ExecutionNetworkPolicySchema,
  MaterializedContentPartSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
export {
  CODEX_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/codex-provider-profile.ts";
export {
  CODEX_PROVIDER_NETWORK_DESTINATION_REF,
  createInstalledCodexHarness,
  createPersistentCodexFixtureHarness,
  INSTALLED_CODEX_EXECUTABLE_REF,
  INSTALLED_CODEX_MAXIMUM_WALL_TIME_MS,
  installedCodexCommand,
  PERSISTENT_CODEX_FIXTURE_EXECUTABLE_REF,
  processArgumentVectorSha256,
} from "./codex-app-server-harness.ts";
export type {
  HarnessContext,
} from "./production-runtime.ts";
export type {
  InstalledCodexHarnessOptions,
} from "./codex-app-server-harness.ts";
export type {
  VerifiedCodexSpawnAddon,
} from "./verified-codex-spawn.ts";
export {
  ReportUsageResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
