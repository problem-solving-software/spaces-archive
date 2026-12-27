import { WorkerLaunchProfile } from "./worker-launch-profile.ts";
import {
  requireInstalledProviderSeal,
  type InstalledProviderSeal,
} from "../../shared/ts/installed-provider-seal.ts";
import {
  encodeNativeHostPersistentCodexWorkerStartBody,
  encodeNativeHostPersistentClaudeCodeWorkerStartBody,
  encodeNativeHostWorkerAbsenceBody,
  encodeNativeHostWorkerForceCleanupBody,
  encodeNativeHostWorkerInterruptBody,
  encodeNativeHostWorkerStartBody,
  equalBytes,
  NativeHostBridgeError,
  NativeHostBridgeOperation,
  requireWorkerBody,
} from "./native-host-bridge-protocol.ts";

export interface NativeHostWorkerRequestChannel {
  request(
    operation: NativeHostBridgeOperation,
    body: Uint8Array<ArrayBufferLike>,
  ): Uint8Array;
  requestAsync(
    operation: NativeHostBridgeOperation,
    body: Uint8Array<ArrayBufferLike>,
  ): Promise<Uint8Array>;
  controlRequest(
    operation: NativeHostBridgeOperation,
    body: Uint8Array<ArrayBufferLike>,
  ): Promise<Uint8Array>;
  protocolFailure(): never;
}

/** Stateful closed Worker relay layered over the native Host request channel. */
export class NativeHostWorkerRelayClient {
  #sequence = 1;
  #generation: bigint | undefined;
  #forcedCleanupProof: Uint8Array | undefined;

  constructor(readonly channel: NativeHostWorkerRequestChannel) {}

