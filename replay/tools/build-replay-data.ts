// Builds replay/ledger.json and replay/ledger.js from decoder output.
//
// Usage (from the repository root, after `cd v3 && bun install`):
//   bun replay/tools/decode-host-db.ts <backup host.sqlite3>  > /tmp/before-reset.json
//   bun replay/tools/decode-host-db.ts <durable host.sqlite3> > /tmp/durable.json
//   bun replay/tools/build-replay-data.ts /tmp/before-reset.json /tmp/durable.json <durable host.sqlite3>
//
// Three Host databases from the v3 development runs exist. The durable one is
// the main record. An 18 August backup holds six earlier events that were
// reset away the same day. A third, 18 August "clean" copy holds exactly the
// first eight events of the durable ledger and adds nothing, so it is not an
// input (decode it and compare if you want to check).
//
// The decoded protobuf records are copied through unchanged. This script only
// adds what the records cannot say about themselves: which database an event
// is from, a global order, the day it happened and how that day is known, and
// table statistics for the durable database. Every addition is listed under
// `about.additions`.
import { Database } from "bun:sqlite";

const [beforeResetPath, durablePath, durableDbPath] = process.argv.slice(2);
if (!beforeResetPath || !durablePath || !durableDbPath) {
  console.error(
    "usage: bun replay/tools/build-replay-data.ts <before-reset.json> <durable.json> <durable host.sqlite3>",
  );
  process.exit(2);
}

type Json = Record<string, any>;
const beforeReset = (await Bun.file(beforeResetPath).json()) as Json;
const durable = (await Bun.file(durablePath).json()) as Json;
const db = new Database(durableDbPath, { readonly: true });

// UUIDv7 ids carry their creation time in the first 48 bits. Ids with the
// prefix 018f0e7e2a0b were minted by the fixed development clock and carry no
// real time; only the other ids are used.
const FIXTURE_PREFIX = "018f0e7e2a0b";
function uuidv7Time(uid: string | undefined): string | undefined {
  if (!uid) return undefined;
  const hex = uid.split("_")[1];
  if (!hex || hex.startsWith(FIXTURE_PREFIX)) return undefined;
  return new Date(parseInt(hex.slice(0, 12), 16)).toISOString();
}

function eventKind(envelope: Json): string {
  return Object.keys(envelope.ledger ?? {})[0] ?? "unknown";
}

type Source = {
  id: string;
  label: string;
  description: string;
  decoded: Json;
  spaceOrder: string[];
  textDay: (spaceUid: string, seq: number) => { day: string; basis: string } | undefined;
};

const sources: Source[] = [
  {
    id: "before-reset",
    label: "Before the reset",
    description:
      "An 18 August 2026 backup of the development Host database, taken before it was reset for the Gate 3A runs. Its six events are not in the durable database.",
    decoded: beforeReset,
    // The development ids are sequential (…5a, …65, …66), so they give the
    // creation order of the three Spaces.
    spaceOrder: [
      "spc_018f0e7e2a0b705a800000000000005a",
      "spc_018f0e7e2a0b70658000000000000065",
      "spc_018f0e7e2a0b70668000000000000066",
    ],
    textDay: () => ({
      day: "2026-08-18",
      basis:
        "Dated by the backup itself, written on 18 August 2026 (its folder is named …-20260818 and one Space is named \"Participants Gate 20260818\"). Order across Spaces follows the sequential development ids.",
    }),
  },
  {
    id: "durable",
    label: "The durable database",
    description:
      "The Host's durable development database after the reset: the Gate 3A runs of 18, 19 and 21 August 2026.",
    decoded: durable,
    spaceOrder: ["spc_018f0e7e2a0b70658000000000000065", "spc_01a024b87d247ffb89a471a5e5a2874e"],
    textDay: (spaceUid, seq) => {
      if (spaceUid !== "spc_018f0e7e2a0b70658000000000000065") return undefined;
      if (seq <= 8)
        return {
          day: "2026-08-18",
          basis:
            "Dated by the note text in seq 2 (\"… 2026-08-18\"); the memory entry and artifact written in the same run carry the same date.",
        };
      if (seq <= 14) return { day: "2026-08-19", basis: "Dated by the turn text (\"… 2026-08-19\")." };
      if (seq === 15) return { day: "2026-08-21", basis: "Dated by the turn text (\"mvp-accept-2026-08-21\")." };
      return undefined;
    },
  },
];

