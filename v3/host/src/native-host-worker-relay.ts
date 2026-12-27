import type { WorkerRelay } from "./host-worker-execution-coordinator.ts";
import { NativeHostBridgeError } from "./native-host-bridge.ts";
import { WorkerLaunchProfile } from "./worker-launch-profile.ts";
import {
  decodeInstalledCodexSeal,
  encodeInstalledCodexSeal,
} from "../../shared/ts/installed-codex-seal.ts";
import {
  requireInstalledProviderSeal,
  type InstalledProviderSeal,
} from "../../shared/ts/installed-provider-seal.ts";
import type {
  NativeHostCodexPreflightEvidence,
} from "./native-host-bridge-protocol.ts";
import type { NativeHostClaudeCodePreflightEvidence } from "./native-host-bridge-claude-code-preflight-protocol.ts";
import { copyInstalledClaudeCodeSeal, installedClaudeCodeSealFromBridge } from "./native-host-worker-relay-claude-code-seal.ts";
import {
  encodeNativeWorkerAbsenceProof,
  validateNativeWorkerAbsenceProof,
} from "./native-worker-absence.ts";

const trustedNativeAbsence = Symbol("trustedNativeWorkerAbsence");
const trustedWorkerGenerationTeardown = Symbol(
  "trustedWorkerGenerationTeardown",
);
const trustedNativeAbsences = new WeakMap<object, {
  readonly workerGeneration: bigint;
  readonly nativeProof: Uint8Array;
}>();

export interface VerifiedNativeWorkerAbsence {
  readonly [trustedNativeAbsence]: true;
  readonly workerGeneration: bigint;
  readonly nativeProof: Uint8Array;
}

const trustedWorkerGenerationTeardowns = new WeakMap<object, {
  readonly workerGeneration: bigint;
  readonly teardownRequestSha256: Uint8Array;
  readonly nativeProof: Uint8Array;
}>();

export interface VerifiedWorkerGenerationTeardown {
  readonly [trustedWorkerGenerationTeardown]: true;
  readonly workerGeneration: bigint;
  readonly teardownRequestSha256?: Uint8Array;
  /** Compatibility mirror; trusted validation always reads the private binding. */
  readonly cancellationRequestSha256?: Uint8Array;
  readonly nativeProof: Uint8Array;
}

/** Compatibility alias for the existing recovery-successor cancellation path. */
export type VerifiedRecoverySuccessorTeardown =
  VerifiedWorkerGenerationTeardown;

export function requireVerifiedWorkerGenerationTeardown(
  value: VerifiedWorkerGenerationTeardown,
): {
  readonly workerGeneration: bigint;
  readonly teardownRequestSha256: Uint8Array;
  readonly nativeProof: Uint8Array;
} {
  const trusted = trustedWorkerGenerationTeardowns.get(value);
  if (
    value[trustedWorkerGenerationTeardown] !== true ||
    trusted === undefined
  ) {
    throw new NativeWorkerAbsenceError(
      "WORKER_RECOVERY_SUCCESSOR_TEARDOWN_PROOF_UNTRUSTED",
      false,
    );
  }
  const expected = forceCleanupBody(
    trusted.workerGeneration,
    trusted.teardownRequestSha256,
  );
  if (!equalBytes(expected, trusted.nativeProof)) {
    throw new NativeWorkerAbsenceError(
      "WORKER_RECOVERY_SUCCESSOR_TEARDOWN_PROOF_INVALID",
      false,
    );
  }
  return {
    workerGeneration: trusted.workerGeneration,
    teardownRequestSha256: Uint8Array.from(
      trusted.teardownRequestSha256,
    ),
    nativeProof: Uint8Array.from(trusted.nativeProof),
  };
}

export function requireVerifiedRecoverySuccessorTeardown(
  value: VerifiedRecoverySuccessorTeardown,
): {
  readonly workerGeneration: bigint;
  readonly cancellationRequestSha256: Uint8Array;
  readonly nativeProof: Uint8Array;
} {
  const trusted = requireVerifiedWorkerGenerationTeardown(value);
  return {
    workerGeneration: trusted.workerGeneration,
    cancellationRequestSha256: trusted.teardownRequestSha256,
    nativeProof: trusted.nativeProof,
  };
}

