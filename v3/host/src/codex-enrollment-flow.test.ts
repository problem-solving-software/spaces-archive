import { expect, test } from "bun:test";
import { CODEX_HARNESS_REF, CODEX_LOGIN_MODE_REF, type CodexWorkerControl } from "../../shared/ts/codex-enrollment-state.ts";
import { CodexEnrollmentError, CodexEnrollmentFlow, type CodexEnrollmentFlowOptions } from "./codex-enrollment-flow.ts";

const NOW = 1_750_000_000_000;

function worker(overrides: Partial<CodexWorkerControl> = {}): CodexWorkerControl {
  return {
    begin: async () => ({ authenticationRef: "worker-auth-1", state: "WAITING_FOR_USER", authorizationUrl: "https://auth.openai.com/authorize?flow=opaque", expiresAt: NOW + 60_000 }),
    cancel: async (request) => ({ ...request, reaped: true }),
    poll: async (request) => ({ generation: request.generation, authenticationRef: request.authenticationRef, state: "WAITING_FOR_USER", reaped: false, accountPresent: false }),
    probeAccount: async () => ({ accountPresent: false }),
    ...overrides,
  };
}

function admitted(overrides: Partial<CodexEnrollmentFlowOptions> = {}) {
  const configuredWorker = overrides.worker ?? worker();
  const { worker: _worker, authorizeBegin: _begin, authorizeCancel: _cancel, ...rest } = overrides;
  return new CodexEnrollmentFlow({
    ...rest, worker: configuredWorker, sealSha256: rest.sealSha256 ?? new Uint8Array(32),
    now: rest.now ?? (() => NOW), layout: rest.layout ?? { state: "ready" }, installationTrusted: rest.installationTrusted ?? true,
    authorizeBegin: overrides.authorizeBegin ?? (() => ({ localOwner: true, freshPresence: true, grant: "allow" })),
    authorizeCancel: overrides.authorizeCancel ?? (() => ({ localOwner: true, freshPresence: true, grant: "allow" })),
    durableCommit: overrides.durableCommit ?? (async () => ({ committed: true })),
    durableCommitCleanup: overrides.durableCommitCleanup ?? (async () => ({ committed: true })),
    recordActivation: overrides.recordActivation ?? (async () => ({ activated: true })),
  });
}

function request(idempotencyKey = "idem-1", principalUid = "pri_owner") {
  return { principalUid, sessionUid: "ses_local", clientUid: "cli_local", harnessRef: CODEX_HARNESS_REF, modeRef: CODEX_LOGIN_MODE_REF, idempotencyKey };
}
function cancelRequest(authenticationRef: string, principalUid = "pri_owner") {
  return { principalUid, sessionUid: "ses_reconnect", harnessRef: CODEX_HARNESS_REF, authenticationRef };
}

test("closed layout and harness projections are display-safe", () => {
  const flow = admitted();
  expect(flow.snapshot().harness.state).toBe("NEEDS_AUTH");
  expect(JSON.stringify(flow.snapshot())).not.toMatch(/Users|credential|token|path/i);
});

test("begin requires trusted installation, ready layout, local owner, fresh presence, and grant", async () => {
  for (const options of [
    { installationTrusted: false }, { layout: { state: "unsafe" as const, reason: "symlink" as const } },
    { authorizeBegin: () => ({ localOwner: false, freshPresence: true, grant: "allow" as const }) },
    { authorizeBegin: () => ({ localOwner: true, freshPresence: false, grant: "allow" as const }) },
    { authorizeBegin: () => ({ localOwner: true, freshPresence: true, grant: "deny" as const }) },
  ]) {
    await expect(admitted(options).begin(request())).rejects.toBeInstanceOf(CodexEnrollmentError);
  }
});

test("operation 20 returns Worker-minted ref and AUTHENTICATING projection", async () => {
  const result = await admitted().begin(request());
  expect(result).toMatchObject({ flowState: "waiting_for_user", authenticationRef: "worker-auth-1", authorizationUrl: "https://auth.openai.com/authorize?flow=opaque", harness: { state: "AUTHENTICATING", authenticationRef: "worker-auth-1" } });
});

