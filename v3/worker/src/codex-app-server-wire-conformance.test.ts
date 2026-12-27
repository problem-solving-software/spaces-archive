import { afterEach, describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  ContentPartSchema,
  ExecutionProfile,
  TextPartSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentTurnProviderBindingSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionNetworkMode,
  ExecutionLeaseSchema,
  MaterializedContentPartSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ReportUsageResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  isolatedCodexEnvironment,
  readCodexProviderTurnTerminal,
} from "./codex-app-server-adapter.ts";
import { createFixtureCodexTransport } from "./verified-codex-transport.ts";
import {
  createPersistentCodexFixtureHarness,
  createRestrictedCodexHarness,
  PERSISTENT_CODEX_FIXTURE_EXECUTABLE_REF,
  processArgumentVectorSha256,
  RESTRICTED_CODEX_FIXTURE_EXECUTABLE_REF,
} from "./codex-app-server-harness.ts";
import { type HarnessContext } from "./production-runtime.ts";
import {
  CODEX_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/codex-provider-profile.ts";
import {
  contractViolations,
  type CodexContractProjection,
  type ProjectedShape,
} from "./codex-app-server-contract-projection.ts";

/**
 * Wire conformance for the current installed 0.153.4 protocol shapes.
 *
 * The sibling projection test proves the checked-in contract is a faithful
 * projection of the real generated alpha.15 schema. This test closes the other
 * half: it drives the real restricted harness against a recording app-server
 * and asserts that every request the harness actually emits, and every response
 * and notification it accepts, satisfies that same contract field by field.
 *
 * Together they answer "does the code match the schema we bumped to" rather
 * than the weaker "does the schema contain a method with this name".
 */
const recorder = new URL(
  "../fixtures/codex-contract-recorder-fixture.ts",
  import.meta.url,
).pathname;

const contract = JSON.parse(
  readFileSync(
    new URL("../fixtures/codex-app-server-0.153.4-contract.json", import.meta.url),
    "utf8",
  ),
) as CodexContractProjection;

interface RecordedLine {
  readonly direction: "client" | "server";
  readonly message: Record<string, unknown>;
}

const temporaries: string[] = [];

afterEach(async () => {
  await Promise.all(temporaries.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })
  ));
});

describe("restricted Codex harness wire conformance with current 0.153.4", () => {
  test("emits a fresh-thread exchange whose every message satisfies the contract", async () => {
    const recorded = await runRecordedTurn("normal");
    const client = requests(recorded);

    // The exact method sequence the pinned adapter drives for a fresh thread.
    expect(client.map((entry) => entry.method)).toEqual([
      "initialize",
      "initialized",
      "thread/start",
      "turn/start",
    ]);

    expectConforms("request:thread/start params", params(client, "thread/start"));
    expectConforms("request:turn/start params", params(client, "turn/start"));

    // The restricted posture must survive on the wire, not just in the code.
    expect(params(client, "thread/start")).toMatchObject({
      approvalPolicy: "on-request",
      sandbox: "read-only",
      ephemeral: true,
    });
    expect(params(client, "turn/start")).toMatchObject({
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    });
    expectConforms(
      "shape:ReadOnlySandboxPolicy",
      (params(client, "turn/start") as { sandboxPolicy: unknown }).sandboxPolicy,
    );
    for (const item of (params(client, "turn/start") as { input: unknown[] }).input) {
      expectConforms("shape:TextUserInput", item);
    }

    expectServerShapes(recorded);
  });

  test("emits a resumed-thread exchange whose every message satisfies the contract", async () => {
    const recorded = await runRecordedTurn("resume");
    const client = requests(recorded);

    // A resumed session must reach thread/resume and never thread/start.
    expect(client.map((entry) => entry.method)).toEqual([
      "initialize",
      "initialized",
      "thread/resume",
      "turn/start",
    ]);
    expectConforms("request:thread/resume params", params(client, "thread/resume"));
    expect(params(client, "thread/resume")).toMatchObject({
      threadId: "codex-thread-fixture",
      approvalPolicy: "on-request",
      sandbox: "read-only",
    });

    expectServerShapes(recorded);
  });
});