  async start(
    generation: bigint,
    body: Uint8Array<ArrayBufferLike>,
    launchProfile = WorkerLaunchProfile.NONE,
    installedProviderSeal?: InstalledProviderSeal,
  ): Promise<Uint8Array> {
    if (this.#sequence !== 1) return this.channel.protocolFailure();
    requireWorkerBody(body);
    this.#sequence = 2;
    this.#generation = generation;
    let response: Uint8Array;
    try {
      if (
        launchProfile !== WorkerLaunchProfile.NONE &&
        launchProfile !== WorkerLaunchProfile.CODEX_PERSISTENT_DEFAULT_V1 &&
        launchProfile !== WorkerLaunchProfile.CLAUDE_CODE_PERSISTENT_DEFAULT_V1
      ) {
        throw new NativeHostBridgeError("invalid");
      }
      if (
        (launchProfile !== WorkerLaunchProfile.NONE) !==
          (installedProviderSeal !== undefined)
      ) {
        throw new NativeHostBridgeError("invalid");
      }
      if (installedProviderSeal !== undefined) {
        const seal = requireInstalledProviderSeal(installedProviderSeal);
        const expectedProvider =
          launchProfile === WorkerLaunchProfile.CODEX_PERSISTENT_DEFAULT_V1
            ? "openai.codex-app-server"
            : launchProfile === WorkerLaunchProfile.CLAUDE_CODE_PERSISTENT_DEFAULT_V1
            ? "anthropic.claude-code"
            : undefined;
        if (seal.provider !== expectedProvider) {
          throw new NativeHostBridgeError("invalid");
        }
      }
      response = await this.channel.requestAsync(
        launchProfile === WorkerLaunchProfile.CODEX_PERSISTENT_DEFAULT_V1
          ? NativeHostBridgeOperation.WORKER_START_PERSISTENT_CODEX
          : launchProfile === WorkerLaunchProfile.CLAUDE_CODE_PERSISTENT_DEFAULT_V1
          ? NativeHostBridgeOperation.WORKER_START_PERSISTENT_CLAUDE_CODE
          : NativeHostBridgeOperation.WORKER_START,
        launchProfile === WorkerLaunchProfile.CODEX_PERSISTENT_DEFAULT_V1
          ? encodeNativeHostPersistentCodexWorkerStartBody(
            generation,
            body,
            requireInstalledProviderSeal(installedProviderSeal!).sha256,
          )
          : launchProfile === WorkerLaunchProfile.CLAUDE_CODE_PERSISTENT_DEFAULT_V1
          ? encodeNativeHostPersistentClaudeCodeWorkerStartBody(
            generation, body, requireInstalledProviderSeal(installedProviderSeal!).sha256,
          )
          : encodeNativeHostWorkerStartBody(generation, body),
      );
    } catch (error) {
      if (this.#generation === generation && this.#sequence === 2) {
        this.#sequence = 1;
        this.#generation = undefined;
      }
      throw error;
    }
    if (response.byteLength === 0) return this.channel.protocolFailure();
    if (this.#generation !== generation || this.#sequence !== 2) {
      throw new NativeHostBridgeError("invalid");
    }
    return response;
  }

  async teardownRecoverySuccessor(
    generation: bigint,
    cancellationRequestSha256: Uint8Array<ArrayBufferLike>,
  ): Promise<Uint8Array> {
    const proof = encodeNativeHostWorkerForceCleanupBody(
      generation,
      cancellationRequestSha256,
    );
    if (this.#generation !== undefined && this.#generation !== generation) {
      throw new NativeHostBridgeError("invalid");
    }
    const response = await this.channel.controlRequest(
      NativeHostBridgeOperation.WORKER_RECOVERY_SUCCESSOR_TEARDOWN,
      proof,
    );
    if (!equalBytes(response, proof)) return this.channel.protocolFailure();
    if (this.#generation === generation) {
      this.#sequence = 1;
      this.#generation = undefined;
    }
    return response;
  }

  async interrupt(
    generation: bigint,
    body: Uint8Array<ArrayBufferLike>,
  ): Promise<Uint8Array> {
    if (this.#sequence === 1 || generation !== this.#generation) {
      return this.channel.protocolFailure();
    }
    requireWorkerBody(body);
    const response = await this.channel.controlRequest(
      NativeHostBridgeOperation.WORKER_INTERRUPT,
      encodeNativeHostWorkerInterruptBody(generation, body),
    );
    if (response.byteLength === 0) return this.channel.protocolFailure();
    return response;
  }

  async forceCleanup(
    generation: bigint,
    interruptionSha256: Uint8Array<ArrayBufferLike>,
  ): Promise<Uint8Array> {
    const proof = encodeNativeHostWorkerForceCleanupBody(
      generation,
      interruptionSha256,
    );
    if (this.#forcedCleanupProof !== undefined) {
      if (equalBytes(this.#forcedCleanupProof, proof)) {
        return new Uint8Array(this.#forcedCleanupProof);
      }
      if (
        new DataView(this.#forcedCleanupProof.buffer).getBigUint64(0, false) === generation
      ) {
        throw new NativeHostBridgeError("invalid");
      }
    }
    if (this.#sequence !== 1 && generation !== this.#generation) {
      throw new NativeHostBridgeError("invalid");
    }
    const response = await this.channel.controlRequest(
      NativeHostBridgeOperation.WORKER_FORCE_CLEANUP,
      proof,
    );
    if (!equalBytes(response, proof)) return this.channel.protocolFailure();
    this.#forcedCleanupProof = new Uint8Array(proof);
    this.#sequence = 1;
    this.#generation = undefined;
    return response;
  }

  async proveAbsence(generation: bigint): Promise<Uint8Array> {
    const proof = encodeNativeHostWorkerAbsenceBody(generation);
    const response = await this.channel.controlRequest(
      NativeHostBridgeOperation.WORKER_PROVE_ABSENCE,
      proof,
    );
    if (!equalBytes(response, proof)) return this.channel.protocolFailure();
    return response;
  }

  async advance(body: Uint8Array<ArrayBufferLike>): Promise<Uint8Array> {
    if (this.#sequence === 1) return this.channel.protocolFailure();
    requireWorkerBody(body);
    const generation = this.#generation;
    const sequence = this.#sequence;
    let response: Uint8Array;
    try {
      response = await this.channel.requestAsync(
        NativeHostBridgeOperation.WORKER_ADVANCE,
        body,
      );
    } catch (error) {
      if (this.#generation === generation && this.#sequence === sequence) {
        this.#sequence = 1;
        this.#generation = undefined;
      }
      throw error;
    }
    if (this.#generation !== generation || this.#sequence !== sequence) return response;
    if (response.byteLength === 0 || this.#sequence === Number.MAX_SAFE_INTEGER) {
      return this.channel.protocolFailure();
    }
    this.#sequence += 1;
    return response;
  }

  async finish(body: Uint8Array<ArrayBufferLike>): Promise<Uint8Array> {
    if (this.#sequence === 1) return this.channel.protocolFailure();
    requireWorkerBody(body);
    const generation = this.#generation;
    const sequence = this.#sequence;
    try {
      const response = await this.channel.controlRequest(
        NativeHostBridgeOperation.WORKER_FINISH,
        body,
      );
      if (response.byteLength !== 0) return this.channel.protocolFailure();
      return response;
    } finally {
      if (this.#generation === generation && this.#sequence === sequence) {
        this.#sequence = 1;
        this.#generation = undefined;
      }
    }
  }

  abort(body: Uint8Array<ArrayBufferLike>): Uint8Array {
    if (this.#sequence === 1) return this.channel.protocolFailure();
    requireWorkerBody(body);
    let response: Uint8Array;
    try {
      response = this.channel.request(NativeHostBridgeOperation.WORKER_ABORT, body);
    } catch (error) {
      this.#sequence = 1;
      this.#generation = undefined;
      throw error;
    }
    if (response.byteLength !== 0) return this.channel.protocolFailure();
    this.#sequence = 1;
    this.#generation = undefined;
    return response;
  }
}