test("active effective expiry is the earlier provider or ten-minute Host deadline", async () => {
  const flow = admitted({ worker: worker({
    begin: async () => ({
      authenticationRef: "worker-auth-1", state: "WAITING_FOR_USER",
      authorizationUrl: "https://auth.openai.com/authorize?flow=opaque", expiresAt: NOW + 20 * 60_000,
    }),
  }) });
  const result = await flow.begin(request());
  expect(result.expiresAt).toBe(NOW + 10 * 60_000);
  expect(result.harness.effectiveExpiresAt).toBe(NOW + 10 * 60_000);
});

test("exact replay joins one operation and changed idempotency conflicts", async () => {
  let admissions = 0;
  const flow = admitted({ authorizeBegin: () => { admissions += 1; return { localOwner: true, freshPresence: true, grant: "allow" }; } });
  const first = await flow.begin(request());
  expect(await flow.begin({ ...request(), sessionUid: "ses_reconnect" })).toEqual(first);
  expect(admissions).toBe(1);
  await expect(flow.begin(request("idem-2"))).rejects.toMatchObject({ code: "FLOW_CONFLICT" });
});

test("authorization refs are privacy-shaped and clear after restart", async () => {
  const flow = admitted();
  await flow.begin(request());
  expect(flow.snapshot({ principalUid: "pri_other", sessionUid: "ses_other" }).authenticationRef).toBeUndefined();
  expect(flow.snapshot({ principalUid: "pri_owner", sessionUid: "ses_reconnect" }).authenticationRef).toBe("worker-auth-1");
  await flow.restart();
  expect(flow.snapshot().flowState).toBe("cancelling");
});

test("operation 24 nonterminal poll never promotes READY", async () => {
  const flow = admitted();
  await flow.begin(request());
  expect(await flow.poll()).toMatchObject({ flowState: "waiting_for_user", harness: { state: "AUTHENTICATING" } });
});

test("terminal completion requires durable commit, ack=true release, and separate activation", async () => {
  const calls: string[] = [];
  const flow = admitted({
    worker: worker({ poll: async (r) => { calls.push(r.acknowledgeTerminal ? "ack" : "poll"); return { generation: r.generation, authenticationRef: r.authenticationRef, state: "COMPLETED", reaped: true, accountPresent: true, accountDisplayName: "Owner" }; } }),
    durableCommit: async () => { calls.push("commit"); return { committed: true }; },
    recordActivation: async () => { calls.push("activation"); return { activated: true }; },
  });
  await flow.begin(request());
  const pending = await flow.poll();
  expect(pending).toMatchObject({ flowState: "verifying_account", harness: { state: "AUTHENTICATING" } });
  const intent = flow.terminalCommitIntent()!;
  expect(intent).toMatchObject({ generation: 1, authenticationRef: "worker-auth-1" });
  expect(await flow.commitTerminal(intent)).toMatchObject({ flowState: "completed", harness: { state: "READY" } });
  expect(calls).toEqual(["poll", "commit", "ack", "activation"]);
});

test("cancel requires execute grant and remains cancelling until terminal barrier", async () => {
  const flow = admitted({ worker: worker({
    poll: async (r) => ({ generation: r.generation, authenticationRef: r.authenticationRef, state: "CANCELLED", reaped: true, accountPresent: false }),
  }) });
  const started = await flow.begin(request());
  expect(await flow.cancel(cancelRequest(started.authenticationRef!))).toMatchObject({ flowState: "cancelling" });
  expect(await flow.commitTerminal(flow.terminalCommitIntent()!)).toMatchObject({ flowState: "cancelled", harness: { state: "NEEDS_AUTH" } });
});

