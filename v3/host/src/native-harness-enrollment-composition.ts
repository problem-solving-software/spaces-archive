import { nativeHarnessServiceAuthorization } from "./native-harness-service-authorization.ts";
import type { HarnessEnrollmentRecoveryOwner } from "./harness-enrollment-recovery-owner.ts";
import type {
  CodexProfileLayout,
  CodexWorkerControl,
  CodexWorkerProbeAccountResult,
} from "../../shared/ts/codex-enrollment-state.ts";
import { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";
import type { NativeWorkerBridge } from "./native-host-worker-relay.ts";
import {
  HarnessServiceRuntime,
  type HarnessServiceRuntimeOptions,
} from "./harness-service-runtime.ts";
import { NativeHostEnrollmentBridge } from "./native-host-enrollment-bridge.ts";
import {
  type NativeHarnessAuthorizationAdapter,
} from "./native-harness-authorization.ts";
import {
  NativeHarnessReadinessOwner,
  type NativeHarnessReadinessKey,
  type NativeHarnessReadinessSource,
} from "./native-harness-readiness.ts";

export interface NativeHarnessEnrollmentCompositionOptions {
  readonly installationTrusted: boolean;
  readonly layout: CodexProfileLayout;
  readonly recover: () => Promise<number>;
  readonly probeAccount: () => Promise<CodexWorkerProbeAccountResult>;
  readonly revalidateActivation: () => boolean | Promise<boolean>;
  readonly readiness?: NativeHarnessReadinessOwner;
}

/**
 * Startup barrier for the optional native Codex harness. It intentionally
 * contains no persisted account flag: every start performs a fresh probe when
 * the profile is complete, and only that probe can arm execution.
 */
export class NativeHarnessEnrollmentComposition {
  readonly #options: NativeHarnessEnrollmentCompositionOptions;
  #offerProfileHarness = false;
  #started = false;

  constructor(options: NativeHarnessEnrollmentCompositionOptions) {
    this.#options = {
      ...options,
      readiness: options.readiness ?? new NativeHarnessReadinessOwner({
        providerStateRef: "spaces.provider-state.codex.default.v1",
        hostRuntimeEpoch: 0,
        nativeBridgeEpoch: 0,
        profileInvalidationEpoch: 0,
        sealSha256: new Uint8Array(32),
      }),
    };
  }

  get offerProfileHarness(): boolean { return this.#offerProfileHarness; }
  get executionReady(): boolean {
    const readiness = this.#options.readiness!;
    return this.#options.installationTrusted && this.#options.layout.state === "ready" &&
      readiness.readyForExecution(readiness.key);
  }
  get started(): boolean { return this.#started; }

  async start(): Promise<void> {
    if (this.#started) return;
    this.#offerProfileHarness = false;
    await this.#options.recover();
    this.#offerProfileHarness = true;
    if (!this.#options.installationTrusted || this.#options.layout.state !== "ready") {
      this.#started = true;
      return;
    }
    try {
      await refreshReadiness(
        this.#options.readiness!,
        this.#options.probeAccount,
        this.#options.revalidateActivation,
      );
    } catch {
      this.#started = true;
      return;
    }
    this.#started = true;
  }

  stop(): void {
    this.#offerProfileHarness = false;
    this.#options.readiness!.invalidate();
    this.#started = false;
  }
}

export interface NativeHarnessEnrollmentRuntimeOptions {
  readonly store: DurableHarnessEnrollmentStore;
  readonly recoveryOwner?: HarnessEnrollmentRecoveryOwner;
  readonly ownsStore?: boolean;
  readonly bridge: NativeHostEnrollmentBridge;
  readonly hostUid: string;
  readonly ownerPrincipalUid: string;
  readonly sealSha256: Uint8Array;
  readonly installationTrusted: boolean;
  readonly layout: CodexProfileLayout;
  readonly now?: () => number;
  readonly revalidateActivation: () => boolean | Promise<boolean>;
  readonly authorization?: NativeHarnessAuthorizationAdapter;
  readonly readinessKey?: NativeHarnessReadinessKey;
  readonly readinessSource?: NativeHarnessReadinessSource;
}

/** Production adapter that binds durable enrollment, native operations, and Host routing. */
export class NativeHarnessEnrollmentRuntime {
  readonly service: HarnessServiceRuntime;
  readonly worker: NativeHostEnrollmentBridge;
  readonly #store: DurableHarnessEnrollmentStore;
  readonly #ownsStore: boolean;
  readonly #composition: NativeHarnessEnrollmentComposition;
  readonly #readiness: NativeHarnessReadinessOwner;
  readonly #unsubscribeCutoffs: (() => void) | undefined;
  readonly #unsubscribeReadiness: (() => void) | undefined;
  readonly #readinessSource: NativeHarnessReadinessSource | undefined;
  #storeClosed = false;

  constructor(options: NativeHarnessEnrollmentRuntimeOptions) {
    this.#store = options.store;
    this.#ownsStore = options.ownsStore ?? true;
    this.#readinessSource = options.readinessSource;
    this.worker = options.bridge;
    this.#readiness = new NativeHarnessReadinessOwner(options.readinessSource?.currentKey() ?? options.readinessKey ?? {
      providerStateRef: "spaces.provider-state.codex.default.v1",
      hostRuntimeEpoch: 0,
      nativeBridgeEpoch: 0,
      profileInvalidationEpoch: 0,
      sealSha256: options.sealSha256,
    });
    const now = options.now ?? (() => Date.now());
    const readinessWorker: CodexWorkerControl = {
      begin: (request) => options.bridge.begin(request),
      cancel: (request) => options.bridge.cancel(request),
      poll: (request) => options.bridge.poll(request),
      probeAccount: (request) => refreshReadiness(
        this.#readiness,
        () => options.bridge.probeAccount(request),
        options.revalidateActivation,
      ),
    };
    const serviceOptions: HarnessServiceRuntimeOptions = {
      store: options.store,
      ...(options.recoveryOwner === undefined ? {} : { recoveryOwner: options.recoveryOwner }),
      worker: readinessWorker,
      sealSha256: Uint8Array.from(options.sealSha256),
      layout: options.layout,
      installationTrusted: options.installationTrusted,
      now,
      modelCatalogue: () => this.#readiness.modelCatalogue,
      accountPresent: () => this.#readiness.accountPresent,
      readyForExecution: () => options.installationTrusted && options.layout.state === "ready" &&
        this.#readiness.readyForExecution(this.#readiness.key),
      ...nativeHarnessServiceAuthorization({
        hostUid: options.hostUid,
        ownerPrincipalUid: options.ownerPrincipalUid,
        bridge: options.bridge,
        ...(options.authorization === undefined ? {} : { authorization: options.authorization }),
        invalidateExecutionAuthorization: () => this.invalidateExecutionAuthorization(),
      }),
      recordActivation: async () => {
        const key = this.#readiness.key;
        const account = this.#readiness.recordAccountTruth(key, true);
        if (!account) return { activated: false };
        let activated: boolean;
        try { activated = await options.revalidateActivation(); }
        catch (error) { this.invalidateActivation(); throw error; }
        const result = this.#readiness.recordActivation(key, activated);
        // A current, completed account observation survives an explicit activation
        // refusal. Stale completions and invalid results still withdraw all truth.
        if (!result && (activated !== false ||
            this.#readiness.key.completionGeneration !== key.completionGeneration)) this.invalidateActivation();
        return { activated: result };
      },
    };
    this.service = new HarnessServiceRuntime(serviceOptions);
    this.#composition = new NativeHarnessEnrollmentComposition({
      installationTrusted: options.installationTrusted,
      layout: options.layout,
      recover: () => this.service.recover(),
      probeAccount: async () => {
        const result = await options.bridge.probeAccount({
          generation: options.store.allocateTransientGeneration(),
          harnessRef: "openai.codex-app-server",
          providerStateRef: "spaces.provider-state.codex.default.v1",
          sealSha256: options.sealSha256,
        });
        return result;
      },
      revalidateActivation: options.revalidateActivation,
      readiness: this.#readiness,
    });
    this.#unsubscribeCutoffs = options.authorization?.subscribeCutoffs?.((grantUid) => {
      this.service.adoptGoverningGrantCutoff(grantUid);
      void this.service.cutoffGoverningGrant(grantUid);
    });
    this.#unsubscribeReadiness = options.readinessSource?.subscribe((key) => {
      this.#readiness.updateKey(key);
      this.service.invalidateProbeTruth();
    });
  }

  get offerProfileHarness(): boolean { return this.#composition.offerProfileHarness; }
  get executionReady(): boolean {
    return this.#composition.executionReady;
  }

  observeExecutionReady(listener: () => void): () => void {
    return this.#readiness.observeReady(() => {
      if (this.executionReady) listener();
    });
  }

  async start(): Promise<void> { await this.#composition.start(); }
  stop(): void {
    this.#composition.stop();
    this.#unsubscribeCutoffs?.();
    this.#unsubscribeReadiness?.();
  }
  closeStore(): void {
    if (this.#storeClosed) return;
    this.#storeClosed = true;
    if (this.#ownsStore) this.#store.close();
  }

  invalidateProfile(): void {
    this.#readinessSource?.invalidateProfile?.();
    this.#invalidateReadiness();
  }
  invalidateSeal(): void {
    this.#readinessSource?.invalidateSeal?.();
    this.#invalidateReadiness();
  }
  invalidateActivation(): void { this.#invalidateReadiness(); }
  invalidateExecutionAuthorization(): void {
    this.#readinessSource?.invalidateProfile?.();
    this.#invalidateReadiness();
  }

  #invalidateReadiness(): void {
    this.#readiness.invalidate();
    this.service.invalidateProbeTruth();
  }
}

async function refreshReadiness(
  readiness: NativeHarnessReadinessOwner,
  probeAccount: () => Promise<CodexWorkerProbeAccountResult>,
  revalidateActivation: () => boolean | Promise<boolean>,
): Promise<CodexWorkerProbeAccountResult> {
  const key = readiness.key;
  let result: CodexWorkerProbeAccountResult;
  try {
    result = await probeAccount();
  } catch (error) {
    readiness.recordAccountTruth(key, false);
    throw error;
  }
  const { modelCatalogue, ...account } = result;
  if (!readiness.recordAccountTruth(key, result.accountPresent, modelCatalogue) || !result.accountPresent) return account;
  try {
    readiness.recordActivation(key, await revalidateActivation());
  } catch {
    readiness.recordActivation(key, false);
  }
  return account;
}

export function createNativeHarnessEnrollmentRuntime(options: {
  readonly bridge: NativeWorkerBridge;
  readonly ledgerPath: string;
  readonly store?: DurableHarnessEnrollmentStore;
  readonly recoveryOwner?: HarnessEnrollmentRecoveryOwner;
  readonly hostUid: string;
  readonly ownerPrincipalUid: string;
  readonly sealSha256: Uint8Array;
  readonly installationTrusted: boolean;
  readonly codexProfileBootstrap?: { readonly state: number; readonly reason: number };
  readonly codexProfileReady?: boolean;
  readonly authorization?: NativeHarnessAuthorizationAdapter;
  readonly hostRuntimeEpoch?: number;
  readonly nativeBridgeEpoch?: number;
  readonly profileInvalidationEpoch?: number;
  readonly readinessSource?: NativeHarnessReadinessSource;
  readonly revalidateActivation?: () => boolean | Promise<boolean>;
}): NativeHarnessEnrollmentRuntime | undefined {
  const transport = options.bridge as NativeWorkerBridge & {
    requestAsync?: (operation: number, body: Uint8Array) => Promise<Uint8Array>;
    controlRequest?: (operation: number, body: Uint8Array) => Promise<Uint8Array>;
  };
  if (typeof transport.requestAsync !== "function" || typeof transport.controlRequest !== "function" ||
    options.authorization === undefined || options.readinessSource === undefined ||
    options.revalidateActivation === undefined) return undefined;
  return new NativeHarnessEnrollmentRuntime({
    store: options.store ?? new DurableHarnessEnrollmentStore(options.ledgerPath),
    ownsStore: options.store === undefined,
    ...(options.recoveryOwner === undefined ? {} : { recoveryOwner: options.recoveryOwner }),
    bridge: new NativeHostEnrollmentBridge(transport as never),
    hostUid: options.hostUid,
    ownerPrincipalUid: options.ownerPrincipalUid,
    sealSha256: options.sealSha256,
    installationTrusted: options.installationTrusted,
    layout: codexLayout(options.codexProfileBootstrap),
    ...(options.authorization === undefined ? {} : { authorization: options.authorization }),
    readinessSource: options.readinessSource,
    readinessKey: {
      providerStateRef: "spaces.provider-state.codex.default.v1",
      hostRuntimeEpoch: options.hostRuntimeEpoch ?? 0,
      nativeBridgeEpoch: options.nativeBridgeEpoch ?? 0,
      profileInvalidationEpoch: options.profileInvalidationEpoch ?? 0,
      sealSha256: options.sealSha256,
    },
    revalidateActivation: options.revalidateActivation,
  });
}

function codexLayout(
  projection: { readonly state: number; readonly reason: number } | undefined,
): CodexProfileLayout {
  if (projection?.state === 4) return { state: "ready" };
  if (projection?.state === 2) return { state: "partial", reason: layoutReason(projection.reason) };
  if (projection?.state === 3) return { state: "unsafe", reason: layoutReason(projection.reason) };
  return { state: "absent" };
}

function layoutReason(value: number): "owner" | "mode" | "symlink" | "ancestor" | "nonempty_partial" {
  switch (value) {
    case 1: return "owner";
    case 2: return "mode";
    case 3: return "symlink";
    case 4: return "ancestor";
    default: return "nonempty_partial";
  }
}
