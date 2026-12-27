import { expect, test } from "bun:test";
import type { ClaudeCodeWorkerControl } from "../../shared/ts/claude-code-enrollment-control.ts";
import { CLAUDE_CODE_HARNESS_REF } from "../../shared/ts/claude-code-command.ts";
import { CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/installed-claude-code-profile.ts";
import { CodexEnrollmentError, CodexEnrollmentFlow } from "./codex-enrollment-flow.ts";
import type { ClaudeCodeEnrollmentFlowOptions } from "./codex-enrollment-options.ts";
import { CODEX_HARNESS_REF } from "../../shared/ts/codex-enrollment-state.ts";

const NOW = 1_750_000_000_000;
const CLAUDE_MODE_REF = "auth.host_login" as const;

function worker(overrides: Partial<ClaudeCodeWorkerControl> = {}): ClaudeCodeWorkerControl {
  return {
    begin: async () => ({
      authenticationRef: "claude-worker-auth-1",
      state: "WAITING_FOR_USER",
      authorizationUrl: "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcallback",
      expiresAt: NOW + 60_000,
    }),
    cancel: async (request) => ({ ...request, reaped: true }),
    poll: async (request) => ({
      generation: request.generation,
      authenticationRef: request.authenticationRef,
      state: "WAITING_FOR_USER",
      reaped: false,
      accountPresent: false,
    }),
    probeAccount: async () => ({ accountPresent: false }),
    ...overrides,
  };
}

function admitted(overrides: Partial<ClaudeCodeEnrollmentFlowOptions> = {}) {
  const configuredWorker = overrides.worker ?? worker();
  const { worker: _worker, authorizeBegin: _begin, authorizeCancel: _cancel, ...rest } = overrides;
  return new CodexEnrollmentFlow({
    ...rest,
    // The explicit harness selection is the production Claude composition seam.
    harnessRef: CLAUDE_CODE_HARNESS_REF,
    worker: configuredWorker,
    sealSha256: rest.sealSha256 ?? new Uint8Array(32),
    now: rest.now ?? (() => NOW),
    layout: rest.layout ?? { state: "ready" },
    installationTrusted: rest.installationTrusted ?? true,
    authorizeBegin: overrides.authorizeBegin ?? (() => ({ localOwner: true, freshPresence: true, grant: "allow" })),
    authorizeCancel: overrides.authorizeCancel ?? (() => ({ localOwner: true, freshPresence: true, grant: "allow" })),
    durableCommit: overrides.durableCommit ?? (async () => ({ committed: true })),
    durableCommitCleanup: overrides.durableCommitCleanup ?? (async () => ({ committed: true })),
    recordActivation: overrides.recordActivation ?? (async () => ({ activated: true })),
  });
}

function request(harnessRef = CLAUDE_CODE_HARNESS_REF) {
  return {
    principalUid: "pri_0198f100-0000-7000-8000-000000000002",
    sessionUid: "ses_0198f100-0000-7000-8000-000000000003",
    clientUid: "cli_0198f100-0000-7000-8000-000000000004",
    harnessRef,
    modeRef: CLAUDE_MODE_REF,
    idempotencyKey: "idem-claude-1",
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(value => { resolve = value; });
  return { promise, resolve };
}

test("authorized Claude first use authorizes before Begin and only becomes ready after valid response", async () => {
  const order: string[] = [];
  const start = deferred<Awaited<ReturnType<ClaudeCodeWorkerControl["begin"]>>>();
  const flow = admitted({
    layout: { state: "absent" },
    authorizeBegin: () => { order.push("authorize"); return { localOwner: true, freshPresence: true, grant: "allow" }; },
    worker: worker({ begin: async () => { order.push("begin"); return start.promise; } }),
  });

  const pending = flow.begin(request());
  await new Promise<void>(resolve => queueMicrotask(resolve));
  expect(order).toEqual(["authorize", "begin"]);
  expect(flow.snapshot()).toMatchObject({
    flowState: "starting",
    layout: { state: "absent" },
    harness: { state: "NEEDS_INSTALL" },
  });
  expect(flow.snapshot().harness.state).not.toBe("READY");

  start.resolve({
    authenticationRef: "claude-worker-auth-1", state: "WAITING_FOR_USER",
    authorizationUrl: "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcallback",
    expiresAt: NOW + 60_000,
  });
  await expect(pending).resolves.toMatchObject({
    flowState: "waiting_for_user",
    layout: { state: "ready" },
    harness: { state: "AUTHENTICATING" },
  });
});

test("newer Claude layout observation during pending Begin is preserved", async () => {
  const start = deferred<Awaited<ReturnType<ClaudeCodeWorkerControl["begin"]>>>();
  const flow = admitted({
    layout: { state: "absent" },
    worker: worker({ begin: async () => start.promise }),
  });
  const pending = flow.begin(request());
  await new Promise<void>(resolve => queueMicrotask(resolve));
  flow.setLayout({ state: "unsafe", reason: "owner" });
  expect(flow.snapshot().layout).toEqual({ state: "unsafe", reason: "owner" });
  start.resolve({
    authenticationRef: "claude-worker-auth-1", state: "WAITING_FOR_USER",
    authorizationUrl: "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcallback",
    expiresAt: NOW + 60_000,
  });
  await expect(pending).resolves.toMatchObject({
    flowState: "waiting_for_user",
    layout: { state: "unsafe", reason: "owner" },
    harness: { state: "NEEDS_INSTALL" },
  });
});

test("absent Claude first use denied by owner never reaches Worker", async () => {
  let starts = 0;
  let authorizations = 0;
  const flow = admitted({
    layout: { state: "absent" },
    authorizeBegin: () => { authorizations += 1; return { localOwner: true, freshPresence: true, grant: "deny" }; },
    worker: worker({ begin: async () => { starts += 1; throw new Error("must not start"); } }),
  });
  await expect(flow.begin(request())).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  expect(authorizations).toBe(1);
  expect(starts).toBe(0);
  expect(flow.snapshot()).toMatchObject({ layout: { state: "absent" }, harness: { state: "NEEDS_INSTALL" } });
});

test("unsafe, partial, and reasoned-absent Claude layouts reject before Worker", async () => {
  for (const layout of [
    { state: "unsafe", reason: "symlink" },
    { state: "partial", reason: "nonempty_partial" },
    { state: "absent", reason: "owner" },
  ] as const) {
    let starts = 0;
    const flow = admitted({ layout, worker: worker({ begin: async () => { starts += 1; throw new Error("must not start"); } }) });
    await expect(flow.begin(request())).rejects.toMatchObject({ code: "INSTALLATION_UNAVAILABLE" });
    expect(starts).toBe(0);
    expect(flow.snapshot().layout).toEqual(layout);
  }
});

test("invalid Claude Begin URL leaves first-use layout absent and records exact cleanup", async () => {
  const cancelled: unknown[] = [];
  const cleanups: unknown[] = [];
  const flow = admitted({
    layout: { state: "absent" },
    worker: worker({
      begin: async () => ({ authenticationRef: "claude-invalid-url", state: "WAITING_FOR_USER",
        authorizationUrl: "https://auth.openai.com/authorize?flow=wrong-provider", expiresAt: NOW + 60_000 }),
      cancel: async value => { cancelled.push(value); return { ...value, reaped: true }; },
    }),
    durableCommitCleanup: async value => { cleanups.push(value); return { committed: true }; },
  });

  await expect(flow.begin(request())).rejects.toMatchObject({ code: "INVALID_WORKER_RESPONSE" });
  expect(flow.snapshot()).toMatchObject({ layout: { state: "absent" }, harness: { state: "NEEDS_INSTALL", errorReasonRef: "invalid_worker_response" } });
  expect(cancelled).toEqual([{ generation: 1, authenticationRef: "claude-invalid-url" }]);
  expect(cleanups).toEqual([{
    generation: 1, authenticationRef: "claude-invalid-url", reaped: true, reason: "failed_start",
  }]);
});

test("authorized Claude Begin selects the Claude descriptor and exact Worker tuple", async () => {
  let beginRequest: Record<string, unknown> | undefined;
  const flow = admitted({ worker: worker({ begin: async (value) => {
    beginRequest = value as unknown as Record<string, unknown>;
    return {
      authenticationRef: "claude-worker-auth-1", state: "WAITING_FOR_USER",
      authorizationUrl: "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcallback", expiresAt: NOW + 60_000,
    };
  } }) });
  const result = await flow.begin(request());
  expect(result).toMatchObject({
    flowState: "waiting_for_user",
    authorizationUrl: "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcallback",
    harness: { displayName: "Claude Code", state: "AUTHENTICATING" },
  });
  expect(beginRequest).toMatchObject({
    generation: 1,
    harnessRef: CLAUDE_CODE_HARNESS_REF,
    providerStateRef: CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
    modeRef: CLAUDE_MODE_REF,
  });
  expect(beginRequest?.sealSha256).toBeInstanceOf(Uint8Array);
  expect((beginRequest?.sealSha256 as Uint8Array).byteLength).toBe(32);
});

test("Claude flow rejects a Codex request before Worker Begin", async () => {
  let starts = 0;
  const flow = admitted({ worker: worker({ begin: async () => {
    starts += 1;
    return {
      authenticationRef: "should-not-start", state: "WAITING_FOR_USER",
      authorizationUrl: "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcallback", expiresAt: NOW + 60_000,
    };
  } }) });
  await expect(flow.begin(request(CODEX_HARNESS_REF))).rejects.toBeInstanceOf(CodexEnrollmentError);
  expect(starts).toBe(0);
});

test("Claude account probe uses its exact provider tuple and remains slot-free", async () => {
  let probeRequest: Record<string, unknown> | undefined;
  const flow = admitted({ worker: worker({ probeAccount: async (value) => {
    probeRequest = value as unknown as Record<string, unknown>;
    return { accountPresent: true, accountDisplayName: "Owner" };
  } }) });
  expect(await flow.probeAccount()).toMatchObject({ harness: { state: "NEEDS_AUTH", accountDisplayName: "Owner" } });
  expect(probeRequest).toMatchObject({
    generation: 1,
    harnessRef: CLAUDE_CODE_HARNESS_REF,
    providerStateRef: CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
  });
  expect(probeRequest).not.toHaveProperty("modeRef");
  expect(probeRequest?.sealSha256).toBeInstanceOf(Uint8Array);
  await flow.begin(request());
  await expect(flow.probeAccount()).rejects.toMatchObject({ code: "FLOW_CONFLICT" });
});

test("Claude completion requires durable commit before terminal acknowledgement", async () => {
  const calls: string[] = [];
  const flow = admitted({
    worker: worker({
      poll: async (value) => {
        calls.push(value.acknowledgeTerminal ? "ack" : "poll");
        return {
          generation: value.generation, authenticationRef: value.authenticationRef,
          state: "COMPLETED", reaped: true, accountPresent: true, accountDisplayName: "Owner",
        };
      },
    }),
    durableCommit: async () => { calls.push("commit"); return { committed: true }; },
    recordActivation: async () => { calls.push("activation"); return { activated: true }; },
  });
  await flow.begin(request());
  await expect(flow.poll()).resolves.toMatchObject({ flowState: "verifying_account" });
  await expect(flow.commitTerminal(flow.terminalCommitIntent()!)).resolves.toMatchObject({
    flowState: "completed", harness: { state: "READY" },
  });
  expect(calls).toEqual(["poll", "commit", "ack", "activation"]);
});

test("Claude flow rejects a Codex browser response and cleans up its exact flow", async () => {
  const cancelled: number[] = [];
  const flow = admitted({ worker: worker({
    begin: async () => ({ authenticationRef: "wrong-browser", state: "WAITING_FOR_USER",
      authorizationUrl: "https://auth.openai.com/authorize?flow=opaque", expiresAt: NOW + 60_000 }),
    cancel: async value => { cancelled.push(value.generation); return { ...value, reaped: true }; },
  }) });
  await expect(flow.begin(request())).rejects.toBeInstanceOf(CodexEnrollmentError);
  expect(cancelled).toEqual([1]);
});

test("unknown Claude profile is unavailable and never admits first-use Begin", async () => {
  let begins = 0;
  const flow = admitted({ layout: { state: "unknown" }, worker: worker({
    begin: async () => { begins++; throw new Error("unknown profile must not launch"); },
  }) });
  expect(flow.snapshot().harness.state).toBe("UNAVAILABLE");
  await expect(flow.begin({ ...request(),
    principalUid: "prn_0198f100000070008000000000000002",
    sessionUid: "ses_0198f100000070008000000000000003",
    clientUid: "cli_0198f100000070008000000000000004",
  })).rejects.toBeInstanceOf(CodexEnrollmentError);
  expect(begins).toBe(0);
});
