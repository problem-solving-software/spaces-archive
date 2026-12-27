/**
 * Ledger operations extracted from DurableSpaceLedgerRepository. Readonly
 * constructor fields are threaded as explicit parameters. Behaviour unchanged.
 */

import {
  Database,
} from "bun:sqlite";
import {
  equals,
} from "@bufbuild/protobuf";

import type {
  Ask,
  SpaceLedgerEvent,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AskResolutionSchema,
  AskSchema,
  AskState,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";

import {
  bytesEqual,
  canonicalSql,
  compareUtf8,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  pendingAskInventoryWitness,
  requireMessage,
  requireUID,
  uint64DyadicAncestors,
  uint64DyadicCover,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
  DurableAskCapacityError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
  requireLiveSpace,
} from "./durable-space-ledger-kernel.ts";
import {
  readLedgerEnvelopeAt,
} from "./durable-space-ledger-validators.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  AskStorageLimits,
} from "./durable-space-ledger.ts";
import {
  UINT64_CARDINALITY,
} from "./durable-space-ledger.ts";
import {
  MAX_UINT64,
} from "./host-router.ts";

import {
  DurableAskPageQuery,
} from "./durable-space-ledger.ts";

export function requirePendingAskHostInventoryWitnessInsideTransaction(
  database: Database,
  askStorageLimits: AskStorageLimits): void {
  const rows = database.query(
    `SELECT ask_uid
     FROM pending_ask_capacity
     ORDER BY ask_uid COLLATE BINARY
     LIMIT ?`).all(askStorageLimits.maxPendingAsksHostWide + 1) as Array<{
    ask_uid: string;
  }>;
  if (rows.length > askStorageLimits.maxPendingAsksHostWide) {
    throw new DurableLedgerInvariantError(
      "pending Ask inventory exceeds its configured Host bound");
  }
  const current = pendingAskInventoryWitness(
    rows.map(({ ask_uid }) => ask_uid));
  const retained = database.query(
    `SELECT source_space_uid, source_seq, pending_count, inventory_sha256
     FROM pending_ask_host_inventory_history
     ORDER BY revision DESC
     LIMIT 1`).get() as {
    source_space_uid: string;
    source_seq: SQLiteBlob;
    pending_count: number;
    inventory_sha256: SQLiteBlob;
  } | null;
  if (retained === null) {
    if (current.count !== 0) {
      throw new DurableLedgerInvariantError(
        "pending Host Ask inventory has no canonical witness");
    }
    return;
  }
  const sourceSequence = decodeSequence(retained.source_seq);
  const source = readLedgerEnvelopeAt(database, 
    retained.source_space_uid,
    sourceSequence);
  const sourceEvent = source.event.case === "ledger"
    ? source.event.value.event.case
    : undefined;
  if (
    source.stream?.scopeUid !== retained.source_space_uid ||
    source.stream.kind !== StreamKind.SPACE_LEDGER ||
    source.seq !== sourceSequence ||
    (sourceEvent !== "askRaised" && sourceEvent !== "askResolved")
  ) {
    throw new DurableLedgerInvariantError(
      "pending Host Ask inventory witness source is invalid");
  }
  if (
    retained.pending_count !== current.count ||
    !bytesEqual(retained.inventory_sha256, current.sha256)
  ) {
    throw new DurableLedgerInvariantError(
      "pending Host Ask inventory disagrees with its canonical witness");
  }
}