export function requireVerifiedNativeWorkerAbsence(
  value: VerifiedNativeWorkerAbsence,
): {
  readonly workerGeneration: bigint;
  readonly nativeProof: Uint8Array;
} {
  const trusted = trustedNativeAbsences.get(value);
  if (value[trustedNativeAbsence] !== true || trusted === undefined) {
    throw new NativeWorkerAbsenceError("WORKER_ABSENCE_PROOF_UNTRUSTED", false);
  }
  validateNativeWorkerAbsenceProof(trusted.workerGeneration, trusted.nativeProof);
  return {
    workerGeneration: trusted.workerGeneration,
    nativeProof: Uint8Array.from(trusted.nativeProof),
  };
}

export class NativeWorkerForceCleanupError extends Error {
  readonly retryableForceCleanup: boolean;

  constructor(code: string, retryable: boolean, options?: ErrorOptions) {
    super(code, options);
    this.name = "NativeWorkerForceCleanupError";
    this.retryableForceCleanup = retryable;
  }
}

export class NativeWorkerAbsenceError extends Error {
  readonly retryableAbsence: boolean;

  constructor(code: string, retryable: boolean, options?: ErrorOptions) {
    super(code, options);
    this.name = "NativeWorkerAbsenceError";
    this.retryableAbsence = retryable;
  }
}

/** Minimal structural surface supplied by NativeHostBridgeClient. */
export interface NativeWorkerBridge {
  codexPreflight?(): NativeHostCodexPreflightEvidence;
  claudeCodePreflight?(): NativeHostClaudeCodePreflightEvidence;
  workerStart(
    generation: bigint,
    body: Uint8Array<ArrayBufferLike>,
    launchProfile?: WorkerLaunchProfile,
    installedProviderSealSha256?: Uint8Array<ArrayBufferLike>,
  ): Uint8Array | Promise<Uint8Array>;
  workerAdvance(body: Uint8Array<ArrayBufferLike>): Uint8Array | Promise<Uint8Array>;
  workerInterrupt(
    generation: bigint,
    body: Uint8Array<ArrayBufferLike>,
  ): Uint8Array | Promise<Uint8Array>;
  workerFinish(body: Uint8Array<ArrayBufferLike>): Uint8Array | Promise<Uint8Array>;
  workerForceCleanup?(
    generation: bigint,
    interruptionSha256: Uint8Array<ArrayBufferLike>,
  ): Uint8Array | Promise<Uint8Array>;
  workerProveAbsence?(
    generation: bigint,
  ): Uint8Array | Promise<Uint8Array>;
  workerRecoverySuccessorTeardown?(
    generation: bigint,
    cancellationRequestSha256: Uint8Array<ArrayBufferLike>,
  ): Uint8Array | Promise<Uint8Array>;
  workerAbort(body: Uint8Array<ArrayBufferLike>): Uint8Array;
}

/**
 * Maps the coordinator's generated exchange to the closed native bridge
 * operations. The bridge owns only one live generation, so this adapter binds
 * it to the coordinator correlation and makes abort idempotent.
 */
