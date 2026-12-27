import { NativeWorkerGenerationAdmission, withNativeWorkerAdmission, withNativeWorkerAdmissionAsync } from "./native-worker-generation-admission.ts";
import { isNativeHostControlOperation } from "./native-host-bridge-operation.ts";
import { closeSync, readSync } from "node:fs";
import { WorkerLaunchProfile } from "./worker-launch-profile.ts";
import { requestOn, requestOnAsync } from "./native-host-request-exchange.ts";
import { decodeNativeHostClaudeCodePreflightEvidenceBody, type NativeHostClaudeCodePreflightEvidence } from "./native-host-bridge-claude-code-preflight-protocol.ts";
import {
  decodeNativeHostBridgeHelloBody,
  decodeNativeHostCodexPreflightEvidenceBody,
  decodeNativeHostLocalOwnerBootstrapKeyBody,
  equalBytes,
  NATIVE_HOST_BRIDGE_FD,
  NATIVE_HOST_CONTROL_FD,
  NATIVE_HOST_LOCK_FD,
  NativeHostBridgeError,
  type NativeHostBridgeHello,
  NativeHostBridgeKind,
  type NativeHostCodexPreflightEvidence,
  NativeHostBridgeOperation,
  NativeHostBridgeRequestSequence,
  NativeHostBridgeStatus,
  nativeHostCodexProfileReady,
  type NativeHostLocalOwnerBootstrapKey,
  requireNativeHostProviderCleanupBody,
  responseStatusError,
} from "./native-host-bridge-protocol.ts";
import {
  clearSocketTimeouts,
  encodeLockIdentity,
  equalLockIdentity,
  lockIdentity,
  readFrame,
  readFrameAsync,
  pollDescriptor,
  setCloseOnExec,
  writeFrame,
  writeFrameAsync,
} from "./native-host-bridge-transport.ts";
import {
  NativeHostWorkerRelayClient,
} from "./native-host-worker-relay-client.ts";
export class NativeHostBridgeClient {
  readonly databasePath: string;
  readonly claudeProfileObservation: NativeHostBridgeHello["claudeProfileObservation"];
  readonly codexProfileBootstrap: NativeHostBridgeHello["codexProfileBootstrap"];
  readonly codexProfileReady: boolean;
  readonly launchNonce: Uint8Array;
  readonly #descriptor: number;
  readonly #controlDescriptor: number;
  readonly #requestSequence = new NativeHostBridgeRequestSequence();
  readonly #controlRequestSequence = new NativeHostBridgeRequestSequence();
  readonly #workerRelay: NativeHostWorkerRelayClient;
  readonly #generationAdmission = new NativeWorkerGenerationAdmission();
  get hasWorkerGenerationCustody(): boolean { return this.#generationAdmission.hasCustody; }
  observeWorkerExecutionFailure(listener: (operation: NativeHostBridgeOperation) => void): () => void { return this.#generationAdmission.observeExecutionFailure(listener); }
  readonly #controlPending = new Map<bigint, {
    readonly operation: NativeHostBridgeOperation;
    readonly resolve: (body: Uint8Array) => void;
    readonly reject: (error: unknown) => void;
  }>();
  #controlWriteTail: Promise<void> = Promise.resolve();
  #controlReader: Promise<void> | undefined;
  #ready = false;
  #closed = false;
  #lifetimeEpoch = 1;
  readonly #closeListeners = new Set<(epoch: number) => void>();
  #parentClosureTimer: ReturnType<typeof setTimeout> | undefined;
  #parentClosureWaiter: Promise<void> | undefined;
  #parentClosureResolve: (() => void) | undefined;
  #parentClosureReject: ((error: unknown) => void) | undefined;

  private constructor(
    descriptor: number,
    controlDescriptor: number,
    hello: NativeHostBridgeHello,
  ) {
    this.#descriptor = descriptor;
    this.#controlDescriptor = controlDescriptor;
    this.databasePath = hello.databasePath;
    this.codexProfileBootstrap = hello.codexProfileBootstrap;
    this.claudeProfileObservation = hello.claudeProfileObservation;
    this.codexProfileReady = nativeHostCodexProfileReady(hello.codexProfileBootstrap);
    this.launchNonce = hello.launchNonce;
    this.#workerRelay = new NativeHostWorkerRelayClient(this);
  }

  static connect(
    descriptor = NATIVE_HOST_BRIDGE_FD,
    lockDescriptor = NATIVE_HOST_LOCK_FD,
    controlDescriptor = NATIVE_HOST_CONTROL_FD,
  ): NativeHostBridgeClient {
    try {
      setCloseOnExec(descriptor);
      setCloseOnExec(lockDescriptor);
      setCloseOnExec(controlDescriptor);
      const frame = readFrame(descriptor);
      if (
        frame.kind !== NativeHostBridgeKind.HELLO ||
        frame.requestId !== 0n ||
        frame.operation !== NativeHostBridgeOperation.NONE ||
        frame.status !== NativeHostBridgeStatus.OK
      ) {
        throw new NativeHostBridgeError("protocol");
      }
      const hello = decodeNativeHostBridgeHelloBody(frame.launchNonce, frame.body);
      if (hello.parentProcessId !== process.ppid || hello.childProcessId !== process.pid) {
        throw new NativeHostBridgeError("protocol");
      }
      const actual = lockIdentity(lockDescriptor);
      if (!equalLockIdentity(actual, hello.lockIdentity)) {
        throw new NativeHostBridgeError("protocol");
      }
      writeFrame(descriptor, {
      kind: NativeHostBridgeKind.HELLO_ACK,
      launchNonce: hello.launchNonce,
      requestId: 0n,
      operation: NativeHostBridgeOperation.NONE,
      status: NativeHostBridgeStatus.OK,
      body: encodeLockIdentity(actual),
      });
      // The inherited socket bounds protect bootstrap frame progress only. Long-running
      // ordinary Worker exchanges are governed by durable execution and interruption
      // deadlines; retaining SO_RCVTIMEO here would let a blocked FD3 read close the
      // independent FD5 terminal lane before trusted forced cleanup can finish.
      clearSocketTimeouts(descriptor);
      clearSocketTimeouts(controlDescriptor);
      return new NativeHostBridgeClient(descriptor, controlDescriptor, hello);
    } catch (error) {
      try { closeSync(descriptor); } catch {}
      try { closeSync(controlDescriptor); } catch {}
      throw error;
    }
  }

  request(
    operation: NativeHostBridgeOperation,
    body: Uint8Array<ArrayBufferLike> = new Uint8Array(),
  ): Uint8Array {
    if (isNativeHostControlOperation(operation)) {
      throw new NativeHostBridgeError("invalid");
    }
    return withNativeWorkerAdmission(this.#generationAdmission, operation, body,
      () => requestOn(this.#exchangeContext(), operation, body));
  }

  requestAsync(
    operation: NativeHostBridgeOperation,
    body: Uint8Array<ArrayBufferLike>,
  ): Promise<Uint8Array> {
    if (isNativeHostControlOperation(operation)) {
      return Promise.reject(new NativeHostBridgeError("invalid"));
    }
    return withNativeWorkerAdmissionAsync(this.#generationAdmission, operation, body,
      () => requestOnAsync(this.#exchangeContext(), operation, body));
  }

  controlRequest(operation: NativeHostBridgeOperation, body: Uint8Array): Promise<Uint8Array> {
    return withNativeWorkerAdmissionAsync(this.#generationAdmission, operation, body,
      () => this.#controlRequest(operation, body));
  }

  #controlRequest(
    operation: NativeHostBridgeOperation,
    body: Uint8Array<ArrayBufferLike>,
  ): Promise<Uint8Array> {
    if (!isNativeHostControlOperation(operation)) {
      return Promise.reject(new NativeHostBridgeError("invalid"));
    }
    if (this.#closed) return Promise.reject(new NativeHostBridgeError("closed"));
    let requestId: bigint;
    try {
      requestId = this.#controlRequestSequence.take();
    } catch {
      return Promise.reject(this.#failControl(new NativeHostBridgeError("protocol")));
    }
    const result = new Promise<Uint8Array>((resolve, reject) => {
      this.#controlPending.set(requestId, { operation, resolve, reject });
    });
    const priorWrite = this.#controlWriteTail;
    const writeRequest = async (): Promise<void> => {
      await priorWrite;
      if (this.#closed) throw new NativeHostBridgeError("closed");
      await writeFrameAsync(this.#controlDescriptor, {
        kind: NativeHostBridgeKind.REQUEST,
        launchNonce: this.launchNonce,
        requestId,
        operation,
        status: NativeHostBridgeStatus.OK,
        body,
      });
    };
    const written = writeRequest();
    this.#controlWriteTail = written.catch(() => {});
    void written.catch((error) => this.#failControl(error));
    this.#ensureControlReader();
    return result;
  }

  // A response can resolve the last pending request while its caller queues the
  // next request in the same microtask turn. Restarting only from controlRequest
  // can miss that handoff because the old reader promise has not run finally yet.
  #ensureControlReader(): void {
    if (this.#closed || this.#controlPending.size === 0 || this.#controlReader !== undefined) return;
    let reader!: Promise<void>;
    reader = this.#readControlResponses().finally(() => {
      if (this.#controlReader === reader) this.#controlReader = undefined;
      this.#ensureControlReader();
    });
    this.#controlReader = reader;
  }

  async #readControlResponses(): Promise<void> {
    try {
      while (!this.#closed && this.#controlPending.size !== 0) {
        const response = await readFrameAsync(this.#controlDescriptor);
        const pending = this.#controlPending.get(response.requestId);
        if (
          response.kind !== NativeHostBridgeKind.RESPONSE ||
          !equalBytes(response.launchNonce, this.launchNonce) ||
          pending === undefined ||
          response.operation !== pending.operation
        ) {
          throw new NativeHostBridgeError("protocol");
        }
        this.#controlPending.delete(response.requestId);
        const error = responseStatusError(response);
        if (error?.kind === "protocol") throw error;
        if (error === undefined) pending.resolve(response.body);
        else pending.reject(error);
      }
    } catch (error) {
      this.#failControl(error);
    }
  }

  #failControl(error: unknown): NativeHostBridgeError {
    const failure = error instanceof NativeHostBridgeError
      ? error
      : new NativeHostBridgeError("closed", { cause: error });
    this.close(failure);
    return failure;
  }

  #exchangeContext() {
    return { descriptor: this.#descriptor, launchNonce: this.launchNonce, sequence: this.#requestSequence,
      closed: () => this.#closed, ready: () => this.#ready, close: (error?: NativeHostBridgeError) => this.close(error),
      protocolFailure: () => this.protocolFailure() };
  }

  decodeBody<T>(body: Uint8Array, decode: (body: Uint8Array) => T): T {
    try {
      return decode(body);
    } catch {
      return this.protocolFailure();
    }
  }

  protocolFailure(): never {
    this.close();
    throw new NativeHostBridgeError("protocol");
  }

  close(error = new NativeHostBridgeError("closed")): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#stopParentClosureWatcher(error);
    this.#lifetimeEpoch += 1;
    try { closeSync(this.#descriptor); } catch {}
    try { closeSync(this.#controlDescriptor); } catch {}
    for (const pending of this.#controlPending.values()) pending.reject(error);
    this.#controlPending.clear();
    for (const listener of this.#closeListeners) {
      try { listener(this.#lifetimeEpoch); } catch {}
    }
  }

  get lifetimeEpoch(): number { return this.#lifetimeEpoch; }

  observeClose(listener: (epoch: number) => void): () => void {
    this.#closeListeners.add(listener);
    return () => { this.#closeListeners.delete(listener); };
  }

  assertOwnership(): void {
    const body = this.request(NativeHostBridgeOperation.ASSERT_OWNERSHIP);
    if (body.byteLength !== 0) this.protocolFailure();
  }

  localOwnerBootstrapKey(): NativeHostLocalOwnerBootstrapKey {
    return this.decodeBody(
      this.request(NativeHostBridgeOperation.LOCAL_OWNER_BOOTSTRAP_KEY),
      decodeNativeHostLocalOwnerBootstrapKeyBody,
    );
  }

  /**
   * Reads the runtime's sealed installed-Codex evidence.
   *
   * Synchronous like the other evidence-only operations: it takes no arguments, and after the
   * first success the supervisor replays sealed bytes without probing anything, so there is no
   * work here worth an async boundary. The strict decoder is the only way this body is read —
   * an unavailable installation surfaces as `unavailable` and a probe that produced
   * untrustworthy evidence as `provider-failure`, and neither is silently turned into a
   * partially-decoded result.
   */
  codexPreflight(): NativeHostCodexPreflightEvidence {
    return this.decodeBody(
      this.request(NativeHostBridgeOperation.CODEX_PREFLIGHT),
      decodeNativeHostCodexPreflightEvidenceBody,
    );
  }

  claudeCodePreflight(): NativeHostClaudeCodePreflightEvidence {
    return this.decodeBody(this.request(NativeHostBridgeOperation.CLAUDE_CODE_PREFLIGHT), decodeNativeHostClaudeCodePreflightEvidenceBody);
  }

  /** Relays one exact generated protobuf body without decoding or re-encoding it. */
  workerStart(
    generation: bigint,
    body: Uint8Array<ArrayBufferLike>,
    launchProfile = WorkerLaunchProfile.NONE,
    installedProviderSealSha256?: Uint8Array<ArrayBufferLike>,
  ): Promise<Uint8Array> {
    return this.#workerRelay.start(
      generation,
      body,
      launchProfile,
      installedProviderSealSha256 === undefined
        ? undefined
        : {
            provider: launchProfile === WorkerLaunchProfile.CLAUDE_CODE_PERSISTENT_DEFAULT_V1
              ? "anthropic.claude-code"
              : "openai.codex-app-server",
            sha256: installedProviderSealSha256,
          },
    );
  }

  /**
   * Advances the sole active Worker generation. An empty success response is the
   * terminal acknowledgement; non-empty responses remain opaque protobuf bytes.
   */
  workerAdvance(body: Uint8Array<ArrayBufferLike>): Promise<Uint8Array> {
    return this.#workerRelay.advance(body);
  }

  /** Delivers generated interruption over the independent FD5 control channel. */
  workerInterrupt(
    generation: bigint,
    body: Uint8Array<ArrayBufferLike>,
  ): Promise<Uint8Array> {
    return this.#workerRelay.interrupt(generation, body);
  }

  /** Delivers the terminal Host acknowledgement and requires clean Worker exit. */
  workerFinish(body: Uint8Array<ArrayBufferLike>): Promise<Uint8Array> {
    return this.#workerRelay.finish(body);
  }

  /** Requests trusted native process-group reap proof on the independent lane. */
  workerForceCleanup(
    generation: bigint,
    interruptionSha256: Uint8Array<ArrayBufferLike>,
  ): Promise<Uint8Array> {
    return this.#workerRelay.forceCleanup(generation, interruptionSha256);
  }

  /** Queries a distinct trusted generation-absence receipt on the control lane. */
  workerProveAbsence(generation: bigint): Promise<Uint8Array> {
    return this.#workerRelay.proveAbsence(generation);
  }

  /** Reaps one durably cancelled recovery successor on the independent lane. */
  workerRecoverySuccessorTeardown(
    generation: bigint,
    cancellationRequestSha256: Uint8Array<ArrayBufferLike>,
  ): Promise<Uint8Array> {
    return this.#workerRelay.teardownRecoverySuccessor(
      generation,
      cancellationRequestSha256,
    );
  }

  /** Launches one cleanup-only Worker child without allocating an execution generation. */
  workerProviderCleanup(body: Uint8Array<ArrayBufferLike>): Promise<Uint8Array> {
    requireNativeHostProviderCleanupBody(body);
    return this.requestAsync(
      NativeHostBridgeOperation.WORKER_PROVIDER_CLEANUP,
      body,
    );
  }

  /** Aborts the sole active Worker generation with an exact generated body. */
  workerAbort(body: Uint8Array<ArrayBufferLike>): Uint8Array {
    return this.#workerRelay.abort(body);
  }

  sendReady(): void {
    if (this.#ready) this.protocolFailure();
    try {
      writeFrame(this.#descriptor, {
      kind: NativeHostBridgeKind.READY,
      launchNonce: this.launchNonce,
      requestId: 0n,
      operation: NativeHostBridgeOperation.NONE,
      status: NativeHostBridgeStatus.OK,
      body: new Uint8Array(),
      });
      this.#ready = true;
    } catch (error) {
      this.close();
      throw error;
    }
  }

  /** Best-effort terminal readiness withdrawal after a post-READY fatal failure. */
  sendFatal(): void {
    if (this.#closed) return;
    if (!this.#ready) this.protocolFailure();
    try {
      writeFrame(this.#descriptor, {
        kind: NativeHostBridgeKind.FATAL,
        launchNonce: this.launchNonce,
        requestId: 0n,
        operation: NativeHostBridgeOperation.NONE,
        status: NativeHostBridgeStatus.FAILURE,
        body: new Uint8Array(),
      });
    } finally {
      this.close();
    }
  }

  waitForParentClosure(): void {
    if (!this.#ready) this.protocolFailure();
    clearSocketTimeouts(this.#descriptor);
    clearSocketTimeouts(this.#controlDescriptor);
    this.waitForEOF();
  }

  /**
   * Waits for HostAgent capability withdrawal without blocking Bun's event
   * loop, so a production WebSocket listener can remain responsive until the
   * parent actually closes FD3.
   */
  async waitForParentClosureAsync(): Promise<void> {
    if (!this.#ready) this.protocolFailure();
    if (this.#closed) throw new NativeHostBridgeError("closed");
    if (this.#parentClosureWaiter) return this.#parentClosureWaiter;
    // connect() already cleared bootstrap timeouts. Reapplying socket options after
    // peer closure can fail before the non-consuming watcher observes EOF.
    this.#parentClosureWaiter = new Promise<void>((resolve, reject) => {
      this.#parentClosureResolve = resolve;
      this.#parentClosureReject = reject;
    });
    const waiter = this.#parentClosureWaiter;
    const poll = (): void => {
      if (this.#closed) return;
      try {
        const state = pollDescriptor(this.#descriptor);
        if (state === "closed") {
          this.#stopParentClosureWatcher();
          this.close();
          return;
        }
        if (state === "error") {
          const error = new NativeHostBridgeError("native-addon");
          this.#stopParentClosureWatcher(error);
          this.close(error);
          return;
        }
      } catch (error) {
        const failure = error instanceof NativeHostBridgeError
          ? error : new NativeHostBridgeError("native-addon", { cause: error });
        this.#stopParentClosureWatcher(failure);
        this.close(failure);
        return;
      }
      this.#parentClosureTimer = setTimeout(poll, 100);
    };
    poll();
    return waiter;
  }

  #stopParentClosureWatcher(error?: unknown): void {
    if (this.#parentClosureTimer !== undefined) clearTimeout(this.#parentClosureTimer);
    this.#parentClosureTimer = undefined;
    const resolve = this.#parentClosureResolve;
    const reject = this.#parentClosureReject;
    this.#parentClosureResolve = undefined;
    this.#parentClosureReject = undefined;
    this.#parentClosureWaiter = undefined;
    if (error === undefined) resolve?.();
    else reject?.(error);
  }

  private waitForEOF(): void {
    const sentinel = new Uint8Array(1);
    const count = readSync(this.#descriptor, sentinel, 0, 1, null);
    if (count !== 0) this.protocolFailure();
    this.close();
  }
}
