import { expect, test } from "bun:test";
import type { ClaudeCodeWorkerAccountRequest } from "../../shared/ts/claude-code-enrollment-control.ts";
import type { CodexWorkerCancelRequest, CodexWorkerCancelResult, CodexWorkerPollResult } from "../../shared/ts/codex-enrollment-state.ts";
import { CLAUDE_CODE_HARNESS_REF } from "../../shared/ts/claude-code-command.ts";
import { CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/installed-claude-code-profile.ts";
import type { NativeClaudeCodeAccountObservation } from "./native-claude-code-account-runtime.ts";
import { NativeClaudeHarnessWorker } from "./native-claude-harness-worker.ts";
import { NativeClaudeCodeAccountRuntime } from "./native-claude-code-account-runtime.ts";
import { NativeHarnessReadinessSourceOwner } from "./native-harness-readiness-source.ts";

const request: ClaudeCodeWorkerAccountRequest = {
  generation: 7,
  harnessRef: CLAUDE_CODE_HARNESS_REF,
  providerStateRef: CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
  sealSha256: new Uint8Array(32),
};
const beginRequest = { ...request, modeRef: "auth.host_login" as const };

function fixture() {
  let ready = false;
  let finishCount = 0;
  let cancelCount = 0;
  const observations: NativeClaudeCodeAccountObservation[] = [];
  const account = {
    beginAccountObservation: () => {
      const observation: NativeClaudeCodeAccountObservation = {
        finish: async (present) => {
          finishCount++;
          ready = present;
          return { state: "observed", accountPresent: present, executionReady: ready };
        },
        cancel: () => { cancelCount++; ready = false; },
      };
      observations.push(observation);
      return observation;
    },
  };
  let pollResult: CodexWorkerPollResult = {
    generation: 7, authenticationRef: "auth-7", state: "COMPLETED", reaped: true, accountPresent: true,
  };
  const bridge = {
    begin: async () => ({ authenticationRef: "auth-7", state: "WAITING_FOR_USER" as const, authorizationUrl: "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcallback", expiresAt: Date.now() + 10_000 }),
    cancel: async (value: CodexWorkerCancelRequest): Promise<CodexWorkerCancelResult> => ({ generation: value.generation, reaped: true, ...(value.authenticationRef === undefined ? {} : { authenticationRef: value.authenticationRef }) }),
    poll: async (): Promise<CodexWorkerPollResult> => pollResult,
    probeAccount: async () => ({ accountPresent: true, accountDisplayName: "Claude" }),
  };
  return { worker: new NativeClaudeHarnessWorker({ bridge, account }), bridge, observations, get ready() { return ready; }, get finishCount() { return finishCount; }, get cancelCount() { return cancelCount; }, set pollResult(value: CodexWorkerPollResult) { pollResult = value; } };
}

test("begin captures observation but readiness waits for matching post-ack activation", async () => {
  const values = fixture();
  const started = await values.worker.begin(beginRequest);
  expect(started.state).toBe("WAITING_FOR_USER");
  expect(values.ready).toBe(false);
  expect(() => values.worker.recordActivation({ generation: 8, authenticationRef: "auth-7" })).toThrow();
  expect(values.cancelCount).toBe(1);
  expect(values.finishCount).toBe(0);
});

test("completed acknowledgement does not withdraw observation before activation, while failed poll does", async () => {
  const values = fixture();
  await values.worker.begin(beginRequest);
  await values.worker.poll({ generation: 7, authenticationRef: "auth-7", acknowledgeTerminal: true });
  expect(values.cancelCount).toBe(0);
  const activated = await values.worker.recordActivation({ generation: 7, authenticationRef: "auth-7" });
  expect(activated.activated).toBe(true);
  expect(values.finishCount).toBe(1);

  const failed = fixture();
  await failed.worker.begin(beginRequest);
  failed.pollResult = { generation: 7, authenticationRef: "auth-7", state: "FAILED", reaped: true, accountPresent: false, failureReason: "provider_unavailable" };
  await failed.worker.poll({ generation: 7, authenticationRef: "auth-7", acknowledgeTerminal: false });
  expect(failed.cancelCount).toBe(1);
  expect(() => failed.worker.recordActivation({ generation: 7, authenticationRef: "auth-7" })).toThrow();
});

test("real account owner fences a delayed native probe after invalidation without allocating a generation", async () => {
  let resolveProbe!: (value: { accountPresent: boolean }) => void;
  const source = new NativeHarnessReadinessSourceOwner({
    providerStateRef: "spaces.provider-state.claude-code.default.v1", hostRuntimeEpoch: 1, nativeBridgeEpoch: 1, profileInvalidationEpoch: 1, sealSha256: new Uint8Array(32),
  });
  let allocations = 0;
  const account = new NativeClaudeCodeAccountRuntime({
    bridge: { requestAsync: async () => new Uint8Array() },
    store: { allocateTransientGeneration: () => { allocations++; return 1; } },
    readinessSource: source,
    hasGenerationCustody: () => false,
    revalidateActivation: () => true,
  });
  const gate = new Promise<{ accountPresent: boolean }>((resolve) => { resolveProbe = resolve; });
  const worker = new NativeClaudeHarnessWorker({
    account,
    bridge: {
      begin: async () => { throw new Error("unused"); },
      cancel: async (value) => ({ generation: value.generation, reaped: true, ...(value.authenticationRef === undefined ? {} : { authenticationRef: value.authenticationRef }) }),
      poll: async () => ({ generation: 1, authenticationRef: "unused", state: "FAILED", reaped: true, accountPresent: false, failureReason: "provider_unavailable" }),
      probeAccount: async () => gate,
    },
  });
  const pending = worker.probeAccount(request);
  await Promise.resolve();
  account.invalidate();
  resolveProbe({ accountPresent: true });
  await expect(pending).resolves.toEqual({ accountPresent: true });
  expect(account.executionReady).toBe(false);
  expect(allocations).toBe(0);
});

test("probe captures before native read and finishes with the original display-safe result", async () => {
  const values = fixture();
  const result = await values.worker.probeAccount(request);
  expect(result.accountPresent).toBe(true);
  expect(result.accountDisplayName).toBe("Claude");
  expect(values.finishCount).toBe(1);
  expect(values.ready).toBe(true);
});
