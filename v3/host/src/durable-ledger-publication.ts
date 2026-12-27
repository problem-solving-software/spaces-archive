import { Database } from "bun:sqlite";
import { equals } from "@bufbuild/protobuf";
import { EventEnvelopeSchema } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import { StreamKind } from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import { decodeSequence, encodeSequence } from "./durable-space-ledger-support.ts";
import { readBoardEnvelopeAt } from "./y-dlv-misc-group1-group1.ts";
import type {
  DurableAttentionChangeListener,
  DurableBoardCommit,
  DurableBoardCommitListener,
  DurableGrantAuditCommit,
  DurableGrantAuditCommitListener,
  DurableLedgerCommit,
  DurableLedgerCommitListener,
  DurableMemoryCommitListener,
  RetiredAgentTurnAskCommit,
  SQLiteBlob,
} from "./durable-space-ledger.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

export class DurableLedgerPublication {
  readonly #database: Database;
  readonly #commitListeners = new Set<DurableLedgerCommitListener>();
  readonly #commitPublicationQueue: DurableLedgerCommit[] = [];
  #publishingCommits = false;
  readonly #ledgerCommitPublicationQueue: Array<{
    readonly conversation: DurableLedgerCommit;
    readonly boardEnvelopes: readonly EventEnvelope[];
  }> = [];
  #publishingLedgerCommits = false;
  readonly #attentionChangeListeners = new Set<DurableAttentionChangeListener>();
  readonly #memoryCommitListeners = new Set<DurableMemoryCommitListener>();
  readonly #boardCommitListeners = new Set<DurableBoardCommitListener>();
  readonly #boardCommitPublicationQueue: DurableBoardCommit[] = [];
  #publishingBoardCommits = false;
  readonly #grantAuditCommitListeners = new Set<DurableGrantAuditCommitListener>();
  readonly #grantAuditCommitPublicationQueue: DurableGrantAuditCommit[] = [];
  #publishingGrantAuditCommits = false;

  constructor(database: Database) { this.#database = database; }

  observeCommits(listener: DurableLedgerCommitListener): () => void {
    this.#commitListeners.add(listener);
    return () => { this.#commitListeners.delete(listener); };
  }

  observeAttentionChanges(listener: DurableAttentionChangeListener): () => void {
    this.#attentionChangeListeners.add(listener);
    return () => { this.#attentionChangeListeners.delete(listener); };
  }

  observeMemoryCommits(listener: DurableMemoryCommitListener): () => void {
    this.#memoryCommitListeners.add(listener);
    return () => { this.#memoryCommitListeners.delete(listener); };
  }

  observeBoardCommits(listener: DurableBoardCommitListener): () => void {
    this.#boardCommitListeners.add(listener);
    return () => { this.#boardCommitListeners.delete(listener); };
  }

  observeGrantAuditCommits(listener: DurableGrantAuditCommitListener): () => void {
    this.#grantAuditCommitListeners.add(listener);
    return () => { this.#grantAuditCommitListeners.delete(listener); };
  }

  close(): void {
    this.#commitListeners.clear();
    this.#commitPublicationQueue.length = 0;
    this.#ledgerCommitPublicationQueue.length = 0;
    this.#attentionChangeListeners.clear();
    this.#memoryCommitListeners.clear();
    this.#boardCommitListeners.clear();
    this.#boardCommitPublicationQueue.length = 0;
    this.#grantAuditCommitListeners.clear();
    this.#grantAuditCommitPublicationQueue.length = 0;
  }

  publishCommit(spaceUid: string, envelopes: readonly EventEnvelope[], additionalBoardEnvelopes: readonly EventEnvelope[] = []): void {
    const first = envelopes[0];
    const last = envelopes.at(-1);
    if (first === undefined || last === undefined) return;
    const projectionRows = this.#database.query(
      `SELECT conversation_seq, attempt_board_seq, item_board_seq
       FROM work_dispatch_terminal_bindings
       WHERE space_uid = ? AND conversation_seq >= ? AND conversation_seq <= ?
       UNION ALL
       SELECT conversation_seq, attempt_board_seq, item_board_seq
       FROM work_dispatch_state_transitions
       WHERE space_uid = ? AND conversation_seq >= ? AND conversation_seq <= ?
       ORDER BY conversation_seq`).all(
      spaceUid, encodeSequence(first.seq), encodeSequence(last.seq), spaceUid,
      encodeSequence(first.seq), encodeSequence(last.seq)) as Array<{
      conversation_seq: SQLiteBlob;
      attempt_board_seq: SQLiteBlob;
      item_board_seq: SQLiteBlob;
    }>;
    const projectedBoardEnvelopes = projectionRows.length === 0 ? [] : projectionRows.flatMap((row) => [
      readBoardEnvelopeAt(this.#database, spaceUid, decodeSequence(row.attempt_board_seq)),
      readBoardEnvelopeAt(this.#database, spaceUid, decodeSequence(row.item_board_seq)),
    ]);
    const boardBySequence = new Map<bigint, EventEnvelope>();
    for (const envelope of [...additionalBoardEnvelopes, ...projectedBoardEnvelopes]) {
      if (envelope.stream?.scopeUid !== spaceUid || envelope.stream.kind !== StreamKind.BOARD_EVENTS) {
        throw new DurableLedgerInvariantError("ledger publication Board envelope has the wrong stream");
      }
      const existing = boardBySequence.get(envelope.seq);
      if (existing !== undefined && !equals(EventEnvelopeSchema, existing, envelope)) {
        throw new DurableLedgerInvariantError("ledger publication Board sequence has conflicting envelopes");
      }
      boardBySequence.set(envelope.seq, envelope);
    }
    const boardEnvelopes = [...boardBySequence.values()].sort((left, right) => left.seq < right.seq ? -1 : left.seq > right.seq ? 1 : 0);
    this.#ledgerCommitPublicationQueue.push({ conversation: { spaceUid, firstSequence: first.seq, lastSequence: last.seq }, boardEnvelopes });
    if (this.#publishingLedgerCommits) return;
    this.#publishingLedgerCommits = true;
    try {
      let publication: { readonly conversation: DurableLedgerCommit; readonly boardEnvelopes: readonly EventEnvelope[] } | undefined;
      while ((publication = this.#ledgerCommitPublicationQueue.shift()) !== undefined) {
        this.publishBoardCommit(publication.conversation.spaceUid, publication.boardEnvelopes);
        this.#publishConversationCommit(publication.conversation);
      }
    } finally { this.#publishingLedgerCommits = false; }
  }

  #publishConversationCommit(commit: DurableLedgerCommit): void {
    this.#commitPublicationQueue.push(commit);
    if (this.#publishingCommits) return;
    this.#publishingCommits = true;
    try {
      let next: DurableLedgerCommit | undefined;
      while ((next = this.#commitPublicationQueue.shift()) !== undefined) {
        for (const listener of this.#commitListeners) {
          try { listener(next); } catch { /* committed truth cannot be rolled back */ }
        }
      }
    } finally { this.#publishingCommits = false; }
  }

  publishMemoryCommit(spaceUid: string, envelopes: readonly EventEnvelope[]): void {
    const first = envelopes[0]; const last = envelopes.at(-1);
    if (first === undefined || last === undefined) return;
    for (const listener of this.#memoryCommitListeners) {
      try { listener({ spaceUid, firstSequence: first.seq, lastSequence: last.seq }); } catch { /* committed truth */ }
    }
  }

  publishBoardCommit(spaceUid: string, envelopes: readonly EventEnvelope[]): void {
    const first = envelopes[0]; const last = envelopes.at(-1);
    if (first === undefined || last === undefined) return;
    this.#boardCommitPublicationQueue.push({ spaceUid, firstSequence: first.seq, lastSequence: last.seq });
    if (this.#publishingBoardCommits) return;
    this.#publishingBoardCommits = true;
    try {
      let commit: DurableBoardCommit | undefined;
      while ((commit = this.#boardCommitPublicationQueue.shift()) !== undefined) {
        for (const listener of this.#boardCommitListeners) {
          try { listener(commit); } catch { /* committed truth */ }
        }
      }
    } finally { this.#publishingBoardCommits = false; }
  }

  publishGrantAuditCommit(envelopes: readonly EventEnvelope[]): void {
    const first = envelopes[0]; const last = envelopes.at(-1);
    if (first === undefined || last === undefined) return;
    const hostUid = first.stream?.scopeUid;
    if (hostUid === undefined || first.stream?.kind !== StreamKind.GRANT_AUDIT || last.stream?.kind !== StreamKind.GRANT_AUDIT || last.stream.scopeUid !== hostUid || envelopes.some((envelope, index) => envelope.stream?.kind !== StreamKind.GRANT_AUDIT || envelope.stream.scopeUid !== hostUid || envelope.event.case !== "grantAudit" || envelope.seq !== first.seq + BigInt(index))) {
      throw new DurableLedgerInvariantError("Grant audit publication is not one contiguous Host range");
    }
    this.#grantAuditCommitPublicationQueue.push({ hostUid, firstSequence: first.seq, lastSequence: last.seq });
    if (this.#publishingGrantAuditCommits) return;
    this.#publishingGrantAuditCommits = true;
    try {
      let commit: DurableGrantAuditCommit | undefined;
      while ((commit = this.#grantAuditCommitPublicationQueue.shift()) !== undefined) {
        for (const listener of this.#grantAuditCommitListeners) {
          try { listener(commit); } catch { /* committed truth */ }
        }
      }
    } finally { this.#publishingGrantAuditCommits = false; }
  }

  publishRetiredAgentTurnAskCommits(commits: readonly RetiredAgentTurnAskCommit[]): void {
    const bySpace = new Map<string, EventEnvelope[]>();
    for (const commit of commits) { const envelopes = bySpace.get(commit.spaceUid) ?? []; envelopes.push(commit.envelope); bySpace.set(commit.spaceUid, envelopes); }
    for (const [spaceUid, envelopes] of bySpace) { envelopes.sort((left, right) => left.seq < right.seq ? -1 : left.seq > right.seq ? 1 : 0); this.publishCommit(spaceUid, envelopes); }
    for (const sequence of commits.map(({ attentionSequence }) => attentionSequence).sort((left, right) => left < right ? -1 : left > right ? 1 : 0)) this.publishAttentionChange(sequence);
  }

  publishAttentionChange(sequence: bigint): void {
    for (const listener of this.#attentionChangeListeners) {
      try { listener(sequence); } catch { /* committed truth cannot be rolled back */ }
    }
  }
}
