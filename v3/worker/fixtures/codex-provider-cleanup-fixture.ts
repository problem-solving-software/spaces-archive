import { CODEX_APP_SERVER_SUPPORTED_SCHEMA } from "../../shared/ts/installed-codex-profile.ts";
const mode = process.argv[2] ?? "completed";
const argumentsAfterMode = process.argv.slice(3);
if (argumentsAfterMode[0] === "--version") {
  process.stdout.write(
    mode === "bad-version" ? "codex-cli unsupported\n"
    : mode === "old-version" ? "codex-cli 0.147.0-alpha.6.5\n"
    : `${CODEX_APP_SERVER_SUPPORTED_SCHEMA.version}\n`,
  );
  process.exit(0);
}
if (
  argumentsAfterMode.length !== 0 &&
  (
    argumentsAfterMode[0] !== "app-server" ||
    argumentsAfterMode[1] !== "--listen" ||
    argumentsAfterMode[2] !== "stdio://"
  )
) {
  process.exit(2);
}
const decoder = new TextDecoder();
let buffer = "";
let readCount = 0;

for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  while (true) {
    const newline = buffer.indexOf("\n");
    if (newline < 0) break;
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    const request = JSON.parse(line) as Record<string, unknown>;
    const id = request.id;
    if (request.method === "initialize") {
      reply(id, {
        userAgent: CODEX_APP_SERVER_SUPPORTED_SCHEMA.version,
        codexHome: process.env.CODEX_HOME,
        platformFamily: "unix",
        platformOs: "macos",
      });
    } else if (request.method === "initialized") {
      // Notification has no response.
    } else if (request.method === "thread/read") {
      readCount += 1;
      if (mode === "hang") await new Promise(() => undefined);
      if (mode === "eof") process.exit(0);
      if (mode === "malformed") {
        process.stdout.write("{broken\n");
        continue;
      }
      const status = mode === "active-then-interrupted"
        ? (readCount === 1 ? "inProgress" : "interrupted")
        : mode === "still-active" ? "inProgress"
        : mode === "missing-completed-at" ? "completed"
        : mode === "unknown-status" ? "unknown"
        : mode;
      const turn = {
        id: mode === "wrong-turn" ? "codex-other-turn" : "codex-turn",
        items: [{ type: "agentMessage", text: "must not enter evidence" }],
        status,
        completedAt: status === "inProgress" || mode === "missing-completed-at"
          ? null
          : 1_720_000_000,
      };
      const turns = mode === "missing-turn" ? []
        : mode === "duplicate-turn" ? [turn, turn]
        : [turn];
      reply(id, {
        thread: {
          id: mode === "wrong-thread" ? "codex-other-thread" : "codex-thread",
          turns,
        },
      });
    } else if (request.method === "turn/interrupt") {
      reply(id, {});
    } else {
      replyError(id, -32601, "unsupported fixture method");
    }
  }
}

function reply(id: unknown, result: unknown): void {
  process.stdout.write(`${JSON.stringify({ id, result })}\n`);
}

function replyError(id: unknown, code: number, message: string): void {
  process.stdout.write(`${JSON.stringify({ id, error: { code, message } })}\n`);
}
