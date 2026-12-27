import { ObservationEvidenceKind as E } from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import type { ObservationSubmissionReceipt } from "./observation-submission-protocol.ts";
import type { JsonRpcNotification } from "./codex-app-server-protocol.ts";
import { WorkerRuntimeError } from "./production-runtime.ts";
import { CodexAppServerUnixTransport } from "./codex-app-server-unix-transport.ts";
import { CODEX_OBSERVATION_PROVIDER_REF, codexObservationKey, codexStatusEvidence, normalizeCodexThread, validCodexSessionRef, validateCodexObservationShape } from "./codex-app-server-observer-normalize.ts";

const notificationShapes: Record<string, string> = {
  "thread/started": "ThreadStartedNotification",
  "thread/status/changed": "ThreadStatusChangedNotification",
  "thread/queue/changed": "ThreadQueueChangedNotification",
  "turn/started": "TurnStartedNotification",
  "turn/completed": "TurnCompletedNotification",
  "item/started": "ItemStartedNotification",
  "item/completed": "ItemCompletedNotification",
  "thread/closed": "ThreadClosedNotification",
  "thread/archived": "ThreadArchivedNotification",
};

/** One explicitly attached connection. Reconnect requires a fresh observer/epoch. */
export class CodexAppServerObserver {
  private readonly transport: CodexAppServerUnixTransport;
  private readonly threads = new Map<string, NonNullable<ReturnType<typeof normalizeCodexThread>>>();
  private readonly excluded = new Set<string>();
  private readonly notifications: JsonRpcNotification[] = [];
  private notificationSequence = 0;
  private started = false;
  private stopped = false;
  private ready = false;