export function validatePendingAskHostInventoryHistoryInsideTransaction(
  database: Database): void {
  const table = database.query(
    `SELECT sql FROM sqlite_schema
     WHERE type = 'table' AND name = 'pending_ask_host_inventory_history'`).get() as { sql: string | null } | null;
  if (
    canonicalSql(table?.sql ?? null) !== canonicalSql(
      `CREATE TABLE pending_ask_host_inventory_history (
         revision INTEGER PRIMARY KEY AUTOINCREMENT,
         source_space_uid TEXT NOT NULL,
         source_seq BLOB NOT NULL CHECK(length(source_seq) = 8),
         pending_count INTEGER NOT NULL CHECK(pending_count >= 0),
         inventory_sha256 BLOB NOT NULL CHECK(length(inventory_sha256) = 32),
         UNIQUE(source_space_uid, source_seq),
         FOREIGN KEY(source_space_uid, source_seq)
           REFERENCES space_ledger(space_uid, seq)
       ) STRICT`)
  ) {
    throw new DurableLedgerInvariantError(
      "pending Host Ask inventory history table is invalid");
  }
  for (const [name, expected] of [
    [
      "pending_ask_host_inventory_history_update",
      `CREATE TRIGGER pending_ask_host_inventory_history_update
       BEFORE UPDATE ON pending_ask_host_inventory_history BEGIN
         SELECT RAISE(ABORT, 'Pending Host Ask inventory history is immutable');
       END`,
    ],
    [
      "pending_ask_host_inventory_history_delete",
      `CREATE TRIGGER pending_ask_host_inventory_history_delete
       BEFORE DELETE ON pending_ask_host_inventory_history BEGIN
         SELECT RAISE(ABORT, 'Pending Host Ask inventory history is append-only');
       END`,
    ],
  ] as const) {
    const row = database.query(
      "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?").get(name) as { sql: string | null } | null;
    if (canonicalSql(row?.sql ?? null) !== canonicalSql(expected)) {
      throw new DurableLedgerInvariantError(
        `pending Host Ask inventory trigger ${name} is invalid`);
    }
  }
  const rows = database.query(
    `SELECT revision, source_space_uid, source_seq,
            pending_count, inventory_sha256
     FROM pending_ask_host_inventory_history
     ORDER BY revision`).all() as Array<{
    revision: number;
    source_space_uid: string;
    source_seq: SQLiteBlob;
    pending_count: number;
    inventory_sha256: SQLiteBlob;
  }>;
  const pending = new Set<string>();
  const witnessedSources = new Set<string>();
  for (const [index, row] of rows.entries()) {
    if (row.revision !== index + 1) {
      throw new DurableLedgerInvariantError(
        "pending Host Ask inventory revisions are not gap-free");
    }
    const sourceSequence = decodeSequence(row.source_seq);
    const source = readLedgerEnvelopeAt(database, 
      row.source_space_uid,
      sourceSequence);
    const event = source.event.case === "ledger"
      ? source.event.value.event
      : undefined;
    if (
      source.stream?.scopeUid !== row.source_space_uid ||
      source.stream.kind !== StreamKind.SPACE_LEDGER ||
      source.seq !== sourceSequence ||
      (event?.case !== "askRaised" && event?.case !== "askResolved")
    ) {
      throw new DurableLedgerInvariantError(
        "pending Host Ask inventory source envelope identity is invalid");
    }
    const sourceKey = `${row.source_space_uid}\u0000${sourceSequence}`;
    if (witnessedSources.has(sourceKey)) {
      throw new DurableLedgerInvariantError(
        "pending Host Ask inventory source is duplicated");
    }
    witnessedSources.add(sourceKey);
    if (event.case === "askRaised") {
      const ask = requireMessage(event.value.ask, "AskRaisedEvent.ask");
      if (pending.has(ask.askUid)) {
        throw new DurableLedgerInvariantError(
          "pending Host Ask inventory contains a duplicate raise");
      }
      pending.add(ask.askUid);
    } else if (!pending.delete(event.value.askUid)) {
      throw new DurableLedgerInvariantError(
        "pending Host Ask inventory resolution has no pending Ask");
    }
    const witness = pendingAskInventoryWitness(
      [...pending].sort(compareUtf8));
    if (
      row.pending_count !== witness.count ||
      !bytesEqual(row.inventory_sha256, witness.sha256)
    ) {
      throw new DurableLedgerInvariantError(
        "pending Host Ask inventory history is inconsistent with its sources");
    }
  }
  const ledgerSources = database.query(
    `SELECT space_uid, seq, envelope
     FROM space_ledger
     ORDER BY space_uid, seq`).all() as Array<{
    space_uid: string;
    seq: SQLiteBlob;
    envelope: SQLiteBlob;
  }>;
  const expectedSources = new Set<string>();
  for (const row of ledgerSources) {
    const envelope = decodeStoredCanonical(
      EventEnvelopeSchema,
      row.envelope,
      "stored Space envelope is invalid during Host Ask inventory audit");
    const event = envelope.event.case === "ledger"
      ? envelope.event.value.event.case
      : undefined;
    if (event === "askRaised" || event === "askResolved") {
      expectedSources.add(
        `${row.space_uid}\u0000${decodeSequence(row.seq)}`);
    }
  }
  if (
    expectedSources.size !== witnessedSources.size ||
    [...expectedSources].some((source) => !witnessedSources.has(source))
  ) {
    throw new DurableLedgerInvariantError(
      "pending Host Ask inventory history does not cover every Ask transition");
  }
}

