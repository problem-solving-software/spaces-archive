import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Database } from "bun:sqlite";
import type { MessageShape } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import type { Bridge, BoardEvent } from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import { BoardEventSchema, BridgeSchema } from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import type { StreamRef } from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  type BridgeAuthority,
  type BridgeDeliveryLeaseIssuer,
  type BridgeEventSource,
  type BridgeLifecycleEventSink,
  type BridgeServiceLimits,
  BridgeTransitionError,
  BridgeValidationError,
  type IdempotencyRow,
  type LifecycleOutboxRow,
  type MutationListener,
  type StoredBridgeRow,
} from "./bridge-service-contracts.ts";
import {
  decodeBridge,
  encodeSequence,
  backoffDelay,
  bridgeDeliveryStateEvent,
  requireUid,
  timestampOptionalMillis,
  validateLimits,
} from "./bridge-service-support.ts";
import {
  auditDeliveryLeases,
  auditStoredRows,
} from "./bridge-service-storage-audit.ts";

export class BridgeServiceBase {
  protected readonly database: Database;
  protected readonly source: BridgeEventSource;
  protected readonly authority: BridgeAuthority;
  protected readonly clock: () => Date;
  protected readonly allocateBridgeUid: () => string;
  protected readonly cursorKey: Uint8Array;
  protected readonly serviceLimits: BridgeServiceLimits;
  protected readonly leaseIssuer: BridgeDeliveryLeaseIssuer;
  protected readonly lifecycleEvents: BridgeLifecycleEventSink;
  protected readonly mutationListeners = new Set<MutationListener>();