test("failed reap fences the generation and restart retries exact cleanup", async () => {
  let attempts = 0;
  const flow = admitted({ worker: worker({ cancel: async (request) => ({ ...request, reaped: ++attempts > 1 }) }) });
  const started = await flow.begin(request());
  await expect(flow.cancel(cancelRequest(started.authenticationRef!))).rejects.toMatchObject({ code: "WORKER_UNAVAILABLE" });
  expect(flow.snapshot()).toMatchObject({ flowState: "cancelling", harness: { state: "DEGRADED" } });
  await expect(flow.restart()).resolves.toMatchObject({ flowState: "cancelling" });
  expect(attempts).toBe(2);
});

test("ACCOUNT_ALREADY_PRESENT follows operation 24 and activation barrier", async () => {
  const flow = admitted({ worker: worker({
    begin: async () => ({ authenticationRef: "worker-auth-present", state: "ACCOUNT_ALREADY_PRESENT", accountDisplayName: "Existing", expiresAt: NOW }),
    poll: async (r) => ({ generation: r.generation, authenticationRef: r.authenticationRef, state: "COMPLETED", reaped: true, accountPresent: true, accountDisplayName: "Existing" }),
  }), durableCommit: async () => ({ committed: true }), recordActivation: async () => ({ activated: true }) });
  expect(await flow.begin(request())).toMatchObject({ flowState: "verifying_account", expiresAt: NOW });
  expect(await flow.commitTerminal(flow.terminalCommitIntent()!)).toMatchObject({ flowState: "completed", harness: { state: "READY" } });
});

test("probeAccount is slot-free only and never starts authentication", async () => {
  const flow = admitted({ worker: worker({ probeAccount: async () => ({ accountPresent: true, accountDisplayName: "Owner" }) }) });
  expect(await flow.probeAccount()).toMatchObject({ harness: { state: "NEEDS_AUTH", accountDisplayName: "Owner" } });
  await flow.begin(request());
  await expect(flow.probeAccount()).rejects.toMatchObject({ code: "FLOW_CONFLICT" });
});

test("late begin result cannot overwrite restart", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const flow = admitted({ worker: worker({ begin: async () => { await gate; return { authenticationRef: "late", state: "WAITING_FOR_USER", authorizationUrl: "https://auth.openai.com/late", expiresAt: NOW + 1000 }; } }) });
  const pending = flow.begin(request());
  const restarting = flow.restart();
  release();
  await restarting;
  await expect(pending).rejects.toMatchObject({ code: "FLOW_RESTARTED" });
  expect(flow.snapshot().flowState).toBe("cancelled");
});

test("late begin rejection or malformed response cannot overwrite ref-absent restart cleanup", async () => {
  for (const malformed of [false, true]) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const flow = admitted({ worker: worker({ begin: async () => {
      await gate;
      if (!malformed) throw new Error("late transport failure");
      return { authenticationRef: "/not-a-ref", state: "WAITING_FOR_USER", authorizationUrl: "https://auth.openai.com/late", expiresAt: NOW + 1000 };
    } }) });
    const pending = flow.begin(request());
    const restarting = flow.restart();
    release();
    await restarting;
    await expect(pending).rejects.toMatchObject({ code: "FLOW_RESTARTED" });
    expect(flow.snapshot().flowState).toBe("cancelled");
  }
});

test("arbitrary authorization URL and provider-shaped data never publish", async () => {
  const flow = admitted({ worker: worker({ begin: async () => ({ authenticationRef: "safe-ref", state: "WAITING_FOR_USER", authorizationUrl: "https://example.com/secret", expiresAt: NOW + 1000 }) }) });
  await expect(flow.begin(request())).rejects.toBeInstanceOf(CodexEnrollmentError);
  expect(JSON.stringify(flow.snapshot())).not.toMatch(/loginId|credential|password|Users|CODEX_HOME|providerPath/i);
});