export function validatePendingAskCapacityInsideTransaction(
  database: Database,
  askStorageLimits: AskStorageLimits): void {
  const table = database.query(
    `SELECT sql FROM sqlite_schema
     WHERE type = 'table' AND name = 'pending_ask_capacity'`).get() as { sql: string | null } | null;
  if (
    canonicalSql(table?.sql ?? null) !== canonicalSql(
      `CREATE TABLE pending_ask_capacity (
         ask_uid TEXT PRIMARY KEY NOT NULL REFERENCES asks(ask_uid),
         space_uid TEXT NOT NULL REFERENCES spaces(space_uid)
       ) STRICT`)
  ) {
    throw new DurableLedgerInvariantError(
      "pending Ask capacity table is invalid");
  }
  const trigger = database.query(
    `SELECT sql FROM sqlite_master
     WHERE type = 'trigger' AND name = 'pending_ask_capacity_update'`).get() as { sql: string } | null;
  if (
    trigger === null ||
    canonicalSql(trigger.sql) !== canonicalSql(
      `CREATE TRIGGER pending_ask_capacity_update
       BEFORE UPDATE ON pending_ask_capacity BEGIN
         SELECT RAISE(ABORT, 'Pending Ask capacity identity is immutable');
       END`)
  ) {
    throw new DurableLedgerInvariantError(
      "pending Ask capacity trigger is invalid");
  }
  const index = database.query(
    `SELECT sql FROM sqlite_master
     WHERE type = 'index' AND name = 'pending_ask_capacity_space'`).get() as { sql: string } | null;
  if (
    index === null ||
    canonicalSql(index.sql) !== canonicalSql(
      `CREATE INDEX pending_ask_capacity_space
       ON pending_ask_capacity(space_uid, ask_uid)`)
  ) {
    throw new DurableLedgerInvariantError(
      "pending Ask capacity index is invalid");
  }
  const expected = (database.query(
    "SELECT ask_uid, space_uid, message FROM asks ORDER BY ask_uid").all() as Array<{
    ask_uid: string;
    space_uid: string;
    message: SQLiteBlob;
  }>).flatMap((row) => {
    const ask = decodeStoredCanonical(
      AskSchema,
      row.message,
      "stored Ask is invalid during capacity audit");
    if (ask.askUid !== row.ask_uid || ask.spaceUid !== row.space_uid) {
      throw new DurableLedgerInvariantError(
        "stored Ask capacity identity is inconsistent");
    }
    return ask.state === AskState.PENDING
      ? [{ ask_uid: row.ask_uid, space_uid: row.space_uid }]
      : [];
  });
  const actual = database.query(
    `SELECT ask_uid, space_uid
     FROM pending_ask_capacity ORDER BY ask_uid`).all() as Array<{ ask_uid: string; space_uid: string }>;
  if (
    actual.length !== expected.length ||
    actual.some((row, index) =>
      row.ask_uid !== expected[index]!.ask_uid ||
      row.space_uid !== expected[index]!.space_uid
    )
  ) {
    throw new DurableLedgerInvariantError(
      "pending Ask capacity projection is inconsistent");
  }
  if (actual.length > askStorageLimits.maxPendingAsksHostWide) {
    throw new DurableAskCapacityError(
      "max_pending_asks_host_wide",
      askStorageLimits.maxPendingAsksHostWide);
  }
  const overfullSpace = database.query(
    `SELECT space_uid, COUNT(*) AS count
     FROM pending_ask_capacity
     GROUP BY space_uid
     HAVING COUNT(*) > ?
     ORDER BY space_uid
     LIMIT 1`).get(askStorageLimits.maxPendingAsksPerSpace) as
    | { space_uid: string }
    | null;
  if (overfullSpace !== null) {
    throw new DurableAskCapacityError(
      "max_pending_asks_per_space",
      askStorageLimits.maxPendingAsksPerSpace,
      overfullSpace.space_uid);
  }
}