export class NativeHostWorkerRelay implements WorkerRelay {
  readonly #bridge: NativeWorkerBridge;
  readonly #installedCodexSeal: Uint8Array | undefined; readonly #installedClaudeCodeSeal: Uint8Array | undefined;
  #activeGeneration: bigint | undefined;
  #forcedProof: {
    readonly generation: bigint;
    readonly interruptionSha256: Uint8Array;
  } | undefined;
  readonly #absenceProofs = new Map<bigint, VerifiedNativeWorkerAbsence>();

  constructor(bridge: NativeWorkerBridge, installedCodexSeal?: Uint8Array<ArrayBufferLike>,
    installedClaudeCodeSeal?: Uint8Array<ArrayBufferLike>) {
    this.#bridge = bridge;
    if (installedCodexSeal !== undefined) {
      decodeInstalledCodexSeal(installedCodexSeal);
      this.#installedCodexSeal = Uint8Array.from(installedCodexSeal);
    }
    if (installedClaudeCodeSeal !== undefined) this.#installedClaudeCodeSeal = copyInstalledClaudeCodeSeal(installedClaudeCodeSeal);
  }

  installedCodexSeal(): Uint8Array {
    if (this.#installedCodexSeal !== undefined) {
      return Uint8Array.from(this.#installedCodexSeal);
    }
    if (this.#bridge.codexPreflight === undefined) {
      throw new Error("WORKER_CODEX_PREFLIGHT_UNAVAILABLE");
    }
    const evidence = this.#bridge.codexPreflight();
    if (
      !Number.isSafeInteger(evidence.modificationTimeNanoseconds) ||
      evidence.modificationTimeNanoseconds < 0 ||
      evidence.modificationTimeNanoseconds >= 1_000_000_000
    ) {
      throw new Error("WORKER_CODEX_PREFLIGHT_INVALID");
    }
    return encodeInstalledCodexSeal({
      cdHash: Uint8Array.from(evidence.cdHash),
      device: evidence.device,
      inode: evidence.inode,
      size: evidence.size,
      modificationTimeSeconds: evidence.modificationTimeSeconds,
      modificationTimeNanoseconds: BigInt(
        evidence.modificationTimeNanoseconds,
      ),
    });
  }

  installedClaudeCodeSeal(): Uint8Array {
    return installedClaudeCodeSealFromBridge(
      this.#bridge.claudeCodePreflight?.bind(this.#bridge), this.#installedClaudeCodeSeal);
  }
  async start(
    generation: bigint,
    body: Uint8Array,
    launchProfile = WorkerLaunchProfile.NONE,
    installedProviderSeal?: InstalledProviderSeal,
  ): Promise<Uint8Array> {
    if (installedProviderSeal !== undefined) {
      const seal = requireInstalledProviderSeal(installedProviderSeal);
      const expectedProvider = launchProfile === WorkerLaunchProfile.CODEX_PERSISTENT_DEFAULT_V1
        ? "openai.codex-app-server" : launchProfile === WorkerLaunchProfile.CLAUDE_CODE_PERSISTENT_DEFAULT_V1
        ? "anthropic.claude-code" : undefined;
      if (seal.provider !== expectedProvider) {
        throw new Error("WORKER_PROVIDER_SEAL_BINDING_INVALID");
      }
    }
    if ((launchProfile !== WorkerLaunchProfile.NONE && installedProviderSeal?.sha256.byteLength !== 32) ||
      (launchProfile === WorkerLaunchProfile.NONE && installedProviderSeal !== undefined)) {
      throw new Error("WORKER_CODEX_SEAL_BINDING_INVALID");
    }
    if (this.#activeGeneration !== undefined) {
      throw new Error("WORKER_GENERATION_ACTIVE");
    }
    if (this.#absenceProofs.has(generation)) {
      throw new Error("WORKER_GENERATION_REUSE");
    }
    this.#activeGeneration = generation;
    try {
      const response = await this.#bridge.workerStart(
        generation,
        body,
        launchProfile,
        installedProviderSeal?.sha256,
      );
      if (this.#activeGeneration !== generation) {
        throw new Error("WORKER_GENERATION_TERMINATED_DURING_START");
      }
      return response;
    } catch (error) {
      if (this.#activeGeneration === generation) {
        this.#activeGeneration = undefined;
      }
      throw error;
    }
  }

  async teardownRecoverySuccessor(
    generation: bigint,
    cancellationRequestSha256: Uint8Array,
  ): Promise<VerifiedRecoverySuccessorTeardown> {
    return this.teardownGeneration(generation, cancellationRequestSha256);
  }

  async teardownGeneration(
    generation: bigint,
    teardownRequestSha256: Uint8Array,
  ): Promise<VerifiedWorkerGenerationTeardown> {
    if (teardownRequestSha256.byteLength !== 32) {
      throw new NativeWorkerAbsenceError(
        "WORKER_RECOVERY_SUCCESSOR_TEARDOWN_DIGEST_INVALID",
        false,
      );
    }
    if (
      this.#activeGeneration !== undefined &&
      this.#activeGeneration !== generation
    ) {
      throw new NativeWorkerAbsenceError("WORKER_GENERATION_MISMATCH", false);
    }
    const teardown = this.#bridge.workerRecoverySuccessorTeardown;
    if (teardown === undefined) {
      throw new NativeWorkerAbsenceError(
        "WORKER_RECOVERY_SUCCESSOR_TEARDOWN_UNAVAILABLE",
        true,
      );
    }
    const expected = forceCleanupBody(generation, teardownRequestSha256);
    let response: Uint8Array;
    try {
      response = await teardown.call(
        this.#bridge,
        generation,
        teardownRequestSha256,
      );
    } catch (error) {
      throw new NativeWorkerAbsenceError(
        "WORKER_RECOVERY_SUCCESSOR_TEARDOWN_FAILED",
        error instanceof NativeHostBridgeError && (
          error.kind === "closed" || error.kind === "unavailable" ||
          error.kind === "provider-failure"
        ),
        { cause: error },
      );
    }
    if (!equalBytes(response, expected)) {
      throw new NativeWorkerAbsenceError(
        "WORKER_RECOVERY_SUCCESSOR_TEARDOWN_PROOF_MISMATCH",
        false,
      );
    }
    if (this.#activeGeneration === generation) {
      this.#activeGeneration = undefined;
    }
    const verified = {
      [trustedWorkerGenerationTeardown]: true as const,
      workerGeneration: generation,
      teardownRequestSha256: Uint8Array.from(teardownRequestSha256),
      cancellationRequestSha256: Uint8Array.from(teardownRequestSha256),
      nativeProof: Uint8Array.from(response),
    };
    trustedWorkerGenerationTeardowns.set(verified, {
      workerGeneration: generation,
      teardownRequestSha256: Uint8Array.from(teardownRequestSha256),
      nativeProof: Uint8Array.from(response),
    });
    return verified;
  }

  async advance(generation: bigint, body: Uint8Array): Promise<Uint8Array> {
    this.#requireGeneration(generation);
    try {
      const response = await this.#bridge.workerAdvance(body);
      if (response.byteLength === 0) this.#activeGeneration = undefined;
      return response;
    } catch (error) {
      this.#activeGeneration = undefined;
      throw error;
    }
  }

  interrupt(generation: bigint, body: Uint8Array): Uint8Array | Promise<Uint8Array> {
    this.#requireGeneration(generation);
    return this.#bridge.workerInterrupt(generation, body);
  }

  finish(generation: bigint, body: Uint8Array): Uint8Array | Promise<Uint8Array> {
    this.#requireGeneration(generation);
    const clear = (): void => {
      if (this.#activeGeneration === generation) {
        this.#activeGeneration = undefined;
      }
    };
    try {
      const response = this.#bridge.workerFinish(body);
      if (response instanceof Promise) return response.finally(clear);
      clear();
      return response;
    } catch (error) {
      clear();
      throw error;
    }
  }

  async forceCleanup(
    generation: bigint,
    interruptionSha256: Uint8Array,
  ): Promise<{
    readonly generation: bigint;
    readonly interruptionSha256: Uint8Array;
    readonly processGroupReaped: true;
  }> {
    if (interruptionSha256.byteLength !== 32) {
      throw new NativeWorkerForceCleanupError("WORKER_FORCE_CLEANUP_DIGEST_INVALID", false);
    }
    if (
      this.#forcedProof?.generation === generation &&
      equalBytes(this.#forcedProof.interruptionSha256, interruptionSha256)
    ) {
      return {
        generation,
        interruptionSha256: new Uint8Array(interruptionSha256),
        processGroupReaped: true,
      };
    }
    if (this.#activeGeneration !== undefined && this.#activeGeneration !== generation) {
      throw new NativeWorkerForceCleanupError("WORKER_GENERATION_MISMATCH", false);
    }
    const expected = forceCleanupBody(generation, interruptionSha256);
    const forceCleanup = this.#bridge.workerForceCleanup;
    if (forceCleanup === undefined) {
      throw new NativeWorkerForceCleanupError("WORKER_FORCE_CLEANUP_UNAVAILABLE", false);
    }
    let response: Uint8Array;
    try {
      response = await forceCleanup.call(
        this.#bridge,
        generation,
        interruptionSha256,
      );
    } catch (error) {
      const retryable = error instanceof NativeHostBridgeError && (
        error.kind === "closed" || error.kind === "unavailable" ||
        error.kind === "provider-failure"
      );
      throw new NativeWorkerForceCleanupError(
        "WORKER_FORCE_CLEANUP_QUERY_FAILED",
        retryable,
        { cause: error },
      );
    }
    if (!equalBytes(response, expected)) {
      throw new NativeWorkerForceCleanupError("WORKER_FORCE_CLEANUP_PROOF_MISMATCH", false);
    }
    this.#forcedProof = {
      generation,
      interruptionSha256: new Uint8Array(interruptionSha256),
    };
    if (this.#activeGeneration === generation) {
      this.#activeGeneration = undefined;
    }
    return {
      generation,
      interruptionSha256: new Uint8Array(interruptionSha256),
      processGroupReaped: true,
    };
  }

  async proveAbsence(generation: bigint): Promise<VerifiedNativeWorkerAbsence> {
    const expected = encodeNativeWorkerAbsenceProof(generation);
    if (this.#activeGeneration === generation) {
      throw new NativeWorkerAbsenceError("WORKER_GENERATION_STILL_ACTIVE", true);
    }
    const cached = this.#absenceProofs.get(generation);
    if (cached !== undefined) {
      return createVerifiedNativeWorkerAbsence(generation, cached.nativeProof);
    }
    const proveAbsence = this.#bridge.workerProveAbsence;
    if (proveAbsence === undefined) {
      throw new NativeWorkerAbsenceError("WORKER_ABSENCE_PROOF_UNAVAILABLE", true);
    }
    let response: Uint8Array;
    try {
      response = await proveAbsence.call(this.#bridge, generation);
    } catch (error) {
      const retryable = error instanceof NativeHostBridgeError && (
        error.kind === "closed" || error.kind === "unavailable" ||
        error.kind === "provider-failure"
      );
      throw new NativeWorkerAbsenceError(
        "WORKER_ABSENCE_PROOF_QUERY_FAILED",
        retryable,
        { cause: error },
      );
    }
    if (!equalBytes(response, expected)) {
      throw new NativeWorkerAbsenceError("WORKER_ABSENCE_PROOF_MISMATCH", false);
    }
    this.#absenceProofs.set(
      generation,
      createVerifiedNativeWorkerAbsence(generation, response),
    );
    return createVerifiedNativeWorkerAbsence(generation, response);
  }

  abort(generation: bigint, body: Uint8Array): Uint8Array {
    if (this.#activeGeneration === undefined) return new Uint8Array();
    this.#requireGeneration(generation);
    const response = this.#bridge.workerAbort(body);
    if (this.#activeGeneration === generation) {
      this.#activeGeneration = undefined;
    }
    return response;
  }

  #requireGeneration(generation: bigint): void {
    if (generation !== this.#activeGeneration) {
      throw new Error("WORKER_GENERATION_MISMATCH");
    }
  }
}
function forceCleanupBody(generation: bigint, digest: Uint8Array): Uint8Array {
  const result = new Uint8Array(40);
  new DataView(result.buffer).setBigUint64(0, generation, false);
  result.set(digest, 8);
  return result;
}

function createVerifiedNativeWorkerAbsence(
  workerGeneration: bigint,
  nativeProof: Uint8Array,
): VerifiedNativeWorkerAbsence {
  validateNativeWorkerAbsenceProof(workerGeneration, nativeProof);
  const verified = {
    [trustedNativeAbsence]: true as const,
    workerGeneration,
    nativeProof: Uint8Array.from(nativeProof),
  };
  trustedNativeAbsences.set(verified, {
    workerGeneration,
    nativeProof: Uint8Array.from(nativeProof),
  });
  return verified;
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let difference = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}
