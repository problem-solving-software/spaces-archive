import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { DurableLedgerPublication } from "./durable-ledger-publication.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import { StreamKind } from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";

const envelope = (seq: bigint, kind: StreamKind): EventEnvelope => ({
  seq,
  stream: { scopeUid: "spc_alpha", kind },
  event: { case: "unknown", value: undefined },
} as unknown as EventEnvelope);

function hub(): { database: Database; publication: DurableLedgerPublication } {
  const database = new Database(":memory:", { strict: true });
  database.exec("CREATE TABLE work_dispatch_terminal_bindings (space_uid TEXT, conversation_seq BLOB, attempt_board_seq BLOB, item_board_seq BLOB)");
  database.exec("CREATE TABLE work_dispatch_state_transitions (space_uid TEXT, conversation_seq BLOB, attempt_board_seq BLOB, item_board_seq BLOB)");
  return { database, publication: new DurableLedgerPublication(database) };
}

test("queues re-entrant publication and preserves board-before-conversation order", () => {
  const { database, publication } = hub();
  const events: string[] = [];
  let nested = false;
  publication.observeBoardCommits((commit) => {
    events.push(`board(${commit.firstSequence})`);
    if (commit.firstSequence === 1n) publication.publishCommit("spc_alpha", [envelope(2n, StreamKind.SPACE_LEDGER)], [envelope(2n, StreamKind.BOARD_EVENTS)]);
  });
  publication.observeCommits((commit) => {
    if (nested) throw new Error("nested");
    nested = true;
    events.push(`conversation(${commit.firstSequence})`);
    nested = false;
  });
  publication.publishCommit("spc_alpha", [envelope(1n, StreamKind.SPACE_LEDGER)], [envelope(1n, StreamKind.BOARD_EVENTS)]);
  expect(events).toEqual(["board(1)", "conversation(1)", "board(2)", "conversation(2)"]);
  publication.close();
  database.close(false);
});

test("a throwing listener does not starve the next listener and close drops listeners", () => {
  const { database, publication } = hub();
  let delivered = 0;
  publication.observeBoardCommits(() => { throw new Error("fixture listener failure"); });
  publication.observeBoardCommits(() => { delivered += 1; });
  publication.publishBoardCommit("spc_alpha", [envelope(1n, StreamKind.BOARD_EVENTS)]);
  publication.close();
  publication.publishBoardCommit("spc_alpha", [envelope(2n, StreamKind.BOARD_EVENTS)]);
  expect(delivered).toBe(1);
  database.close(false);
});

test("grant-audit publication rejects non-contiguous ranges", () => {
  const { database, publication } = hub();
  const grant = (seq: bigint) => ({ ...envelope(seq, StreamKind.GRANT_AUDIT), stream: { scopeUid: "host_alpha", kind: StreamKind.GRANT_AUDIT }, event: { case: "grantAudit", value: {} } } as EventEnvelope);
  expect(() => publication.publishGrantAuditCommit([grant(1n), grant(3n)])).toThrow("contiguous Host range");
  publication.close();
  database.close(false);
});