export function requirePendingAskInventoryWitnessInsideTransaction(
  database: Database,
  askStorageLimits: AskStorageLimits,
  spaceUid: string): void {
  const rows = database.query(
    `SELECT ask_uid
     FROM pending_ask_capacity
     WHERE space_uid = ?
     ORDER BY ask_uid COLLATE BINARY
     LIMIT ?`).all(
    spaceUid,
    askStorageLimits.maxPendingAsksPerSpace + 1) as Array<{ ask_uid: string }>;
  if (rows.length > askStorageLimits.maxPendingAsksPerSpace) {
    throw new DurableLedgerInvariantError(
      "pending Ask inventory exceeds its configured Space bound");
  }
  const current = pendingAskInventoryWitness(
    rows.map(({ ask_uid }) => ask_uid));
  const retained = database.query(
    `SELECT source_seq, pending_count, inventory_sha256
     FROM pending_ask_inventory_history
     WHERE space_uid = ?
     ORDER BY source_seq DESC
     LIMIT 1`).get(spaceUid) as {
    source_seq: SQLiteBlob;
    pending_count: number;
    inventory_sha256: SQLiteBlob;
  } | null;
  if (retained === null) {
    if (current.count !== 0) {
      throw new DurableLedgerInvariantError(
        "pending Ask inventory has no canonical witness");
    }
    return;
  }
  const sourceSequence = decodeSequence(retained.source_seq);
  const source = readLedgerEnvelopeAt(database, spaceUid, sourceSequence);
  const sourceEvent = source.event.case === "ledger"
    ? source.event.value.event.case
    : undefined;
  if (
    source.stream?.scopeUid !== spaceUid ||
    source.stream.kind !== StreamKind.SPACE_LEDGER ||
    source.seq !== sourceSequence ||
    (sourceEvent !== "askRaised" && sourceEvent !== "askResolved")
  ) {
    throw new DurableLedgerInvariantError(
      "pending Ask inventory witness source is invalid");
  }
  if (
    retained.pending_count !== current.count ||
    !bytesEqual(retained.inventory_sha256, current.sha256)
  ) {
    throw new DurableLedgerInvariantError(
      "pending Ask inventory disagrees with its canonical witness");
  }
}

