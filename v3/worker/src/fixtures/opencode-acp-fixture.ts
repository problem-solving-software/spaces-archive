/**
 * Offline stand-in for the fixture-only ACP adapter.
 *
 * Receives the fixed fixture argv and exactly the five-key
 * restricted environment, then speaks Agent Client Protocol version 1 over
 * stdio. The scenario is read from the private TMPDIR so neither
 * argv nor environment differ from a production launch. Never contacts a
 * network service.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

const EXPECTED_ENVIRONMENT_KEYS = ["HOME", "LANG", "NO_COLOR", "PATH", "TMPDIR"];
const SESSION_ID = "ses_fixture";
const HANG_MODES = ["hang", "term-resistant", "hang-with-child", "cancel-late"];

const home = process.env.HOME;
const store = process.env.TMPDIR;
if (
  home === undefined || store === undefined ||
  Object.keys(process.env).sort().join(",") !== EXPECTED_ENVIRONMENT_KEYS.join(",")
) {
  process.exit(90);
}
if (process.argv.slice(2).join("\0") !== ["acp", "--pure", "--cwd", process.cwd()].join("\0")) {
  process.exit(92);
}

const mode = readFileSync(join(store, "fixture-mode"), "utf8").trim();
if (mode === "process-exit") process.exit(17);
if (mode === "term-resistant") process.on("SIGTERM", () => undefined);

let pendingPromptId: number | string | undefined;
let awaitingClientReply: number | undefined;

const decoder = new TextDecoder();
let buffered = "";
for await (const chunk of Bun.stdin.stream()) {
  buffered += decoder.decode(chunk, { stream: true });
  let newline = buffered.indexOf("\n");
  while (newline >= 0) {
    const line = buffered.slice(0, newline);
    buffered = buffered.slice(newline + 1);
    if (line.length > 0) await handle(JSON.parse(line) as Record<string, unknown>);
    newline = buffered.indexOf("\n");
  }
}
if (!HANG_MODES.includes(mode)) await exit(0);
await new Promise(() => undefined);

async function handle(message: Record<string, unknown>): Promise<void> {
  const id = message.id as number | string | undefined;
  const params = (message.params ?? {}) as Record<string, unknown>;
  if (awaitingClientReply !== undefined && id === awaitingClientReply) {
    const outcome = (message.result as Record<string, unknown> | undefined)?.outcome as
      Record<string, unknown> | undefined;
    const refused = mode === "permission-request"
      ? outcome?.outcome === "cancelled"
      : message.error !== undefined;
    if (!refused) process.exit(96);
    awaitingClientReply = undefined;
    return;
  }
  switch (message.method) {
    case "initialize": {
      const capabilities = params.clientCapabilities as Record<string, unknown>;
      const fs = capabilities.fs as Record<string, unknown>;
      if (params.protocolVersion !== 1 || capabilities.terminal !== false ||
        fs.readTextFile !== false || fs.writeTextFile !== false) {
        process.exit(95);
      }
      respond(id, {
        protocolVersion: mode === "wrong-protocol-version" ? 2 : 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } },
        authMethods: [{ id: "opencode-login", name: "Login with opencode" }],
        agentInfo: { name: "OpenCode", version: mode === "wrong-version" ? "1.18.19" : "1.18.20" },
      });
      return;
    }
    case "session/new":
      if (params.cwd !== process.cwd() || !Array.isArray(params.mcpServers) ||
        params.mcpServers.length !== 0) {
        process.exit(95);
      }
      respond(id, { sessionId: SESSION_ID, configOptions: configOptions("opencode/big-pickle") });
      update(SESSION_ID, { sessionUpdate: "available_commands_update", availableCommands: [] });
      return;
    case "session/set_config_option":
      if (params.sessionId !== SESSION_ID || params.configId !== "model" ||
        typeof params.value !== "string") {
        process.exit(95);
      }
      respond(id, {
        configOptions: configOptions(mode === "model-mismatch" ? "other/model" : params.value),
      });
      return;
    case "session/prompt":
      await prompt(id!, params);
      return;
    case "session/cancel":
      if (mode === "cancel-late" || pendingPromptId === undefined) return;
      respond(pendingPromptId, { stopReason: "cancelled", usage: usage(), _meta: {} });
      pendingPromptId = undefined;
      await exit(0);
      return;
    case "session/close":
      respond(id, {});
      await exit(0);
      return;
    default:
      if (id !== undefined) write({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  }
}

async function prompt(id: number | string, params: Record<string, unknown>): Promise<void> {
  const blocks = params.prompt as Record<string, unknown>[];
  if (params.sessionId !== SESSION_ID || blocks.length !== 1 || blocks[0]?.type !== "text" ||
    blocks[0].text !== "fixture input") {
    process.exit(93);
  }
  pendingPromptId = id;
  switch (mode) {
    case "hang":
    case "term-resistant":
    case "cancel-late":
      if (mode === "cancel-late") update(SESSION_ID, chunk("agent_message_chunk", "msg_fixture", "partial"));
      return;
    case "hang-with-child":
      Bun.spawn(["/bin/sleep", "2147483"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      return;
    case "malformed":
      process.stdout.write('{"jsonrpc":"2.0","method":"session/update","params":\n');
      return;
    case "oversize":
      process.stdout.write(`${"x".repeat(2 * 1024 * 1024 + 1)}\n`);
      return;
    case "unknown-update":
      update(SESSION_ID, { sessionUpdate: "plan", entries: [] });
      return;
    case "tool-call":
      update(SESSION_ID, {
        sessionUpdate: "tool_call", toolCallId: "call_fixture", title: "bash", kind: "execute",
        status: "pending",
      });
      return;
    case "permission-request":
      awaitingClientReply = 1000;
      write({
        jsonrpc: "2.0", id: 1000, method: "session/request_permission",
        params: {
          sessionId: SESSION_ID,
          toolCall: { toolCallId: "call_fixture", title: "bash", kind: "execute", status: "pending" },
          options: [
            { optionId: "once", kind: "allow_once", name: "Allow once" },
            { optionId: "always", kind: "allow_always", name: "Always allow" },
            { optionId: "reject", kind: "reject_once", name: "Reject" },
          ],
        },
      });
      return;
    case "fs-request":
      awaitingClientReply = 1001;
      write({
        jsonrpc: "2.0", id: 1001, method: "fs/read_text_file",
        params: { sessionId: SESSION_ID, path: join(process.cwd(), "secret.txt") },
      });
      return;
    case "rpc-error":
      write({ jsonrpc: "2.0", id, error: { code: -32603, message: "Internal error" } });
      return;
    case "auth-error":
      write({
        jsonrpc: "2.0", id,
        error: { code: -32603, message: "ProviderAuthError: no credential", data: { providerId: "anthropic" } },
      });
      return;
    case "thought-only":
      update(SESSION_ID, chunk("agent_thought_chunk", "msg_thought", "considering"));
      finish(id, "end_turn", usage());
      return;
    case "two-messages":
      update(SESSION_ID, chunk("agent_message_chunk", "msg_a", "first"));
      update(SESSION_ID, chunk("agent_message_chunk", "msg_a", " part"));
      update(SESSION_ID, chunk("agent_message_chunk", "msg_b", "fixture output"));
      finish(id, "end_turn", usage());
      return;
    default:
      if (mode === "stderr-flood") process.stderr.write("x".repeat(128 * 1024));
      update(SESSION_ID, chunk("agent_thought_chunk", "msg_thought", "considering"));
      update(SESSION_ID, chunk("agent_message_chunk", "msg_fixture", "fixture"));
      update(SESSION_ID, chunk("agent_message_chunk", "msg_fixture", " output"));
      update(SESSION_ID, {
        sessionUpdate: "usage_update", used: 70, size: 200_000, cost: { amount: 0.000123, currency: "USD" },
      });
      if (mode === "max-tokens") finish(id, "max_tokens", usage());
      else if (mode === "refusal") finish(id, "refusal", usage());
      else if (mode === "no-usage") finish(id, "end_turn", undefined);
      else if (mode === "usage-invalid") finish(id, "end_turn", { ...usage(), inputTokens: -1 });
      else finish(id, "end_turn", usage());
  }
}

function finish(id: number | string, stopReason: string, usageValue: Record<string, unknown> | undefined): void {
  pendingPromptId = undefined;
  respond(id, {
    stopReason, ...(usageValue === undefined ? {} : { usage: usageValue }),
    userMessageId: "msg_user_fixture", _meta: {},
  });
}

function configOptions(model: string): readonly Record<string, unknown>[] {
  return [
    { id: "model", name: "Model", type: "select", currentValue: model, options: [] },
    { id: "mode", name: "Mode", type: "select", currentValue: "build", options: [] },
  ];
}

function chunk(kind: string, messageId: string, text: string): Record<string, unknown> {
  return { sessionUpdate: kind, messageId, content: { type: "text", text } };
}

function usage(): Record<string, unknown> {
  return {
    inputTokens: 40, outputTokens: 30, totalTokens: 105, cachedReadTokens: 20,
    cachedWriteTokens: 10, thoughtTokens: 5,
  };
}

function update(sessionId: string, value: Record<string, unknown>): void {
  write({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: value } });
}

function respond(id: number | string | undefined, result: unknown): void {
  write({ jsonrpc: "2.0", id, result });
}

function write(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

async function exit(code: number): Promise<never> {
  await new Promise((resolve) => setTimeout(resolve, 5));
  process.exit(code);
}