describe("provider-terminal cleanup wire conformance with current 0.153.4", () => {
  test("reads and interrupts with contract-conformant thread/read and turn/interrupt", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "spaces-codex-cleanup.")));
    temporaries.push(home);
    const environment = isolatedCodexEnvironment(home);
    const recordPath = join(environment.TMPDIR!, "spaces-codex-contract-cleanup.json");
    temporaries.push(recordPath);

    const result = await readCodexProviderTurnTerminal({
      executable: process.execPath,
      command: [process.execPath, recorder, "cleanup"],
      cwd: home,
      environment,
      providerSessionRef: "codex-thread-fixture",
      providerTurnRef: "codex-turn-fixture",
      maximumReadAttempts: 2,
      readBackoffMs: 1,
      handshakeTimeoutMs: 2_000,
      shutdownGraceMs: 200,
      verifiedTransport: createFixtureCodexTransport(() =>
        Bun.spawn([process.execPath, recorder, "cleanup"], {
          cwd: home,
          env: environment,
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        })
      ),
    });
    // Interrupt is only a hint; terminal state comes from the official reread.
    expect(result).toMatchObject({ interruptSent: true, readAttempts: 2 });

    const recorded = JSON.parse(readFileSync(recordPath, "utf8")) as RecordedLine[];
    const client = requests(recorded);
    expect(client.map((entry) => entry.method)).toEqual([
      "initialize",
      "initialized",
      "thread/read",
      "turn/interrupt",
      "thread/read",
    ]);

    for (const entry of client.filter((value) => value.method === "thread/read")) {
      expectConforms("request:thread/read params", entry.params);
      // Terminal evidence requires non-experimental includeTurns.
      expect(entry.params).toEqual({
        threadId: "codex-thread-fixture",
        includeTurns: true,
      });
    }
    expectConforms("request:turn/interrupt params", params(client, "turn/interrupt"));
    expect(params(client, "turn/interrupt")).toEqual({
      threadId: "codex-thread-fixture",
      turnId: "codex-turn-fixture",
    });

    expectConforms("request:initialize params", params(client, "initialize"));
    const initializeResult = recorded.find((entry) =>
      entry.direction === "server" && entry.message.id === 1
    )!.message.result;
    expectConforms("response:initialize", initializeResult);

    for (const entry of recorded) {
      if (entry.direction !== "server" || entry.message.result === undefined) continue;
      const value = entry.message.result as Record<string, unknown>;
      if (value.thread === undefined) continue;
      expectConforms("response:thread/read", value);
      const thread = value.thread as Record<string, unknown>;
      const turn = (thread.turns as unknown[])[0];
      expectConforms("shape:Turn", turn);
      expect(admittedTurnStatuses()).toContain((turn as { status: string }).status);
    }
  });
});

/** Asserts the server half of a recorded exchange against the contract. */
function expectServerShapes(recorded: readonly RecordedLine[]): void {
  const responses = recorded.filter((entry) =>
    entry.direction === "server" && entry.message.result !== undefined
  );

  // The handshake gates every later effect: the harness reads all four fields
  // through requiredString() before it will start a thread.
  const initializeResult = responses.find((entry) => entry.message.id === 1)!.message.result;
  expectConforms("response:initialize", initializeResult);
  expectConforms("request:initialize params", params(requests(recorded), "initialize"));
  const notifications = recorded.filter((entry) =>
    entry.direction === "server" && typeof entry.message.method === "string"
  );

  const threadResponse = responses.find((entry) => entry.message.id === 2)!.message.result;
  const threadKey = recorded.some((entry) =>
      entry.direction === "client" && entry.message.method === "thread/resume"
    )
    ? "response:thread/resume"
    : "response:thread/start";
  expectConforms(threadKey, threadResponse);
  expectConforms("shape:Thread", (threadResponse as { thread: unknown }).thread);

  const turnResponse = responses.find((entry) => entry.message.id === 3)!.message.result;
  expectConforms("response:turn/start", turnResponse);
  expectConforms("shape:Turn", (turnResponse as { turn: unknown }).turn);

  const usage = notifications.filter((entry) =>
    entry.message.method === "thread/tokenUsage/updated"
  );
  expect(usage.length).toBeGreaterThan(0);
  for (const entry of usage) {
    const value = entry.message.params as Record<string, unknown>;
    expectConforms("closure:v2.ThreadTokenUsageUpdatedNotification", value);
    expectConforms("closure:v2.ThreadTokenUsage", value.tokenUsage);
    const tokenUsage = value.tokenUsage as Record<string, unknown>;
    expectConforms("closure:v2.TokenUsageBreakdown", tokenUsage.last);
    expectConforms("closure:v2.TokenUsageBreakdown", tokenUsage.total);
    // These params are parsed with exact-key matching, so a key outside the
    // projected set is a runtime rejection — assert the recorded traffic
    // carries nothing extra, not merely that the projected fields conform.
    expectNoUnprojectedKeys("closure:v2.ThreadTokenUsageUpdatedNotification", value);
    expectNoUnprojectedKeys("closure:v2.ThreadTokenUsage", tokenUsage);
    expectNoUnprojectedKeys("closure:v2.TokenUsageBreakdown", tokenUsage.last);
    expectNoUnprojectedKeys("closure:v2.TokenUsageBreakdown", tokenUsage.total);
  }

  const itemCompleted = notifications.find((entry) =>
    entry.message.method === "item/completed"
  )!.message.params as Record<string, unknown>;
  expectConforms("notification:item/completed", itemCompleted);
  expectConforms("shape:AgentMessageThreadItem", itemCompleted.item);
  // The harness commits a part only for an exact final_answer agent message.
  expect(itemCompleted.item).toMatchObject({ type: "agentMessage", phase: "final_answer" });
  expect(contract["shape:MessagePhase values"]?.enum).toContain("final_answer");

  const turnCompleted = notifications.find((entry) =>
    entry.message.method === "turn/completed"
  )!.message.params as Record<string, unknown>;
  expectConforms("notification:turn/completed", turnCompleted);
  const terminalTurn = turnCompleted.turn as Record<string, unknown>;
  expectConforms("shape:Turn", terminalTurn);
  expect(admittedTurnStatuses()).toContain(terminalTurn.status as string);
  expectConforms("shape:AgentMessageThreadItem", (terminalTurn.items as unknown[])[0]);
}