export function listAsksAtInsideTransaction(
  database: Database,
  askStorageLimits: AskStorageLimits,
  query: DurableAskPageQuery): readonly Ask[] {
  requireUID(query.spaceUid, "space_uid");
  requireLiveSpace(database, query.spaceUid);
  const canonicalHead = database.query(
    `SELECT seq
     FROM space_ledger
     WHERE space_uid = ?
     ORDER BY seq DESC
     LIMIT 1`).get(query.spaceUid) as { seq: SQLiteBlob } | null;
  if (
    query.asOfSequence < 0n ||
    query.asOfSequence > MAX_UINT64 ||
    canonicalHead === null ||
    query.asOfSequence > decodeSequence(canonicalHead.seq)
  ) {
    throw new DurableLedgerInvariantError(
      "snapshot sequence is newer than the retained Space ledger");
  }
  if (
    query.states.length === 0 ||
    new Set(query.states).size !== query.states.length ||
    query.states.some((state) =>
      ![
        AskState.PENDING,
        AskState.ANSWERED,
        AskState.EXPIRED,
        AskState.CANCELLED,
      ].includes(state)
    )
  ) {
    throw new DurableLedgerInvariantError("Ask query states are invalid");
  }
  if (
    !Number.isSafeInteger(query.limit) ||
    query.limit < 1 ||
    query.limit > askStorageLimits.maxAskPageSize + 1
  ) {
    throw new DurableLedgerInvariantError("Ask query limit is invalid");
  }
  if (
    (query.afterRaisedSequence === undefined) !==
      (query.afterAskUid === undefined) ||
    (
      query.afterRaisedSequence !== undefined &&
      (
        query.afterRaisedSequence < 0n ||
        query.afterRaisedSequence > MAX_UINT64
      )
    )
  ) {
    throw new DurableLedgerInvariantError("Ask query continuation is invalid");
  }
  if (query.afterAskUid !== undefined) {
    requireUID(query.afterAskUid, "after ask_uid");
  }
  const states = [...query.states].sort((left, right) => left - right);
  type AskVersionQueryRow = {
    ask_uid: string;
    raised_seq: SQLiteBlob;
    state: number;
    valid_from_seq: SQLiteBlob;
    message: SQLiteBlob;
  };
  const decodeVersion = (row: AskVersionQueryRow): Ask => {
    const ask = decodeStoredCanonical(
      AskSchema,
      row.message,
      "stored Ask query version is invalid");
    const sourceSequence = decodeSequence(row.valid_from_seq);
    if (
      ask.askUid !== row.ask_uid ||
      ask.spaceUid !== query.spaceUid ||
      ask.raisedSeq !== decodeSequence(row.raised_seq) ||
      ask.state !== row.state
    ) {
      throw new DurableLedgerInvariantError(
        "stored Ask query version identity is inconsistent");
    }
    const source = readLedgerEnvelopeAt(database, 
      query.spaceUid,
      sourceSequence);
    if (
      source.stream?.scopeUid !== query.spaceUid ||
      source.stream.kind !== StreamKind.SPACE_LEDGER ||
      source.seq !== sourceSequence
    ) {
      throw new DurableLedgerInvariantError(
        "stored Ask query version source identity is invalid");
    }
    const sourceEvent = source.event.case === "ledger"
      ? source.event.value.event
      : undefined;
    const validSource = sourceEvent?.case === "askRaised"
      ? ask.state === AskState.PENDING &&
        sourceEvent.value.ask !== undefined &&
        equals(AskSchema, sourceEvent.value.ask, ask)
      : sourceEvent?.case === "askResolved"
      ? ask.state !== AskState.PENDING &&
        sourceEvent.value.askUid === ask.askUid &&
        sourceEvent.value.state === ask.state &&
        sourceEvent.value.resolution !== undefined &&
        ask.resolution !== undefined &&
        equals(
          AskResolutionSchema,
          sourceEvent.value.resolution,
          ask.resolution)
      : false;
    if (!validSource) {
      throw new DurableLedgerInvariantError(
        "stored Ask query version has no canonical source event");
    }
    return ask;
  };
  const currentPending = (): readonly Ask[] => {
    const capacityRows = database.query(
      `SELECT ask_uid
       FROM pending_ask_capacity
       WHERE space_uid = ?
       ORDER BY ask_uid COLLATE BINARY
       LIMIT ?`).all(
      query.spaceUid,
      askStorageLimits.maxPendingAsksPerSpace + 1) as Array<{ ask_uid: string }>;
    if (
      capacityRows.length > askStorageLimits.maxPendingAsksPerSpace
    ) {
      throw new DurableLedgerInvariantError(
        "pending Ask capacity exceeds its configured Space bound");
    }
    const inventory = pendingAskInventoryWitness(
      capacityRows.map(({ ask_uid }) => ask_uid));
    const witness = database.query(
      `SELECT source_seq, pending_count, inventory_sha256
       FROM pending_ask_inventory_history
       WHERE space_uid = ?
       ORDER BY source_seq DESC
       LIMIT 1`).get(query.spaceUid) as {
      source_seq: SQLiteBlob;
      pending_count: number;
      inventory_sha256: SQLiteBlob;
    } | null;
    if (witness === null) {
      if (inventory.count !== 0) {
        throw new DurableLedgerInvariantError(
          "pending Ask inventory has no canonical witness");
      }
    } else {
      const sourceSequence = decodeSequence(witness.source_seq);
      const source = readLedgerEnvelopeAt(database, 
        query.spaceUid,
        sourceSequence);
      const sourceEvent = source.event.case === "ledger"
        ? source.event.value.event.case
        : undefined;
      if (
        source.stream?.scopeUid !== query.spaceUid ||
        source.stream.kind !== StreamKind.SPACE_LEDGER ||
        source.seq !== sourceSequence ||
        (sourceEvent !== "askRaised" && sourceEvent !== "askResolved")
      ) {
        throw new DurableLedgerInvariantError(
          "pending Ask inventory witness source is invalid");
      }
      if (
        witness.pending_count !== inventory.count ||
        !bytesEqual(witness.inventory_sha256, inventory.sha256)
      ) {
        throw new DurableLedgerInvariantError(
          "pending Ask inventory disagrees with its canonical witness");
      }
    }
    const pending = capacityRows.map(({ ask_uid: askUid }) => {
      const version = database.query(
        `SELECT ask_uid, raised_seq, state, valid_from_seq, message
         FROM ask_versions
         WHERE space_uid = ? AND ask_uid = ? AND state = ?`).get(query.spaceUid, askUid, AskState.PENDING) as
        | AskVersionQueryRow
        | null;
      if (version === null) {
        throw new DurableLedgerInvariantError(
          "pending Ask capacity has no query version");
      }
      const ask = decodeVersion(version);
      const current = readRequired(database, 
        "asks",
        "ask_uid",
        askUid,
        AskSchema);
      if (
        current.spaceUid !== query.spaceUid ||
        current.state !== AskState.PENDING ||
        !equals(AskSchema, current, ask)
      ) {
        throw new DurableLedgerInvariantError(
          "pending Ask capacity is inconsistent with current Ask truth");
      }
      const terminal = database.query(
        `SELECT ask_uid, raised_seq, state, valid_from_seq, message
         FROM ask_versions
         WHERE ask_uid = ? AND state != ?`).get(askUid, AskState.PENDING) as AskVersionQueryRow | null;
      if (terminal !== null) {
        decodeVersion(terminal);
        throw new DurableLedgerInvariantError(
          "current pending Ask has a terminal query version");
      }
      return ask;
    });
    return pending.sort((left, right) => {
      const leftSequence = left.raisedSeq;
      const rightSequence = right.raisedSeq;
      return leftSequence < rightSequence
        ? -1
        : leftSequence > rightSequence
        ? 1
        : compareUtf8(left.askUid, right.askUid);
    });
  };
  const afterContinuation = (ask: Ask): boolean =>
    query.afterRaisedSequence === undefined ||
    ask.raisedSeq > query.afterRaisedSequence ||
    (
      ask.raisedSeq === query.afterRaisedSequence &&
      compareUtf8(ask.askUid, query.afterAskUid!) > 0
    );
  if (
    states.length === 1 &&
    states[0] === AskState.PENDING &&
    decodeSequence(canonicalHead.seq) === query.asOfSequence
  ) {
    return currentPending().filter(afterContinuation).slice(0, query.limit);
  }
  type AskTemporalMembershipRow = {
    membership_state: number;
    node_level: number;
    node_start: SQLiteBlob;
    membership_raised_seq: SQLiteBlob;
    membership_ask_uid: string;
    version_valid_from_seq: SQLiteBlob;
  };
  type AskTemporalCandidate = {
    readonly raisedSequence: bigint;
    readonly askUid: string;
    readonly ask?: Ask;
    readonly row?: AskTemporalMembershipRow;
  };
  const continuation = query.afterRaisedSequence === undefined
    ? {
      sql: "",
      values: [] as Array<SQLiteBlob | string>,
    }
    : {
      sql: "AND (membership.raised_seq, membership.ask_uid) > (?, ?)",
      values: [
        encodeSequence(query.afterRaisedSequence),
        query.afterAskUid!,
      ],
    };
  const candidates: AskTemporalCandidate[] = [];
  for (const state of states) {
    for (const ancestor of uint64DyadicAncestors(query.asOfSequence)) {
      const rows = database.query(
        `SELECT membership.state AS membership_state,
                membership.node_level,
                membership.node_start,
                membership.raised_seq AS membership_raised_seq,
                membership.ask_uid AS membership_ask_uid,
                membership.version_valid_from_seq
         FROM ask_temporal_memberships AS membership
         WHERE membership.space_uid = ?
           AND membership.state = ?
           AND membership.node_level = ?
           AND membership.node_start = ?
           ${continuation.sql}
         ORDER BY membership.raised_seq,
                  membership.ask_uid COLLATE BINARY
         LIMIT ?`).all(
        query.spaceUid,
        state,
        ancestor.level,
        encodeSequence(ancestor.start),
        ...continuation.values,
        query.limit) as AskTemporalMembershipRow[];
      candidates.push(...rows.map((row) => ({
        raisedSequence: decodeSequence(row.membership_raised_seq),
        askUid: row.membership_ask_uid,
        row,
      })));
    }
  }
  if (states.includes(AskState.PENDING)) {
    candidates.push(...currentPending().filter((ask) =>
      ask.raisedSeq <= query.asOfSequence && afterContinuation(ask)
    ).map((ask) => ({
      raisedSequence: ask.raisedSeq,
      askUid: ask.askUid,
      ask,
    })));
  }
  candidates.sort((left, right) =>
    left.raisedSequence < right.raisedSequence
      ? -1
      : left.raisedSequence > right.raisedSequence
      ? 1
      : compareUtf8(left.askUid, right.askUid)
  );
  const selected: Ask[] = [];
  let priorKey: string | undefined;
  for (const candidate of candidates.slice(0, query.limit)) {
    const key = `${candidate.raisedSequence}\u0000${candidate.askUid}`;
    if (key === priorKey) {
      throw new DurableLedgerInvariantError(
        "Ask temporal query produced a duplicate canonical key");
    }
    priorKey = key;
    if (candidate.ask !== undefined) {
      selected.push(candidate.ask);
      continue;
    }
    const row = candidate.row!;
    const version = database.query(
      `SELECT ask_uid, raised_seq, state, valid_from_seq, message
       FROM ask_versions
       WHERE space_uid = ? AND ask_uid = ? AND valid_from_seq = ?`).get(
      query.spaceUid,
      row.membership_ask_uid,
      row.version_valid_from_seq) as AskVersionQueryRow | null;
    if (version === null) {
      throw new DurableLedgerInvariantError(
        "Ask temporal membership has no query version");
    }
    if (
      row.membership_state !== version.state ||
      !bytesEqual(row.membership_raised_seq, version.raised_seq) ||
      row.membership_ask_uid !== version.ask_uid ||
      !bytesEqual(row.version_valid_from_seq, version.valid_from_seq)
    ) {
      throw new DurableLedgerInvariantError(
        "Ask temporal membership identity is inconsistent");
    }
    const ask = decodeVersion(version);
    const versionSourceSequence = decodeSequence(version.valid_from_seq);
    let intervalEndExclusive = UINT64_CARDINALITY;
    if (ask.state === AskState.PENDING) {
      const terminal = database.query(
        `SELECT ask_uid, raised_seq, state, valid_from_seq, message
         FROM ask_versions
         WHERE ask_uid = ? AND state != ?`).get(ask.askUid, AskState.PENDING) as AskVersionQueryRow | null;
      if (terminal === null) {
        throw new DurableLedgerInvariantError(
          "finalized pending Ask membership has no terminal version");
      }
      decodeVersion(terminal);
      intervalEndExclusive = decodeSequence(terminal.valid_from_seq);
    }
    const intervalStart = ask.state === AskState.PENDING
      ? ask.raisedSeq
      : versionSourceSequence;
    const nodeStart = decodeSequence(row.node_start);
    if (
      !uint64DyadicCover(intervalStart, intervalEndExclusive).some(
        (block) =>
          block.level === row.node_level && block.start === nodeStart)
    ) {
      throw new DurableLedgerInvariantError(
        "Ask temporal membership is outside its canonical interval cover");
    }
    selected.push(ask);
  }
  return selected;
}