test("op20/op22 controls use only generated fixed fields, including a 32-byte seal", async () => {
  let op20: Record<string, unknown> | undefined;
  let op22: unknown[] | undefined;
  const flow = admitted({ worker: worker({
    begin: async (request) => {
      op20 = request as unknown as Record<string, unknown>;
      return { authenticationRef: "worker-auth-shape", state: "WAITING_FOR_USER", authorizationUrl: "https://auth.openai.com/a", expiresAt: NOW + 10_000 };
    },
    probeAccount: async (...args: unknown[]) => {
      op22 = args;
      return { accountPresent: false };
    },
  }) });
  await flow.begin(request());
  expect(op20).toMatchObject({
    generation: 1,
    harnessRef: CODEX_HARNESS_REF,
    providerStateRef: "spaces.provider-state.codex.default.v1",
    modeRef: CODEX_LOGIN_MODE_REF,
  });
  expect(op20).not.toHaveProperty("sessionUid");
  expect(op20).not.toHaveProperty("idempotencyKey");
  expect(op20?.sealSha256).toBeInstanceOf(Uint8Array);
  expect((op20?.sealSha256 as Uint8Array | undefined)?.byteLength).toBe(32);
  const probeFlow = admitted({ worker: worker({ probeAccount: async (...args: unknown[]) => {
    op22 = args;
    return { accountPresent: false };
  } }) });
  await probeFlow.probeAccount();
  const probe = op22?.[0] as Record<string, unknown> | undefined;
  expect(probe).toMatchObject({ harnessRef: CODEX_HARNESS_REF, providerStateRef: "spaces.provider-state.codex.default.v1" });
  expect(probe).not.toHaveProperty("sessionUid");
  expect(probe).not.toHaveProperty("idempotencyKey");
  expect((probe?.sealSha256 as Uint8Array | undefined)?.byteLength).toBe(32);
});

test("missing durable terminal, cleanup, and activation owners fail closed", async () => {
  for (const missing of ["durableCommit", "durableCommitCleanup", "recordActivation"] as const) {
    expect(() => new CodexEnrollmentFlow({
      worker: worker(), sealSha256: new Uint8Array(32), layout: { state: "ready" }, installationTrusted: true,
      authorizeBegin: () => ({ localOwner: true, freshPresence: true, grant: "allow" }),
      authorizeCancel: () => ({ localOwner: true, freshPresence: true, grant: "allow" }),
      durableCommit: async () => ({ committed: true }),
      durableCommitCleanup: async () => ({ committed: true }),
      recordActivation: async () => ({ activated: true }),
      [missing]: undefined,
    } as never)).toThrow(TypeError);
  }
});

test("acknowledged terminal full-body drift is rejected", async () => {
  let acknowledge = false;
  const flow = admitted({
    worker: worker({ poll: async (r) => ({
      generation: r.generation, authenticationRef: r.authenticationRef, state: "COMPLETED", reaped: true, accountPresent: true,
      accountDisplayName: acknowledge ? "Drifted" : "Owner",
    }) }),
    durableCommit: async () => ({ committed: true }),
    recordActivation: async () => ({ activated: true }),
  });
  await flow.begin(request());
  await flow.poll();
  acknowledge = true;
  await expect(flow.commitTerminal(flow.terminalCommitIntent()!)).rejects.toMatchObject({ code: "INVALID_WORKER_RESPONSE" });
});

test("held operation-24 poll is cut off by queued operation-21 cleanup", async () => {
  let releasePoll!: () => void;
  let pollStarted!: () => void;
  const pollGate = new Promise<void>((resolve) => { releasePoll = resolve; });
  const pollStartedPromise = new Promise<void>((resolve) => { pollStarted = resolve; });
  let cancelCalls = 0;
  const flow = admitted({ worker: worker({
    poll: async (r) => { pollStarted(); await pollGate; return { generation: r.generation, authenticationRef: r.authenticationRef, state: "WAITING_FOR_USER", reaped: false, accountPresent: false }; },
    cancel: async (request) => { cancelCalls += 1; return { ...request, reaped: true }; },
  }) });
  await flow.begin(request());
  const polling = flow.poll();
  await pollStartedPromise;
  const cutoff = flow.systemCutoff();
  releasePoll();
  await polling;
  await cutoff;
  expect(cancelCalls).toBe(1);
});