  constructor(
    path: string,
    options: {
      readonly source: BridgeEventSource;
      readonly authority: BridgeAuthority;
      readonly clock?: () => Date;
      readonly allocateBridgeUid: () => string;
      readonly cursorKey: Uint8Array;
      readonly limits: BridgeServiceLimits;
      readonly leaseIssuer: BridgeDeliveryLeaseIssuer;
      readonly lifecycleEvents: BridgeLifecycleEventSink;
    },
  ) {
    validateLimits(options.limits);
    if (options.cursorKey.byteLength < 32) {
      throw new TypeError("Bridge cursor key must contain at least 32 bytes");
    }
    this.source = options.source;
    this.authority = options.authority;
    this.clock = options.clock ?? (() => new Date());
    this.allocateBridgeUid = options.allocateBridgeUid;
    this.cursorKey = new Uint8Array(options.cursorKey);
    this.serviceLimits = { ...options.limits };
    this.leaseIssuer = options.leaseIssuer;
    this.lifecycleEvents = options.lifecycleEvents;
    this.database = new Database(path, { create: true, strict: true });
    this.database.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS bridge_records (
        bridge_uid TEXT PRIMARY KEY,
        space_uid TEXT NOT NULL,
        state INTEGER NOT NULL,
        acknowledged_seq BLOB,
        retry_not_before_ms INTEGER,
        message BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS bridge_records_space_uid
        ON bridge_records(space_uid, bridge_uid);
      CREATE INDEX IF NOT EXISTS bridge_records_delivery
        ON bridge_records(state, retry_not_before_ms, bridge_uid);
      CREATE TABLE IF NOT EXISTS bridge_idempotency (
        principal_uid TEXT NOT NULL,
        method TEXT NOT NULL,
        target_uid TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_sha256 BLOB NOT NULL,
        response BLOB NOT NULL,
        PRIMARY KEY(principal_uid, method, target_uid, idempotency_key)
      );
      CREATE TABLE IF NOT EXISTS bridge_lifecycle_outbox (
        event_uid TEXT PRIMARY KEY,
        space_uid TEXT NOT NULL,
        emitted_at_ms INTEGER NOT NULL,
        participant_uid TEXT,
        event BLOB NOT NULL,
        published INTEGER NOT NULL DEFAULT 0 CHECK(published IN (0, 1))
      );
      CREATE TABLE IF NOT EXISTS bridge_execution_leases (
        execution_lease_uid TEXT PRIMARY KEY,
        bridge_uid TEXT NOT NULL,
        source_scope_uid TEXT NOT NULL,
        source_kind INTEGER NOT NULL,
        source_seq BLOB NOT NULL,
        bridge_revision_count BLOB NOT NULL,
        acknowledged_seq BLOB,
        state INTEGER NOT NULL,
        message BLOB NOT NULL,
        invocation BLOB NOT NULL,
        consumed_at BLOB,
        worker_generation BLOB UNIQUE,
        FOREIGN KEY(bridge_uid) REFERENCES bridge_records(bridge_uid)
      );
      CREATE INDEX IF NOT EXISTS bridge_execution_leases_subject
        ON bridge_execution_leases(bridge_uid, source_seq, state);
      CREATE TABLE IF NOT EXISTS bridge_execution_completions (
        execution_lease_uid TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL,
        request_sha256 BLOB NOT NULL,
        request BLOB NOT NULL,
        result_sha256 BLOB NOT NULL,
        response BLOB NOT NULL,
        FOREIGN KEY(execution_lease_uid)
          REFERENCES bridge_execution_leases(execution_lease_uid)
      );
      CREATE TABLE IF NOT EXISTS bridge_worker_generation_state (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        next_generation BLOB NOT NULL
      );
      INSERT OR IGNORE INTO bridge_worker_generation_state(singleton, next_generation)
        VALUES (1, X'0000000000000001');
    `);
    auditStoredRows(this.database);
    auditDeliveryLeases(this.database);
    this.flushLifecycleOutbox();
  }

  close(): void {
    this.mutationListeners.clear();
    this.database.close(false);
  }

  observeMutations(listener: MutationListener): () => void {
    this.mutationListeners.add(listener);
    return () => this.mutationListeners.delete(listener);
  }

  observeSource(listener: (stream: StreamRef) => void): (() => void) | undefined {
    return this.source.observe?.(listener);
  }

  limits(): BridgeServiceLimits { return { ...this.serviceLimits }; }
  protected requiredBridge(bridgeUid: string): Bridge {
    requireUid(bridgeUid, "brg", "bridge_uid");
    const row = this.database.query(
      "SELECT message FROM bridge_records WHERE bridge_uid = ?",
    ).get(bridgeUid) as StoredBridgeRow | null;
    if (row === null) throw new BridgeTransitionError("not_found");
    return decodeBridge(row);
  }

  protected insertBridge(bridge: Bridge): void {
    this.database.query(
      `INSERT INTO bridge_records(
         bridge_uid, space_uid, state, acknowledged_seq, retry_not_before_ms, message
       ) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      bridge.bridgeUid,
      bridge.spaceUid,
      bridge.state,
      bridge.acknowledgedSeq === undefined ? null : encodeSequence(bridge.acknowledgedSeq),
      timestampOptionalMillis(bridge.retryNotBeforeAt),
      toBinary(BridgeSchema, bridge),
    );
  }

  protected replaceBridge(bridge: Bridge): void {
    const result = this.database.query(
      `UPDATE bridge_records SET
         space_uid = ?, state = ?, acknowledged_seq = ?, retry_not_before_ms = ?, message = ?
       WHERE bridge_uid = ?`,
    ).run(
      bridge.spaceUid,
      bridge.state,
      bridge.acknowledgedSeq === undefined ? null : encodeSequence(bridge.acknowledgedSeq),
      timestampOptionalMillis(bridge.retryNotBeforeAt),
      toBinary(BridgeSchema, bridge),
      bridge.bridgeUid,
    );
    if (result.changes !== 1) throw new BridgeTransitionError("not_found");
  }

