// Decodes a Spaceskit Host SQLite database into the JSON the replay page reads.
//
// Usage (from the repository root, after `cd v3 && bun install`):
//   bun replay/tools/decode-host-db.ts <path-to-host.sqlite3> > <scratch-directory>/raw-decoded.json
//
// Opens the database read-only. Every stored row is a protobuf message in the
// `spaces.v1` contract; this script decodes them with the generated SDK in
// v3/sdk/ts and emits canonical proto-JSON. The published `replay/ledger.js`
// was produced from this output and then reviewed by hand (see replay/README.md).
import { Database } from "bun:sqlite";
// The protobuf runtime is imported from v3/node_modules so it is the same module
// instance the generated SDK uses (two copies would break enum-name rendering).
import {
  createRegistry,
  fromBinary,
  toJson,
  type DescMessage,
} from "../../v3/node_modules/@bufbuild/protobuf/dist/esm/index.js";
import {
  file_google_protobuf_struct,
  file_google_protobuf_timestamp,
} from "../../v3/node_modules/@bufbuild/protobuf/dist/esm/wkt/index.js";

import { EventEnvelopeSchema } from "../../v3/sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  AskSchema,
  DispatchSchema,
  ThreadSchema,
  TurnSchema,
  file_spaces_v1_conversation_types,
} from "../../v3/sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ParticipantSchema,
  SpaceSchema,
  file_spaces_v1_identity,
} from "../../v3/sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { file_spaces_v1_event_envelope } from "../../v3/sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import { file_spaces_v1_execution_types } from "../../v3/sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { file_spaces_v1_storage_types } from "../../v3/sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import { file_spaces_v1_attention_types } from "../../v3/sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";

const path = process.argv[2];
if (!path) {
  console.error("usage: bun replay/tools/decode-host-db.ts <host.sqlite3>");
  process.exit(2);
}

const registry = createRegistry(
  file_google_protobuf_struct,
  file_google_protobuf_timestamp,
  file_spaces_v1_identity,
  file_spaces_v1_conversation_types,
  file_spaces_v1_event_envelope,
  file_spaces_v1_execution_types,
  file_spaces_v1_storage_types,
  file_spaces_v1_attention_types,
);

const db = new Database(path, { readonly: true });

function decodeRows(sql: string, schema: DescMessage, column = "message") {
  const rows = db.query(sql).all() as Record<string, unknown>[];
  return rows.map((row) => {
    const bytes = row[column] as Uint8Array;
    const message = fromBinary(schema, bytes);
    return toJson(schema, message, { registry, alwaysEmitImplicit: false });
  });
}

const out = {
  schemaVersion: (db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
  spaces: decodeRows("SELECT message FROM spaces ORDER BY space_uid", SpaceSchema),
  participants: decodeRows("SELECT message FROM participants ORDER BY participant_uid", ParticipantSchema),
  spaceParticipants: db.query("SELECT space_uid, participant_uid FROM space_participants ORDER BY space_uid, participant_uid").all(),
  threads: decodeRows("SELECT message FROM threads ORDER BY thread_uid", ThreadSchema),
  turns: decodeRows("SELECT message FROM turns ORDER BY turn_uid", TurnSchema),
  dispatches: decodeRows("SELECT message FROM dispatches ORDER BY dispatch_uid", DispatchSchema),
  asks: decodeRows("SELECT message FROM asks ORDER BY ask_uid", AskSchema),
  ledger: decodeRows("SELECT envelope FROM space_ledger ORDER BY space_uid, seq", EventEnvelopeSchema, "envelope"),
};

console.log(JSON.stringify(out, null, 2));
