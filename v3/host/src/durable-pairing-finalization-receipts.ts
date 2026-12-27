import { create, fromBinary } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { FinalizePairingRequestSchema, FinalizePairingResponseSchema, type FinalizePairingRequest, type FinalizePairingResponse } from "../../sdk/ts/src/gen/spaces/v1/pairing_service_pb.ts";
import { ClientSchema, type Client } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import type { PublicSigningKey } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { pairingHostCountersigningPayload } from "../../shared/ts/pairing-signatures.ts";
import { verifySessionAuthSignature } from "../../sdk/ts/src/session-auth.ts";
import { bytesEqual, HostSecurityInvariantError } from "./durable-host-security-utils.ts";
import type { DurablePairingRecord, DurablePairingRecords } from "./durable-pairing-records.ts";

export const PAIRING_FINALIZATION_RECEIPTS_TABLE_SQL = `
CREATE TABLE pairing_finalization_receipts (
  pairing_ceremony_uid TEXT PRIMARY KEY REFERENCES pairing_records(pairing_ceremony_uid),
  client_uid TEXT NOT NULL REFERENCES clients(client_uid),
  request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
  response BLOB NOT NULL CHECK(length(response) > 0 AND length(response) <= 16384)
) STRICT;
`;
type Receipt = { pairing_ceremony_uid: string; client_uid: string; request_sha256: Uint8Array; response: Uint8Array };
const hash = (value: Uint8Array) => new Uint8Array(createHash("sha256").update(value).digest());
function refuse(): never { throw new HostSecurityInvariantError("pairing completion receipt refused"); }

/** Same transaction as Client registration and ceremony consumption; never an upsert. */
export function storePairingFinalizationReceipt(database: Database, request: FinalizePairingRequest, response: FinalizePairingResponse): void {
  if (!database.inTransaction || response.client?.clientUid !== request.clientUid) refuse();
  const bytes = canonicalProtoBytes(FinalizePairingResponseSchema, response);
  if (bytes.length === 0 || bytes.length > 16_384) refuse();
  database.query("INSERT INTO pairing_finalization_receipts(pairing_ceremony_uid, client_uid, request_sha256, response) VALUES (?, ?, ?, ?)")
    .run(request.pairingCeremonyUid, request.clientUid, hash(canonicalProtoBytes(FinalizePairingRequestSchema, request)), bytes);
}

function decode(row: Receipt, record: DurablePairingRecord): FinalizePairingResponse {
  if (record.state !== "consumed" || row.pairing_ceremony_uid !== record.pairingCeremonyUid ||
      record.clientSignature === undefined || record.hostCountersignature === undefined ||
      row.response.length === 0 || row.response.length > 16_384) refuse();
  const response = fromBinary(FinalizePairingResponseSchema, row.response);
  if (!bytesEqual(canonicalProtoBytes(FinalizePairingResponseSchema, response), row.response) ||
      response.client === undefined || response.client.clientUid !== row.client_uid ||
      response.client.revokedAt !== undefined ||
      !bytesEqual(response.client.pairingTranscriptSha256, record.transcriptDigest) ||
      !bytesEqual(response.hostTranscriptSignature, record.hostCountersignature)) refuse();
  const request = create(FinalizePairingRequestSchema, { pairingCeremonyUid: record.pairingCeremonyUid,
    clientUid: row.client_uid, transcriptSha256: record.transcriptDigest, clientTranscriptSignature: record.clientSignature });
  if (!bytesEqual(hash(canonicalProtoBytes(FinalizePairingRequestSchema, request)), row.request_sha256)) refuse();
  return response;
}

/** Read-only response recovery. Changed/revoked Client bindings cannot regain trust through it. */
export function recoverPairingFinalization(database: Database, record: DurablePairingRecord,
  request: FinalizePairingRequest, currentClient: Client, hostKey: PublicSigningKey): FinalizePairingResponse {
  const row = database.query("SELECT * FROM pairing_finalization_receipts WHERE pairing_ceremony_uid = ?")
    .get(request.pairingCeremonyUid) as Receipt | null;
  if (!row || currentClient.revokedAt !== undefined ||
      !bytesEqual(hash(canonicalProtoBytes(FinalizePairingRequestSchema, request)), row.request_sha256)) refuse();
  const response = decode(row, record);
  if (currentClient.hostUid !== response.client!.hostUid ||
      !bytesEqual(canonicalProtoBytes(ClientSchema, currentClient), canonicalProtoBytes(ClientSchema, response.client!)) ||
      !verifySessionAuthSignature(hostKey,
        pairingHostCountersigningPayload(record.transcriptDigest, record.clientSignature!), response.hostTranscriptSignature)) refuse();
  return response;
}

/** Older consumed records without receipts remain unrecoverable; never fabricate their response. */
export function validatePairingFinalizationReceipts(database: Database, records: DurablePairingRecords): void {
  const rows = database.query("SELECT * FROM pairing_finalization_receipts").all() as Receipt[];
  for (const row of rows) {
    const record = records.read(row.pairing_ceremony_uid);
    if (record === undefined) refuse();
    decode(row, record);
    const client = database.query("SELECT client_uid FROM clients WHERE client_uid = ?").get(row.client_uid);
    if (!client) refuse();
  }
}
