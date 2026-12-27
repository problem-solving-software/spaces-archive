import { afterEach, describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AskKind, AskState, ContentPartSchema, ExecutionProfile, TextPartSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentProviderSessionPersistence, AgentSessionSchema, ContextManifestSchema,
  ExecutionAuthoritySchema, ExecutionLeaseSchema, ExecutionNetworkMode,
  MaterializedContentPartSchema, MaterializedExecutionContextSchema, MaterializedTurnSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  AgentTurnAskIntent, RequestAgentTurnAskResponse,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  CLAUDE_CODE_ENVIRONMENT_KEY_REFS, CLAUDE_CODE_EXECUTABLE_REF,
  CLAUDE_CODE_PROVIDER_NETWORK_DESTINATION_REF, claudeCodeArgumentVectorSha256,
  claudeCodeCommand, createClaudeCodeHarness,
} from "./claude-code-harness.ts";
import type { HarnessContext } from "./production-runtime.ts";

const fixture = new URL("./fixtures/claude-code-fixture.ts", import.meta.url).pathname;
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

const answered = (selectedOptionKey: string): RequestAgentTurnAskResponse => ({
  preparedResolution: { state: AskState.ANSWERED,
    resolution: { outcome: { case: "answer", value: { selectedOptionKey } } } },
} as RequestAgentTurnAskResponse);

describe("Claude Code bidirectional fixture turn", () => {
  test.each([
    ["control-allow", "approve", AskKind.APPROVAL],
    ["control-deny", "deny", AskKind.APPROVAL],
    ["control-question", "question-0-option-0", AskKind.QUESTION],
  ])("mediates %s through one Spaces Ask", async (mode, option, kind) => {
    const intents: AgentTurnAskIntent[] = [];
    const prepared = await setup(mode, async (intent) => {
      intents.push(intent);
      return answered(option);
    });
    expect((await prepared.harness(prepared.context)).text).toBe("fixture output");
    expect(intents).toHaveLength(1);
    expect(intents[0]!.kind).toBe(kind);
  });

  test("expires and declines a permission still pending at turn end", async () => {
    let aborted = false;
    const prepared = await setup("control-expire", async (_intent, _key, signal) => {
      await new Promise<void>((_resolve, reject) => signal!.addEventListener("abort", () => {
        aborted = true; reject(new Error("expired"));
      }, { once: true }));
      throw new Error("unreachable");
    });
    expect((await prepared.harness(prepared.context)).text).toBe("fixture output");
    expect(aborted).toBe(true);
  });
});

async function setup(
  mode: string,
  requestAsk: NonNullable<HarnessContext["requestAsk"]>,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "spaces-claude-bidirectional.")));
  roots.push(root);
  const profileRoot = join(root, "profile");
  const cwd = join(root, "workspace");
  await mkdir(join(profileRoot, ".claude"), { recursive: true, mode: 0o700 });
  await mkdir(join(profileRoot, "tmp"), { recursive: true, mode: 0o700 });
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  await writeFile(join(profileRoot, ".claude", "fixture-mode"), mode);
  const command = claudeCodeCommand({ executablePath: process.execPath,
    fixtureScriptPath: fixture, modelRef: "fixture-model", persistent: false });
  const environmentKeyRefs = [...CLAUDE_CODE_ENVIRONMENT_KEY_REFS];
  const networkPolicy = { mode: ExecutionNetworkMode.ALLOW_LIST,
    destinationRefs: [CLAUDE_CODE_PROVIDER_NETWORK_DESTINATION_REF] };
  const lease = create(ExecutionLeaseSchema, {
    executionLeaseUid: "exl_fixture", agentSessionUid: "ags_fixture", dispatchUid: "dsp_fixture",
    turnUid: "trn_output", participantUid: "prt_agent", workerRef: "spaces.worker.runtime-v1",
    executionProfile: ExecutionProfile.RESTRICTED,
    contextManifest: create(ContextManifestSchema, {
      turnUids: ["trn_input"], workspacePathPrefixes: [cwd], environmentKeyRefs, networkPolicy,
    }),
    authority: create(ExecutionAuthoritySchema, {
      workspacePathPrefixes: [cwd], networkPolicy,
      process: { executableRefs: [CLAUDE_CODE_EXECUTABLE_REF],
        argumentVectorSha256s: [claudeCodeArgumentVectorSha256(command)], environmentKeyRefs,
        maximumChildProcessCount: 1 },
      resources: { maximumOutputBytes: 4_096n, maximumContextBytes: 4_096n },
    }),
  });
  const agentSession = create(AgentSessionSchema, {
    agentSessionUid: "ags_fixture", agentUid: "agt_fixture", spaceUid: "spc_fixture",
    threadUid: "thr_fixture", harnessRef: "anthropic.claude-code",
    providerRef: "fixture-provider", modelRef: "fixture-model",
    providerSessionPersistence: AgentProviderSessionPersistence.EPHEMERAL,
  });
  const materializedContext = create(MaterializedExecutionContextSchema, {
    inputTurnUid: "trn_input", turns: [create(MaterializedTurnSchema, {
      turnUid: "trn_input", participantUid: "prt_owner", threadUid: "thr_fixture",
      spaceUid: "spc_fixture", contentParts: [create(MaterializedContentPartSchema, {
        partIndex: 0, part: create(ContentPartSchema, {
          part: { case: "text", value: create(TextPartSchema, { text: "fixture input" }) },
        }),
      })],
    })],
  });
  const context: HarnessContext = {
    lease, agentSession, materializedContext, environment: {}, maximumOutputBytes: 4_096,
    acknowledgedProgressSeq: 0n, interruptionSignal: new AbortController().signal,
    registerInterruptionCleanup() {}, requireLeaseLive() {}, requireProviderEffectAllowed() {},
    async bindAgentSessionProvider(providerSessionRef, _key, providerSessionPersistence) {
      return create(AgentSessionSchema, { ...agentSession, providerSessionRef, providerSessionPersistence });
    },
    async bindAgentTurnProvider() { throw new Error("unexpected turn binding"); },
    async reportProgress() { return 1n; },
    requestAsk,
  };
  return { context, harness: createClaudeCodeHarness({ executablePath: process.execPath,
    fixtureScriptPath: fixture, profileRoot, cwd, requestTimeoutMs: 1_000, shutdownGraceMs: 100 }) };
}