/** The exact terminal/in-progress statuses the pinned schema admits. */
function admittedTurnStatuses(): readonly string[] {
  const values = contract["shape:TurnStatus values"];
  if (values === undefined) throw new Error("missing TurnStatus contract");
  return (values.enum ?? "").split("|");
}

/**
 * Asserts a recorded object carries no key outside the projected shape. Only
 * meaningful for the exact-key-parsed shapes, where the runtime itself rejects
 * unexpected keys rather than ignoring them.
 */
function expectNoUnprojectedKeys(shapeKey: string, value: unknown): void {
  const shape = contract[shapeKey];
  if (shape === undefined) throw new Error(`unknown contract shape ${shapeKey}`);
  const projected = new Set(Object.keys(shape));
  const extra = Object.keys(value as Record<string, unknown>)
    .filter((key) => !projected.has(key));
  expect({ shapeKey, extra }).toEqual({ shapeKey, extra: [] });
}

function expectConforms(shapeKey: string, value: unknown): void {
  const shape = contract[shapeKey];
  if (shape === undefined) throw new Error(`unknown contract shape ${shapeKey}`);
  expect({ shapeKey, violations: contractViolations(shape as ProjectedShape, value) })
    .toEqual({ shapeKey, violations: [] });
}

function requests(recorded: readonly RecordedLine[]) {
  return recorded
    .filter((entry) => entry.direction === "client" && typeof entry.message.method === "string")
    .map((entry) => entry.message as { method: string; params?: unknown });
}

function params(
  client: ReadonlyArray<{ method: string; params?: unknown }>,
  method: string,
): unknown {
  const found = client.find((entry) => entry.method === method);
  if (found === undefined) throw new Error(`missing ${method} request`);
  return found.params;
}

/**
 * Runs one real harness turn against the recording app-server and returns the
 * complete bidirectional transcript.
 *
 * A fresh turn uses the ephemeral restricted harness; a resumed turn needs the
 * persistent fixture harness, which requires a separate provider home so the
 * durable provider_session_ref can select `thread/resume`.
 */
