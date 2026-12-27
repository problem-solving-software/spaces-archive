import { afterEach, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BeginHarnessAuthenticationRequestSchema,
  ListHarnessesRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/harness_service_pb.ts";
import { CLAUDE_CODE_HARNESS_REF } from "../../shared/ts/claude-code-command.ts";
import { CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/installed-claude-code-profile.ts";
import type { ClaudeCodeWorkerControl } from "../../shared/ts/claude-code-enrollment-control.ts";
import { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { HarnessServiceRuntime } from "./harness-service-runtime.ts";
import { CODEX_HARNESS_REF } from "../../shared/ts/codex-enrollment-state.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const owner = {
  principalUid: "prn_0198f100000070008000000000000001",
  sessionUid: "ses_0198f100000070008000000000000002",
} as const;

class ClaudeWorker implements ClaudeCodeWorkerControl {
  beginCalls = 0;
  codexCalls = 0;
  async begin(request: Parameters<ClaudeCodeWorkerControl["begin"]>[0]) {
    this.beginCalls += 1;
    expect(request.harnessRef).toBe(CLAUDE_CODE_HARNESS_REF);
    expect(request.providerStateRef).toBe(CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF);
    return {
      authenticationRef: "claude-auth-1",
      state: "WAITING_FOR_USER" as const,
      authorizationUrl: "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A43127%2Fcallback",
      expiresAt: Date.now() + 600_000,
    };
  }
  async probeAccount() { return { accountPresent: false }; }
  async cancel(request: Parameters<ClaudeCodeWorkerControl["cancel"]>[0]) {
    return { ...request, reaped: true as const };
  }
  async poll(request: Parameters<ClaudeCodeWorkerControl["poll"]>[0]) {
    return {
      generation: request.generation,
      authenticationRef: request.authenticationRef,
      state: "WAITING_FOR_USER" as const,
      reaped: false as const,
      accountPresent: false as const,
    };
  }
}

function runtime(worker = new ClaudeWorker(), harnessRef: string = CLAUDE_CODE_HARNESS_REF) {
  const root = mkdtempSync(join(tmpdir(), "spaces-harness-claude-runtime-"));
  roots.push(root);
  const path = join(root, "ledger.sqlite");
  new DurableSpaceLedgerRepository(path).close();
  const store = new DurableHarnessEnrollmentStore(path);
  const value = new HarnessServiceRuntime({
    harnessRef: harnessRef as "anthropic.claude-code",
    store,
    worker,
    sealSha256: new Uint8Array(32).fill(7),
    layout: { state: "ready" },
    installationTrusted: true,
    authorizeRead: () => ({ grant: "allow" as const }),
    authorizeBegin: async () => ({
      localOwner: true,
      freshPresence: true,
      grant: "allow" as const,
      localOwnerPrincipalUid: owner.principalUid,
      governingGrantUid: "grt_0198f100000070008000000000000006",
    }),
    authorizeCancel: async () => ({ localOwner: true, freshPresence: false, grant: "allow" as const }),
    recordActivation: async () => ({ activated: true }),
  });
  return { value, worker };
}

test("Claude runtime binds the provider tuple and keeps the shared lifecycle", async () => {
  const { value, worker } = runtime();
  await value.recover();
  const listed = value.listHarnesses(create(ListHarnessesRequestSchema, { limit: 1 }), owner);
  expect(listed.harnesses[0]?.harnessRef).toBe(CLAUDE_CODE_HARNESS_REF);
  const response = await value.beginHarnessAuthentication(create(BeginHarnessAuthenticationRequestSchema, {
    harnessRef: CLAUDE_CODE_HARNESS_REF,
    modeRef: "auth.host_login",
    idempotencyKey: "idem-claude-1",
  }), owner);
  expect(response.authenticationRef).toBe("claude-auth-1");
  expect(worker.beginCalls).toBe(1);
  expect(worker.codexCalls).toBe(0);
});

test("unsupported provider is rejected before runtime construction", () => {
  expect(() => runtime(new ClaudeWorker(), "unknown.provider")).toThrow();
});

test("a Codex request cannot cross a Claude-bound runtime", async () => {
  const { value, worker } = runtime();
  await value.recover();
  await expect(value.beginHarnessAuthentication(create(BeginHarnessAuthenticationRequestSchema, {
    harnessRef: CODEX_HARNESS_REF,
    modeRef: "auth.host_login",
    idempotencyKey: "idem-cross-provider",
  }), owner)).rejects.toThrow();
  expect(worker.beginCalls).toBe(0);
});
