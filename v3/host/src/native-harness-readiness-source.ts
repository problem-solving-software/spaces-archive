import { copyNativeHarnessReadinessKey, type NativeHarnessReadinessKey, type NativeHarnessReadinessSource } from "./native-harness-readiness.ts";

export interface NativeHarnessAccountSourcePreference {
  read(): string;
  subscribe(listener: (selector: string) => void): () => void;
}

/** Mutable production readiness source driven by bridge lifetime and profile epochs. */
export class NativeHarnessReadinessSourceOwner implements NativeHarnessReadinessSource {
  #key: NativeHarnessReadinessKey;
  readonly #listeners = new Set<(key: NativeHarnessReadinessKey) => void>();

  constructor(key: NativeHarnessReadinessKey, preference?: NativeHarnessAccountSourcePreference) {
    const initialKey = preference === undefined
      ? key
      : { ...key, providerStateRef: preference.read() };
    this.#key = copyNativeHarnessReadinessKey(initialKey);
    preference?.subscribe((providerStateRef) => {
      this.update({ ...this.#key, providerStateRef });
    });
  }
  currentKey(): NativeHarnessReadinessKey { return copyNativeHarnessReadinessKey(this.#key); }
  subscribe(listener: (key: NativeHarnessReadinessKey) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  update(key: NativeHarnessReadinessKey): void {
    this.#key = copyNativeHarnessReadinessKey(key, this.#key.providerStateRef);
    for (const listener of this.#listeners) listener(this.currentKey());
  }
  invalidateProfile(): void {
    this.update({ ...this.#key, profileInvalidationEpoch: this.#key.profileInvalidationEpoch + 1 });
  }
  invalidateSeal(): void { this.invalidateProfile(); }
}