test("system cutoff releases one generation, then a separately authorized successor may begin", async () => {
  let starts = 0;
  const flow = admitted({ worker: worker({
    begin: async () => ({ authenticationRef: `worker-auth-${++starts}`, state: "WAITING_FOR_USER", authorizationUrl: "https://auth.openai.com/a", expiresAt: NOW + 10_000 }),
    cancel: async (request) => ({ ...request, reaped: true }),
    poll: async (r) => ({ generation: r.generation, authenticationRef: r.authenticationRef, state: "CANCELLED", reaped: true, accountPresent: false }),
  }) });
  await flow.begin(request());
  await flow.systemCutoff();
  await flow.commitTerminal(flow.terminalCommitIntent()!);
  await expect(flow.begin(request("idem-successor"))).resolves.toMatchObject({ authenticationRef: "worker-auth-2" });
});

test("CANCELLED, EXPIRED, and FAILED poll bodies are closed, and cancel echoes exact generation/ref", async () => {
  for (const state of ["CANCELLED", "EXPIRED", "FAILED"] as const) {
    const flow = admitted({ worker: worker({
      poll: async (r) => ({ generation: r.generation, authenticationRef: r.authenticationRef, state, reaped: false, accountPresent: true } as never),
    }) });
    await flow.begin(request());
    await expect(flow.poll()).rejects.toMatchObject({ code: "INVALID_WORKER_RESPONSE" });
  }
  const flow = admitted({ worker: worker({
    cancel: async () => ({ generation: 999, authenticationRef: "wrong-ref", reaped: true }),
    poll: async (r) => ({ generation: r.generation, authenticationRef: r.authenticationRef, state: "CANCELLED", reaped: true, accountPresent: false }),
  }) });
  const started = await flow.begin(request());
  await expect(flow.cancel(cancelRequest(started.authenticationRef!))).rejects.toMatchObject({ code: "INVALID_WORKER_RESPONSE" });
});

test("a retained predecessor cancel cannot affect an active successor", async () => {
  let starts = 0;
  let cancelCalls = 0;
  const flow = admitted({ worker: worker({
    begin: async () => ({ authenticationRef: `worker-auth-${++starts}`, state: "WAITING_FOR_USER", authorizationUrl: "https://auth.openai.com/a", expiresAt: NOW + 10_000 }),
    cancel: async (request) => { cancelCalls += 1; return { ...request, reaped: true }; },
    poll: async (r) => ({ generation: r.generation, authenticationRef: r.authenticationRef, state: "CANCELLED", reaped: true, accountPresent: false }),
  }) });
  const first = await flow.begin(request());
  await flow.cancel(cancelRequest(first.authenticationRef!));
  await flow.commitTerminal(flow.terminalCommitIntent()!);
  await flow.begin(request("idem-successor"));
  await expect(flow.cancel(cancelRequest(first.authenticationRef!))).resolves.toMatchObject({ flowState: "waiting_for_user" });
  expect(cancelCalls).toBe(1);
});

test("ref-absent cleanup requires a positive durable cleanup receipt before successor admission", async () => {
  let releaseBegin!: () => void;
  let beginStarted!: () => void;
  const beginGate = new Promise<void>((resolve) => { releaseBegin = resolve; });
  const beginStartedPromise = new Promise<void>((resolve) => { beginStarted = resolve; });
  const flow = admitted({ worker: worker({
    begin: async () => { beginStarted(); await beginGate; return { authenticationRef: "late-auth", state: "WAITING_FOR_USER", authorizationUrl: "https://auth.openai.com/a", expiresAt: NOW + 10_000 }; },
    cancel: async (request) => ({ ...request, reaped: true }),
  }), durableCommitCleanup: async () => ({ committed: false } as never) });
  const pending = flow.begin(request());
  await beginStartedPromise;
  await expect(flow.restart()).rejects.toMatchObject({ code: "WORKER_UNAVAILABLE" });
  releaseBegin();
  await expect(pending).rejects.toMatchObject({ code: "WORKER_UNAVAILABLE" });
  await expect(flow.begin(request("idem-successor"))).rejects.toMatchObject({ code: "WORKER_UNAVAILABLE" });
});

