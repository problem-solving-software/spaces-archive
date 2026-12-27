import { Database } from "bun:sqlite";
import { ensureObservationSchema } from "./durable-observation-schema.ts";
import { createHash } from "node:crypto";
import { clone, create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { TimestampSchema, type Timestamp } from "@bufbuild/protobuf/wkt";
import {
  ObservationEvidenceKind,
  ReportedLaunchClassification,
  ObservedHumanNeedSchema,
  ObservedSessionSchema,
  type ObservedSession,
} from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import { validUid } from "./host-router-support.ts";

export interface ObservationStoreOptions {
  readonly path: string;
  readonly assertExclusiveHostOwnership: () => void;
  readonly uid: (prefix: "obs" | "obr") => string;
  readonly clock?: () => Date;
  readonly authorizeSourceMutation: (action: "register-source" | "revoke-source") => boolean;
}

export interface ObservationSource {
  readonly observationSourceUid: string;
  readonly ownerPrincipalUid: string;
  readonly providerRef: string;
  readonly revoked: boolean;
}

export interface ObservationReceipt {
  readonly observedSessionUid: string;
  readonly receivedAt: Timestamp;
  readonly replay: boolean;
}

export interface ObservationInput {
  readonly observationSourceUid: string;
  readonly idempotencyKey: string;
  readonly providerSessionRef: string;
  readonly evidenceKind: ObservationEvidenceKind;
  readonly reportedLaunchClassification: ReportedLaunchClassification;
}

const MAX_SOURCES = 16;
const MAX_SESSIONS = 1024;
const MAX_RECEIPTS = 4096;
const encoder = new TextEncoder();
const printableAscii = /^[\x20-\x7e]+$/;
const evidenceKinds = new Set<number>([
  ObservationEvidenceKind.SESSION_STARTED, ObservationEvidenceKind.INPUT_SUBMITTED,
  ObservationEvidenceKind.PERMISSION_REQUESTED, ObservationEvidenceKind.IDLE_PROMPT,
  ObservationEvidenceKind.RESPONSE_STOPPED, ObservationEvidenceKind.SESSION_ENDED,
]);

function fail(message: string): never { throw new TypeError(message); }
function bytes(value: string): number { return encoder.encode(value).byteLength; }
function validateInput(input: ObservationInput): void {
  if (!validUid(input.observationSourceUid, "obr")) fail("invalid observation source");
  if (!printableAscii.test(input.idempotencyKey) || bytes(input.idempotencyKey) > 128) fail("invalid idempotency key");
  if (bytes(input.providerSessionRef) === 0 || bytes(input.providerSessionRef) > 1024 || /\p{Cc}/u.test(input.providerSessionRef)) fail("invalid provider session reference");
  if (!evidenceKinds.has(input.evidenceKind)) fail("invalid observation evidence kind");
  if (!Number.isInteger(input.reportedLaunchClassification) ||
      input.reportedLaunchClassification < ReportedLaunchClassification.UNKNOWN ||
      input.reportedLaunchClassification > ReportedLaunchClassification.AUTOMATION) {
    fail("invalid reported launch classification");
  }
}

function validateSourceRegistration(ownerPrincipalUid: string, providerRef: string): void {
  if (!validUid(ownerPrincipalUid, "pri") || providerRef.length === 0 ||
      bytes(providerRef) > 256 || /\p{Cc}/u.test(providerRef)) {
    fail("invalid source registration");
  }
}

function digest(input: ObservationInput): Uint8Array {
  return new Uint8Array(createHash("sha256").update(`${input.observationSourceUid}\0${input.idempotencyKey}\0${input.providerSessionRef}\0${input.evidenceKind}\0${input.reportedLaunchClassification}`).digest());
}

/**
 * Receipts stored before launch classification existed were digested over four fields. An exact
 * retry of such a receipt can only arrive as UNKNOWN (the transitional version-1 mapping), so
 * that digest form is honoured for UNKNOWN retries only; any known classification still conflicts.
 */
function legacyDigest(input: ObservationInput): Uint8Array | undefined {
  if (normalizedClassification(input.reportedLaunchClassification) !== ReportedLaunchClassification.UNKNOWN) return undefined;
  return new Uint8Array(createHash("sha256").update(`${input.observationSourceUid}\0${input.idempotencyKey}\0${input.providerSessionRef}\0${input.evidenceKind}`).digest());
}

function normalizedClassification(value: ReportedLaunchClassification): ReportedLaunchClassification {
  return value === ReportedLaunchClassification.UNSPECIFIED ? ReportedLaunchClassification.UNKNOWN : value;
}

function joinClassification(left: ReportedLaunchClassification, right: ReportedLaunchClassification): ReportedLaunchClassification {
  const normalizedLeft = normalizedClassification(left);
  if (normalizedLeft === ReportedLaunchClassification.CONFLICTING || normalizedLeft === right) return normalizedLeft;
  if (normalizedLeft === ReportedLaunchClassification.UNKNOWN) return right;
  if (right === ReportedLaunchClassification.UNKNOWN) return normalizedLeft;
  return ReportedLaunchClassification.CONFLICTING;
}

function laterTimestamp(left: Timestamp | undefined, right: Timestamp): Timestamp {
  if (left === undefined || left.seconds < right.seconds || (left.seconds === right.seconds && left.nanos < right.nanos)) {
    return clone(TimestampSchema, right);
  }
  return left;
}

function hostTimestamp(clock: () => Date): Timestamp {
  const milliseconds = clock().getTime();
  if (!Number.isSafeInteger(milliseconds)) fail("invalid Host clock");
  const seconds = Math.floor(milliseconds / 1000);
  const remainder = milliseconds - seconds * 1000;
  if (seconds < -62_135_596_800 || seconds > 253_402_300_799) fail("invalid Host clock");
  return create(TimestampSchema, { seconds: BigInt(seconds), nanos: remainder * 1_000_000 });
}

export class DurableObservationStore {
  private readonly database: Database;
  private readonly clock: () => Date;
  private closed = false;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly options: ObservationStoreOptions) {
    if (options.path.length === 0) throw new TypeError("observation database path must not be empty");
    options.assertExclusiveHostOwnership();
    const database = new Database(options.path, { create: true, strict: true });
    this.database = database;
    this.clock = options.clock ?? (() => new Date());
    try {
      ensureObservationSchema(database);
      database.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;");
    } catch (error) {
      database.close(false);
      throw error;
    }
  }

  close(): void { if (!this.closed) { this.closed = true; this.listeners.clear(); this.database.close(false); } }
  observeChanges(listener: () => void): () => void {
    if (this.closed) throw new Error("observation store closed");
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  private changed(): void { for (const listener of [...this.listeners]) listener(); }
  registerSource(ownerPrincipalUid: string, providerRef: string): ObservationSource {
    validateSourceRegistration(ownerPrincipalUid, providerRef);
    if (!this.options.authorizeSourceMutation("register-source")) fail("source mutation unauthorized");
    return this.database.transaction(() => this.insertSource(ownerPrincipalUid, providerRef)).immediate();
  }

  /** Called only after validation/authorization, inside an immediate transaction. */
  private insertSource(ownerPrincipalUid: string, providerRef: string): ObservationSource {
    const count = this.database.query("SELECT COUNT(*) AS count FROM observation_sources WHERE revoked = 0").get() as { count: number };
    if (count.count >= MAX_SOURCES) fail("observation source capacity exhausted");
    const sourceUid = this.options.uid("obr");
    if (!validUid(sourceUid, "obr")) fail("UID allocator returned invalid source UID");
    this.database.query("INSERT INTO observation_sources VALUES (?, ?, ?, 0)").run(sourceUid, ownerPrincipalUid, providerRef);
    return { observationSourceUid: sourceUid, ownerPrincipalUid, providerRef, revoked: false };
  }

  ensureSource(ownerPrincipalUid: string, providerRef: string): ObservationSource {
    validateSourceRegistration(ownerPrincipalUid, providerRef);
    if (!this.options.authorizeSourceMutation("register-source")) fail("source mutation unauthorized");
    const tx = this.database.transaction(() => {
      const rows = this.database.query(
        "SELECT source_uid FROM observation_sources WHERE owner_principal_uid = ? AND provider_ref = ? AND revoked = 0 ORDER BY source_uid",
      ).all(ownerPrincipalUid, providerRef) as Array<{ source_uid: string }>;
      if (rows.length > 1) fail("observation source registration is ambiguous");
      if (rows.length === 1) return { source: {
        observationSourceUid: rows[0]!.source_uid, ownerPrincipalUid, providerRef, revoked: false,
      }, created: false };
      return { source: this.insertSource(ownerPrincipalUid, providerRef), created: true };
    });
    const result = tx.immediate();
    if (result.created) this.changed();
    return result.source;
  }

  setSourceDisabled(ownerPrincipalUid: string, providerRef: string): ObservationSource | undefined {
    validateSourceRegistration(ownerPrincipalUid, providerRef);
    if (!this.options.authorizeSourceMutation("revoke-source")) fail("source mutation unauthorized");
    const tx = this.database.transaction(() => {
      const rows = this.database.query(
        "SELECT source_uid FROM observation_sources WHERE owner_principal_uid = ? AND provider_ref = ? AND revoked = 0 ORDER BY source_uid",
      ).all(ownerPrincipalUid, providerRef) as Array<{ source_uid: string }>;
      if (rows.length > 1) fail("observation source registration is ambiguous");
      if (rows.length === 0) return undefined;
      const sourceUid = rows[0]!.source_uid;
      this.database.query("UPDATE observation_sources SET revoked = 1 WHERE source_uid = ?").run(sourceUid);
      return { observationSourceUid: sourceUid, ownerPrincipalUid, providerRef, revoked: true };
    });
    const source = tx.immediate();
    if (source !== undefined) this.changed();
    return source;
  }

  revokeSource(sourceUid: string): void {
    if (!validUid(sourceUid, "obr")) fail("invalid observation source");
    if (!this.options.authorizeSourceMutation("revoke-source")) fail("source mutation unauthorized");
    const transaction = this.database.transaction(() => this.database.query("UPDATE observation_sources SET revoked = 1 WHERE source_uid = ? AND revoked = 0").run(sourceUid));
    const changed = transaction.immediate();
    if (changed.changes !== 1) fail("observation source unavailable");
    this.changed();
  }

  /** The caller must authenticate the source for this Host lifetime before invoking this internal seam. */
  acceptReceipt(input: ObservationInput): ObservationReceipt {
    validateInput(input);
    const tx = this.database.transaction(() => {
      const source = this.database.query("SELECT owner_principal_uid, provider_ref, revoked FROM observation_sources WHERE source_uid = ?").get(input.observationSourceUid) as { owner_principal_uid: string; provider_ref: string; revoked: number } | null;
      if (source === null || source.revoked !== 0) fail("observation source unavailable");
      const requestDigest = digest(input);
      const prior = this.database.query("SELECT digest, observed_uid, received_seconds, received_nanos FROM observation_receipts WHERE source_uid = ? AND idempotency_key = ?").get(input.observationSourceUid, input.idempotencyKey) as { digest: Uint8Array; observed_uid: string; received_seconds: string; received_nanos: number } | null;
      if (prior !== null) {
        const priorDigest = Buffer.from(prior.digest);
        const legacy = legacyDigest(input);
        const matches = priorDigest.equals(Buffer.from(requestDigest)) || (legacy !== undefined && priorDigest.equals(Buffer.from(legacy)));
        if (!matches) fail("idempotency key payload conflict");
        return { observedSessionUid: prior.observed_uid, receivedAt: create(TimestampSchema, { seconds: BigInt(prior.received_seconds), nanos: prior.received_nanos }), replay: true };
      }
      const receiptCount = this.database.query("SELECT COUNT(*) AS count FROM observation_receipts WHERE source_uid = ?").get(input.observationSourceUid) as { count: number };
      if (receiptCount.count >= MAX_RECEIPTS) fail("observation receipt capacity exhausted");
      const existing = this.database.query("SELECT observed_uid, record FROM observation_sessions WHERE source_uid = ? AND provider_session_ref = ?").get(input.observationSourceUid, input.providerSessionRef) as { observed_uid: string; record: Uint8Array } | null;
      let observedUid: string;
      let record: ObservedSession;
      const receivedAt = hostTimestamp(this.clock);
      if (existing === null) {
        const sessionCount = this.database.query("SELECT COUNT(*) AS count FROM observation_sessions WHERE source_uid = ?").get(input.observationSourceUid) as { count: number };
        if (sessionCount.count >= MAX_SESSIONS) fail("observation session capacity exhausted");
        observedUid = this.options.uid("obs");
        if (!validUid(observedUid, "obs")) fail("UID allocator returned invalid observed session UID");
        record = create(ObservedSessionSchema, { observedSessionUid: observedUid, observationSourceUid: input.observationSourceUid, providerRef: source.provider_ref, providerSessionRef: input.providerSessionRef, lastEvidenceKind: input.evidenceKind, lastEvidenceReceivedAt: receivedAt, reportedLaunchClassification: input.reportedLaunchClassification });
        if (input.evidenceKind === ObservationEvidenceKind.INPUT_SUBMITTED && input.reportedLaunchClassification === ReportedLaunchClassification.INTERACTIVE_SURFACE) {
          record.lastReportedInputReceivedAt = clone(TimestampSchema, receivedAt);
        }
        if (input.evidenceKind === ObservationEvidenceKind.PERMISSION_REQUESTED || input.evidenceKind === ObservationEvidenceKind.IDLE_PROMPT) record.reportedNeed = create(ObservedHumanNeedSchema, { kind: input.evidenceKind, receivedAt: clone(TimestampSchema, receivedAt) });
        this.database.query("INSERT INTO observation_sessions VALUES (?, ?, ?, ?)").run(input.observationSourceUid, input.providerSessionRef, observedUid, toBinary(ObservedSessionSchema, record));
      } else {
        observedUid = existing.observed_uid;
        record = fromBinary(ObservedSessionSchema, existing.record);
        record.reportedLaunchClassification = joinClassification(record.reportedLaunchClassification, input.reportedLaunchClassification);
        record.lastEvidenceKind = input.evidenceKind;
        record.lastEvidenceReceivedAt = receivedAt;
        if (input.evidenceKind === ObservationEvidenceKind.PERMISSION_REQUESTED ||
            (input.evidenceKind === ObservationEvidenceKind.IDLE_PROMPT && record.reportedNeed?.kind !== ObservationEvidenceKind.PERMISSION_REQUESTED)) {
          record.reportedNeed = create(ObservedHumanNeedSchema, { kind: input.evidenceKind, receivedAt: clone(TimestampSchema, record.lastEvidenceReceivedAt) });
        }
        if (record.reportedLaunchClassification === ReportedLaunchClassification.CONFLICTING) {
          record.lastReportedInputReceivedAt = undefined;
        } else if (input.evidenceKind === ObservationEvidenceKind.INPUT_SUBMITTED &&
                   input.reportedLaunchClassification === ReportedLaunchClassification.INTERACTIVE_SURFACE) {
          record.lastReportedInputReceivedAt = laterTimestamp(record.lastReportedInputReceivedAt, receivedAt);
        }
        this.database.query("UPDATE observation_sessions SET record = ? WHERE source_uid = ? AND provider_session_ref = ?").run(toBinary(ObservedSessionSchema, record), input.observationSourceUid, input.providerSessionRef);
      }
      this.database.query("INSERT INTO observation_receipts VALUES (?, ?, ?, ?, ?, ?)").run(input.observationSourceUid, input.idempotencyKey, requestDigest, observedUid, receivedAt.seconds.toString(), receivedAt.nanos);
      return { observedSessionUid: observedUid, receivedAt: clone(TimestampSchema, receivedAt), replay: false };
    });
    const receipt = tx.immediate();
    if (!receipt.replay) this.changed();
    return receipt;
  }

  listActiveRows(ownerPrincipalUid: string): ObservedSession[] {
    if (!validUid(ownerPrincipalUid, "pri")) fail("invalid owner principal");
    const rows = this.database.query("SELECT s.record FROM observation_sessions s JOIN observation_sources o ON o.source_uid = s.source_uid WHERE o.owner_principal_uid = ? AND o.revoked = 0 ORDER BY s.observed_uid").all(ownerPrincipalUid) as Array<{ record: Uint8Array }>;
    return rows.map((row) => {
      const record = fromBinary(ObservedSessionSchema, row.record);
      record.reportedLaunchClassification = normalizedClassification(record.reportedLaunchClassification);
      return record;
    });
  }

  activeSource(sourceUid: string, ownerPrincipalUid: string): ObservationSource | undefined {
    if (!validUid(sourceUid, "obr") || !validUid(ownerPrincipalUid, "pri")) fail("invalid observation source");
    const row = this.database.query("SELECT provider_ref FROM observation_sources WHERE source_uid = ? AND owner_principal_uid = ? AND revoked = 0")
      .get(sourceUid, ownerPrincipalUid) as { provider_ref: string } | null;
    return row === null ? undefined : { observationSourceUid: sourceUid, ownerPrincipalUid, providerRef: row.provider_ref, revoked: false };
  }

  activeSources(ownerPrincipalUid: string): ObservationSource[] {
    if (!validUid(ownerPrincipalUid, "pri")) fail("invalid owner principal");
    if (!this.options.authorizeSourceMutation("register-source")) fail("source mutation unauthorized");
    const rows = this.database.query(
      "SELECT source_uid, provider_ref FROM observation_sources WHERE owner_principal_uid = ? AND revoked = 0 ORDER BY source_uid",
    ).all(ownerPrincipalUid) as Array<{ source_uid: string; provider_ref: string }>;
    return rows.map(row => ({ observationSourceUid: row.source_uid, ownerPrincipalUid, providerRef: row.provider_ref, revoked: false }));
  }
}
