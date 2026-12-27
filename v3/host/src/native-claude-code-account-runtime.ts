import { fromBinary } from "@bufbuild/protobuf";
import { WorkerHarnessAccountProbeResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { encodeClaudeCodeAccountProbeRequestBody } from "./native-host-bridge-claude-code-enrollment-protocol.ts";
import { validateClaudeAccountProbeFrame } from "./native-host-bridge-claude-code-operation.ts";
import { NativeHostBridgeKind, NativeHostBridgeOperation, NativeHostBridgeStatus } from "./native-host-bridge-protocol.ts";
import { NativeHarnessReadinessOwner, type NativeHarnessReadinessSource, type NativeHarnessReadinessKey } from "./native-harness-readiness.ts";
import type { NativeHostEnrollmentTransport } from "./native-host-enrollment-bridge.ts";
import type { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";

export type NativeClaudeCodeAccountRefresh =
  | { readonly state: "busy" | "unavailable" }
  | { readonly state: "observed"; readonly accountPresent: boolean; readonly executionReady: boolean };

export interface NativeClaudeCodeAccountObservation {
  /** Only a validated native account result may complete this observation. */
  finish(accountPresent: boolean): Promise<NativeClaudeCodeAccountRefresh>;
  /** Withdraw readiness when the owning native operation fails or is cancelled. */
  cancel(): void;
}

export interface NativeClaudeCodeAccountRuntimeOptions {
  readonly bridge: Pick<NativeHostEnrollmentTransport, "requestAsync">;
  readonly store: Pick<DurableHarnessEnrollmentStore, "allocateTransientGeneration">;
  readonly readinessSource: NativeHarnessReadinessSource;
  /** Includes ordinary execution, enrollment and every unreaped teardown obligation. */
  readonly hasGenerationCustody: () => boolean;
  /** Rechecks the admitted installation/profile/execution configuration; never performs login. */
  readonly revalidateActivation: () => boolean | Promise<boolean>;
  /** Optional exact absence proof after a failed probe; never infers cleanup from the error. */
  readonly settleFailedProbe?: (generation: bigint) => Promise<void>;
}

/** Volatile Claude account owner; shares the existing durable generation allocator. */
export class NativeClaudeCodeAccountRuntime {
  readonly #options: NativeClaudeCodeAccountRuntimeOptions;
  readonly #readiness: NativeHarnessReadinessOwner;
  readonly #unsubscribe: () => void;
  #pending: Promise<NativeClaudeCodeAccountRefresh> | undefined;
  #pendingRevision = 0;
  #revision = 0;
  #stopped = false;
  #externalObservation: object | undefined;

  constructor(options: NativeClaudeCodeAccountRuntimeOptions) {
    this.#options = options;
    this.#readiness = new NativeHarnessReadinessOwner(options.readinessSource.currentKey());
    this.#unsubscribe = options.readinessSource.subscribe(() => this.invalidate());
  }

  get executionReady(): boolean {
    return !this.#stopped && this.#readiness.readyForExecution(this.#options.readinessSource.currentKey());
  }

  get accountPresent(): boolean { return !this.#stopped && this.#readiness.accountPresent; }

  observeExecutionReady(listener: () => void): () => void {
    return this.#readiness.observeReady(() => { if (this.executionReady) listener(); });
  }

  /**
   * Capture BEFORE a service-owned probe or enrollment starts. The caller retains generation,
   * result-validation and terminal-commit/ack ownership; this handle allocates no generation.
   * Enrollment calls finish only after its verified terminal result is durably committed and
   * acknowledged. Capturing after the account read would admit stale truth after invalidation.
   */
  beginAccountObservation(): NativeClaudeCodeAccountObservation | undefined {
    if (this.#stopped || this.#pending !== undefined || this.#externalObservation !== undefined) return undefined;
    const token = {};
    this.#externalObservation = token;
    const revision = this.#revision;
    this.#readiness.updateKey(this.#options.readinessSource.currentKey());
    const key = this.#readiness.key;
    let used = false;
    const release = () => {
      if (this.#externalObservation === token) this.#externalObservation = undefined;
    };
    return {
      finish: async (accountPresent) => {
        if (used) return { state: "unavailable" };
        used = true;
        try { return await this.#recordObservation(revision, key, accountPresent); }
        finally { release(); }
      },
      cancel: () => {
        if (this.#externalObservation !== token) return;
        used = true;
        if (this.#current(revision)) this.invalidate();
        release();
      },
    };
  }

  /** Concurrent refresh callers join one result. No account result survives invalidation/restart. */
  refresh(): Promise<NativeClaudeCodeAccountRefresh> {
    if (this.#stopped) return Promise.resolve({ state: "unavailable" });
    if (this.#externalObservation !== undefined) return Promise.resolve({ state: "busy" });
    if (this.#pending !== undefined) {
      if (this.#pendingRevision === this.#revision) return this.#pending;
      // An explicit refresh after invalidation waits for old custody to settle first.
      return this.#pending.then(() => this.refresh());
    }
    const revision = this.#revision;
    const pending = Promise.resolve().then(() => this.#refresh(revision));
    this.#pending = pending;
    this.#pendingRevision = revision;
    void pending.then(() => {
      if (this.#pending === pending) this.#pending = undefined;
    });
    return pending;
  }

  /** Account changes/auth failures withdraw readiness immediately, before cleanup completes. */
  invalidate(): void {
    this.#revision++;
    this.#readiness.invalidate(this.#options.readinessSource.currentKey());
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.invalidate();
    this.#unsubscribe();
  }

  async whenIdle(): Promise<void> { await this.#pending; }

  #current(revision: number): boolean { return !this.#stopped && revision === this.#revision; }

  async #recordObservation(
    revision: number, key: NativeHarnessReadinessKey, accountPresent: boolean,
  ): Promise<NativeClaudeCodeAccountRefresh> {
    if (!this.#current(revision)) return { state: "unavailable" };
    try {
      if (typeof accountPresent !== "boolean") throw new TypeError("invalid account observation");
      if (!this.#readiness.recordAccountTruth(key, accountPresent)) return { state: "unavailable" };
      const activated = accountPresent && await this.#options.revalidateActivation();
      if (!this.#current(revision)) return { state: "unavailable" };
      this.#readiness.recordActivation(key, activated);
      return { state: "observed", accountPresent, executionReady: this.executionReady };
    } catch {
      if (this.#current(revision)) this.#readiness.invalidate();
      return { state: "unavailable" };
    }
  }

  async #refresh(revision: number): Promise<NativeClaudeCodeAccountRefresh> {
    if (!this.#current(revision)) return { state: "unavailable" };
    let allocatedGeneration: bigint | undefined;
    let probeFinished = false;
    try {
      if (this.#options.hasGenerationCustody()) return { state: "busy" };
      this.#readiness.updateKey(this.#options.readinessSource.currentKey());
      const key = this.#readiness.key;
      const generation = this.#options.store.allocateTransientGeneration();
      if (!Number.isSafeInteger(generation) || generation <= 0) throw new Error("invalid generation");
      allocatedGeneration = BigInt(generation);
      // The probe reads exactly the source this readiness key is bound to. A source change has
      // already invalidated the key, so a result cannot be attributed to the wrong account.
      const request = encodeClaudeCodeAccountProbeRequestBody({
        generation: BigInt(generation), sealSha256: key.sealSha256,
        providerStateRef: key.providerStateRef,
      });
      const response = await this.#options.bridge.requestAsync(
        NativeHostBridgeOperation.WORKER_PROBE_CLAUDE_CODE_ACCOUNT, request);
      validateClaudeAccountProbeFrame(NativeHostBridgeKind.RESPONSE,
        NativeHostBridgeOperation.WORKER_PROBE_CLAUDE_CODE_ACCOUNT, NativeHostBridgeStatus.OK, response);
      probeFinished = true;
      const account = fromBinary(WorkerHarnessAccountProbeResponseSchema, response);
      return await this.#recordObservation(revision, key, account.accountPresent);
    } catch {
      if (this.#current(revision)) this.#readiness.invalidate();
      if (allocatedGeneration !== undefined && !probeFinished) {
        try { await this.#options.settleFailedProbe?.(allocatedGeneration); }
        catch { /* The admission owner retains custody without exact absence proof. */ }
      }
      return { state: "unavailable" };
    }
  }
}
