import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import {
  AgentProviderSessionPersistence,
  ExecutionLeaseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { ConsumeExecutionLeaseRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { CODEX_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/codex-provider-profile.ts";
import { CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/installed-claude-code-profile.ts";
import { installedCodexSealSha256 } from "../../shared/ts/installed-codex-seal.ts";
import { encodeInstalledClaudeCodeSeal, installedClaudeCodeSealSha256 } from "../../shared/ts/installed-claude-code-seal.ts";
import {
  HostWorkerExecutionCoordinator,
  TEST_INSTALLED_CODEX_SEAL,
  exchangeRequest,
  materializedContext,
  openPrepared,
  session,
  signedLease,
} from "./host-worker-execution-test-support.ts";
import { NativeHostWorkerRelay, type NativeWorkerBridge } from "./native-host-worker-relay.ts";
import { WorkerLaunchProfile } from "./worker-launch-profile.ts";

const claudeEvidence = {
  canonicalExecutablePath: "/opt/homebrew/Caskroom/claude-code/2.1.236/claude",
  signingIdentifier: "com.anthropic.claude-code", teamIdentifier: "TEAM000001",
  hardenedRuntime: true, version: "2.1.236", cdHash: new Uint8Array(20).fill(0x7e),
  device: 11n, inode: 12n, size: 13n, modificationTimeSeconds: 14n,
  modificationTimeNanoseconds: 15,
};
const claudeSeal = encodeInstalledClaudeCodeSeal({
  ...claudeEvidence, modificationTimeNanoseconds: 15n,
});

function persistentSession(provider: "claude" | "codex") {
  const value = session(AgentProviderSessionPersistence.PERSISTENT);
  value.harnessRef = provider === "claude" ? "anthropic.claude-code" : "openai.codex-app-server";
  value.providerRef = provider === "claude" ? "anthropic" : "openai";
  value.providerStateRef = provider === "claude"
    ? CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF : CODEX_PERSISTENT_PROVIDER_STATE_REF;
  return value;
}

function bridgeFor(token: ReturnType<typeof signedLease>, options: {
  claude?: typeof claudeEvidence;
  codexSeal?: Uint8Array;
  starts?: Array<{ profile: WorkerLaunchProfile | undefined; digest: Uint8Array | undefined }>;
}): NativeWorkerBridge {
  return {
    ...(options.claude === undefined ? {} : { claudeCodePreflight: () => options.claude! }),
    workerStart(_generation, _body, profile, digest) {
      options.starts?.push({ profile, digest: digest === undefined ? undefined : Uint8Array.from(digest) });
      return exchangeRequest("consume", create(ConsumeExecutionLeaseRequestSchema, {
        executionLeaseUid: token.executionLeaseUid, workerRef: token.workerRef,
        nonce: token.nonce, hostSignature: token.hostSignature,
      }));
    },
    workerAdvance() { return Uint8Array.of(1); },
    workerInterrupt() { throw new Error("unreachable"); },
    workerFinish() { return new Uint8Array(); },
    workerAbort() { return new Uint8Array(); },
  };
}

describe("Host Worker installed provider seal acquisition", () => {
  test("Claude preflight absence fails before generation allocation", async () => {
    const repository = openPrepared(); const token = signedLease();
    repository.issueAgentTurnExecutionLease(token, persistentSession("claude"), materializedContext());
    const relay = new NativeHostWorkerRelay(bridgeFor(token, {}));
    try {
      await expect(new HostWorkerExecutionCoordinator(repository, relay).execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token)))
        .rejects.toThrow("WORKER_CLAUDE_CODE_PREFLIGHT_UNAVAILABLE");
      expect(repository.findExecutionLeaseWorkerGeneration(token.executionLeaseUid)).toBeUndefined();
    } finally { repository.close(); }
  });

  test("bad Claude evidence fails with a cause before generation allocation", async () => {
    const repository = openPrepared(); const token = signedLease();
    repository.issueAgentTurnExecutionLease(token, persistentSession("claude"), materializedContext());
    const relay = new NativeHostWorkerRelay(bridgeFor(token, {
      claude: { ...claudeEvidence, cdHash: new Uint8Array(19) },
    }));
    try {
      const error = await new HostWorkerExecutionCoordinator(repository, relay).execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token)).catch((value) => value as Error);
      if (!(error instanceof Error)) throw new Error("expected Claude preflight failure");
      expect(error.message).toBe("WORKER_CLAUDE_CODE_PREFLIGHT_FAILED");
      expect(error.cause).toBeInstanceOf(Error);
      expect(repository.findExecutionLeaseWorkerGeneration(token.executionLeaseUid)).toBeUndefined();
    } finally { repository.close(); }
  });

  test("good Claude evidence selects operation 26 digest and persists the provider discriminator", async () => {
    const repository = openPrepared(); const token = signedLease(); const starts: Array<{ profile: WorkerLaunchProfile | undefined; digest: Uint8Array | undefined }> = [];
    repository.issueAgentTurnExecutionLease(token, persistentSession("claude"), materializedContext());
    const relay = new NativeHostWorkerRelay(bridgeFor(token, { claude: claudeEvidence, starts }));
    try {
      await new HostWorkerExecutionCoordinator(repository, relay).execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token)).catch(() => undefined);
      expect(starts).toEqual([{ profile: WorkerLaunchProfile.CLAUDE_CODE_PERSISTENT_DEFAULT_V1,
        digest: installedClaudeCodeSealSha256(claudeSeal) }]);
      expect(repository.findExecutionLeaseWorkerGenerationSeal(token.executionLeaseUid)).toEqual({
        workerGeneration: 1n, provider: "anthropic.claude-code", seal: claudeSeal,
        sealSha256: installedClaudeCodeSealSha256(claudeSeal),
      });
    } finally { repository.close(); }
  });

  test("the Codex tuple retains its existing seal bytes and path", async () => {
    const repository = openPrepared(); const token = signedLease(); const starts: Array<{ profile: WorkerLaunchProfile | undefined; digest: Uint8Array | undefined }> = [];
    const seal = Uint8Array.from(TEST_INSTALLED_CODEX_SEAL);
    repository.issueAgentTurnExecutionLease(token, persistentSession("codex"), materializedContext());
    const relay = new NativeHostWorkerRelay(bridgeFor(token, { starts }), seal);
    try {
      await new HostWorkerExecutionCoordinator(repository, relay).execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token)).catch(() => undefined);
      expect(starts).toEqual([{ profile: WorkerLaunchProfile.CODEX_PERSISTENT_DEFAULT_V1,
        digest: installedCodexSealSha256(seal) }]);
      expect(repository.findExecutionLeaseWorkerGenerationSeal(token.executionLeaseUid)?.seal).toEqual(seal);
    } finally { repository.close(); }
  });
});