export function recordPendingAskInventoryWitnessInsideTransaction(
  database: Database,
  askStorageLimits: AskStorageLimits,
  spaceUid: string,
  event: SpaceLedgerEvent,
  sequence: bigint): void {
  if (
    event.event.case !== "askRaised" &&
    event.event.case !== "askResolved"
  ) {
    return;
  }
  const rows = database.query(
    `SELECT ask_uid
     FROM pending_ask_capacity
     WHERE space_uid = ?
     ORDER BY ask_uid COLLATE BINARY
     LIMIT ?`).all(
    spaceUid,
    askStorageLimits.maxPendingAsksPerSpace + 1) as Array<{ ask_uid: string }>;
  if (rows.length > askStorageLimits.maxPendingAsksPerSpace) {
    throw new DurableLedgerInvariantError(
      "pending Ask inventory exceeds its configured Space bound");
  }
  const witness = pendingAskInventoryWitness(
    rows.map(({ ask_uid }) => ask_uid));
  database.query(
    `INSERT INTO pending_ask_inventory_history(
       space_uid, source_seq, pending_count, inventory_sha256
     ) VALUES (?, ?, ?, ?)`).run(
    spaceUid,
    encodeSequence(sequence),
    witness.count,
    witness.sha256);
  const hostRows = database.query(
    `SELECT ask_uid
     FROM pending_ask_capacity
     ORDER BY ask_uid COLLATE BINARY
     LIMIT ?`).all(askStorageLimits.maxPendingAsksHostWide + 1) as Array<{
    ask_uid: string;
  }>;
  if (hostRows.length > askStorageLimits.maxPendingAsksHostWide) {
    throw new DurableLedgerInvariantError(
      "pending Ask inventory exceeds its configured Host bound");
  }
  const hostWitness = pendingAskInventoryWitness(
    hostRows.map(({ ask_uid }) => ask_uid));
  database.query(
    `INSERT INTO pending_ask_host_inventory_history(
       source_space_uid, source_seq, pending_count, inventory_sha256
     ) VALUES (?, ?, ?, ?)`).run(
    spaceUid,
    encodeSequence(sequence),
    hostWitness.count,
    hostWitness.sha256);
}