async function runRecordedTurn(mode: string): Promise<readonly RecordedLine[]> {
  const resumed = mode === "resume";
  // realpath because macOS hands back /var/... while the harness requires the
  // canonical /private/var/... path for both cwd and HOME.
  const root = await realpath(await mkdtemp(join(tmpdir(), "spaces-codex-contract.")));
  temporaries.push(root);

  let workspace = root;
  let environment: Readonly<Record<string, string>>;
  if (resumed) {
    workspace = join(root, "workspace");
    const providerHome = join(root, "provider");
    await mkdir(workspace, { mode: 0o700 });
    await mkdir(providerHome, { mode: 0o700 });
    await mkdir(join(providerHome, ".codex"), { mode: 0o700 });
    await mkdir(join(providerHome, "tmp"), { mode: 0o700 });
    environment = {
      HOME: providerHome,
      CODEX_HOME: join(providerHome, ".codex"),
      PATH: "/usr/bin:/bin",
      TMPDIR: join(providerHome, "tmp"),
      LANG: "C",
      LC_ALL: "C",
      NO_COLOR: "1",
    };
  } else {
    environment = isolatedCodexEnvironment(root);
  }

  const command = [process.execPath, recorder, mode];
  // The recorder derives its transcript path from the allow-listed TMPDIR, so
  // no bespoke environment variable has to cross the restricted boundary.
  const recordPath = join(environment.TMPDIR!, `spaces-codex-contract-${mode}.json`);
  temporaries.push(recordPath);
  const environmentKeyRefs = Object.keys(environment).sort();
  const persistence = resumed
    ? AgentProviderSessionPersistence.PERSISTENT
    : AgentProviderSessionPersistence.EPHEMERAL;

  const lease = create(ExecutionLeaseSchema, {
    executionLeaseUid: "exl_contract",
    agentSessionUid: "ags_contract",
    dispatchUid: "dsp_contract",
    turnUid: "trn_output",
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
        executableRefs: [
          resumed
            ? PERSISTENT_CODEX_FIXTURE_EXECUTABLE_REF
            : RESTRICTED_CODEX_FIXTURE_EXECUTABLE_REF,
        ],
        argumentVectorSha256s: [processArgumentVectorSha256(command)],
        environmentKeyRefs,
        maximumChildProcessCount: 1,
      },
      // Usage reporting is an explicit obligation, so the token-usage
      // notification only reaches the normalizer when the authority grants it.
      resources: {
        maximumOutputBytes: 4_096n,
        maximumContextBytes: 4_096n,
        maximumTokenCount: 400n,
      },
      obligations: { reportUsage: true },
    }),
  });
  const agentSession = create(AgentSessionSchema, {
    agentSessionUid: "ags_contract",
    agentUid: "agt_contract",
    spaceUid: "spc_contract",
    threadUid: "thr_contract",
    harnessRef: "openai.codex-app-server",
    providerRef: resumed ? "openai" : "fixture-provider",
    modelRef: "fixture-model",
    ...(resumed
      ? {
        providerSessionRef: "codex-thread-fixture",
        providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
        providerStateRef: CODEX_PERSISTENT_PROVIDER_STATE_REF,
      }
      : {}),
  });
  const context: HarnessContext = {
    lease,
    agentSession,
    materializedContext: create(MaterializedExecutionContextSchema, {
      inputTurnUid: "trn_input",
      turns: [create(MaterializedTurnSchema, {
        turnUid: "trn_input",
        participantUid: "prt_owner",
        threadUid: "thr_contract",
        spaceUid: "spc_contract",
        contentParts: [create(MaterializedContentPartSchema, {
          partIndex: 0,
          part: create(ContentPartSchema, {
            part: { case: "text", value: create(TextPartSchema, { text: "fixture input" }) },
          }),
        })],
      })],
    }),
    environment: {},
    maximumOutputBytes: 1_024,
    acknowledgedProgressSeq: 0n,
    interruptionSignal: new AbortController().signal,
    registerInterruptionCleanup() {},
    requireLeaseLive() {},
    requireProviderEffectAllowed() {},
    async bindAgentSessionProvider(
      providerSessionRef,
      _idempotencyKey,
      providerSessionPersistence,
    ) {
      return create(AgentSessionSchema, {
        ...agentSession,
        providerSessionRef,
        providerSessionPersistence,
      });
    },
    async bindAgentTurnProvider(providerTurnRef) {
      return create(AgentTurnProviderBindingSchema, {
        turnUid: lease.turnUid!,
        agentSessionUid: lease.agentSessionUid!,
        providerSessionRef: "codex-thread-fixture",
        providerTurnRef,
        providerSessionPersistence: persistence,
        ...(resumed ? { providerStateRef: CODEX_PERSISTENT_PROVIDER_STATE_REF } : {}),
        establishingExecutionLeaseUid: lease.executionLeaseUid,
      });
    },
    async reportProgress() { return 1n; },
    async reportProviderUsage() { return create(ReportUsageResponseSchema); },
  };
  const shared = {
    executablePath: process.execPath,
    fixturePath: recorder,
    fixtureMode: mode,
    cwd: workspace,
    environment,
    requestTimeoutMs: 2_000,
    shutdownGraceMs: 200,
  };
  const harness = resumed
    ? createPersistentCodexFixtureHarness({
      ...shared,
      providerHome: join(root, "provider"),
    })
    : createRestrictedCodexHarness(shared);
  const result = await harness(context);
  expect(result.text).toBe("fixture output");
  return JSON.parse(readFileSync(recordPath, "utf8")) as RecordedLine[];
}
