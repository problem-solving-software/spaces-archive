/**
 * Public ledger operations extracted from DurableSpaceLedgerRepository.

 * The class keeps every public method as a thin delegating wrapper with its exact
 * original signature, so all importers are unaffected.
 */

import {
  Database,
} from "bun:sqlite";
import {
  fromBinary,
} from "@bufbuild/protobuf";

import type {
  CreateThreadResponse,
  CreateDispatchResponse,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  CreateThreadResponseSchema,
  CreateDispatchResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";

import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import {
  ArtifactSchema,
  ArtifactVersionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";

import type {
  UsageAttributionRevision,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";

import {
  type PrincipalAuthorizationHead,
} from "./principal-authorization-feed.ts";

import {
  UsageAccountingReadRow,
  compareArtifactRecency,
  decodeSequence,
  encodeSequence,
  projectArtifacts,
  requireUID,
  sameCreateDispatchRequest,
  sameCreateThreadRequest,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
  requireLiveSpace,
  idempotencyRow,
} from "./durable-space-ledger-kernel.ts";
import {
  boardLastSequenceInsideTransaction,
  memoryLastSequenceInsideTransaction,
} from "./durable-space-ledger-validators.ts";
import {
  decodeUsageAccountingReadRow,
  replayBoardPage,
} from "./durable-ledger-ops.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  DurableArtifactProjection,
  DurableIdempotencyKey,
} from "./durable-space-ledger.ts";
import {
  DurableArtifactQuery,
  DurableArtifactRecord,
} from "./durable-space-ledger.ts";

import {
  DurableStreamBoundary,
} from "./durable-space-ledger.ts";

export function ledgerPrincipalAuthorizationMirrorHead(
  database: Database,
): PrincipalAuthorizationHead | undefined {
    const row = database.query(
      `SELECT host_uid, last_seq, last_digest_sha256
       FROM principal_authorization_mirror_head WHERE singleton = 1`).get() as {
      host_uid: string;
      last_seq: number;
      last_digest_sha256: SQLiteBlob;
    } | null;
    return row === null
      ? undefined
      : {
        hostUid: row.host_uid,
        lastSeq: row.last_seq,
        lastDigestSha256: new Uint8Array(row.last_digest_sha256),
      };
  }

export function ledgerBoardEventMaxFrameBytes(
  _database: Database,
  boardEventMaxFrameBytes: number | undefined,
): number | undefined {
    return boardEventMaxFrameBytes;
  }

export function ledgerDispatchIdempotencyResult(
  database: Database,
  idempotency: DurableIdempotencyKey,
): CreateDispatchResponse | undefined {
    requireUID(idempotency.principalUid, "idempotency principal_uid");
    requireUID(idempotency.method, "idempotency method");
    requireUID(idempotency.key, "idempotency key");
    if (idempotency.requestBytes.byteLength === 0) {
      throw new DurableLedgerInvariantError(
        "idempotency request bytes must not be empty");
    }
    const existing = database
      .query(
        "SELECT request, result_type, result FROM idempotency_results WHERE principal_uid = ? AND method = ? AND idempotency_key = ?")
      .get(
        idempotency.principalUid,
        idempotency.method,
        idempotency.key) as {
        request: SQLiteBlob;
        result_type: string;
        result: SQLiteBlob;
      } | null;
    if (existing === null) return undefined;
    if (!sameCreateDispatchRequest(existing.request, idempotency.requestBytes)) {
      throw new DurableLedgerInvariantError(
        "idempotency key was already used with a different request");
    }
    if (existing.result_type !== CreateDispatchResponseSchema.typeName) {
      throw new DurableLedgerInvariantError(
        "stored CreateDispatch idempotency result type is invalid");
    }
    return fromBinary(CreateDispatchResponseSchema, existing.result);
  }

export function ledgerCreateThreadIdempotencyResult(
  database: Database,
  idempotency: DurableIdempotencyKey,
): CreateThreadResponse | undefined {
    const existing = idempotencyRow(database, idempotency);
    if (existing === null) return undefined;
    if (!sameCreateThreadRequest(existing.request, idempotency.requestBytes)) {
      throw new DurableLedgerInvariantError(
        "idempotency key was already used with a different request");
    }
    if (existing.result_type !== CreateThreadResponseSchema.typeName) {
      throw new DurableLedgerInvariantError(
        "stored CreateThread idempotency result type is invalid");
    }
    return fromBinary(CreateThreadResponseSchema, existing.result);
  }

export function ledgerLatestUsageAttribution(
  database: Database,
  turnUid: string,
): UsageAttributionRevision | undefined {
    requireUID(turnUid, "turn_uid");
    const coverage = database.query(
      `SELECT
         (SELECT COUNT(*) FROM usage_attribution_revisions
          WHERE turn_uid = ?) AS revision_count,
         (SELECT COUNT(*) FROM usage_accounting_entries
          WHERE turn_uid = ?) AS entry_count`).get(turnUid, turnUid) as {
      revision_count: number;
      entry_count: number;
    };
    if (
      !Number.isSafeInteger(coverage.revision_count) ||
      !Number.isSafeInteger(coverage.entry_count) ||
      coverage.revision_count !== coverage.entry_count
    ) {
      throw new DurableLedgerInvariantError(
        "usage accounting Turn projection lost canonical coverage");
    }
    const row = database.query(
      `SELECT entry.accounting_seq, entry.space_uid, entry.thread_uid,
              entry.participant_uid, entry.dispatch_uid,
              entry.autonomy_session_uid, entry.execution_lease_uid,
              entry.provider_ref, entry.model_ref, entry.occurred_seconds,
              entry.occurred_nanos, entry.terminal, entry.token_source,
              entry.prompt_token_delta, entry.completion_token_delta,
              entry.cached_prompt_token_delta, entry.cost_currency_ref,
              entry.cost_delta_micros, entry.cost_source,
              entry.prompt_token_delta_negative,
              entry.completion_token_delta_negative,
              entry.cached_prompt_token_delta_negative,
              entry.cost_delta_negative,
              entry.pricing_basis_sha256, revision.message
       FROM usage_accounting_entries AS entry
       JOIN usage_attribution_revisions AS revision
         ON revision.turn_uid = entry.turn_uid
        AND revision.revision_count = entry.revision_count
       WHERE entry.turn_uid = ?
       ORDER BY entry.revision_count DESC LIMIT 1`).get(turnUid) as UsageAccountingReadRow | null;
    return row === null
      ? undefined
      : decodeUsageAccountingReadRow(database, row, turnUid);
  }

export function ledgerUsageAccountingSequence(
  database: Database,
): bigint {
    const row = database.query(
      `SELECT last_seq FROM usage_accounting_state WHERE singleton = 1`).get() as { last_seq: SQLiteBlob } | null;
    if (row === null) {
      throw new DurableLedgerInvariantError("usage accounting state is missing");
    }
    return decodeSequence(row.last_seq);
  }

export function ledgerBoardStreamBoundary(
  database: Database,
  spaceUid: string,
): DurableStreamBoundary {
    const transaction = database.transaction(() => {
      requireLiveSpace(database, spaceUid);
      const lastSequence = boardLastSequenceInsideTransaction(database, spaceUid);
      return {
        lastSequence,
        retentionFloorSequence: lastSequence === 0n ? 0n : 1n,
      } satisfies DurableStreamBoundary;
    });
    return transaction.deferred();
  }

export function ledgerReplayBoardPage(
  database: Database,
  spaceUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
): readonly EventEnvelope[] {
    requireLiveSpace(database, spaceUid);
    return replayBoardPage(database, 
      spaceUid,
      fromSequence,
      limit,
      throughSequence);
  }

export function ledgerReplayAcceptedBoardSubscriptionPage(
  database: Database,
  spaceUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
): readonly EventEnvelope[] {
    return replayBoardPage(database, 
      spaceUid,
      fromSequence,
      limit,
      throughSequence);
  }

export function ledgerGetArtifact(
  database: Database,
  artifactUid: string,
): DurableArtifactRecord {
    requireUID(artifactUid, "artifact_uid");
    const artifact = readRequired(database, "artifacts", "artifact_uid", artifactUid, ArtifactSchema);
    requireLiveSpace(database, artifact.spaceUid);
    const versions = (database.query(
      "SELECT message FROM artifact_versions WHERE artifact_uid = ? ORDER BY version").all(artifactUid) as Array<{ message: SQLiteBlob }>).map(({ message }) =>
      fromBinary(ArtifactVersionSchema, message)
    );
    return { artifact, versions };
  }

export function ledgerListArtifacts(
  database: Database,
  spaceUid: string,
  query: DurableArtifactQuery = {},
  asOfSequence?: bigint,
): DurableArtifactProjection {
    requireLiveSpace(database, spaceUid);
    const sequence = asOfSequence ?? memoryLastSequenceInsideTransaction(database, spaceUid);
    if (sequence < 0n || sequence > memoryLastSequenceInsideTransaction(database, spaceUid)) {
      throw new DurableLedgerInvariantError("artifact snapshot sequence is outside retained memory history");
    }
    const rows = database.query(
      "SELECT envelope FROM memory_events WHERE space_uid = ? AND seq <= ? ORDER BY seq").all(spaceUid, encodeSequence(sequence)) as Array<{ envelope: SQLiteBlob }>;
    const projection = projectArtifacts(
      rows.map(({ envelope }) => fromBinary(EventEnvelopeSchema, envelope)),
      sequence);
    const kinds = new Set(query.kinds ?? []);
    return {
      artifacts: projection.artifacts.filter((artifact) =>
        (kinds.size === 0 || kinds.has(artifact.kind)) &&
        (query.includeArchived === true || artifact.archivedAt === undefined)
      ).sort(compareArtifactRecency),
      asOfSequence: sequence,
    };
  }

export function ledgerArtifactStoreUsage(
  database: Database,
  spaceUid: string,
): bigint {
    requireLiveSpace(database, spaceUid);
    const row = database.query(
      `SELECT COALESCE(SUM(size_bytes), 0) AS used_bytes FROM (
         SELECT DISTINCT v.content_sha256, v.size_bytes
         FROM artifact_versions v JOIN artifacts a ON a.artifact_uid = v.artifact_uid
         WHERE a.space_uid = ? AND v.content_evicted = 0
       )`).get(spaceUid) as { used_bytes: number };
    return BigInt(row.used_bytes);
  }
