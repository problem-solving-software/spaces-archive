/**
 * Validator and projection helpers extracted from
 * DurableSpaceLedgerRepository (Task 4c).
 *
 * Each was a #private method whose only dependency was #database, with no reference
 * to any other class member. Converted to module-level functions of
 * (database, ...args) so sibling domain modules can call them; ECMAScript #private
 * members cannot cross module boundaries. Behaviour unchanged.
 */

import {
  Database,
} from "bun:sqlite";
import {
  clone,
  equals,
} from "@bufbuild/protobuf";

import type {
  Ask,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  CommitPttRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
import type {
  VoiceRouteConfirmation,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
import {
  VoiceCallSchema,
  VoiceCallState,
  VoiceRouteSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
import {
  AnswerCommitMode,
  AskKind,
  AskExpiryBehavior,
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
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  canonicalVoiceRouteConfirmation,
} from "../../shared/ts/voice-identity.ts";

import {
  bytesEqual,
  canonicalSql,
  compareUtf8,
  decodeSequence,
  decodeStoredCanonical,
  pendingAskInventoryWitness,
  requireMessage,
  sha256,
  uint64DyadicCover,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";

import {
  SQLiteBlob,
  UINT64_CARDINALITY,
} from "./durable-space-ledger.ts";

export function validatePendingAskInventoryHistoryInsideTransaction(
  database: Database,
): void {
  const table = database.query(
    `SELECT sql FROM sqlite_schema
     WHERE type = 'table' AND name = 'pending_ask_inventory_history'`,
  ).get() as { sql: string | null } | null;
  if (
    canonicalSql(table?.sql ?? null) !== canonicalSql(
      `CREATE TABLE pending_ask_inventory_history (
         space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
         source_seq BLOB NOT NULL CHECK(length(source_seq) = 8),
         pending_count INTEGER NOT NULL CHECK(pending_count >= 0),
         inventory_sha256 BLOB NOT NULL CHECK(length(inventory_sha256) = 32),
         PRIMARY KEY(space_uid, source_seq),
         FOREIGN KEY(space_uid, source_seq)
           REFERENCES space_ledger(space_uid, seq)
       ) STRICT, WITHOUT ROWID`,
    )
  ) {
    throw new DurableLedgerInvariantError(
      "pending Ask inventory history table is invalid",
    );
  }
  for (const [name, expected] of [
    [
      "pending_ask_inventory_history_update",
      `CREATE TRIGGER pending_ask_inventory_history_update
       BEFORE UPDATE ON pending_ask_inventory_history BEGIN
         SELECT RAISE(ABORT, 'Pending Ask inventory history is immutable');
       END`,
    ],
    [
      "pending_ask_inventory_history_delete",
      `CREATE TRIGGER pending_ask_inventory_history_delete
       BEFORE DELETE ON pending_ask_inventory_history BEGIN
         SELECT RAISE(ABORT, 'Pending Ask inventory history is append-only');
       END`,
    ],
  ] as const) {
    const row = database.query(
      "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?",
    ).get(name) as { sql: string | null } | null;
    if (canonicalSql(row?.sql ?? null) !== canonicalSql(expected)) {
      throw new DurableLedgerInvariantError(
        `pending Ask inventory trigger ${name} is invalid`,
      );
    }
  }
  const pendingBySpace = new Map<string, Set<string>>();
  const expected: Array<{
    readonly spaceUid: string;
    readonly sourceSequence: bigint;
    readonly count: number;
    readonly sha256: Uint8Array;
  }> = [];
  const sources = database.query(
    `SELECT space_uid, seq, envelope
     FROM space_ledger
     ORDER BY space_uid, seq`,
  ).all() as Array<{
    space_uid: string;
    seq: SQLiteBlob;
    envelope: SQLiteBlob;
  }>;
  for (const row of sources) {
    const envelope = decodeStoredCanonical(
      EventEnvelopeSchema,
      row.envelope,
      "stored Space envelope is invalid during Ask inventory audit",
    );
    const event = envelope.event.case === "ledger"
      ? envelope.event.value.event
      : undefined;
    if (event?.case !== "askRaised" && event?.case !== "askResolved") {
      continue;
    }
    const sequence = decodeSequence(row.seq);
    if (
      envelope.stream?.scopeUid !== row.space_uid ||
      envelope.stream.kind !== StreamKind.SPACE_LEDGER ||
      envelope.seq !== sequence
    ) {
      throw new DurableLedgerInvariantError(
        "stored Ask inventory source envelope identity is invalid",
      );
    }
    let pending = pendingBySpace.get(row.space_uid);
    if (pending === undefined) {
      pending = new Set();
      pendingBySpace.set(row.space_uid, pending);
    }
    if (event.case === "askRaised") {
      const ask = requireMessage(event.value.ask, "AskRaisedEvent.ask");
      if (pending.has(ask.askUid)) {
        throw new DurableLedgerInvariantError(
          "Ask inventory source contains a duplicate pending raise",
        );
      }
      pending.add(ask.askUid);
    } else if (!pending.delete(event.value.askUid)) {
      throw new DurableLedgerInvariantError(
        "Ask inventory source resolution has no pending Ask",
      );
    }
    const witness = pendingAskInventoryWitness(
      [...pending].sort(compareUtf8),
    );
    expected.push({
      spaceUid: row.space_uid,
      sourceSequence: sequence,
      count: witness.count,
      sha256: witness.sha256,
    });
  }
  const actual = database.query(
    `SELECT space_uid, source_seq, pending_count, inventory_sha256
     FROM pending_ask_inventory_history
     ORDER BY space_uid, source_seq`,
  ).all() as Array<{
    space_uid: string;
    source_seq: SQLiteBlob;
    pending_count: number;
    inventory_sha256: SQLiteBlob;
  }>;
  if (
    actual.length !== expected.length ||
    actual.some((row, index) => {
      const witness = expected[index]!;
      return row.space_uid !== witness.spaceUid ||
        decodeSequence(row.source_seq) !== witness.sourceSequence ||
        row.pending_count !== witness.count ||
        !bytesEqual(row.inventory_sha256, witness.sha256);
    })
  ) {
    throw new DurableLedgerInvariantError(
      "pending Ask inventory history is inconsistent with the Space ledger",
    );
  }
}

export function validateAskQueryProjectionInsideTransaction(
  database: Database,
): void {
  for (const [name, expected] of [
    [
      "ask_versions_query",
      `CREATE UNIQUE INDEX ask_versions_query
       ON ask_versions(space_uid, state, raised_seq, ask_uid)`,
    ],
    [
      "ask_versions_terminal",
      `CREATE UNIQUE INDEX ask_versions_terminal
       ON ask_versions(ask_uid) WHERE state != 1`,
    ],
  ] as const) {
    const row = database.query(
      "SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = ?",
    ).get(name) as { sql: string | null } | null;
    if (canonicalSql(row?.sql ?? null) !== canonicalSql(expected)) {
      throw new DurableLedgerInvariantError(
        `Ask query projection index ${name} is invalid`,
      );
    }
  }
  for (const [name, expected] of [
    [
      "ask_versions_update",
      `CREATE TRIGGER ask_versions_update
       BEFORE UPDATE ON ask_versions BEGIN
         SELECT RAISE(ABORT, 'Ask query version is immutable');
       END`,
    ],
    [
      "ask_versions_delete",
      `CREATE TRIGGER ask_versions_delete
       BEFORE DELETE ON ask_versions BEGIN
         SELECT RAISE(ABORT, 'Ask query version is append-only');
       END`,
    ],
  ] as const) {
    const row = database.query(
      "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?",
    ).get(name) as { sql: string | null } | null;
    if (canonicalSql(row?.sql ?? null) !== canonicalSql(expected)) {
      throw new DurableLedgerInvariantError(
        `Ask query projection trigger ${name} is invalid`,
      );
    }
  }

  type ExpectedVersion = {
    readonly spaceUid: string;
    readonly askUid: string;
    readonly raisedSequence: bigint;
    readonly state: AskState;
    readonly validFromSequence: bigint;
    readonly message: Uint8Array;
  };
  const expected: ExpectedVersion[] = [];
  const current = new Map<string, {
    readonly ask: Ask;
  }>();
  const resolved = new Set<string>();
  const envelopes = database.query(
    `SELECT space_uid, seq, envelope
     FROM space_ledger ORDER BY space_uid, seq`,
  ).all() as Array<{
    space_uid: string;
    seq: SQLiteBlob;
    envelope: SQLiteBlob;
  }>;
  for (const row of envelopes) {
    const sequence = decodeSequence(row.seq);
    const envelope = decodeStoredCanonical(
      EventEnvelopeSchema,
      row.envelope,
      "stored Space envelope is invalid during Ask query audit",
    );
    if (
      envelope.event.case !== "ledger" ||
      (
        envelope.event.value.event.case !== "askRaised" &&
        envelope.event.value.event.case !== "askResolved"
      )
    ) {
      continue;
    }
    if (
      envelope.stream?.scopeUid !== row.space_uid ||
      envelope.stream.kind !== StreamKind.SPACE_LEDGER ||
      envelope.seq !== sequence
    ) {
      throw new DurableLedgerInvariantError(
        "stored Ask query source envelope identity is invalid",
      );
    }
    const event = envelope.event.value.event;
    if (event.case === "askRaised") {
      const ask = clone(
        AskSchema,
        requireMessage(event.value.ask, "AskRaisedEvent.ask"),
      );
      const version: ExpectedVersion = {
        spaceUid: row.space_uid,
        askUid: ask.askUid,
        raisedSequence: ask.raisedSeq,
        state: ask.state,
        validFromSequence: sequence,
        message: canonicalProtoBytes(AskSchema, ask),
      };
      if (current.has(ask.askUid)) {
        throw new DurableLedgerInvariantError(
          "Ask query source contains a duplicate raise",
        );
      }
      expected.push(version);
      current.set(ask.askUid, { ask });
    } else if (event.case === "askResolved") {
      const pending = current.get(event.value.askUid);
      if (pending === undefined || resolved.has(event.value.askUid)) {
        throw new DurableLedgerInvariantError(
          "Ask query source resolution has no current version",
        );
      }
      resolved.add(event.value.askUid);
      const ask = clone(AskSchema, pending.ask);
      ask.state = event.value.state;
      ask.resolution = clone(
        AskResolutionSchema,
        requireMessage(
          event.value.resolution,
          "AskResolvedEvent.resolution",
        ),
      );
      const version: ExpectedVersion = {
        spaceUid: row.space_uid,
        askUid: ask.askUid,
        raisedSequence: ask.raisedSeq,
        state: ask.state,
        validFromSequence: sequence,
        message: canonicalProtoBytes(AskSchema, ask),
      };
      expected.push(version);
      current.set(ask.askUid, { ask });
    }
  }
  expected.sort((left, right) =>
    compareUtf8(left.spaceUid, right.spaceUid) ||
    compareUtf8(left.askUid, right.askUid) ||
    (left.validFromSequence < right.validFromSequence
      ? -1
      : left.validFromSequence > right.validFromSequence
      ? 1
      : 0)
  );
  const actual = database.query(
    `SELECT space_uid, ask_uid, raised_seq, state,
            valid_from_seq, message
     FROM ask_versions
     ORDER BY space_uid, ask_uid, valid_from_seq`,
  ).all() as Array<{
    space_uid: string;
    ask_uid: string;
    raised_seq: SQLiteBlob;
    state: number;
    valid_from_seq: SQLiteBlob;
    message: SQLiteBlob;
  }>;
  if (
    actual.length !== expected.length ||
    actual.some((row, index) => {
      const version = expected[index]!;
      return row.space_uid !== version.spaceUid ||
        row.ask_uid !== version.askUid ||
        decodeSequence(row.raised_seq) !== version.raisedSequence ||
        row.state !== version.state ||
        decodeSequence(row.valid_from_seq) !== version.validFromSequence ||
        !bytesEqual(row.message, version.message);
    })
  ) {
    throw new DurableLedgerInvariantError(
      "Ask query projection is inconsistent with the Space ledger",
    );
  }
}

export function validateAskTemporalMembershipsInsideTransaction(
  database: Database,
): void {
  const table = database.query(
    `SELECT sql FROM sqlite_schema
     WHERE type = 'table' AND name = 'ask_temporal_memberships'`,
  ).get() as { sql: string | null } | null;
  if (
    canonicalSql(table?.sql ?? null) !== canonicalSql(
      `CREATE TABLE ask_temporal_memberships (
         space_uid TEXT NOT NULL,
         state INTEGER NOT NULL CHECK(state BETWEEN 1 AND 4),
         node_level INTEGER NOT NULL CHECK(node_level BETWEEN 0 AND 64),
         node_start BLOB NOT NULL CHECK(length(node_start) = 8),
         raised_seq BLOB NOT NULL CHECK(length(raised_seq) = 8),
         ask_uid TEXT NOT NULL,
         version_valid_from_seq BLOB NOT NULL
           CHECK(length(version_valid_from_seq) = 8),
         PRIMARY KEY(
           space_uid, state, node_level, node_start, raised_seq, ask_uid
         ),
         FOREIGN KEY(space_uid, ask_uid, version_valid_from_seq)
           REFERENCES ask_versions(space_uid, ask_uid, valid_from_seq)
       ) STRICT, WITHOUT ROWID`,
    )
  ) {
    throw new DurableLedgerInvariantError(
      "Ask temporal membership table is invalid",
    );
  }
  for (const [name, expected] of [
    [
      "ask_temporal_memberships_update",
      `CREATE TRIGGER ask_temporal_memberships_update
       BEFORE UPDATE ON ask_temporal_memberships BEGIN
         SELECT RAISE(ABORT, 'Ask temporal membership is immutable');
       END`,
    ],
    [
      "ask_temporal_memberships_delete",
      `CREATE TRIGGER ask_temporal_memberships_delete
       BEFORE DELETE ON ask_temporal_memberships BEGIN
         SELECT RAISE(ABORT, 'Ask temporal membership is append-only');
       END`,
    ],
  ] as const) {
    const row = database.query(
      "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?",
    ).get(name) as { sql: string | null } | null;
    if (canonicalSql(row?.sql ?? null) !== canonicalSql(expected)) {
      throw new DurableLedgerInvariantError(
        `Ask temporal membership trigger ${name} is invalid`,
      );
    }
  }
  type Membership = {
    readonly spaceUid: string;
    readonly state: number;
    readonly nodeLevel: number;
    readonly nodeStart: bigint;
    readonly raisedSequence: bigint;
    readonly askUid: string;
    readonly versionSourceSequence: bigint;
  };
  const expected: Membership[] = [];
  const pairs = database.query(
    `SELECT pending.space_uid, pending.ask_uid,
            pending.raised_seq,
            pending.valid_from_seq AS pending_source_seq,
            terminal.state AS terminal_state,
            terminal.valid_from_seq AS terminal_source_seq
     FROM ask_versions AS pending
     JOIN ask_versions AS terminal
       ON terminal.space_uid = pending.space_uid
      AND terminal.ask_uid = pending.ask_uid
      AND terminal.state != ?
     WHERE pending.state = ?
     ORDER BY pending.space_uid, pending.ask_uid`,
  ).all(AskState.PENDING, AskState.PENDING) as Array<{
    space_uid: string;
    ask_uid: string;
    raised_seq: SQLiteBlob;
    pending_source_seq: SQLiteBlob;
    terminal_state: number;
    terminal_source_seq: SQLiteBlob;
  }>;
  for (const pair of pairs) {
    const raisedSequence = decodeSequence(pair.raised_seq);
    const pendingSourceSequence = decodeSequence(pair.pending_source_seq);
    const terminalSourceSequence = decodeSequence(pair.terminal_source_seq);
    if (
      pendingSourceSequence !== raisedSequence ||
      terminalSourceSequence <= raisedSequence ||
      ![
        AskState.ANSWERED,
        AskState.EXPIRED,
        AskState.CANCELLED,
      ].includes(pair.terminal_state)
    ) {
      throw new DurableLedgerInvariantError(
        "Ask temporal membership version pair is invalid",
      );
    }
    for (
      const block of uint64DyadicCover(
        raisedSequence,
        terminalSourceSequence,
      )
    ) {
      expected.push({
        spaceUid: pair.space_uid,
        state: AskState.PENDING,
        nodeLevel: block.level,
        nodeStart: block.start,
        raisedSequence,
        askUid: pair.ask_uid,
        versionSourceSequence: pendingSourceSequence,
      });
    }
    for (
      const block of uint64DyadicCover(
        terminalSourceSequence,
        UINT64_CARDINALITY,
      )
    ) {
      expected.push({
        spaceUid: pair.space_uid,
        state: pair.terminal_state,
        nodeLevel: block.level,
        nodeStart: block.start,
        raisedSequence,
        askUid: pair.ask_uid,
        versionSourceSequence: terminalSourceSequence,
      });
    }
  }
  expected.sort((left, right) =>
    compareUtf8(left.spaceUid, right.spaceUid) ||
    left.state - right.state ||
    left.nodeLevel - right.nodeLevel ||
    (left.nodeStart < right.nodeStart
      ? -1
      : left.nodeStart > right.nodeStart
      ? 1
      : left.raisedSequence < right.raisedSequence
      ? -1
      : left.raisedSequence > right.raisedSequence
      ? 1
      : compareUtf8(left.askUid, right.askUid))
  );
  const actual = database.query(
    `SELECT space_uid, state, node_level, node_start,
            raised_seq, ask_uid, version_valid_from_seq
     FROM ask_temporal_memberships
     ORDER BY space_uid, state, node_level, node_start, raised_seq, ask_uid`,
  ).all() as Array<{
    space_uid: string;
    state: number;
    node_level: number;
    node_start: SQLiteBlob;
    raised_seq: SQLiteBlob;
    ask_uid: string;
    version_valid_from_seq: SQLiteBlob;
  }>;
  if (
    actual.length !== expected.length ||
    actual.some((row, index) => {
      const membership = expected[index]!;
      return row.space_uid !== membership.spaceUid ||
        row.state !== membership.state ||
        row.node_level !== membership.nodeLevel ||
        decodeSequence(row.node_start) !== membership.nodeStart ||
        decodeSequence(row.raised_seq) !== membership.raisedSequence ||
        row.ask_uid !== membership.askUid ||
        decodeSequence(row.version_valid_from_seq) !==
          membership.versionSourceSequence;
    })
  ) {
    throw new DurableLedgerInvariantError(
      "Ask temporal memberships are inconsistent with Ask versions",
    );
  }
}

export function validateVoiceRouteAskOwnersInsideTransaction(
  database: Database,
): void {
  const rows = database.query(
    `SELECT owner.ask_uid, owner.call_uid,
            owner.source_commit_request,
            owner.source_commit_request_sha256,
            owner.candidate_set_sha256,
            asks.message AS ask_message,
            calls.message AS call_message
     FROM voice_route_asks AS owner
     JOIN asks ON asks.ask_uid = owner.ask_uid
     JOIN voice_calls AS calls ON calls.call_uid = owner.call_uid
     ORDER BY owner.ask_uid`,
  ).all() as Array<{
    ask_uid: string;
    call_uid: string;
    source_commit_request: SQLiteBlob;
    source_commit_request_sha256: SQLiteBlob;
    candidate_set_sha256: SQLiteBlob;
    ask_message: SQLiteBlob;
    call_message: SQLiteBlob;
  }>;
  const ownerCount = (database.query(
    "SELECT COUNT(*) AS count FROM voice_route_asks",
  ).get() as { count: number }).count;
  if (rows.length !== ownerCount) {
    throw new DurableLedgerInvariantError(
      "Voice route Ask owner coverage is incomplete",
    );
  }
  for (const row of rows) {
    const ask = decodeStoredCanonical(
      AskSchema,
      row.ask_message,
      "stored Voice route Ask is invalid",
    );
    const call = decodeStoredCanonical(
      VoiceCallSchema,
      row.call_message,
      "stored Voice route VoiceCall is invalid",
    );
    const request = decodeStoredCanonical(
      CommitPttRequestSchema,
      row.source_commit_request,
      "stored Voice route Commit request is invalid",
    );
    let confirmation: VoiceRouteConfirmation;
    try {
      confirmation = canonicalVoiceRouteConfirmation(
        call.callUid,
        request.clientRouteCandidates,
      );
    } catch {
      throw new DurableLedgerInvariantError(
        "stored Voice route candidate set is invalid",
      );
    }
    const candidates = database.query(
      `SELECT option_key, ordinal, route, candidate_sha256, label, reason
       FROM voice_route_candidates
       WHERE call_uid = ?
       ORDER BY ordinal`,
    ).all(call.callUid) as Array<{
      option_key: string;
      ordinal: number;
      route: SQLiteBlob;
      candidate_sha256: SQLiteBlob;
      label: string;
      reason: string;
    }>;
    const stateMatches =
      (ask.state === AskState.PENDING &&
        call.state === VoiceCallState.AWAITING_ROUTE) ||
      (ask.state === AskState.ANSWERED &&
        call.state === VoiceCallState.COMMITTED) ||
      ((ask.state === AskState.CANCELLED || ask.state === AskState.EXPIRED) &&
        call.state === VoiceCallState.CANCELLED);
    if (
      row.ask_uid !== ask.askUid ||
      row.call_uid !== call.callUid ||
      call.routingAskUid !== ask.askUid ||
      !bytesEqual(
        sha256(row.source_commit_request),
        row.source_commit_request_sha256,
      ) ||
      !bytesEqual(confirmation.candidateSetSha256, row.candidate_set_sha256) ||
      confirmation.candidates.length < 2 ||
      candidates.length !== confirmation.candidates.length ||
      ask.kind !== AskKind.CONFIRMATION ||
      ask.commitMode !== AnswerCommitMode.FORK_RESUME ||
      ask.allowsFreeText ||
      ask.expiryBehavior !== AskExpiryBehavior.FAIL ||
      ask.timeoutMs !== 86_400_000n ||
      ask.detail.case !== "extension" ||
      ask.detail.value.extensionUri !== "spaces.voice.route/1" ||
      ask.options.length !== confirmation.candidates.length ||
      !stateMatches
    ) {
      throw new DurableLedgerInvariantError(
        "stored Voice route Ask owner is inconsistent",
      );
    }
    for (let index = 0; index < candidates.length; index += 1) {
      const stored = candidates[index]!;
      const expected = confirmation.candidates[index]!;
      const route = decodeStoredCanonical(
        VoiceRouteSchema,
        stored.route,
        "stored Voice route candidate is invalid",
      );
      const option = ask.options[index]!;
      if (
        stored.ordinal !== index ||
        stored.option_key !== expected.optionKey ||
        stored.label !== expected.label ||
        stored.reason !== expected.reason ||
        !equals(VoiceRouteSchema, route, expected.route!) ||
        !bytesEqual(stored.candidate_sha256, expected.candidateSha256) ||
        option.optionKey !== expected.optionKey ||
        option.label !== expected.label ||
        option.description !== expected.reason
      ) {
        throw new DurableLedgerInvariantError(
          "stored Voice route candidate projection is inconsistent",
        );
      }
    }
  }
  const orphan = database.query(
    `SELECT 1 AS present
     FROM voice_calls AS calls
     LEFT JOIN voice_route_asks AS owner ON owner.call_uid = calls.call_uid
     WHERE (calls.state = ? OR calls.routing_ask_uid IS NOT NULL)
       AND owner.call_uid IS NULL
     LIMIT 1`,
  ).get(VoiceCallState.AWAITING_ROUTE) as { present: number } | null;
  if (orphan !== null) {
    throw new DurableLedgerInvariantError(
      "Voice route VoiceCall owner coverage is incomplete",
    );
  }
}