  constructor(private readonly options: {
    endpoint: string;
    sourceUid: string;
    connectionEpoch: string;
    cwd?: string | string[];
    sourceKinds?: string[];
    onReceipt: (receipt: ObservationSubmissionReceipt) => void;
    onState?: (state: "connecting" | "connected" | "disconnected" | "unavailable", error?: WorkerRuntimeError) => void;
    onDrop?: (error: WorkerRuntimeError) => void;
  }) {
    if (!/^[^\p{Cc}]{1,1024}$/u.test(options.connectionEpoch) ||
        !/^obr_[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$/u.test(options.sourceUid)) {
      throw new WorkerRuntimeError("CODEX_OBSERVATION_INVALID_OPTIONS");
    }
    validateCodexObservationShape("ThreadListParams", this.listFilters());
    this.transport = new CodexAppServerUnixTransport({
      endpoint: options.endpoint,
      onNotification: message => {
        // Unknown notifications neither consume a sequence nor touch state.
        if (!Object.hasOwn(notificationShapes, message.method) || this.stopped) return;
        if (!this.ready) {
          if (this.notifications.length >= 256) throw new WorkerRuntimeError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
          this.notifications.push(message);
        } else this.consume(message);
      },
      onClose: error => {
        const state = this.stopped || this.ready ? "disconnected" : "unavailable";
        this.stopped = true;
        this.notifications.length = 0;
        this.threads.clear();
        this.excluded.clear();
        this.options.onState?.(state, error);
      },
    });
  }

  async start(): Promise<void> {
    if (this.started || this.stopped) throw new WorkerRuntimeError("CODEX_OBSERVATION_TRANSPORT_CLOSED");
    this.started = true;
    this.options.onState?.("connecting");
    const deadline = Date.now() + 5000;
    try {
      await this.transport.connect();
      this.ensureRunning();
      const remainingMs = deadline - Date.now();
      if (remainingMs < 1) throw new WorkerRuntimeError("HARNESS_HANDSHAKE_TIMEOUT");
      const initialized = await this.transport.request("initialize", {
        clientInfo: { name: "spaceskit", title: "Spaceskit Worker", version: "0.1.0" },
        capabilities: { experimentalApi: false, requestAttestation: false },
      }, remainingMs);
      validateCodexObservationShape("InitializeResponse", initialized);
      this.ensureRunning();
      this.transport.notify("initialized");
      await this.sweep();
      this.ensureRunning();
      this.ready = true;
      for (const message of this.notifications.splice(0)) {
        this.ensureRunning();
        this.consume(message);
      }
      this.ensureRunning();
      this.options.onState?.("connected");
    } catch (error) {
      const failure = error instanceof WorkerRuntimeError ? error : new WorkerRuntimeError("HARNESS_PROTOCOL_MALFORMED");
      this.transport.close(failure);
      throw failure;
    }
  }

  stop(): void { this.stopped = true; this.transport.close(); }
  dispose(): void { this.stop(); }

  private ensureRunning(): void {
    if (this.stopped) throw new WorkerRuntimeError("CODEX_OBSERVATION_TRANSPORT_CLOSED");
  }

  private listFilters() {
    return {
      archived: false, limit: 50,
      // Avoid provider-side scan/repair while observing persisted metadata.
      useStateDbOnly: true,
      ...(this.options.cwd === undefined ? {} : { cwd: this.options.cwd }),
      ...(this.options.sourceKinds === undefined ? {} : { sourceKinds: this.options.sourceKinds }),
    };
  }

  private async pages(method: "thread/loaded/list" | "thread/list", consume: (row: unknown) => void): Promise<void> {
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 4; page++) {
      this.ensureRunning();
      const response = await this.transport.request(method, {
        ...(method === "thread/list" ? this.listFilters() : { limit: 50 }),
        ...(cursor === undefined ? {} : { cursor }),
      });
      this.ensureRunning();
      if (typeof response !== "object" || response === null || Array.isArray(response)) throw new WorkerRuntimeError("HARNESS_PROTOCOL_MALFORMED");
      const value = response as Record<string, unknown>;
      if (!Array.isArray(value.data) || value.data.length > 50) throw new WorkerRuntimeError("HARNESS_PROTOCOL_MALFORMED");
      // Validate rows separately so invalid session refs can be dropped with a reason.
      validateCodexObservationShape(method === "thread/list" ? "ThreadListResponse" : "ThreadLoadedListResponse", { ...value, data: [] });
      for (const row of value.data) consume(row);
      const next = value.nextCursor;
      if (next === null || next === undefined) return;
      if (typeof next !== "string" || next.length === 0 || Buffer.byteLength(next) > 4096) throw new WorkerRuntimeError("HARNESS_PROTOCOL_MALFORMED");
      if (cursors.has(next)) throw new WorkerRuntimeError("CODEX_OBSERVATION_REPEATED_CURSOR");
      cursors.add(next);
      cursor = next;
    }
    throw new WorkerRuntimeError("CODEX_OBSERVATION_PAGE_LIMIT");
  }

  private async sweep(): Promise<void> {
    const loaded = new Set<string>();
    await this.pages("thread/loaded/list", row => {
      if (typeof row !== "string") throw new WorkerRuntimeError("HARNESS_PROTOCOL_MALFORMED");
      if (this.acceptRef(row)) loaded.add(row);
    });
    const seen = new Set<string>();
    await this.pages("thread/list", value => {
      const thread = this.remember(value);
      if (typeof value === "object" && value !== null && "id" in value && typeof value.id === "string") seen.add(value.id);
      if (thread && loaded.has(thread.providerSessionRef)) this.sweepReceipt(thread);
    });
    // At most 200 metadata reads, bounded by the four loaded-list pages above.
    for (const providerSessionRef of loaded) {
      if (seen.has(providerSessionRef)) continue;
      const result = await this.transport.request("thread/read", { threadId: providerSessionRef, includeTurns: false });
      this.ensureRunning();
      const response = validateCodexObservationShape("ThreadReadResponse", result);
      if ((response.thread as { id: string }).id !== providerSessionRef) throw new WorkerRuntimeError("HARNESS_PROTOCOL_MALFORMED");
      const thread = this.remember(response.thread);
      if (thread) this.sweepReceipt(thread);
    }
  }

