import { CODEX_APP_SERVER_SUPPORTED_SCHEMA } from "../../shared/ts/installed-codex-profile.ts";
const requestedMode = process.argv[2] ?? "normal";
const installed = requestedMode.startsWith("installed-");
const persistent = installed || requestedMode.startsWith("persistent-");
const mode = installed
  ? requestedMode.slice("installed-".length)
  : persistent
  ? requestedMode.slice("persistent-".length)
  : requestedMode;
const provider = persistent ? "openai" : "fixture-provider";
const approvalPolicy = installed ? "never" : "on-request";
const requestedEffort = mode === "effort" || mode === "effort-mismatch" ? "high" : undefined;
const returnedEffort = mode === "effort-mismatch" ? "low" : requestedEffort;
const home = process.env.HOME;
const cwd = process.cwd();

if (home === undefined || credentialEnvironmentPresent()) process.exit(90);

const supportedModes = new Set([
  "normal",
  "effort",
  "effort-mismatch",
  "version-unsupported",
  "effectful-item",
  "effectful-item-started",
  "server-request",
  "server-request-ask",
  "server-request-ask-deny",
  "server-request-ask-expire",
  "posture-mismatch",
  "thread-ephemeral",
  "wrong-thread",
  "wrong-turn",
  "terminal-mismatch",
  "terminal-before-item",
  "turn-bad-state",
  "usage",
  "usage-duplicate",
  "usage-regression",
  "usage-wrong-thread",
  "usage-wrong-turn",
  "usage-invalid",
  "usage-terminal-before",
  "usage-hang",
  "malformed",
  "oversize",
  "hang",
  "term-resistant",
  "process-exit",
  "cleanup-failure",
  "usage-next-effect",
  "resume-usage",
  "resume-usage-regression",
  "resume-rejected",
  "resume-thread-not-found",
]);
if (!supportedModes.has(mode)) process.exit(2);

if (mode === "term-resistant") process.on("SIGTERM", () => undefined);

const decoder = new TextDecoder("utf-8", { fatal: true });
const reader = Bun.stdin.stream().getReader();
let buffer = new Uint8Array();

const initialize = await requireMessage();
requireExact(initialize, {
  method: "initialize",
  id: 1,
  params: {
    clientInfo: { name: "spaceskit", title: "Spaceskit Worker", version: "0.1.0" },
    capabilities: { experimentalApi: false, requestAttestation: false },
  },
});

if (mode === "hang" || mode === "term-resistant") {
  await new Promise(() => undefined);
}
if (mode === "malformed") {
  process.stdout.write('{"id":1,"result":\n');
  await drainInput();
  process.exit(0);
}
if (mode === "oversize") {
  process.stdout.write(`${"x".repeat(2 * 1024 * 1024)}\n`);
  await drainInput();
  process.exit(0);
}

write({
  id: 1,
  result: {
    userAgent: mode === "version-unsupported"
      ? "codex-execution-fixture/0.0.0-hostile-path-and-token"
      : installed
      ? `spaceskit/${CODEX_APP_SERVER_SUPPORTED_SCHEMA.version.replace("codex-cli ", "")} (Mac OS fixture; arm64) fixture (spaceskit; 0.1.0)`
      : "codex-execution-fixture/1.0.0",
    codexHome: `${home}/.codex`,
    platformFamily: "unix",
    platformOs: "macos",
  },
});

requireExact(await requireMessage(), { method: "initialized" });
const resumed = mode.startsWith("resume-");
requireExact(await requireMessage(), resumed
  ? {
    method: "thread/resume",
    id: 2,
    params: {
      threadId: "codex-thread-fixture",
      cwd,
      approvalPolicy,
      sandbox: "read-only",
      model: "fixture-model",
      modelProvider: provider,
      ...(requestedEffort === undefined ? {} : { effort: requestedEffort }),
    },
  }
  : {
    method: "thread/start",
    id: 2,
    params: {
      cwd,
      ephemeral: !persistent,
      approvalPolicy,
      sandbox: "read-only",
      model: "fixture-model",
      modelProvider: provider,
      ...(requestedEffort === undefined ? {} : { effort: requestedEffort }),
    },
  });

if (mode === "resume-rejected" || mode === "resume-thread-not-found") {
  write({
    id: 2,
    error: mode === "resume-thread-not-found"
      ? { code: -32001, message: "thread not found", data: { kind: "threadNotFound" } }
      : { code: -32000, message: "thread resume rejected" },
  });
  await drainInput();
  process.exit(0);
}

write({
  id: 2,
  result: {
    sandbox: mode === "posture-mismatch"
      ? { type: "dangerFullAccess" }
      : { type: "readOnly", networkAccess: false },
    approvalPolicy,
    approvalsReviewer: "user",
    cwd,
    instructionSources: [],
    model: "fixture-model",
    modelProvider: provider,
    serviceTier: null,
    reasoningEffort: returnedEffort ?? null,
    thread: fixtureThread(resumed),
  },
});