test("Grant cutoff fences pending completion activation but permits a fresh authorized successor", async () => {
  let activations = 0;
  let starts = 0;
  const flow = admitted({ worker: worker({
    begin: async () => ({ authenticationRef: `worker-auth-cutoff-${++starts}`, state: "WAITING_FOR_USER", authorizationUrl: "https://auth.openai.com/a", expiresAt: NOW + 10_000 }),
    poll: async (r) => ({ generation: r.generation, authenticationRef: r.authenticationRef, state: "COMPLETED", reaped: true, accountPresent: true }),
  }), recordActivation: async () => { activations += 1; return { activated: true }; } });
  await flow.begin(request());
  await flow.poll();
  await flow.systemCutoff();
  await expect(flow.commitTerminal(flow.terminalCommitIntent()!)).resolves.toMatchObject({ harness: { state: "NEEDS_AUTH" } });
  expect(activations).toBe(0);
  await expect(flow.begin(request("idem-after-cutoff"))).resolves.toMatchObject({ authenticationRef: "worker-auth-cutoff-2" });
});

test("Grant cutoff invalidates delayed admission without poisoning a later authorization", async () => {
  let releaseAdmission!: () => void;
  let admissionStarted!: () => void;
  const gate = new Promise<void>((resolve) => { releaseAdmission = resolve; });
  const started = new Promise<void>((resolve) => { admissionStarted = resolve; });
  let admissions = 0;
  let workerStarts = 0;
  const flow = admitted({
    authorizeBegin: async () => {
      admissions += 1;
      if (admissions === 1) { admissionStarted(); await gate; }
      return { localOwner: true, freshPresence: true, grant: "allow" };
    },
    worker: worker({ begin: async () => {
      workerStarts += 1;
      return { authenticationRef: "worker-auth-fresh", state: "WAITING_FOR_USER", authorizationUrl: "https://auth.openai.com/a", expiresAt: NOW + 10_000 };
    } }),
  });
  const stale = flow.begin(request());
  await started;
  await flow.systemCutoff();
  releaseAdmission();
  await expect(stale).rejects.toMatchObject({ code: "FLOW_RESTARTED" });
  expect(workerStarts).toBe(0);
  await expect(flow.begin(request("idem-fresh"))).resolves.toMatchObject({ authenticationRef: "worker-auth-fresh" });
});

test("activation failure after terminal acknowledgement retries without losing finalization", async () => {
  let activations = 0;
  const flow = admitted({
    worker: worker({ poll: async (r) => ({ generation: r.generation, authenticationRef: r.authenticationRef, state: "COMPLETED", reaped: true, accountPresent: true }) }),
    recordActivation: async () => {
      activations += 1;
      if (activations === 1) throw new Error("transient activation failure");
      return { activated: true };
    },
  });
  await flow.begin(request());
  await flow.poll();
  const intent = flow.terminalCommitIntent()!;
  await expect(flow.commitTerminal(intent)).rejects.toThrow("transient activation failure");
  await expect(flow.commitTerminal(intent)).resolves.toMatchObject({ harness: { state: "READY" } });
  expect(activations).toBe(2);
});

test("concurrent exact cancels share one operation-21 transition", async () => {
  let cancels = 0;
  const flow = admitted({ worker: worker({
    cancel: async (request) => { cancels += 1; return { ...request, reaped: true }; },
    poll: async (r) => ({ generation: r.generation, authenticationRef: r.authenticationRef, state: "CANCELLED", reaped: true, accountPresent: false }),
  }) });
  const started = await flow.begin(request());
  await Promise.all([
    flow.cancel(cancelRequest(started.authenticationRef!)),
    flow.cancel(cancelRequest(started.authenticationRef!)),
  ]);
  expect(cancels).toBe(1);
  expect(flow.terminalCommitIntent()).toMatchObject({ generation: 1, epoch: 2 });
});
