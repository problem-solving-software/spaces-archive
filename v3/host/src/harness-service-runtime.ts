import { validProviderModelCatalogue } from "../../shared/ts/provider-model-catalogue.ts";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";

import {
  type HarnessDescriptor,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  BeginHarnessAuthenticationRequestSchema,
  BeginHarnessAuthenticationResponseSchema,
  CancelHarnessAuthenticationRequestSchema,
  CancelHarnessAuthenticationResponseSchema,
  SetHarnessAccountSourceRequestSchema,
  SetHarnessAccountSourceResponseSchema,
  ListHarnessesResponseSchema,
  ProbeHarnessResponseSchema,
  type BeginHarnessAuthenticationRequest,
  type BeginHarnessAuthenticationResponse,
  type CancelHarnessAuthenticationRequest,
  type CancelHarnessAuthenticationResponse,
  type ListHarnessesRequest,
  type ListHarnessesResponse,
  type ProbeHarnessRequest,
  type ProbeHarnessResponse,
  type SetHarnessAccountSourceRequest,
  type SetHarnessAccountSourceResponse,
} from "../../sdk/ts/src/gen/spaces/v1/harness_service_pb.ts";
import {
  type CodexEnrollmentViewer,
  type CodexWorkerControl,
} from "../../shared/ts/codex-enrollment-state.ts";
import type { HarnessWorkerControl } from "../../shared/ts/claude-code-enrollment-control.ts";
import { CLAUDE_CODE_HARNESS_REF } from "../../shared/ts/claude-code-command.ts";
import { bindEnrollmentProvider } from "./harness-enrollment-provider.ts";
import { CodexEnrollmentError, CodexEnrollmentFlow } from "./codex-enrollment-flow.ts";
import type { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";
import { recoverHarnessEnrollments } from "./harness-enrollment-recovery.ts";
import type { HarnessEnrollmentRecoveryOwner } from "./harness-enrollment-recovery-owner.ts";
import {
  authorizeHarnessBegin,
  authorizeHarnessRead,
} from "./harness-enrollment-authorization.ts";
import {
  HarnessProbeAdmission,
  HarnessProbeAdmissionError,
} from "./harness-probe-admission.ts";
import {
  HarnessBeginOperation,
  HarnessBeginOperationConflict,
} from "./harness-begin-operation.ts";
import { executeHarnessBegin } from "./harness-begin-execution.ts";
import { projectHarnessDescriptor } from "./harness-service-descriptor.ts";
import { shouldProbeAccountForLayout } from "./harness-probe-layout-gate.ts";
import { DurableHostAccountSourcePreference, registeredHostAccountSourcePreference } from "./durable-host-account-source-preference.ts";
import { accountSourceOperationKey, accountSourceProviderRef, isAllowedHarnessAccountSource } from "./harness-account-source.ts";
import type {
  HarnessRuntimeAdmission,
  HarnessServiceRuntimeOptions,
} from "./harness-service-runtime-types.ts";
export type {
  HarnessAllowedAdmission,
  HarnessReadAuthorizationRequest,
  HarnessRuntimeAdmission,
  HarnessServiceRuntimeOptions,
} from "./harness-service-runtime-types.ts";

export const PROFILE_HARNESS = "profile.harness" as const;
export const PROFILE_HARNESS_VERSION = 1;
export const HARNESS_METHODS = {
  list: "spaces.v1.HarnessService.ListHarnesses",
  probe: "spaces.v1.HarnessService.ProbeHarness",
  begin: "spaces.v1.HarnessService.BeginHarnessAuthentication",
  cancel: "spaces.v1.HarnessService.CancelHarnessAuthentication",
  accountSource: "spaces.v1.HarnessService.SetHarnessAccountSource",
} as const;

export type HarnessServiceRuntimeErrorCode =
  | "RECOVERY_REQUIRED"
  | "IDEMPOTENCY_CONFLICT"
  | "RESOURCE_EXHAUSTED"
  | "INVALID_ARGUMENT"
  | "PERMISSION_DENIED"
  | "UNAVAILABLE";

export class HarnessServiceRuntimeError extends Error {
  constructor(
    readonly code: HarnessServiceRuntimeErrorCode,
    message: string = code,
    readonly retryAfterMilliseconds?: number,
  ) {
    super(message);
    this.name = "HarnessServiceRuntimeError";
  }
}

interface PendingBegin {
  readonly viewer: CodexEnrollmentViewer & { readonly clientUid?: string };
  readonly request: BeginHarnessAuthenticationRequest;
  readonly requestBytes: Uint8Array;
  readonly requestSha256: Uint8Array;
  admission?: HarnessRuntimeAdmission;
}

export class HarnessServiceRuntime {
  readonly #store: DurableHarnessEnrollmentStore;
  readonly #worker: Pick<CodexWorkerControl, "cancel" | "poll">;
  readonly #provider: ReturnType<typeof bindEnrollmentProvider>;
  readonly #sealSha256: Uint8Array;
  readonly #installationTrusted: boolean;
  readonly #now: () => number;
  readonly #flow: CodexEnrollmentFlow;
  readonly #authorizeBegin: HarnessServiceRuntimeOptions["authorizeBegin"];
  readonly #authorizeCancel: HarnessServiceRuntimeOptions["authorizeCancel"];
  readonly #authorizeRead: HarnessServiceRuntimeOptions["authorizeRead"];
  readonly #readyForExecution: HarnessServiceRuntimeOptions["readyForExecution"];
  readonly #accountPresent: HarnessServiceRuntimeOptions["accountPresent"];
  readonly #modelCatalogue: HarnessServiceRuntimeOptions["modelCatalogue"];
  readonly #accountSource: NonNullable<HarnessServiceRuntimeOptions["accountSource"]>;
  readonly #accountSourceReplay = new Map<string, { request: Uint8Array; response: Uint8Array }>();
  #recovered = false;
  #recoveryPromise: Promise<number> | undefined;
  readonly #recoveryOwner: HarnessEnrollmentRecoveryOwner | undefined;
  readonly #beginOperation = new HarnessBeginOperation<PendingBegin, BeginHarnessAuthenticationResponse>();
  readonly #committedGrantCutoffs = new Set<string>();
  #translation: { readonly local: number; readonly durable: number } | undefined;
  readonly #probeAdmission = new HarnessProbeAdmission<ProbeHarnessResponse>();

  constructor(options: HarnessServiceRuntimeOptions) {
    if (options.recoveryOwner !== undefined && !options.recoveryOwner.ownsStore(options.store)) {
      throw new TypeError("shared enrollment recovery must own the runtime store");
    }
    this.#store = options.store;
    this.#provider = bindEnrollmentProvider(options);
    this.#worker = options.worker;
    this.#sealSha256 = options.sealSha256.slice();
    this.#installationTrusted = options.installationTrusted;
    this.#now = options.now ?? (() => Date.now());
    this.#authorizeBegin = options.authorizeBegin;
    this.#authorizeCancel = options.authorizeCancel;
    this.#authorizeRead = options.authorizeRead;
    this.#readyForExecution = options.readyForExecution;
    this.#accountPresent = options.accountPresent;
    this.#modelCatalogue = options.modelCatalogue;
    const providerRef = accountSourceProviderRef(this.#provider.harnessRef)!;
    const registered = options.accountSource ?? registeredHostAccountSourcePreference(providerRef);
    this.#accountSource = registered !== undefined && preferenceIsOpen(registered)
      ? registered : inMemoryAccountSource(providerRef);
    this.#recoveryOwner = options.recoveryOwner;
    const durableWorker = this.#durableWorker();
    const { worker: _worker, harnessRef: _harnessRef, ...flowOptions } = options;
    const flowProviderOptions = this.#provider.harnessRef === CLAUDE_CODE_HARNESS_REF
      ? { ...flowOptions, worker: durableWorker, harnessRef: "anthropic.claude-code" as const }
      : { ...flowOptions, worker: durableWorker, harnessRef: "openai.codex-app-server" as const };
    this.#flow = new CodexEnrollmentFlow({
      ...flowProviderOptions,
      sealSha256: options.sealSha256,
      layout: options.layout,
      installationTrusted: options.installationTrusted,
      now: this.#now,
      authorizeBegin: async (request) => {
        const pending = this.#beginOperation.current();
        if (pending === undefined || pending.viewer.principalUid !== request.principalUid ||
          pending.viewer.sessionUid !== request.sessionUid) {
          throw new HarnessServiceRuntimeError("PERMISSION_DENIED");
        }
        const admission = await authorizeHarnessBegin({
          store: this.#store,
          authorize: this.#authorizeBegin,
          principalUid: pending.viewer.principalUid,
          sessionUid: pending.viewer.sessionUid,
          ...(pending.viewer.clientUid === undefined ? {} : { clientUid: pending.viewer.clientUid }),
          method: HARNESS_METHODS.begin,
          requestSha256: pending.requestSha256.slice(),
          consumedAtMilliseconds: this.#now(),
          grantIsLive: (grantUid) => !this.#committedGrantCutoffs.has(grantUid),
        });
        pending.admission = admission;
        this.#beginOperation.bindGrant(
          pending,
          admission.governingGrantUid,
          async () => { await this.#flow.systemCutoff(); },
        );
        if (this.#committedGrantCutoffs.has(admission.governingGrantUid)) {
          throw new HarnessServiceRuntimeError("PERMISSION_DENIED");
        }
        return admission;
      },
      authorizeCancel: (request) => this.#authorizeCancel({
        ...request,
        requestSha256: createHash("sha256").update(toBinary(
          CancelHarnessAuthenticationRequestSchema,
          create(CancelHarnessAuthenticationRequestSchema, {
            harnessRef: request.harnessRef,
            authenticationRef: request.authenticationRef,
          }),
        )).digest(),
      }),
      durableCommit: async (intent) => {
        const generation = this.#durableGeneration(intent.generation);
        this.#store.commitTerminalProjection({
          generation,
          terminalState: intent.state,
          accountPresent: intent.accountPresent,
          ...(intent.accountDisplayName === undefined ? {} : { accountDisplayName: intent.accountDisplayName }),
          ...(intent.failureReason === undefined ? {} : { failureReasonRef: intent.failureReason }),
          updatedAtMilliseconds: this.#now(),
        });
        return { committed: true };
      },
      durableCommitCleanup: async (receipt) => {
        const generation = this.#durableGeneration(receipt.generation);
        this.#store.recordCleanupReceipt({
          generation,
          ...(receipt.authenticationRef === undefined ? {} : { authenticationRef: receipt.authenticationRef }),
          reasonRef: receipt.reason,
          recordedAtMilliseconds: this.#now(),
        });
        if (receipt.reason === "failed_start") {
          this.#store.commitCleanup({
            generation,
            terminalState: "FAILED",
            updatedAtMilliseconds: this.#now(),
          });
        }
        return { committed: true };
      },
      recordActivation: async (record) => options.recordActivation({
        ...record,
        generation: this.#durableGeneration(record.generation),
      }),
    });
  }

  isRecovered(): boolean {
    return this.#recovered;
  }

  recover(): Promise<number> {
    if (this.#recovered) return Promise.resolve(0);
    if (this.#recoveryPromise !== undefined) return this.#recoveryPromise;
    const operation = this.#recover();
    this.#recoveryPromise = operation;
    void operation.then(
      () => { if (this.#recoveryPromise === operation) this.#recoveryPromise = undefined; },
      () => { if (this.#recoveryPromise === operation) this.#recoveryPromise = undefined; },
    );
    return operation;
  }

  listHarnesses(
    request: ListHarnessesRequest,
    viewer: CodexEnrollmentViewer & { readonly clientUid?: string },
  ): ListHarnessesResponse {
    this.#requireRecovered();
    this.#requireRead(viewer, HARNESS_METHODS.list);
    if (request.cursor !== undefined || request.limit < 1) {
      throw new HarnessServiceRuntimeError("INVALID_ARGUMENT");
    }
    return create(ListHarnessesResponseSchema, { harnesses: [this.#descriptor(viewer)] });
  }

  async probeHarness(
    request: ProbeHarnessRequest,
    viewer: CodexEnrollmentViewer & { readonly clientUid?: string },
  ): Promise<ProbeHarnessResponse> {
    this.#requireRecovered();
    this.#requireRead(viewer, HARNESS_METHODS.probe);
    this.#requireHarness(request.harnessRef);
    if (this.#flow.snapshot(viewer).harness.state === "AUTHENTICATING") {
      await this.#flow.poll();
      await this.#finalizeTerminal();
      return create(ProbeHarnessResponseSchema, { harness: this.#descriptor(viewer) });
    }
    if (this.#store.activeBinding() !== undefined) {
      return create(ProbeHarnessResponseSchema, { harness: this.#descriptor(viewer) });
    }
    if (!shouldProbeAccountForLayout(this.#flow.snapshot(viewer).layout, this.#installationTrusted)) {
      return create(ProbeHarnessResponseSchema, { harness: this.#descriptor(viewer) });
    }
    const now = this.#now();
    try {
      return await this.#probeAdmission.run(viewer.principalUid, now, async () => {
        await this.#flow.probeAccount();
        return create(ProbeHarnessResponseSchema, { harness: this.#descriptor(viewer) });
      }, this.#now);
    } catch (error) {
      throw this.#mapError(error);
    }
  }

  async beginHarnessAuthentication(
    request: BeginHarnessAuthenticationRequest,
    viewer: CodexEnrollmentViewer & { readonly clientUid?: string },
  ): Promise<BeginHarnessAuthenticationResponse> {
    this.#requireRecovered();
    this.#requireHarness(request.harnessRef);
    const requestBytes = toBinary(BeginHarnessAuthenticationRequestSchema, request);
    let replay;
    try {
      replay = this.#store.replay(viewer.principalUid, HARNESS_METHODS.begin,
        request.idempotencyKey, requestBytes);
    } catch {
      throw new HarnessServiceRuntimeError("IDEMPOTENCY_CONFLICT");
    }
    if (replay !== undefined) return fromBinary(BeginHarnessAuthenticationResponseSchema, replay.response);
    const pending: PendingBegin = {
      viewer,
      request,
      requestBytes,
      requestSha256: createHash("sha256").update(requestBytes).digest(),
    };
    try {
      return await this.#beginOperation.run(pending, (context) => this.#begin(context));
    } catch (error) {
      if (error instanceof HarnessBeginOperationConflict) {
        throw new HarnessServiceRuntimeError("IDEMPOTENCY_CONFLICT");
      }
      throw error;
    }
  }

  async cancelHarnessAuthentication(
    request: CancelHarnessAuthenticationRequest,
    viewer: CodexEnrollmentViewer & { readonly clientUid?: string },
  ): Promise<CancelHarnessAuthenticationResponse> {
    this.#requireRecovered();
    this.#requireHarness(request.harnessRef);
    const requestSha256 = createHash("sha256").update(
      toBinary(CancelHarnessAuthenticationRequestSchema, request),
    ).digest();
    const terminal = this.#store.terminalBinding(request.harnessRef, request.authenticationRef);
    if (terminal !== undefined) {
      let admission;
      try {
        admission = await this.#authorizeCancel({ ...viewer, ...request, requestSha256 });
      } catch {
        throw new HarnessServiceRuntimeError("PERMISSION_DENIED");
      }
      if (admission.grant !== "allow" ||
        (!admission.localOwner && terminal.principalUid !== viewer.principalUid)) {
        throw new HarnessServiceRuntimeError("PERMISSION_DENIED");
      }
      return create(CancelHarnessAuthenticationResponseSchema, { harness: this.#descriptor(viewer) });
    }
    try {
      await this.#flow.cancel({ ...viewer, ...request });
      await this.#finalizeTerminal();
      return create(CancelHarnessAuthenticationResponseSchema, { harness: this.#descriptor(viewer) });
    } catch (error) {
      throw this.#mapError(error);
    }
  }

  async setHarnessAccountSource(
    request: SetHarnessAccountSourceRequest,
    viewer: CodexEnrollmentViewer & { readonly clientUid?: string },
  ): Promise<SetHarnessAccountSourceResponse> {
    this.#requireRecovered();
    this.#requireHarness(request.harnessRef);
    if (request.idempotencyKey.length === 0 || request.accountSourceRef.length === 0) {
      throw new HarnessServiceRuntimeError("INVALID_ARGUMENT");
    }
    if (!authorizeHarnessRead(this.#authorizeRead, { ...viewer, method: HARNESS_METHODS.accountSource })) {
      throw new HarnessServiceRuntimeError("PERMISSION_DENIED");
    }
    const requestBytes = toBinary(SetHarnessAccountSourceRequestSchema, request);
    const key = accountSourceOperationKey(viewer.principalUid, request.idempotencyKey);
    try {
      const durableReplay = this.#accountSource instanceof DurableHostAccountSourcePreference
        ? this.#accountSource.replay(viewer.principalUid, request.idempotencyKey, requestBytes) : undefined;
      const localReplay = this.#accountSourceReplay.get(key);
      if (durableReplay === undefined && localReplay !== undefined && !bytesEqual(localReplay.request, requestBytes)) {
        throw new HarnessServiceRuntimeError("IDEMPOTENCY_CONFLICT");
      }
      const replay = durableReplay ?? localReplay?.response;
      if (replay !== undefined) return fromBinary(SetHarnessAccountSourceResponseSchema, replay);
    } catch { throw new HarnessServiceRuntimeError("IDEMPOTENCY_CONFLICT"); }
    if (!isAllowedHarnessAccountSource(this.#provider.harnessRef, request.accountSourceRef)) {
      throw new HarnessServiceRuntimeError("INVALID_ARGUMENT");
    }
    const changed = this.#accountSource.read() !== request.accountSourceRef;
    if (changed) this.#accountSource.set(request.accountSourceRef);
    if (changed) this.#store.appendAudit({
      principalUid: viewer.principalUid,
      sessionUid: viewer.sessionUid,
      ...(viewer.clientUid === undefined ? {} : { clientUid: viewer.clientUid }),
      method: HARNESS_METHODS.accountSource,
      requestSha256: createHash("sha256").update(requestBytes).digest(),
      authorizationMethodRef: "local_owner_account_source/1",
      decisionRef: "allow",
      consumedAtMilliseconds: this.#now(),
    });
    const response = create(SetHarnessAccountSourceResponseSchema, { harness: this.#descriptor(viewer) });
    this.#accountSourceReplay.set(key, {
      request: requestBytes, response: toBinary(SetHarnessAccountSourceResponseSchema, response),
    });
    if (this.#accountSource instanceof DurableHostAccountSourcePreference) {
      this.#accountSource.record(viewer.principalUid, request.idempotencyKey, requestBytes,
        toBinary(SetHarnessAccountSourceResponseSchema, response));
    }
    return response;
  }

  readonly #pendingCleanup = new Set<Promise<unknown>>();

  async whenIdle(): Promise<void> {
    while (this.#pendingCleanup.size > 0) await Promise.allSettled([...this.#pendingCleanup]);
  }

  #trackCleanup<T>(operation: Promise<T>): Promise<T> {
    this.#pendingCleanup.add(operation);
    void operation.then(() => this.#pendingCleanup.delete(operation), () => this.#pendingCleanup.delete(operation));
    return operation;
  }

  cutoffGoverningGrant(grantUid: string): Promise<boolean> {
    return this.#trackCleanup(this.#cutoffGoverningGrant(grantUid));
  }

  async #cutoffGoverningGrant(grantUid: string): Promise<boolean> {
    this.#requireRecovered();
    const active = this.#ownedActiveBinding();
    if (active?.governingGrantUid === grantUid) {
      await this.#flow.systemCutoff();
      await this.#finalizeTerminal();
      this.invalidateProbeTruth();
      return true;
    }
    const pending = this.#beginOperation.cutoff(
      grantUid,
      async () => { await this.#flow.systemCutoff(); },
    );
    if (pending !== undefined) return pending;
    return false;
  }

  adoptGoverningGrantCutoff(grantUid: string): void {
    this.#committedGrantCutoffs.add(grantUid);
    if (!this.#recovered || this.#ownedActiveBinding() !== undefined) return;
    const cutoff = this.#beginOperation.cutoff(
      grantUid,
      async () => { await this.#flow.systemCutoff(); },
    );
    if (cutoff !== undefined) void this.#trackCleanup(cutoff);
  }

  handleGoverningGrantRevoked(grantUid: string): Promise<boolean> {
    return this.cutoffGoverningGrant(grantUid);
  }

  handleGoverningGrantExpired(grantUid: string): Promise<boolean> {
    return this.cutoffGoverningGrant(grantUid);
  }

  async expireDueFlow(): Promise<boolean> {
    this.#requireRecovered();
    const active = this.#ownedActiveBinding();
    if (active === undefined || this.#now() < active.expiresAtMilliseconds) return false;
    await this.#flow.expire();
    await this.#finalizeTerminal();
    this.invalidateProbeTruth();
    return true;
  }

  nextExpiryDeadlineMilliseconds(): number | undefined {
    this.#requireRecovered();
    return this.#ownedActiveBinding()?.expiresAtMilliseconds;
  }

  invalidateProbeTruth(): void {
    this.#probeAdmission.invalidate();
  }

  #ownedActiveBinding() {
    const active = this.#store.activeBinding();
    return active?.harnessRef === this.#provider.harnessRef ? active : undefined;
  }

  #durableWorker(): HarnessWorkerControl {
    return {
      begin: async (request) => {
        if (request.harnessRef !== this.#provider.harnessRef) {
          throw new HarnessServiceRuntimeError("INVALID_ARGUMENT");
        }
        const pending = this.#beginOperation.current();
        const admission = pending?.admission;
        if (pending === undefined || admission === undefined || admission.grant !== "allow" ||
          this.#committedGrantCutoffs.has(admission.governingGrantUid)) {
          throw new HarnessServiceRuntimeError("PERMISSION_DENIED");
        }
        if (!this.#beginOperation.grantIsLive(
          pending,
          admission.governingGrantUid,
        )) throw new HarnessServiceRuntimeError("PERMISSION_DENIED");
        const allocation = this.#store.allocateFlow({
          harnessRef: request.harnessRef,
          principalUid: pending.viewer.principalUid,
          sessionUid: pending.viewer.sessionUid,
          ...(pending.viewer.clientUid === undefined ? {} : { clientUid: pending.viewer.clientUid }),
          governingGrantUid: admission.governingGrantUid,
          method: HARNESS_METHODS.begin,
          idempotencyKey: pending.request.idempotencyKey,
          request: pending.requestBytes,
          expiresAtMilliseconds: this.#now() + 600_000,
          createdAtMilliseconds: this.#now(),
        });
        this.#translation = { local: request.generation, durable: allocation.generation };
        return this.#provider.begin(allocation.generation, this.#sealSha256.slice());
      },
      cancel: async (request) => this.#worker.cancel({
        ...request,
        generation: this.#markCancelling(request.generation),
      }).then((result) => ({ ...result, generation: request.generation })),
      poll: async (request) => {
        const durable = this.#durableGeneration(request.generation);
        const result = await this.#worker.poll({ ...request, generation: durable });
        if (!result.reaped) {
          this.#store.updateFlowPhase({
            generation: durable,
            flowPhaseRef: result.state === "WAITING_FOR_USER"
              ? "waiting_for_user"
              : result.state === "VERIFYING_ACCOUNT"
              ? "verifying_account"
              : "starting",
            updatedAtMilliseconds: this.#now(),
          });
        }
        return { ...result, generation: request.generation };
      },
      probeAccount: (request) => {
        if (request.harnessRef !== this.#provider.harnessRef) {
          throw new HarnessServiceRuntimeError("INVALID_ARGUMENT");
        }
        if (this.#store.activeBinding() !== undefined) {
          throw new HarnessServiceRuntimeError("UNAVAILABLE");
        }
        return this.#provider.probe(
          this.#store.allocateTransientGeneration(),
          this.#sealSha256.slice(),
        );
      },
    };
  }

  async #recover(): Promise<number> {
    try {
      const recovered = await (this.#recoveryOwner?.recover() ??
        recoverHarnessEnrollments(this.#store, this.#worker, this.#now));
      this.#recovered = true;
      this.invalidateProbeTruth();
      return recovered;
    } catch {
      throw new HarnessServiceRuntimeError("UNAVAILABLE");
    }
  }

  async #begin(pending: PendingBegin): Promise<BeginHarnessAuthenticationResponse> {
    try {
      return await executeHarnessBegin(pending, {
        flow: this.#flow,
        store: this.#store,
        now: this.#now,
        localGeneration: () => {
          if (this.#translation === undefined) throw new Error("Harness Begin generation is absent");
          return this.#translation.local;
        },
        durableGeneration: (local) => this.#durableGeneration(local),
        invalidateProbeTruth: () => this.invalidateProbeTruth(),
      });
    } catch (error) {
      throw this.#mapError(error);
    }
  }

  async #finalizeTerminal(): Promise<void> {
    const intent = this.#flow.terminalCommitIntent();
    if (intent === undefined) return;
    const durable = this.#durableGeneration(intent.generation);
    await this.#flow.commitTerminal(intent);
    this.#store.acknowledgeTerminal(durable, this.#now());
  }

  supportsModel(harnessRef: string, modelRef: string): boolean {
    if (harnessRef !== this.#provider.harnessRef || !this.isRecovered() || this.#readyForExecution?.() !== true) return false;
    const catalogue = this.#modelCatalogue?.();
    const providerRef = harnessRef === "anthropic.claude-code" ? "anthropic" : "openai";
    return catalogue !== undefined && validProviderModelCatalogue(catalogue, providerRef)
      && catalogue.models.some(model => model.modelRef === modelRef);
  }

  #descriptor(viewer: CodexEnrollmentViewer): HarnessDescriptor {
    return projectHarnessDescriptor(this.#flow.snapshot(viewer).harness, this.#readyForExecution, this.#modelCatalogue?.(), this.#accountPresent,
      () => this.#accountSource.read());
  }

  #durableGeneration(local: number): number {
    if (this.#translation?.local !== local) throw new HarnessServiceRuntimeError("UNAVAILABLE");
    return this.#translation.durable;
  }

  #markCancelling(local: number): number {
    const durable = this.#durableGeneration(local);
    this.#store.updateFlowPhase({
      generation: durable,
      flowPhaseRef: "cancelling",
      updatedAtMilliseconds: this.#now(),
    });
    return durable;
  }

  #requireRead(
    viewer: CodexEnrollmentViewer & { readonly clientUid?: string },
    method: typeof HARNESS_METHODS.list | typeof HARNESS_METHODS.probe,
  ): void {
    if (!authorizeHarnessRead(this.#authorizeRead, { ...viewer, method })) {
      throw new HarnessServiceRuntimeError("PERMISSION_DENIED");
    }
  }

  #requireRecovered(): void {
    if (!this.#recovered) throw new HarnessServiceRuntimeError("RECOVERY_REQUIRED");
  }

  #requireHarness(harnessRef: string): void {
    if (harnessRef !== this.#provider.harnessRef) throw new HarnessServiceRuntimeError("INVALID_ARGUMENT");
  }

  #mapError(error: unknown): HarnessServiceRuntimeError {
    if (error instanceof HarnessServiceRuntimeError) return error;
    if (error instanceof HarnessProbeAdmissionError) {
      return new HarnessServiceRuntimeError(
        "RESOURCE_EXHAUSTED",
        error.message,
        error.retryAfterMilliseconds,
      );
    }
    if (error instanceof CodexEnrollmentError) {
      if (error.code === "PERMISSION_DENIED") return new HarnessServiceRuntimeError("PERMISSION_DENIED");
      if (error.code === "FLOW_CONFLICT") return new HarnessServiceRuntimeError("IDEMPOTENCY_CONFLICT");
      if (error.code === "INVALID_REQUEST") return new HarnessServiceRuntimeError("INVALID_ARGUMENT");
    }
    return new HarnessServiceRuntimeError("UNAVAILABLE");
  }
}

function inMemoryAccountSource(providerRef: string): NonNullable<HarnessServiceRuntimeOptions["accountSource"]> {
  const selector = DurableHostAccountSourcePreference.allowedSelectors(providerRef)[0];
  let current = selector!;
  return { read: () => current, set: (value) => { current = value; } };
}

function preferenceIsOpen(preference: NonNullable<HarnessServiceRuntimeOptions["accountSource"]>): boolean {
  try { preference.read(); return true; } catch { return false; }
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((value, index) => value === right[index]);
}