  private remember(value: unknown) {
    const thread = normalizeCodexThread(value, this.options.onDrop);
    const providerSessionRef = thread?.providerSessionRef ?? (value as { id?: unknown } | null)?.id;
    if (typeof providerSessionRef !== "string" || !validCodexSessionRef(providerSessionRef)) return null;
    if (!this.threads.has(providerSessionRef) && !this.excluded.has(providerSessionRef) && this.threads.size + this.excluded.size >= 400) throw new WorkerRuntimeError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
    const cwd = this.options.cwd;
    const sources = this.options.sourceKinds;
    const matches = thread && (cwd === undefined || (Array.isArray(cwd) ? cwd.includes(thread.cwd) : cwd === thread.cwd)) &&
      (!sources?.length || sources.includes(typeof thread.source === "string" ? thread.source : "unknown"));
    if (!matches) {
      this.threads.delete(providerSessionRef);
      this.excluded.add(providerSessionRef);
      return null;
    }
    this.excluded.delete(providerSessionRef);
    this.threads.set(providerSessionRef, thread);
    return thread;
  }

  private sweepReceipt(thread: NonNullable<ReturnType<typeof normalizeCodexThread>>): void {
    if (thread.evidenceKind !== null) this.emit(thread, thread.evidenceKind, [String(thread.updatedAt)]);
  }

  private consume(message: JsonRpcNotification): void {
    const params = validateCodexObservationShape(notificationShapes[message.method]!, message.params);
    const sequence = ++this.notificationSequence;
    let thread: ReturnType<typeof normalizeCodexThread> | undefined;
    if (message.method === "thread/started") thread = this.remember(params.thread);
    else {
      if (!this.acceptRef(params.threadId)) return;
      thread = this.threads.get(params.threadId);
    }
    // Unknown sessions have no reliable source; await a full thread row before reporting.
    if (!thread) return;
    let evidence: E | null = null;
    let correlation: string | undefined;
    switch (message.method) {
      case "thread/started": evidence = E.SESSION_STARTED; break;
      case "thread/status/changed": evidence = codexStatusEvidence(params.status); break;
      case "turn/started":
      case "turn/completed":
        evidence = message.method === "turn/started" ? E.INPUT_SUBMITTED : E.RESPONSE_STOPPED;
        correlation = (params.turn as { id: string }).id;
        break;
      case "item/started": {
        const item = params.item as Record<string, unknown>;
        // 0.153.4 represents async user-input requests as agentMessage.questions.
        // Approval requests are server requests, declined by the transport.
        if (item.type === "agentMessage" && Array.isArray(item.questions) && item.questions.length > 0) evidence = E.PERMISSION_REQUESTED;
        correlation = item.id as string;
        break;
      }
      case "thread/closed":
      case "thread/archived": evidence = E.SESSION_ENDED; break;
    }
    if (evidence !== null) this.emit(thread, evidence, correlation === undefined ? [this.options.connectionEpoch, String(sequence)] : [correlation]);
  }

  private acceptRef(value: unknown): value is string {
    if (validCodexSessionRef(value)) return true;
    this.options.onDrop?.(new WorkerRuntimeError("CODEX_OBSERVATION_SESSION_REF_INVALID"));
    return false;
  }

  private emit(thread: NonNullable<ReturnType<typeof normalizeCodexThread>>, evidenceKind: E, suffix: string[]): void {
    this.ensureRunning();
    this.options.onReceipt({
      sourceUid: this.options.sourceUid, providerRef: CODEX_OBSERVATION_PROVIDER_REF,
      providerSessionRef: thread.providerSessionRef, evidenceKind,
      reportedLaunchClassification: thread.reportedLaunchClassification,
      idempotencyKey: codexObservationKey([thread.providerSessionRef, String(evidenceKind), ...suffix]),
    });
  }
}
