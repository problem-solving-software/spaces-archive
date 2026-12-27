import { afterEach, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BeginHarnessAuthenticationRequestSchema, ProbeHarnessRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/harness_service_pb.ts";
import { CODEX_HARNESS_REF, type CodexWorkerControl } from "../../shared/ts/codex-enrollment-state.ts";
import { CLAUDE_CODE_HARNESS_REF } from "../../shared/ts/claude-code-command.ts";
import type { ClaudeCodeWorkerControl } from "../../shared/ts/claude-code-enrollment-control.ts";
import { CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/installed-claude-code-profile.ts";
import { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { HarnessServiceRuntime } from "./harness-service-runtime.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const owner = {
  principalUid: "prn_0198f700000070008000000000000001",
  sessionUid: "ses_0198f700000070008000000000000002",
  clientUid: "cli_0198f700000070008000000000000003",
} as const;
const grantUid = "grt_0198f700000070008000000000000004";

class WorkerFixture implements CodexWorkerControl, ClaudeCodeWorkerControl {
  beginCount = 0;
  cancelCount = 0;
  probeCount = 0;
  readonly beginRequests: Array<{ harnessRef: string; providerStateRef: string }> = [];
  readonly probeRequests: Array<{ harnessRef: string; providerStateRef: string }> = [];

  async begin(request: Parameters<CodexWorkerControl["begin"]>[0] | Parameters<ClaudeCodeWorkerControl["begin"]>[0]) {
    this.beginCount += 1;
    this.beginRequests.push({ harnessRef: request.harnessRef, providerStateRef: request.providerStateRef });
    return {
      authenticationRef: `worker-flow-${this.beginCount}`,
      state: "WAITING_FOR_USER" as const,
      authorizationUrl: request.harnessRef === CLAUDE_CODE_HARNESS_REF
        ? "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A43127%2Fcallback"
        : "https://auth.openai.com/authorize",
      expiresAt: Date.now() + 600_000,
    };
  }

  async cancel(request: Parameters<CodexWorkerControl["cancel"]>[0]) {
    this.cancelCount += 1;
    return { ...request, reaped: true as const };
  }

  async poll(request: Parameters<CodexWorkerControl["poll"]>[0]) {
    if (this.cancelCount > 0) {
      return { generation: request.generation, authenticationRef: request.authenticationRef, state: "CANCELLED" as const, reaped: true as const, accountPresent: false as const };
    }
    return { generation: request.generation, authenticationRef: request.authenticationRef, state: "WAITING_FOR_USER" as const, reaped: false as const, accountPresent: false as const };
  }

  async probeAccount(request: Parameters<CodexWorkerControl["probeAccount"]>[0] | Parameters<ClaudeCodeWorkerControl["probeAccount"]>[0]) {
    this.probeCount += 1;
    this.probeRequests.push({ harnessRef: request.harnessRef, providerStateRef: request.providerStateRef });
    return { accountPresent: false as const };
  }
}

test("provider runtimes share one durable enrollment slot", async () => {
  const root = mkdtempSync(join(tmpdir(), "spaces-harness-provider-contention-"));
  roots.push(root);
  const path = join(root, "ledger.sqlite");
  new DurableSpaceLedgerRepository(path).close();
  const store = new DurableHarnessEnrollmentStore(path);
  const claudeWorker = new WorkerFixture();
  const codexWorker = new WorkerFixture();
  const common = {
    store,
    sealSha256: new Uint8Array(32).fill(7),
    layout: { state: "ready" as const },
    installationTrusted: true,
    authorizeRead: () => ({ grant: "allow" as const }),
    authorizeBegin: async () => ({
      localOwner: true,
      freshPresence: true,
      grant: "allow" as const,
      localOwnerPrincipalUid: owner.principalUid,
      governingGrantUid: grantUid,
    }),
    authorizeCancel: async () => ({ localOwner: true, freshPresence: false, grant: "allow" as const }),
    recordActivation: async () => ({ activated: true }),
  };
  const claude = new HarnessServiceRuntime({ ...common, harnessRef: CLAUDE_CODE_HARNESS_REF, worker: claudeWorker });
  const codex = new HarnessServiceRuntime({ ...common, worker: codexWorker });

  await Promise.all([claude.recover(), codex.recover()]);
  await claude.probeHarness(create(ProbeHarnessRequestSchema, { harnessRef: CLAUDE_CODE_HARNESS_REF }), owner);
  expect(claudeWorker.probeRequests).toEqual([{
    harnessRef: CLAUDE_CODE_HARNESS_REF,
    providerStateRef: CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
  }]);

  await claude.beginHarnessAuthentication(create(BeginHarnessAuthenticationRequestSchema, {
    harnessRef: CLAUDE_CODE_HARNESS_REF,
    modeRef: "auth.host_login",
    idempotencyKey: "claude-contention",
  }), owner);
  expect(store.activeBinding()).toMatchObject({ harnessRef: CLAUDE_CODE_HARNESS_REF, governingGrantUid: grantUid });
  expect(codex.nextExpiryDeadlineMilliseconds()).toBeUndefined();
  await expect(codex.expireDueFlow()).resolves.toBe(false);
  await codex.probeHarness(create(ProbeHarnessRequestSchema, { harnessRef: CODEX_HARNESS_REF }), owner);
  expect(codexWorker.probeCount).toBe(0);
  await expect(codex.cutoffGoverningGrant(grantUid)).resolves.toBe(false);
  expect(store.activeBinding()).toMatchObject({ harnessRef: CLAUDE_CODE_HARNESS_REF, governingGrantUid: grantUid });
  await expect(codex.beginHarnessAuthentication(create(BeginHarnessAuthenticationRequestSchema, {
    harnessRef: CODEX_HARNESS_REF,
    modeRef: "auth.host_login",
    idempotencyKey: "codex-contention",
  }), owner)).rejects.toThrow();
  expect(claudeWorker.beginRequests).toEqual([{
    harnessRef: CLAUDE_CODE_HARNESS_REF,
    providerStateRef: CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
  }]);
  expect(codexWorker.beginCount).toBe(0);
  expect(codexWorker.beginRequests).toEqual([]);
  expect(await claude.cutoffGoverningGrant(grantUid)).toBe(true);
  expect(claudeWorker.cancelCount).toBe(1);
  expect(store.activeBinding()).toBeUndefined();
  store.close();
});