let index = 0;
const events: Json[] = [];
for (const source of sources) {
  const ordered = [...source.decoded.ledger].sort((a: Json, b: Json) => {
    const sa = source.spaceOrder.indexOf(a.stream.scopeUid);
    const sb = source.spaceOrder.indexOf(b.stream.scopeUid);
    if (sa < 0 || sb < 0) throw new Error(`unknown space in ${source.id}`);
    return sa - sb || Number(a.seq) - Number(b.seq);
  });
  for (const envelope of ordered) {
    const spaceUid = envelope.stream.scopeUid as string;
    const seq = Number(envelope.seq);
    const kind = eventKind(envelope);
    const body = envelope.ledger?.[kind] ?? {};
    const createdId =
      kind === "dispatchCreated" ? body.dispatch?.dispatchUid
      : kind === "askRaised" ? body.ask?.askUid
      : kind === "threadCreated" ? body.thread?.threadUid
      : undefined;
    const exact = uuidv7Time(createdId);
    const related = uuidv7Time(body.turn?.turnUid ?? body.turnUid);
    let when: Json;
    if (exact) {
      when = { day: exact.slice(0, 10), utc: exact, basis: "Reconstructed from the UUIDv7 creation time of the record this event created; the envelope clock is fixed." };
    } else if (related) {
      when = {
        day: related.slice(0, 10),
        utc: related,
        approximate: true,
        basis: "Within moments of this time: the turn's UUIDv7 records when it was queued, and the echo agent replies immediately.",
      };
    } else {
      const text = source.textDay(spaceUid, seq);
      if (!text) throw new Error(`no date provenance for ${source.id} ${spaceUid} seq ${seq}`);
      when = { day: text.day, basis: text.basis };
    }
    events.push({ index: index++, database: source.id, spaceUid, seq, kind, when, envelope });
  }
}

const tables = db
  .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
  .all() as { name: string }[];
const tableRows = tables.map(({ name }) => ({
  name,
  rows: (db.query(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number }).n,
}));
const indexCount = (db.query("SELECT count(*) AS n FROM sqlite_master WHERE type = 'index'").get() as { n: number }).n;

function counts(decoded: Json) {
  return {
    events: decoded.ledger.length,
    spaces: decoded.spaces.length,
    participants: decoded.participants.length,
    turns: decoded.turns.length,
    dispatches: decoded.dispatches.length,
    asks: decoded.asks.length,
  };
}

const out = {
  about: {
    title: "The complete recorded activity of the Spaceskit Host",
    description:
      "The complete recorded real activity in the surviving Spaceskit (v3) Host ledgers: development runs on the owner's Mac, 18–21 August 2026. The Host listened on 127.0.0.1 only. The participants are a test owner identity, two synthetic askers and two echo agents. No other person or language model appears in these records. A later review records one on-device Foundation Models turn outside these surviving ledgers.",
    source:
      "Two Host databases (`host.sqlite3` with its WAL) from the development runs, decoded with replay/tools/decode-host-db.ts against the spaces.v1 contract in v3/proto. Records are canonical proto-JSON, copied through unchanged.",
    review:
      "Reviewed line by line before publication. Nothing was removed or edited: every string in the records is text typed during the runs or fixture text from the code.",
    clock:
      "The records use a fixed development timestamp: emittedAt/createdAt reads 2026-07-14T18:00:00Z, and most ids were minted from the same clock. Real times come from the ids created on 21 August and, for earlier events, from the dates written into the notes and the backup. Each event carries `when` and the basis for it.",
    listener: "127.0.0.1:8787",
    schemaVersion: durable.schemaVersion,
    tableCount: tableRows.length,
    tablesWithRows: tableRows.filter((t) => t.rows > 0).length,
    indexCount,
    additions:
      "Added by build-replay-data.ts, not part of the records: databases[].id/label/description/roster, events[].index/database/spaceUid/seq/kind/when, tables.",
  },
  databases: sources.map((source) => ({
    id: source.id,
    label: source.label,
    description: source.description,
    schemaVersion: source.decoded.schemaVersion,
    counts: counts(source.decoded),
    spaces: source.decoded.spaces,
    participants: source.decoded.participants,
    roster: source.decoded.spaceParticipants.map((r: Json) => ({ spaceUid: r.space_uid, participantUid: r.participant_uid })),
    threads: source.decoded.threads,
    finalState: { turns: source.decoded.turns, dispatches: source.decoded.dispatches, asks: source.decoded.asks },
  })),
  events,
  tables: tableRows,
};

const here = new URL("..", import.meta.url).pathname;
await Bun.write(`${here}ledger.json`, JSON.stringify(out, null, 2) + "\n");
await Bun.write(
  `${here}ledger.js`,
  "// Generated from ledger.json by tools/build-replay-data.ts so the page also works from file://.\n" +
    "window.SPACESKIT_LEDGER = " + JSON.stringify(out) + ";\n",
);
console.error(`wrote ${events.length} events from ${sources.length} databases, ${tableRows.length} tables`);
