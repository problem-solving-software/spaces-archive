import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DispatchSchema, TurnSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { createHostedClaudeCodeExecutionPolicy, hostedClaudeCodeExecutionAuthority } from "./hosted-claude-code-execution-policy.ts";
import { createHostedCodexExecutionPolicy, hostedCodexExecutablePreflight } from "./hosted-codex-execution-policy.ts";
import { CODEX_APP_SERVER_SUPPORTED_SCHEMA, INSTALLED_CODEX_SIGNING_IDENTIFIER, INSTALLED_CODEX_TEAM_IDENTIFIER } from "../../shared/ts/installed-codex-profile.ts";

function work(modelRef?: string) {
  return {
    dispatch: create(DispatchSchema, { requestedModelRef: modelRef }),
    targetTurn: create(TurnSchema, { turnUid: "trn_target", participantUid: "prt_agent", spaceUid: "spc_test", threadUid: "thr_test" }),
    inputTurn: create(TurnSchema, { turnUid: "trn_input", participantUid: "prt_owner", spaceUid: "spc_test", threadUid: "thr_test", parts: [{ part: { case: "text", value: { text: "hello" } } }] }),
  };
}
const repository = { findParticipant: () => ({ kind: 2, agentUid: "agt_test" }), findAgentTurnExecution: () => undefined } as never;

test("Claude binds selected model to session and exact Worker argv authority, retaining default", () => {
  const policy = createHostedClaudeCodeExecutionPolicy({ repository, agentUid: "agt_test", modelRef: "sonnet", workspacePath: "/private/workspace", allocateUid: () => "ags_test" });
  const selected = policy(work("opus"))!;
  expect(selected.agentSession.modelRef).toBe("opus");
  expect(selected.authority.process!.argumentVectorSha256s).toEqual(hostedClaudeCodeExecutionAuthority("/private/workspace", "opus").process!.argumentVectorSha256s);
  expect(policy(work())!.agentSession.modelRef).toBe("sonnet");
});

test("Claude refuses resuming a retained session with another model", () => {
  const retained = { ...repository as object,
    findParticipant: () => ({ kind: 2, agentUid: "agt_test" }),
    findAgentTurnExecution: () => ({ currentExecutionLease: { lease: { agentSessionUid: "ags_retained" } } }),
    findAgentSession: () => ({ modelRef: "sonnet", providerSessionRef: "session-old" }),
  } as never;
  const policy = createHostedClaudeCodeExecutionPolicy({ repository: retained, agentUid: "agt_test", modelRef: "sonnet", workspacePath: "/private/workspace", allocateUid: () => "ags_test" });
  expect(policy(work("opus"))).toBeUndefined();
});

test("Codex selected model reaches the AgentSession consumed by Worker, retaining default", () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "model-policy-")));
  try {
    const executablePath = join(directory, "codex");
    writeFileSync(executablePath, "#!/bin/sh\n", { mode: 0o755 });
    const executablePreflight = hostedCodexExecutablePreflight({ executablePath,
      signature: { canonicalExecutablePath: executablePath, signingIdentifier: INSTALLED_CODEX_SIGNING_IDENTIFIER, teamIdentifier: INSTALLED_CODEX_TEAM_IDENTIFIER, hardenedRuntime: true },
      discovery: { canonicalExecutablePath: executablePath, ...CODEX_APP_SERVER_SUPPORTED_SCHEMA },
    });
    const policy = createHostedCodexExecutionPolicy({ repository, executablePreflight, agentUid: "agt_test", modelRef: "default", workspacePath: directory, allocateUid: () => "ags_test" });
    expect(policy(work("selected"))!.agentSession.modelRef).toBe("selected");
    expect(policy(work())!.agentSession.modelRef).toBe("default");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
