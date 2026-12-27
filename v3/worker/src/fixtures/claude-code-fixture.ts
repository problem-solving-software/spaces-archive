/**
 * Stand-in for the Claude Code binary in bidirectional stream-json mode.
 *
 * Receives the real harness argv verbatim, the prompt on stdin, and exactly
 * the six-key restricted environment. The scenario is read from
 * `${CLAUDE_CONFIG_DIR}/fixture-mode` so neither argv nor environment differ
 * from a production launch. Emits canned stream-json lines; never contacts a
 * network service.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

const EXPECTED_ENVIRONMENT_KEYS = ["CLAUDE_CONFIG_DIR", "HOME", "LANG", "NO_COLOR", "PATH", "TMPDIR"];
const BASE_ARGUMENTS = [
  "--print",
  "--input-format", "stream-json",
  "--output-format", "stream-json",
  "--verbose",
  "--replay-user-messages",
  "--permission-prompt-tool", "stdio",
  "--permission-mode", "default",
  "--strict-mcp-config",
  "--disable-slash-commands",
  "--setting-sources", "user",
  "--safe-mode",
  "--model", "fixture-model",
];
const SESSION_ID = "claude-session-fixture";
const RESUMED_SESSION_ID = "claude-session-resumed-fixture";
const stdinReader = Bun.stdin.stream().getReader();
const stdinDecoder = new TextDecoder();
let stdinBuffer = "";

const home = process.env.HOME;
const configDir = process.env.CLAUDE_CONFIG_DIR;
if (
  home === undefined || configDir === undefined || configDir !== join(home, ".claude") ||
  Object.keys(process.env).sort().join(",") !== EXPECTED_ENVIRONMENT_KEYS.join(",")
) {
  process.exit(90);
}

const arguments_ = process.argv.slice(2);
if (arguments_.slice(0, BASE_ARGUMENTS.length).join("\0") !== BASE_ARGUMENTS.join("\0")) {
  process.exit(92);
}
let rest = arguments_.slice(BASE_ARGUMENTS.length);
let persistent = true;
if (rest[0] === "--no-session-persistence") {
  persistent = false;
  rest = rest.slice(1);
}
let resumeSessionRef: string | undefined;
if (rest[0] === "--resume" && rest.length === 2 && rest[1] !== undefined) {
  resumeSessionRef = rest[1];
  rest = [];
}
if (rest.length !== 0 || (resumeSessionRef !== undefined && !persistent)) process.exit(92);

const mode = readFileSync(join(configDir, "fixture-mode"), "utf8").trim();
const firstLine = await readLine();
const firstMessage = firstLine === undefined ? undefined : JSON.parse(firstLine);
if (firstMessage?.type !== "user" || firstMessage?.session_id !== "" ||
    firstMessage?.message?.role !== "user" || firstMessage?.message?.content !== "fixture input" ||
    firstMessage?.parent_tool_use_id !== null) process.exit(93);
if (mode.startsWith("resume") !== (resumeSessionRef !== undefined)) process.exit(94);

const sessionId = resumeSessionRef ?? SESSION_ID;
if (mode === "term-resistant") process.on("SIGTERM", () => undefined);

if (mode === "process-exit") process.exit(17);

write(mode === "init-tools"
  ? init(sessionId, ["Bash"])
  : mode === "resume-mismatch"
  ? init(RESUMED_SESSION_ID, [])
  : init(sessionId, []));

if (mode !== "process-exit") write({ ...firstMessage, session_id: sessionId });

switch (mode) {
  case "hang":
  case "term-resistant":
    await new Promise(() => undefined);
    break;
  case "hang-with-child":
    Bun.spawn(["/bin/sleep", "2147483"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await new Promise(() => undefined);
    break;
  case "malformed":
    process.stdout.write('{"type":"assistant","message":\n');
    break;
  case "oversize":
    process.stdout.write(`${"x".repeat(2 * 1024 * 1024 + 1)}\n`);
    break;
  case "unknown-event":
    write({ type: "mystery", message: { role: "user", content: "smuggled" }, session_id: sessionId });
    break;
  case "unknown-system":
    write({ type: "system", subtype: "compact_boundary", session_id: sessionId });
    break;
  case "tool-use":
    write(assistant(sessionId, "msg_tool", [
      { type: "tool_use", id: "toolu_fixture", name: "Bash" },
    ]));
    break;
  case "result-first":
    write(result(sessionId, "fixture output", usage()));
    break;
  case "session-mismatch":
    write(assistant(RESUMED_SESSION_ID, "msg_fixture", [{ type: "text", text: "fixture output" }]));
    break;
  case "control-allow":
  case "control-deny":
    write(assistant(sessionId, "msg_tool", [
      { type: "tool_use", id: "toolu_fixture", name: "Bash", input: { command: "pwd" } },
    ]));
    write(controlRequest(sessionId, "permission-fixture", "Bash", "toolu_fixture", { command: "pwd" }));
    await requireControlResponse("permission-fixture", mode === "control-allow" ? "allow" : "deny");
    if (mode === "control-deny") write({ type: "system", subtype: "permission_denied",
      session_id: sessionId, tool_name: "Bash", tool_use_id: "toolu_fixture" });
    write({ type: "user", session_id: sessionId,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_fixture",
        content: mode === "control-allow" ? "fixture cwd" : "denied", is_error: mode !== "control-allow" }] } });
    write(assistant(sessionId, "msg_fixture", [{ type: "text", text: "fixture output" }]));
    write(result(sessionId, "fixture output", usage()));
    break;
  case "control-question": {
    const questions = [{ question: "Which release channel should be used?", header: "Channel",
      options: [{ label: "Stable", description: "Use the stable channel." },
        { label: "Preview", description: "Use the preview channel." }], multiSelect: false }];
    write(assistant(sessionId, "msg_question", [
      { type: "tool_use", id: "toolu_question_fixture", name: "AskUserQuestion", input: { questions } },
    ]));
    write(controlRequest(sessionId, "question-fixture", "AskUserQuestion", "toolu_question_fixture", { questions }));
    const response = await requireControlResponse("question-fixture", "allow");
    if (response.response.response.updatedInput?.answers?.[questions[0]!.question] !== "Stable") process.exit(96);
    write({ type: "user", session_id: sessionId,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_question_fixture",
        content: "Stable" }] } });
    write(assistant(sessionId, "msg_fixture", [{ type: "text", text: "fixture output" }]));
    write(result(sessionId, "fixture output", usage()));
    break;
  }
  case "control-expire":
    write(assistant(sessionId, "msg_fixture", [{ type: "text", text: "fixture output" }]));
    write(controlRequest(sessionId, "permission-expire", "Bash", "toolu_expire", { command: "pwd" }));
    write(result(sessionId, "fixture output", usage()));
    await requireControlResponse("permission-expire", "deny");
    break;
  case "stderr-flood":
    process.stderr.write("x".repeat(128 * 1024));
    write(assistant(sessionId, "msg_fixture", [{ type: "text", text: "fixture output" }]));
    write(result(sessionId, "fixture output", usage()));
    break;
  default:
    if (mode === "progress-order") {
      write(assistant(sessionId, "msg_first", [
        { type: "thinking", thinking: "considering", signature: "sig" },
        { type: "text", text: "first part" },
      ]));
    }
    write(assistant(sessionId, "msg_fixture", [{ type: "text", text: "fixture output" }]));
    if (mode === "result-error") {
      write({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        duration_ms: 5,
        num_turns: 1,
        session_id: sessionId,
        usage: usage(),
      });
    } else if (mode === "text-mismatch") {
      write(result(sessionId, "different output", usage()));
    } else if (mode === "no-usage") {
      write(result(sessionId, "fixture output", undefined));
    } else if (mode === "usage-invalid") {
      write(result(sessionId, "fixture output", { ...usage(), input_tokens: -1 }));
    } else {
      write(result(sessionId, "fixture output", usage()));
    }
}

if (mode !== "process-exit") {
  await new Promise((resolve) => setTimeout(resolve, 5));
}
process.exit(0);

function init(session: string, tools: readonly string[]): Record<string, unknown> {
  return {
    type: "system",
    subtype: "init",
    cwd: process.cwd(),
    session_id: session,
    tools,
    mcp_servers: [],
    model: "claude-fixture-model",
    permissionMode: "default",
    slash_commands: [],
    apiKeySource: "none",
    uuid: "00000000-0000-0000-0000-000000000001",
  };
}

function controlRequest(
  sessionId: string, requestId: string, toolName: string, toolUseId: string,
  input: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return { type: "control_request", request_id: requestId, session_id: sessionId,
    request: { subtype: "can_use_tool", tool_name: toolName, input,
      permission_suggestions: [], tool_use_id: toolUseId } };
}

async function requireControlResponse(requestId: string, behavior: "allow" | "deny"):
  Promise<Record<string, any>> {
  const line = await readLine();
  if (line === undefined) process.exit(95);
  const value = JSON.parse(line);
  if (value?.type !== "control_response" || value?.response?.subtype !== "success" ||
      value?.response?.request_id !== requestId || value?.response?.response?.behavior !== behavior ||
      value?.response?.response?.updatedPermissions !== undefined) process.exit(95);
  return value;
}

async function readLine(): Promise<string | undefined> {
  for (;;) {
    const newline = stdinBuffer.indexOf("\n");
    if (newline >= 0) {
      const line = stdinBuffer.slice(0, newline);
      stdinBuffer = stdinBuffer.slice(newline + 1);
      return line;
    }
    const chunk = await stdinReader.read();
    if (chunk.done) return stdinBuffer.length === 0 ? undefined : stdinBuffer;
    stdinBuffer += stdinDecoder.decode(chunk.value, { stream: true });
  }
}

function assistant(
  session: string,
  messageId: string,
  content: readonly Record<string, unknown>[],
): Record<string, unknown> {
  return {
    type: "assistant",
    message: {
      id: messageId,
      type: "message",
      role: "assistant",
      model: "claude-fixture-model",
      content,
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: usage(),
    },
    parent_tool_use_id: null,
    session_id: session,
    uuid: "00000000-0000-0000-0000-000000000002",
  };
}

function result(
  session: string,
  text: string,
  usageValue: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 5,
    duration_api_ms: 4,
    num_turns: 1,
    result: text,
    session_id: session,
    total_cost_usd: 0.000123,
    ...(usageValue === undefined ? {} : { usage: usageValue }),
    uuid: "00000000-0000-0000-0000-000000000003",
  };
}

function usage(): Record<string, unknown> {
  return {
    input_tokens: 40,
    cache_creation_input_tokens: 10,
    cache_read_input_tokens: 20,
    output_tokens: 30,
    server_tool_use: { web_search_requests: 0 },
    service_tier: "standard",
  };
}

function write(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}
