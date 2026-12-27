import { create, toBinary } from "@bufbuild/protobuf";
import { expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WorkerHarnessAccountProbeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { PublicSigningKeySchema, SigningAlgorithm, type PublicSigningKey } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { HostedProviderReadiness } from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
import { encodeInstalledClaudeCodeSeal, installedClaudeCodeSealSha256 } from "../../shared/ts/installed-claude-code-seal.ts";
import { DurableHostSecurityStore, type HostSigningKeyDescriptor, type HostSigningKeyProvider } from "./durable-host-security.ts";
import { createNativeConversationRuntime } from "./native-conversation-runtime.ts";
import { NativeHostBridgeOperation } from "./native-host-bridge-operation.ts";
import { ensureNativeHostedClaudeCodeIdentity } from "./native-hosted-claude-code-identity.ts";
import { NativeHarnessReadinessSourceOwner } from "./native-harness-readiness-source.ts";
import { transportTestUid } from "./transport-test-fixture.ts";

class TestHostKeyProvider implements HostSigningKeyProvider {
  readonly #keys = new Map<string, { readonly privateKey: KeyObject; readonly publicKey: PublicSigningKey }>();
  #next = 1;
  reserveHandle(): string { return `claude-startup-key-${this.#next++}`; }
  createAt(handle: string, preferred: readonly SigningAlgorithm[]): HostSigningKeyDescriptor {
    if (!preferred.includes(SigningAlgorithm.ED25519)) throw new Error("test requires Ed25519");
    const pair = generateKeyPairSync("ed25519");
    const publicKey = publicKeyOf(pair.privateKey);
    this.#keys.set(handle, { privateKey: pair.privateKey, publicKey });
    return { handle, publicKey, protection: "test-only-memory" };
  }
  publicKey(handle: string): PublicSigningKey | undefined { return this.#keys.get(handle)?.publicKey; }
  sign(handle: string, payload: Uint8Array): Uint8Array {
    const key = this.#keys.get(handle);
    if (key === undefined) throw new Error("test key missing");
    return new Uint8Array(sign(null, payload, key.privateKey));
  }
  destroy(handle: string): void { this.#keys.delete(handle); }
}

function publicKeyOf(privateKey: KeyObject): PublicSigningKey {
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const der = createPublicKey(pem).export({ type: "spki", format: "der" });
  return create(PublicSigningKeySchema, {
    algorithm: SigningAlgorithm.ED25519,
    publicKey: new Uint8Array(der.subarray(der.length - 32)),
  });
}

test("Claude startup performs one op29 probe before exposing READY health", async () => {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-claude-startup-"));
  const provider = new TestHostKeyProvider();
  let ordinal = 900;
  const security = new DurableHostSecurityStore({
    path: join(directory, "security.sqlite3"), keyProvider: provider,
    assertExclusiveHostOwnership: () => {}, uid: (prefix) => transportTestUid(prefix, ++ordinal),
    verifyBootstrapEvidence: () => true, authorizeTrustMutation: () => false,
    preferredHostSigningAlgorithms: [SigningAlgorithm.ED25519],
  });
  const owner = security.initialize({
    principalDisplayName: "Startup Owner", participantDisplayName: "Startup Owner",
    authenticationKey: publicKeyOf(generateKeyPairSync("ed25519").privateKey),
    evidence: { case: "same-os-user", peerProcessId: process.pid, peerUserId: process.geteuid?.() ?? -1 },
  });
  const claudeIdentity = ensureNativeHostedClaudeCodeIdentity(security);
  const readinessSource = new NativeHarnessReadinessSourceOwner({
    providerStateRef: "spaces.provider-state.claude-code.default.v1", hostRuntimeEpoch: 1, nativeBridgeEpoch: 1, profileInvalidationEpoch: 1, sealSha256: new Uint8Array(32),
  });
  const operations: number[] = [];
  const bridge = {
    requestAsync: async (operation: NativeHostBridgeOperation) => {
      operations.push(operation);
      return toBinary(WorkerHarnessAccountProbeResponseSchema, create(WorkerHarnessAccountProbeResponseSchema, { accountPresent: true }));
    },
    controlRequest: async (_operation: number, body: Uint8Array) => body,
    hasWorkerGenerationCustody: false,
    claudeProfileObservation: { state: 4, reason: 0 },
    observeWorkerExecutionFailure: () => () => {},
    workerStart: () => { throw new Error("unexpected worker start"); },
    workerAdvance: () => { throw new Error("unexpected worker advance"); },
    workerInterrupt: () => { throw new Error("unexpected worker interrupt"); },
    workerFinish: () => { throw new Error("unexpected worker finish"); },
    workerAbort: () => new Uint8Array(),
  };
  let claudeReadiness: HostedProviderReadiness | undefined;
  const installedSeal = encodeInstalledClaudeCodeSeal({
    cdHash: new Uint8Array(20).fill(1), device: 2n, inode: 3n, size: 4n,
    modificationTimeSeconds: 5n, modificationTimeNanoseconds: 6n,
  });
  readinessSource.update({ ...readinessSource.currentKey(), sealSha256: installedClaudeCodeSealSha256(installedSeal) });
  const workspacePath = join(directory, "claude-workspace");
  mkdirSync(workspacePath, { mode: 0o700 });
  const runtime = createNativeConversationRuntime({
    bridge, security, identity: owner,
    paths: { ledgerPath: join(directory, "ledger.sqlite3"), uidStatePath: join(directory, "uids.sqlite3") },
    hostedClaudeCode: {
      identity: claudeIdentity, workspacePath, modelRef: "sonnet",
      installedClaudeCodeSeal: installedSeal,
      account: { readinessSource, revalidateActivation: () => true },
    },
    factories: {
      serve: async (configuration) => {
        const before = await configuration.routerConfiguration.healthProvider.snapshot();
        const beforeInventory = configuration.routerConfiguration.healthProvider.hostedProviderInventory?.(before);
        claudeReadiness = beforeInventory?.providers.find((row) => row.harnessRef === "anthropic.claude-code")?.readiness;
        expect(claudeReadiness).not.toBe(HostedProviderReadiness.READY);
        await configuration.hostedAgentRuntime.start();
        const readings = await configuration.routerConfiguration.healthProvider.snapshot();
        const inventory = configuration.routerConfiguration.healthProvider.hostedProviderInventory?.(readings);
        claudeReadiness = inventory?.providers.find((row) => row.harnessRef === "anthropic.claude-code")?.readiness;
        return {
          router: {} as never,
          listener: { port: 47001, stop: async () => { await configuration.hostedAgentRuntime.stop(); } },
        } as never;
      },
    },
  });
  try {
    await runtime.start();
    expect(operations).toEqual([NativeHostBridgeOperation.WORKER_PROBE_CLAUDE_CODE_ACCOUNT]);
    expect(claudeReadiness).toBe(HostedProviderReadiness.READY);
    await runtime.stop();
    await expect(runtime.start()).rejects.toThrow();
    expect(operations).toHaveLength(1);
  } finally {
    await runtime.stop().catch(() => {});
    security.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
