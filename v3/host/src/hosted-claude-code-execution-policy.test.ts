import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { create } from "@bufbuild/protobuf";
import { TurnSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ParticipantKind } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  CLAUDE_CODE_EXECUTABLE_PATH, CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
  INSTALLED_CLAUDE_CODE_MAXIMUM_WALL_TIME_MS,
} from "../../shared/ts/installed-claude-code-profile.ts";
import {
  HOSTED_CLAUDE_CODE_ENVIRONMENT_KEY_REFS,
  hostedClaudeCodeContextManifest, hostedClaudeCodeExecutionAuthority,
  createHostedClaudeCodeExecutionPolicy,
} from "./hosted-claude-code-execution-policy.ts";
import { claudeCodeArgumentVectorSha256, claudeCodeCommand } from "../../shared/ts/claude-code-command.ts";

test("Claude manifest and authority are stable, registry-bound, and accepted by Worker pre-spawn validation", () => {
  const manifest = hostedClaudeCodeContextManifest("trn_input", "/private/workspace");
  const authority = hostedClaudeCodeExecutionAuthority("/private/workspace", "claude-sonnet");
  expect(Array.from(manifest.canonicalSha256)).toEqual(Array.from(hostedClaudeCodeContextManifest("trn_input", "/private/workspace").canonicalSha256));
  expect(Array.from(authority.process!.argumentVectorSha256s[0]!)).toEqual(Array.from(hostedClaudeCodeExecutionAuthority("/private/workspace", "claude-sonnet").process!.argumentVectorSha256s[0]!));
  expect(manifest.networkPolicy!.destinationRefs).toEqual(["anthropic.claude-code/provider"]);
  expect(authority.networkPolicy!.destinationRefs).toEqual(["anthropic.claude-code/provider"]);
  expect(manifest.environmentKeyRefs).toEqual([...HOSTED_CLAUDE_CODE_ENVIRONMENT_KEY_REFS]);
  expect(authority.process!.maximumChildProcessCount).toBe(1);
  expect(authority.resources!.maximumWallTimeMs).toBe(INSTALLED_CLAUDE_CODE_MAXIMUM_WALL_TIME_MS);
  expect(Object.keys(manifest).sort()).toEqual([
    "$typeName", "canonicalSha256", "environmentKeyRefs", "harnessOptions", "mcpServerRefs",
    "memoryEntryUids", "networkPolicy", "secretHandleRefs", "selectedArtifacts", "selectedTurns",
    "toolRefs", "toolSchemas", "turnUids", "workspacePathPrefixes",
  ]);
  expect(Object.keys(authority).sort()).toEqual([
    "$typeName", "capabilityAllowances", "effectRefs", "mcpServerRefs", "networkPolicy",
    "obligations", "process", "resources", "tools", "workspacePathPrefixes",
  ]);
  expect(Object.keys(authority.process!).sort()).toEqual([
    "$typeName", "argumentVectorSha256s", "environmentKeyRefs", "executableRefs",
    "maximumChildProcessCount", "secretHandleRefs",
  ]);
  expect(Object.keys(authority.resources!).sort()).toEqual([
    "$typeName", "maximumContextBytes", "maximumOutputBytes", "maximumTokenCount", "maximumWallTimeMs",
  ]);
});

test("Claude policy produces a persistent hosted session for its participant", () => {
  const target = create(TurnSchema, { turnUid: "trn_target", participantUid: "prt_claude", spaceUid: "spc_test", threadUid: "thr_test" });
  const input = create(TurnSchema, { turnUid: "trn_input", participantUid: "prt_owner", spaceUid: "spc_test", threadUid: "thr_test", parts: [{ part: { case: "text", value: { text: "hello" } } }] });
  const policy = createHostedClaudeCodeExecutionPolicy({
    repository: { findParticipant: () => ({ kind: 2, agentUid: "agt_claude" }) } as never,
    agentUid: "agt_claude", modelRef: "claude-sonnet", workspacePath: "/private/workspace",
    allocateUid: () => "ags_claude", now: () => new Date(0),
  });
  const prepared = policy({ targetTurn: target, inputTurn: input } as never)!;
  expect(prepared.agentSession.providerStateRef).toBe(CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF);
  expect(prepared.agentSession.providerSessionPersistence).toBe(2);
});

test("Claude policy reads the durable session ref for each preparation", () => {
  let durableSession: { readonly agentSessionUid: string; readonly modelRef: string; readonly providerSessionRef?: string } | undefined;
  const repository = {
    findParticipant: () => ({ kind: ParticipantKind.HOSTED_AGENT, agentUid: "agt_claude" }),
    findAgentTurnExecution: () => durableSession === undefined ? undefined : {
      currentExecutionLease: { lease: { agentSessionUid: durableSession.agentSessionUid } },
    },
    findAgentSession: (uid: string) => uid === durableSession?.agentSessionUid ? durableSession : undefined,
  } as never;
  const policy = createHostedClaudeCodeExecutionPolicy({
    repository, agentUid: "agt_claude", modelRef: "claude-sonnet", workspacePath: "/private/workspace",
    allocateUid: () => "ags_claude", now: () => new Date(0),
  });
  const target = create(TurnSchema, { turnUid: "trn_target", participantUid: "prt_claude", spaceUid: "spc_test", threadUid: "thr_test" });
  const input = create(TurnSchema, { turnUid: "trn_input", participantUid: "prt_owner", spaceUid: "spc_test", threadUid: "thr_test", parts: [{ part: { case: "text", value: { text: "hello" } } }] });
  const work = { targetTurn: target, inputTurn: input } as never;
  expect(policy(work)!.agentSession.providerSessionRef).toBeUndefined();
  durableSession = { agentSessionUid: "ags_claude", modelRef: "claude-sonnet", providerSessionRef: "provider-session" };
  const resumed = policy(work)!;
  expect(resumed.agentSession.providerSessionRef).toBe("provider-session");
  expect(resumed.authority.process!.argumentVectorSha256s).toEqual(
    hostedClaudeCodeExecutionAuthority("/private/workspace", "claude-sonnet", "provider-session").process!.argumentVectorSha256s,
  );
});

test("authority digest matches the exact fresh and resumed Worker argv", () => {
  const fresh = hostedClaudeCodeExecutionAuthority("/private/workspace", "claude-sonnet");
  const resumed = hostedClaudeCodeExecutionAuthority("/private/workspace", "claude-sonnet", "provider-session");
  const freshCommand = claudeCodeCommand({ executablePath: CLAUDE_CODE_EXECUTABLE_PATH, modelRef: "claude-sonnet", persistent: true });
  const resumedCommand = claudeCodeCommand({ executablePath: CLAUDE_CODE_EXECUTABLE_PATH, modelRef: "claude-sonnet", persistent: true, resumeSessionRef: "provider-session" });
  expect(fresh.process!.argumentVectorSha256s).toEqual([claudeCodeArgumentVectorSha256(freshCommand)]);
  expect(resumed.process!.argumentVectorSha256s).toEqual([claudeCodeArgumentVectorSha256(resumedCommand)]);
  expect(resumed.process!.argumentVectorSha256s).not.toEqual(fresh.process!.argumentVectorSha256s);
});

test("Claude Host policy stays on the shared boundary", () => {
  const source = readFileSync(new URL("./hosted-claude-code-execution-policy.ts", import.meta.url), "utf8");
  expect(source).not.toMatch(/from ["'][^"']*worker\/src/);
  expect(source).not.toContain("worker/src");
});