if (resumed) {
  write(tokenUsageUpdated({}, "codex-prior-turn-fixture"));
}

if (mode === "posture-mismatch") {
  await drainInput();
  process.exit(0);
}

const activeTurnId = resumed
  ? "codex-turn-resumed-fixture"
  : "codex-turn-fixture";
requireExact(await requireMessage(), {
  method: "turn/start",
  id: 3,
  params: {
    threadId: "codex-thread-fixture",
    input: [{ type: "text", text: "fixture input" }],
    cwd,
    approvalPolicy,
    sandboxPolicy: { type: "readOnly", networkAccess: false },
    ...(requestedEffort === undefined ? {} : { effort: requestedEffort }),
  },
});

write({
  id: 3,
  result: {
    turn: fixtureTurn(
      activeTurnId,
      mode === "turn-bad-state" ? "completed" : "inProgress",
      [],
    ),
  },
});

if (mode === "turn-bad-state") {
  await drainInput();
  process.exit(0);
}

if (mode === "process-exit") process.exit(17);

if (mode === "server-request" || mode === "server-request-ask" || mode === "server-request-ask-deny" || mode === "server-request-ask-expire") {
  write({
    id: "approval-fixture",
    method: "item/commandExecution/requestApproval",
    params: {
      threadId: "codex-thread-fixture",
      turnId: activeTurnId,
      itemId: "codex-command-fixture",
      reason: "fixture request must be declined",
    },
  });
  if (mode === "server-request") {
    await drainInput();
    process.exit(0);
  }
  const answer = await requireMessage();
  requireExact(answer, {
    id: "approval-fixture",
    result: { decision: mode === "server-request-ask-expire" ? "cancel" : mode === "server-request-ask-deny" ? "decline" : "accept" },
  });
}

if (mode === "effectful-item") {
  write({
    method: "item/completed",
    params: {
      completedAtMs: 1,
      threadId: "codex-thread-fixture",
      turnId: activeTurnId,
      item: {
        id: "codex-command-fixture",
        type: "commandExecution",
        command: "pwd",
        commandActions: [],
        cwd,
        status: "completed",
        aggregatedOutput: home,
        durationMs: 1,
        exitCode: 0,
        processId: null,
        source: "agent",
      },
    },
  });
  await drainInput();
  process.exit(0);
}

if (mode === "effectful-item-started") {
  write({
    method: "item/started",
    params: {
      threadId: "codex-thread-fixture",
      turnId: "codex-turn-fixture",
      item: { id: "codex-command-fixture", type: "commandExecution", command: "pwd" },
    },
  });
  await drainInput();
  process.exit(0);
}

const finalItem = {
  id: resumed
    ? "codex-agent-message-resumed-fixture"
    : "codex-agent-message-fixture",
  type: "agentMessage",
  text: "fixture output",
  phase: "final_answer",
};
const itemCompleted = {
  method: "item/completed",
  params: {
    completedAtMs: 2,
    threadId: mode === "wrong-thread" ? "codex-thread-wrong" : "codex-thread-fixture",
    turnId: mode === "wrong-turn" ? "codex-turn-wrong" : activeTurnId,
    item: finalItem,
  },
};
const turnCompleted = {
  method: "turn/completed",
  params: {
    threadId: "codex-thread-fixture",
    turn: fixtureTurn(activeTurnId, "completed", [
      mode === "terminal-mismatch" ? { ...finalItem, text: "different output" } : finalItem,
    ]),
  },
};
const usageUpdated = resumed
  ? tokenUsageUpdated({
    last: tokenBreakdown({
      inputTokens: 20,
      cachedInputTokens: 10,
      outputTokens: 15,
      reasoningOutputTokens: 5,
      totalTokens: 35,
    }),
    total: tokenBreakdown({
      inputTokens: 90,
      cachedInputTokens: 30,
      outputTokens: 45,
      reasoningOutputTokens: 15,
      totalTokens: 135,
    }),
  }, activeTurnId)
  : tokenUsageUpdated();