  protected replay<ResponseSchema extends Parameters<typeof fromBinary>[0]>(
    principalUid: string,
    method: string,
    targetUid: string,
    idempotencyKey: string,
    requestBytes: Uint8Array,
    responseSchema: ResponseSchema,
  ): MessageShape<ResponseSchema> | undefined {
    const row = this.database.query(
      `SELECT request_sha256, response FROM bridge_idempotency
       WHERE principal_uid = ? AND method = ? AND target_uid = ? AND idempotency_key = ?`,
    ).get(principalUid, method, targetUid, idempotencyKey) as IdempotencyRow | null;
    if (row === null) return undefined;
    const digest = createHash("sha256").update(requestBytes).digest();
    if (!Buffer.from(row.request_sha256).equals(digest)) {
      throw new BridgeValidationError("IdempotencyConflict");
    }
    return fromBinary(responseSchema, row.response);
  }

  protected recordReplay<ResponseSchema extends Parameters<typeof toBinary>[0]>(
    principalUid: string,
    method: string,
    targetUid: string,
    idempotencyKey: string,
    requestBytes: Uint8Array,
    responseSchema: ResponseSchema,
    response: MessageShape<ResponseSchema>,
  ): void {
    this.database.query(
      `INSERT INTO bridge_idempotency(
         principal_uid, method, target_uid, idempotency_key, request_sha256, response
       ) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      principalUid,
      method,
      targetUid,
      idempotencyKey,
      createHash("sha256").update(requestBytes).digest(),
      toBinary(responseSchema, response),
    );
  }

  protected queueLifecycleEvent(
    eventUid: string,
    spaceUid: string,
    event: BoardEvent,
    participantUid: string | undefined,
    emittedAt: Date,
  ): void {
    this.database.query(
      `INSERT INTO bridge_lifecycle_outbox(
         event_uid, space_uid, emitted_at_ms, participant_uid, event, published
       ) VALUES (?, ?, ?, ?, ?, 0)`,
    ).run(
      eventUid,
      spaceUid,
      emittedAt.getTime(),
      participantUid ?? null,
      toBinary(BoardEventSchema, event),
    );
  }

  protected flushLifecycleOutbox(): void {
    const rows = this.database.query(
      `SELECT event_uid, space_uid, emitted_at_ms, participant_uid, event
       FROM bridge_lifecycle_outbox WHERE published = 0 ORDER BY rowid`,
    ).all() as LifecycleOutboxRow[];
    for (const row of rows) {
      try {
        this.lifecycleEvents.append(
          row.event_uid,
          row.space_uid,
          fromBinary(BoardEventSchema, row.event),
          row.participant_uid ?? undefined,
          new Date(row.emitted_at_ms),
        );
        this.database.query(
          "UPDATE bridge_lifecycle_outbox SET published = 1 WHERE event_uid = ?",
        ).run(row.event_uid);
      } catch {
        return;
      }
    }
  }

  protected advanceInsideTransaction(
    current: Bridge,
    seq: bigint,
    acknowledged: boolean,
  ): Bridge {
    const now = this.clock();
    const failures = acknowledged ? 0 : current.consecutiveFailureCount + 1;
    const retryAt = acknowledged
      ? undefined
      : new Date(now.getTime() + backoffDelay(
        failures,
        this.serviceLimits.backoffInitialMs,
        this.serviceLimits.backoffMaxMs,
      ));
    const updated = create(BridgeSchema, {
      ...current,
      ...(acknowledged ? { acknowledgedSeq: seq } : {}),
      consecutiveFailureCount: failures,
      retryNotBeforeAt: retryAt === undefined ? undefined : timestampFromDate(retryAt),
      updatedAt: timestampFromDate(now),
    });
    this.replaceBridge(updated);
    if (!acknowledged) {
      this.queueLifecycleEvent(
        `bridge-delivery/${updated.bridgeUid}/${seq}/${updated.consecutiveFailureCount}`,
        updated.spaceUid,
        bridgeDeliveryStateEvent(updated, seq, "delivery_failed"),
        undefined,
        now,
      );
    }
    return updated;
  }

  protected notify(bridgeUid: string): void {
    for (const listener of this.mutationListeners) {
      try { listener(bridgeUid); } catch { /* committed truth is authoritative */ }
    }
  }
}
