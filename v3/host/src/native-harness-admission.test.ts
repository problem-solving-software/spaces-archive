import { nativeClaudeCodeExecutionReady } from "./native-harness-admission.ts";
import { expect, test } from "bun:test";
import { createNativeHarnessAdmission } from "./native-harness-admission.ts";

const work = (participantUid: string) => ({ targetTurn: { participantUid } });
const prepared = (harnessRef: string, executableRef: string) => ({
  agentSession: { harnessRef },
  authority: { process: { executableRefs: [executableRef] } },
});

test("routes by the target participant binding and keeps Codex readiness local", () => {
  const calls: string[] = [];
  const admission = createNativeHarnessAdmission({
    codexReady: () => true, codexAgentUid: "agt_codex", claudeCodeAgentUid: "agt_claude",
    claudeCodeReady: () => true,
    resolveTargetAgentUid: (participantUid) => ({
      prt_codex: "agt_codex", prt_claude: "agt_claude", prt_other: "agt_other",
    }[participantUid]),
    prepareCodex: () => { calls.push("codex"); return prepared("openai.codex-app-server", "codex") as never; },
    prepareClaude: () => { calls.push("claude"); return prepared("anthropic.claude-code", "claude") as never; },
  });
  expect(admission(work("prt_codex") as never)).toMatchObject({
    agentSession: { harnessRef: "openai.codex-app-server" }, authority: { process: { executableRefs: ["codex"] } },
  });
  expect(admission(work("prt_claude") as never)).toMatchObject({
    agentSession: { harnessRef: "anthropic.claude-code" }, authority: { process: { executableRefs: ["claude"] } },
  });
  expect(admission(work("prt_other") as never)).toBeUndefined();
  expect(calls).toEqual(["codex", "claude"]);
});

test("does not offer a Codex participant to Claude when Codex is not ready", () => {
  let claudeCalls = 0;
  const admission = createNativeHarnessAdmission({
    codexReady: () => false, codexAgentUid: "agt_codex", claudeCodeAgentUid: "agt_claude",
    resolveTargetAgentUid: () => "agt_codex", prepareCodex: () => ({}) as never,
    prepareClaude: () => { claudeCalls += 1; return ({}) as never; },
  });
  expect(admission(work("prt_codex") as never)).toBeUndefined();
  expect(claudeCalls).toBe(0);
});

test("samples both provider readiness gates at each dispatch", () => {
  let ready = false;
  let claudeReady = false;
  let codexCalls = 0;
  let claudeCalls = 0;
  const admission = createNativeHarnessAdmission({
    codexReady: () => ready, codexAgentUid: "agt_codex", claudeCodeAgentUid: "agt_claude",
    claudeCodeReady: () => claudeReady,
    resolveTargetAgentUid: (participantUid) => ({ prt_codex: "agt_codex", prt_claude: "agt_claude" }[participantUid]),
    prepareCodex: () => { codexCalls += 1; return ({}) as never; },
    prepareClaude: () => { claudeCalls += 1; return ({}) as never; },
  });

  expect(admission(work("prt_codex") as never)).toBeUndefined();
  expect(admission(work("prt_claude") as never)).toBeUndefined();
  expect(codexCalls).toBe(0);
  expect(claudeCalls).toBe(0);

  ready = true;
  claudeReady = true;
  expect(admission(work("prt_codex") as never)).toBeDefined();
  expect(admission(work("prt_claude") as never)).toBeDefined();
  expect(codexCalls).toBe(1);
  expect(claudeCalls).toBe(1);

  ready = false;
  claudeReady = false;
  expect(admission(work("prt_codex") as never)).toBeUndefined();
  expect(admission(work("prt_claude") as never)).toBeUndefined();
  expect(codexCalls).toBe(1);
  expect(claudeCalls).toBe(1);
});

test("Claude readiness cannot outrun its configured execution policy", () => {
  const identity = {} as import("./durable-host-security-types.ts").HostedAgentIdentity;
  expect(nativeClaudeCodeExecutionReady({ identity, executionReady: () => true })).toBe(false);
  expect(nativeClaudeCodeExecutionReady({ identity, workspacePath: "/tmp", executionReady: () => true })).toBe(false);
  expect(nativeClaudeCodeExecutionReady({ identity, modelRef: "sonnet", executionReady: () => true })).toBe(false);
  expect(nativeClaudeCodeExecutionReady({ identity, workspacePath: "/tmp", modelRef: "sonnet", executionReady: () => true })).toBe(true);
  expect(nativeClaudeCodeExecutionReady(undefined)).toBeUndefined();
});