if (mode === "terminal-before-item") {
  write(turnCompleted);
  write(itemCompleted);
} else if (mode === "usage-terminal-before") {
  write(itemCompleted);
  write(turnCompleted);
  write(usageUpdated);
} else {
  write(itemCompleted);
  if (mode.startsWith("usage") || mode.startsWith("resume-usage")) {
    write(usageUpdated);
    if (mode === "usage-next-effect") {
      write({
        id: "approval-after-cap",
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "codex-thread-fixture",
          turnId: "codex-turn-fixture",
          itemId: "codex-command-after-cap",
          reason: "fixture request after token cap",
        },
      });
      await drainInput();
      process.exit(0);
    }
    if (mode === "usage-duplicate") {
      write(usageUpdated);
    } else if (mode === "usage-regression") {
      write(tokenUsageUpdated({
        last: tokenBreakdown({
          inputTokens: 60,
          cachedInputTokens: 10,
          outputTokens: 20,
          reasoningOutputTokens: 5,
          totalTokens: 80,
        }),
        total: tokenBreakdown({
          inputTokens: 60,
          cachedInputTokens: 10,
          outputTokens: 20,
          reasoningOutputTokens: 5,
          totalTokens: 80,
        }),
      }));
    } else if (mode === "resume-usage-regression") {
      write(tokenUsageUpdated({
        last: tokenBreakdown({
          inputTokens: 10,
          cachedInputTokens: 5,
          outputTokens: 10,
          reasoningOutputTokens: 5,
          totalTokens: 20,
        }),
        total: tokenBreakdown({
          inputTokens: 89,
          cachedInputTokens: 30,
          outputTokens: 45,
          reasoningOutputTokens: 15,
          totalTokens: 134,
        }),
      }, activeTurnId));
    }
    if (mode === "usage-hang") await new Promise(() => undefined);
  }
  write(turnCompleted);
}

await drainInput();
if (mode === "cleanup-failure") process.exit(7);

function fixtureThread(resumed = false): Record<string, unknown> {
  return {
    id: "codex-thread-fixture",
    cliVersion: CODEX_APP_SERVER_SUPPORTED_SCHEMA.version.replace("codex-cli ", ""),
    createdAt: 1,
    cwd,
    ephemeral: mode === "thread-ephemeral" ? persistent : !persistent,
    updatedAt: 1,
    turns: resumed
      ? [fixtureTurn("codex-prior-turn-fixture", "completed", [{
        id: "codex-prior-agent-message-fixture",
        type: "agentMessage",
        text: "prior fixture output",
        phase: "final_answer",
      }])]
      : [],
    modelProvider: provider,
    preview: "",
    sessionId: "codex-session-fixture",
    source: "appServer",
    status: { type: "idle" },
  };
}

function fixtureTurn(
  id: string,
  status: "inProgress" | "completed",
  items: readonly Record<string, unknown>[],
): Record<string, unknown> {
  return {
    id,
    status,
    items,
    startedAt: 1,
    ...(status === "completed" ? { completedAt: 2, durationMs: 1 } : {}),
  };
}

function tokenUsageUpdated(
  overrides: Record<string, unknown> = {},
  turnId = "codex-turn-fixture",
): Record<string, unknown> {
  return {
    method: "thread/tokenUsage/updated",
    emittedAtMs: 3,
    params: {
      threadId: mode === "usage-wrong-thread"
        ? "codex-thread-wrong"
        : "codex-thread-fixture",
      turnId: mode === "usage-wrong-turn" ? "codex-turn-wrong" : turnId,
      tokenUsage: {
        last: overrides.last ?? tokenBreakdown(),
        total: overrides.total ?? tokenBreakdown(
          mode === "usage-invalid" ? { cachedInputTokens: 71 } : {},
        ),
        modelContextWindow: 200_000,
      },
    },
  };
}

function tokenBreakdown(
  overrides: Record<string, number> = {},
): Record<string, number> {
  return {
    inputTokens: 70,
    cachedInputTokens: 20,
    outputTokens: 30,
    reasoningOutputTokens: 10,
    totalTokens: 100,
    ...overrides,
  };
}

function credentialEnvironmentPresent(): boolean {
  const explicit = new Set([
    "ANTHROPIC_API_KEY",
    "CHATGPT_ACCESS_TOKEN",
    "CODEX_API_KEY",
    "OPENAI_ACCESS_TOKEN",
    "OPENAI_API_KEY",
  ]);
  return Object.entries(process.env).some(([key, value]) =>
    value !== undefined && value.length > 0 &&
    (explicit.has(key) || key.endsWith("_API_KEY") || key.endsWith("_ACCESS_TOKEN"))
  );
}

function requireExact(actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) process.exit(92);
}

function write(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

async function requireMessage(): Promise<unknown> {
  const line = await nextLine();
  if (line === undefined) process.exit(91);
  try {
    return JSON.parse(line);
  } catch {
    process.exit(93);
  }
}

async function drainInput(): Promise<void> {
  while (await nextLine() !== undefined) {
    // The fixture intentionally ignores cleanup responses after its scripted exchange.
  }
}

async function nextLine(): Promise<string | undefined> {
  while (true) {
    const newline = buffer.indexOf(0x0a);
    if (newline >= 0) {
      const line = decoder.decode(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      return line;
    }
    const read = await reader.read();
    if (read.done) {
      if (buffer.byteLength === 0) return undefined;
      const line = decoder.decode(buffer);
      buffer = new Uint8Array();
      return line;
    }
    const combined = new Uint8Array(buffer.byteLength + read.value.byteLength);
    combined.set(buffer);
    combined.set(read.value, buffer.byteLength);
    buffer = combined;
  }
}
