import { copyProviderModelCatalogue, type ProviderModelCatalogue } from "../../shared/ts/provider-model-catalogue.ts";

export interface NativeHarnessReadinessKey {
  /** Exact account source; source changes invalidate all cached provider facts. */
  readonly providerStateRef: string;
  /** In-process completion fence; absent denotes the initial generation only. */
  readonly completionGeneration?: number;
  readonly hostRuntimeEpoch: number;
  readonly nativeBridgeEpoch: number;
  readonly profileInvalidationEpoch: number;
  readonly sealSha256: Uint8Array;
}

export interface NativeHarnessReadinessSource {
  currentKey(): NativeHarnessReadinessKey;
  subscribe(onChange: (key: NativeHarnessReadinessKey) => void): () => void;
  invalidateProfile?(): void;
  invalidateSeal?(): void;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function sameKey(left: NativeHarnessReadinessKey, right: NativeHarnessReadinessKey): boolean {
  return left.providerStateRef === right.providerStateRef &&
    left.hostRuntimeEpoch === right.hostRuntimeEpoch &&
    left.nativeBridgeEpoch === right.nativeBridgeEpoch &&
    left.profileInvalidationEpoch === right.profileInvalidationEpoch &&
    sameBytes(left.sealSha256, right.sealSha256);
}

/** Single owner for the volatile account/activation readiness tuple. */
export class NativeHarnessReadinessOwner {
  #key: NativeHarnessReadinessKey;
  #accountPresent = false;
  #modelCatalogue: ProviderModelCatalogue = { models: [] };
  #activationSucceeded = false;
  #completionGeneration = 0;
  readonly #readyListeners = new Set<() => void>();

  constructor(key: NativeHarnessReadinessKey) {
    this.#key = copyNativeHarnessReadinessKey(key);
  }

  get key(): NativeHarnessReadinessKey { return { ...copyNativeHarnessReadinessKey(this.#key), completionGeneration: this.#completionGeneration }; }
  get accountPresent(): boolean { return this.#accountPresent; }
  get modelCatalogue(): ProviderModelCatalogue { return copyProviderModelCatalogue(this.#modelCatalogue); }

  observeReady(listener: () => void): () => void {
    this.#readyListeners.add(listener);
    return () => { this.#readyListeners.delete(listener); };
  }

  updateKey(key: NativeHarnessReadinessKey): void {
    const checked = copyNativeHarnessReadinessKey(key, this.#key.providerStateRef);
    if (!sameKey(this.#key, checked)) this.invalidate(checked);
  }

  invalidate(key = this.#key): void {
    const checked = copyNativeHarnessReadinessKey(key, this.#key.providerStateRef);
    this.#completionGeneration += 1;
    this.#key = checked;
    this.#accountPresent = false;
    this.#modelCatalogue = { models: [] };
    this.#activationSucceeded = false;
  }

  recordAccountTruth(key: NativeHarnessReadinessKey, accountPresent: boolean, catalogue?: ProviderModelCatalogue): boolean {
    if (!sameKey(this.#key, key) || (key.completionGeneration ?? 0) !== this.#completionGeneration) return false;
    const wasReady = this.#accountPresent && this.#activationSucceeded;
    this.#accountPresent = accountPresent;
    this.#modelCatalogue = accountPresent ? copyProviderModelCatalogue(catalogue ?? { models: [] }) : { models: [] };
    if (!accountPresent) this.#activationSucceeded = false;
    this.#emitReady(wasReady);
    return true;
  }

  recordActivation(key: NativeHarnessReadinessKey, activated: boolean): boolean {
    if (!sameKey(this.#key, key) || (key.completionGeneration ?? 0) !== this.#completionGeneration || !this.#accountPresent) return false;
    const wasReady = this.#accountPresent && this.#activationSucceeded;
    this.#activationSucceeded = activated;
    this.#emitReady(wasReady);
    return activated;
  }

  readyForExecution(key: NativeHarnessReadinessKey): boolean {
    return sameKey(this.#key, key) && this.#accountPresent && this.#activationSucceeded;
  }

  #emitReady(wasReady: boolean): void {
    if (wasReady || !this.#accountPresent || !this.#activationSucceeded) return;
    for (const listener of [...this.#readyListeners]) {
      try { listener(); } catch { /* observers are diagnostics/wakeups only */ }
    }
  }
}

export function copyNativeHarnessReadinessKey(
  key: NativeHarnessReadinessKey, boundProviderStateRef?: string,
): NativeHarnessReadinessKey {
  if (!/^spaces\.provider-state\.(codex|claude-code)\.(default|local-user)\.v1$/.test(key.providerStateRef ?? "") ||
    (boundProviderStateRef !== undefined &&
      key.providerStateRef.split(".")[2] !== boundProviderStateRef.split(".")[2]) ||
    !Number.isSafeInteger(key.hostRuntimeEpoch) || key.hostRuntimeEpoch < 0 ||
    !Number.isSafeInteger(key.nativeBridgeEpoch) || key.nativeBridgeEpoch < 0 ||
    !Number.isSafeInteger(key.profileInvalidationEpoch) || key.profileInvalidationEpoch < 0 ||
    key.sealSha256.byteLength !== 32) {
    throw new TypeError("invalid native harness readiness key");
  }
  return {
    providerStateRef: key.providerStateRef,
    hostRuntimeEpoch: key.hostRuntimeEpoch,
    nativeBridgeEpoch: key.nativeBridgeEpoch,
    profileInvalidationEpoch: key.profileInvalidationEpoch,
    sealSha256: Uint8Array.from(key.sealSha256),
  };
}
