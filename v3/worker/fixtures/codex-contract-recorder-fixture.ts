/**
 * A recording app-server stand-in for the protocol-shape conformance test.
 *
 * It speaks the pinned alpha.15 exchange the restricted harness drives —
 * initialize, thread/start or thread/resume, turn/start, one token-usage
 * notification, one final-answer item, turn/completed — and writes every line
 * in both directions to a per-mode transcript under TMPDIR as JSON.
 *
 * The point is that the recorded requests are the adapter's real output rather
 * than hand-written examples, so validating the recording against the checked-in
 * alpha.15 projection proves what the adapter actually puts on the wire.
 */

import { CODEX_APP_SERVER_SUPPORTED_SCHEMA } from "../../shared/ts/installed-codex-profile.ts";
const requestedMode = process.argv[2] ?? "normal";
const resumed = requestedMode === "resume";
// The harness passes an exact allow-listed environment, so the transcript path
// is derived from TMPDIR and the mode rather than carried in a bespoke variable.
const temporaryDirectory = process.env.TMPDIR;
if (temporaryDirectory === undefined) {
  process.stderr.write("TMPDIR unset\n");
  process.exit(2);
}
const recordPath = `${temporaryDirectory}/spaces-codex-contract-${requestedMode}.json`;

const cwd = process.cwd();
// The persistent resume profile binds the real "openai" provider and a durable
// (non-ephemeral) thread; the ephemeral restricted profile does neither.
const modelProvider = resumed ? "openai" : "fixture-provider";
const threadId = "codex-thread-fixture";
const turnId = resumed ? "codex-turn-resumed-fixture" : "codex-turn-fixture";
const priorTurnId = "codex-prior-turn-fixture";
const record: Array<Record<string, unknown>> = [];

const decoder = new TextDecoder();
let pending = "";
const inbox: string[] = [];
let notify: (() => void) | undefined;

const reader = (async () => {
  for await (const chunk of Bun.stdin.stream()) {
    pending += decoder.decode(chunk, { stream: true });
    let newline = pending.indexOf("\n");
    while (newline >= 0) {
      const line = pending.slice(0, newline).trim();
      pending = pending.slice(newline + 1);
      if (line.length > 0) {
        inbox.push(line);
        notify?.();
      }
      newline = pending.indexOf("\n");
    }
  }
})();

async function receive(): Promise<Record<string, unknown>> {
  while (inbox.length === 0) {
    await new Promise<void>((resolve) => { notify = resolve; });
    notify = undefined;
  }
  const value = JSON.parse(inbox.shift()!) as Record<string, unknown>;
  record.push({ direction: "client", message: value });
  return value;
}

function send(value: Record<string, unknown>): void {
  record.push({ direction: "server", message: value });
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

// totalTokens must equal inputTokens + outputTokens and cachedInputTokens must
// not exceed inputTokens, or the usage normalizer rejects the observation.
function breakdown(overrides: Record<string, number> = {}): Record<string, number> {
  return {
    inputTokens: 20,
    cachedInputTokens: 10,
    outputTokens: 15,
    reasoningOutputTokens: 5,
    totalTokens: 35,
    cacheWriteInputTokens: 0,
    ...overrides,
  };
}

function turn(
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

function thread(): Record<string, unknown> {
  return {
    id: threadId,
    cliVersion: CODEX_APP_SERVER_SUPPORTED_SCHEMA.version.replace("codex-cli ", ""),
    createdAt: 1,
    cwd,
    ephemeral: !resumed,
    updatedAt: 1,
    turns: resumed
      ? [turn(priorTurnId, "completed", [{
        id: "codex-prior-agent-message-fixture",
        type: "agentMessage",
        text: "prior fixture output",
        phase: "final_answer",
      }])]
      : [],
    modelProvider,
    preview: "",
    sessionId: "codex-session-fixture",
    source: "appServer",
    status: { type: "idle" },
  };
}

// The cleanup mode records the provider-terminal read path instead of a turn:
// initialize, thread/read with includeTurns, turn/interrupt, then a second read.
if (requestedMode === "cleanup") {
  await receive(); // initialize
  send({
    id: 1,
    result: {
      userAgent: CODEX_APP_SERVER_SUPPORTED_SCHEMA.version,
      codexHome: process.env.CODEX_HOME,
      platformFamily: "unix",
      platformOs: "macos",
    },
  });
  await receive(); // initialized
  let reads = 0;
  while (true) {
    const request = await receive();
    if (request.method === "thread/read") {
      reads += 1;
      const status = reads === 1 ? "inProgress" : "interrupted";
      send({
        id: request.id,
        result: {
          thread: {
            id: threadId,
            turns: [{
              id: turnId,
              items: [],
              status,
              completedAt: status === "inProgress" ? null : 1_720_000_000,
            }],
          },
        },
      });
    } else if (request.method === "turn/interrupt") {
      send({ id: request.id, result: {} });
    } else {
      break;
    }
    if (reads >= 2) break;
  }
  await Bun.write(recordPath, JSON.stringify(record, null, 2));
  process.exit(0);
}

await receive(); // initialize
send({
  id: 1,
  result: {
    userAgent: "codex-execution-fixture/1.0.0",
    codexHome: `${process.env.HOME}/.codex`,
    platformFamily: "unix",
    platformOs: "macos",
  },
});

await receive(); // initialized
await receive(); // thread/start or thread/resume
send({
  id: 2,
  result: {
    sandbox: { type: "readOnly", networkAccess: false },
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    cwd,
    instructionSources: [],
    model: "fixture-model",
    modelProvider,
    serviceTier: null,
    reasoningEffort: null,
    thread: thread(),
  },
});

const usage = (id: string, total: Record<string, number>) => ({
  method: "thread/tokenUsage/updated",
  emittedAtMs: 3,
  params: {
    threadId,
    turnId: id,
    tokenUsage: { last: breakdown(), total, modelContextWindow: 200_000 },
  },
});

if (resumed) send(usage(priorTurnId, breakdown()));

await receive(); // turn/start
send({ id: 3, result: { turn: turn(turnId, "inProgress", []) } });

send(usage(
  turnId,
  resumed
    ? breakdown({ inputTokens: 40, cachedInputTokens: 20, outputTokens: 30, totalTokens: 70 })
    : breakdown(),
));

const finalItem = {
  id: "codex-agent-message-fixture",
  type: "agentMessage",
  text: "fixture output",
  phase: "final_answer",
};
send({
  method: "item/completed",
  params: { completedAtMs: 2, threadId, turnId, item: finalItem },
});
send({
  method: "turn/completed",
  params: { threadId, turn: turn(turnId, "completed", [finalItem]) },
});

await Bun.write(recordPath, JSON.stringify(record, null, 2));
await Promise.race([reader, Bun.sleep(250)]);
process.exit(0);
