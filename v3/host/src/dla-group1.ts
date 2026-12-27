/**
 * Public ledger operations extracted from DurableSpaceLedgerRepository.

 * The class keeps every public method as a thin delegating wrapper with its exact
 * original signature, so all importers are unaffected.
 */

import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
} from "@bufbuild/protobuf";

import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import {
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  ConsumeExecutionLeaseRequest,
  ConsumeExecutionLeaseResponse,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  ConsumeExecutionLeaseResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";

import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import type {
  BridgeConfiguration,
  WorkAttempt,
  WorkItem,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  BridgeConfigurationSchema,
  WorkAttemptSchema,
  WorkAttemptState,
  WorkItemSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  WorkEffectInvocationSchema,
  WorkSnapshotRowSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import { providerForExecutionLease, validateInstalledProviderSeal } from "./dlctx-provider-seal.ts";
import {
  bytesEqual,
  compareTimestamps,
  compareWorkSnapshotOrder,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  requireMessage,
  requireTypedUID,
  requireUID,
  sha256,
  timestamp,
  validateStoredFoundationWorkAttempt,
  validateStoredFoundationWorkItem,
  validateWorkPageLimit,
  workSnapshotOrderKey,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  requireLiveSpace,
} from "./durable-space-ledger-kernel.ts";
import {
  boardLastSequenceInsideTransaction,
} from "./durable-space-ledger-validators.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  WorkStorageLimits,
} from "./durable-space-ledger.ts";
import {
  MAX_ASSIGNABLE_SEQUENCE,
  DurableWorkSnapshotPageQuery,
  DurableWorkSnapshotPage,
  DurableWorkItemPageQuery,
} from "./durable-space-ledger.ts";

import {
  MAX_UINT64,
} from "./host-router.ts";

import {
  DurableWorkAttemptPage,
  DurableWorkAttemptPageQuery,
  DurableWorkItemPage,
  ExecutionLeaseWorkerGenerationSeal,
} from "./durable-space-ledger.ts";

export function ledgerWorkStorageLimits(
  _database: Database,
  workStorageLimits: WorkStorageLimits,
): WorkStorageLimits {
    return { ...workStorageLimits };
  }

export function ledgerFindWorkEffectLease(
  database: Database,
  executionLeaseUid: string,
): {
    readonly leaseFrame: Uint8Array;
    readonly state: ExecutionLeaseState;
  } | undefined {
    const row = database.query(
      `SELECT lease, state FROM work_effect_leases WHERE execution_lease_uid = ?`).get(executionLeaseUid) as { lease: SQLiteBlob; state: number } | null;
    return row === null ? undefined : {
      leaseFrame: new Uint8Array(row.lease),
      state: row.state as ExecutionLeaseState,
    };
  }

export function ledgerFindLiveWorkEffectLeaseForAttempt(
  database: Database,
  workAttemptUid: string,
): Uint8Array | undefined {
    const row = database.query(
      `SELECT lease FROM work_effect_leases
       WHERE work_attempt_uid = ? AND state IN (?, ?)`).get(
      workAttemptUid,
      ExecutionLeaseState.ISSUED,
      ExecutionLeaseState.CONSUMED) as { lease: SQLiteBlob } | null;
    return row === null ? undefined : new Uint8Array(row.lease);
  }

export function ledgerAllocateWorkEffectWorkerGeneration(
  database: Database,
  executionLeaseUid: string,
): bigint {
    const transaction = database.transaction(() => {
      const state = database.query(
        `SELECT next_generation FROM work_effect_worker_generation_state
         WHERE singleton = 1`).get() as { next_generation: SQLiteBlob };
      const generation = decodeSequence(state.next_generation);
      if (generation < 1n || generation === MAX_UINT64) {
        throw new DurableLedgerInvariantError("Work Worker generation is exhausted");
      }
      const bound = database.query(
        `UPDATE work_effect_leases SET worker_generation = ?
         WHERE execution_lease_uid = ? AND state = ? AND worker_generation IS NULL`).run(
        encodeSequence(generation),
        executionLeaseUid,
        ExecutionLeaseState.ISSUED);
      if (bound.changes !== 1) {
        throw new DurableLedgerInvariantError("Work Worker generation allocation lost");
      }
      database.query(
        `UPDATE work_effect_worker_generation_state SET next_generation = ?
         WHERE singleton = 1`).run(encodeSequence(generation + 1n));
      return generation;
    });
    return transaction.immediate();
  }

export function ledgerConsumeWorkEffectExecutionLease(
  database: Database,
  clock: () => Date,
  request: ConsumeExecutionLeaseRequest,
): ConsumeExecutionLeaseResponse {
    const transaction = database.transaction(() => {
      const row = database.query(
        `SELECT state, lease, invocation FROM work_effect_leases
         WHERE execution_lease_uid = ?`).get(request.executionLeaseUid) as {
        state: number;
        lease: SQLiteBlob;
        invocation: SQLiteBlob;
      } | null;
      if (row === null || row.state !== ExecutionLeaseState.ISSUED) {
        throw new DurableLedgerInvariantError("Work ExecutionLease is not ISSUED");
      }
      const lease = decodeStoredCanonical(
        ExecutionLeaseSchema,
        row.lease,
        "stored Work ExecutionLease is invalid");
      const invocation = decodeStoredCanonical(
        WorkEffectInvocationSchema,
        row.invocation,
        "stored Work effect invocation is invalid");
      if (
        request.workerRef !== lease.workerRef ||
        !bytesEqual(request.nonce, lease.nonce) ||
        !bytesEqual(request.hostSignature, lease.hostSignature)
      ) throw new DurableLedgerInvariantError("Work ExecutionLease consume binding mismatch");
      const consumedAt = timestamp(clock());
      if (
        lease.expiresAt === undefined ||
        compareTimestamps(lease.expiresAt, consumedAt) <= 0
      ) {
        database.query(
          `UPDATE work_effect_leases SET state = ?
           WHERE execution_lease_uid = ? AND state = ?`).run(
          ExecutionLeaseState.EXPIRED,
          lease.executionLeaseUid,
          ExecutionLeaseState.ISSUED);
        throw new DurableLedgerInvariantError("Work ExecutionLease is expired");
      }
      const changed = database.query(
        `UPDATE work_effect_leases SET state = ?, consumed_at = ?
         WHERE execution_lease_uid = ? AND state = ?`).run(
        ExecutionLeaseState.CONSUMED,
        canonicalProtoBytes(TimestampSchema, consumedAt),
        lease.executionLeaseUid,
        ExecutionLeaseState.ISSUED);
      if (changed.changes !== 1) {
        throw new DurableLedgerInvariantError("Work ExecutionLease consume CAS lost");
      }
      return create(ConsumeExecutionLeaseResponseSchema, {
        lease,
        consumedAt,
        state: ExecutionLeaseState.CONSUMED,
        workEffectInvocation: invocation,
      });
    });
    return transaction.immediate();
  }

export function ledgerFindExecutionLeaseWorkerGeneration(
  database: Database,
  executionLeaseUid: string,
): bigint | undefined {
    requireUID(executionLeaseUid, "execution_lease_uid");
    const row = database.query(
      `SELECT worker_generation, allocated_at
       FROM execution_lease_worker_generations
       WHERE execution_lease_uid = ?
       ORDER BY worker_generation DESC LIMIT 1`).get(executionLeaseUid) as {
      worker_generation: SQLiteBlob;
      allocated_at: SQLiteBlob;
    } | null;
    if (row === null) return undefined;
    decodeStoredCanonical(
      TimestampSchema,
      row.allocated_at,
      "stored Worker generation allocation timestamp is invalid");
    const generation = decodeSequence(row.worker_generation);
    if (generation === 0n) {
      throw new DurableLedgerInvariantError("stored Worker generation is invalid");
    }
    return generation;
  }

export function ledgerFindExecutionLeaseWorkerGenerationSeal(
  database: Database,
  executionLeaseUid: string,
  workerGeneration?: bigint,
): ExecutionLeaseWorkerGenerationSeal | undefined {
    requireUID(executionLeaseUid, "execution_lease_uid");
    if (
      workerGeneration !== undefined &&
      (workerGeneration < 1n || workerGeneration > MAX_UINT64)
    ) {
      throw new DurableLedgerInvariantError("Worker generation is invalid");
    }
    const row = database.query(
      `SELECT worker_generation, allocated_at,
              installed_codex_seal, installed_codex_seal_sha256
       FROM execution_lease_worker_generations
       WHERE execution_lease_uid = ?
         AND (? IS NULL OR worker_generation = ?)
       ORDER BY worker_generation DESC LIMIT 1`).get(
      executionLeaseUid,
      workerGeneration === undefined ? null : encodeSequence(workerGeneration),
      workerGeneration === undefined ? null : encodeSequence(workerGeneration)) as {
      worker_generation: SQLiteBlob;
      allocated_at: SQLiteBlob;
      installed_codex_seal: SQLiteBlob | null;
      installed_codex_seal_sha256: SQLiteBlob | null;
    } | null;
    if (row === null) return undefined;
    decodeStoredCanonical(
      TimestampSchema,
      row.allocated_at,
      "stored Worker generation allocation timestamp is invalid");
    const generation = decodeSequence(row.worker_generation);
    if (generation === 0n) {
      throw new DurableLedgerInvariantError("stored Worker generation is invalid");
    }
    if (
      (row.installed_codex_seal === null) !==
        (row.installed_codex_seal_sha256 === null)
    ) {
      throw new DurableLedgerInvariantError(
        "stored Worker generation Codex seal is partial");
    }
    if (row.installed_codex_seal === null) {
      return { workerGeneration: generation };
    }
    const provider = providerForExecutionLease(database, executionLeaseUid);
    try {
      const validated = validateInstalledProviderSeal(
        provider, row.installed_codex_seal, row.installed_codex_seal_sha256!,
      );
      return {
        workerGeneration: generation,
        ...(provider === "anthropic.claude-code" ? { provider } : {}),
        seal: validated.seal,
        sealSha256: validated.sha256,
      };
    } catch {
      throw new DurableLedgerInvariantError(
        provider === "openai.codex-app-server"
          ? "stored Worker generation Codex seal is invalid"
          : "stored Worker generation Claude Code seal is invalid");
    }
  }

export function ledgerFindWorkItem(
  database: Database,
  workItemUid: string,
): WorkItem | undefined {
    requireTypedUID(workItemUid, "wrk", "work_item_uid");
    const row = database.query(
      "SELECT message FROM work_items WHERE work_item_uid = ?").get(workItemUid) as { message: SQLiteBlob } | null;
    return row === null
      ? undefined
      : decodeStoredCanonical(
        WorkItemSchema,
        row.message,
        "stored WorkItem is invalid");
  }

export function ledgerFindWorkAttempt(
  database: Database,
  workAttemptUid: string,
): WorkAttempt | undefined {
    requireTypedUID(workAttemptUid, "run", "work_attempt_uid");
    const row = database.query(
      "SELECT message FROM work_attempts WHERE work_attempt_uid = ?").get(workAttemptUid) as { message: SQLiteBlob } | null;
    return row === null
      ? undefined
      : decodeStoredCanonical(
        WorkAttemptSchema,
        row.message,
        "stored WorkAttempt is invalid");
  }

export function ledgerListWorkItemPage(
  database: Database,
  workStorageLimits: WorkStorageLimits,
  query: DurableWorkItemPageQuery,
): DurableWorkItemPage {
    requireTypedUID(query.spaceUid, "spc", "space_uid");
    validateWorkPageLimit(query.limit, workStorageLimits.maxPageSize);
    if (query.afterWorkItemUid !== undefined) {
      requireTypedUID(
        query.afterWorkItemUid,
        "wrk",
        "WorkItem page continuation uid");
    }
    const transaction = database.transaction(() => {
      requireLiveSpace(database, query.spaceUid);
      const rows = database.query(
        `SELECT work_item_uid, space_uid, thread_uid, state, mode,
                autonomy_session_uid, budget_uid, revision_count,
                last_attempt_uid, message, message_sha256
         FROM work_items
         WHERE space_uid = ? AND work_item_uid > ?
         ORDER BY work_item_uid
         LIMIT ?`).all(
        query.spaceUid,
        query.afterWorkItemUid ?? "",
        query.limit + 1) as Array<{
        work_item_uid: string;
        space_uid: string;
        thread_uid: string;
        state: number;
        mode: number;
        autonomy_session_uid: string | null;
        budget_uid: string | null;
        revision_count: number;
        last_attempt_uid: string | null;
        message: SQLiteBlob;
        message_sha256: SQLiteBlob;
      }>;
      const decoded = rows.map((row) => {
        const item = decodeStoredCanonical(
          WorkItemSchema,
          row.message,
          "stored WorkItem page row is invalid");
        validateStoredFoundationWorkItem(item);
        if (
          row.work_item_uid !== item.workItemUid ||
          row.space_uid !== item.spaceUid ||
          row.thread_uid !== item.threadUid ||
          row.state !== item.state ||
          row.mode !== item.mode ||
          row.autonomy_session_uid !== (item.autonomySessionUid ?? null) ||
          row.budget_uid !== (item.budgetUid ?? null) ||
          BigInt(row.revision_count) !== item.revisionCount ||
          row.last_attempt_uid !== (item.lastAttemptUid ?? null) ||
          !bytesEqual(row.message_sha256, sha256(row.message))
        ) {
          throw new DurableLedgerInvariantError(
            "WorkItem page projection mirror is invalid");
        }
        return item;
      });
      const workItems = decoded.slice(0, query.limit);
      return {
        workItems,
        ...(decoded.length > workItems.length
          ? { nextWorkItemUid: workItems.at(-1)!.workItemUid }
          : {}),
      };
    });
    return transaction.deferred();
  }

export function ledgerListWorkAttemptPage(
  database: Database,
  workStorageLimits: WorkStorageLimits,
  query: DurableWorkAttemptPageQuery,
): DurableWorkAttemptPage {
    requireTypedUID(query.spaceUid, "spc", "space_uid");
    validateWorkPageLimit(query.limit, workStorageLimits.maxPageSize);
    if (query.afterWorkAttemptUid !== undefined) {
      requireTypedUID(
        query.afterWorkAttemptUid,
        "run",
        "WorkAttempt page continuation uid");
    }
    const transaction = database.transaction(() => {
      requireLiveSpace(database, query.spaceUid);
      const rows = database.query(
        `SELECT work_attempt_uid, work_item_uid, space_uid, trigger, state,
                autonomy_session_uid, dispatch_uid, message, message_sha256
         FROM work_attempts
         WHERE space_uid = ? AND work_attempt_uid > ?
         ORDER BY work_attempt_uid
         LIMIT ?`).all(
        query.spaceUid,
        query.afterWorkAttemptUid ?? "",
        query.limit + 1) as Array<{
        work_attempt_uid: string;
        work_item_uid: string;
        space_uid: string;
        trigger: number;
        state: number;
        autonomy_session_uid: string | null;
        dispatch_uid: string | null;
        message: SQLiteBlob;
        message_sha256: SQLiteBlob;
      }>;
      const decoded = rows.map((row) => {
        const attempt = decodeStoredCanonical(
          WorkAttemptSchema,
          row.message,
          "stored WorkAttempt page row is invalid");
        validateStoredFoundationWorkAttempt(attempt);
        if (
          row.work_attempt_uid !== attempt.workAttemptUid ||
          row.work_item_uid !== attempt.workItemUid ||
          row.space_uid !== attempt.spaceUid ||
          row.trigger !== attempt.trigger ||
          row.state !== attempt.state ||
          row.autonomy_session_uid !==
            (attempt.autonomySessionUid ?? null) ||
          row.dispatch_uid !== (attempt.dispatchUid ?? null) ||
          !bytesEqual(row.message_sha256, sha256(row.message))
        ) {
          throw new DurableLedgerInvariantError(
            "WorkAttempt page projection mirror is invalid");
        }
        return attempt;
      });
      const workAttempts = decoded.slice(0, query.limit);
      return {
        workAttempts,
        ...(decoded.length > workAttempts.length
          ? {
            nextWorkAttemptUid:
              workAttempts.at(-1)!.workAttemptUid,
          }
          : {}),
      };
    });
    return transaction.deferred();
  }

export function ledgerListWorkSnapshotPage(
  database: Database,
  workStorageLimits: WorkStorageLimits,
  query: DurableWorkSnapshotPageQuery,
): DurableWorkSnapshotPage {
    requireTypedUID(query.spaceUid, "spc", "space_uid");
    validateWorkPageLimit(query.limit, workStorageLimits.maxPageSize);
    if (
      query.snapshotSequence !== undefined &&
      (
        query.snapshotSequence < 0n ||
        query.snapshotSequence > MAX_ASSIGNABLE_SEQUENCE
      )
    ) {
      throw new DurableLedgerInvariantError(
        "Work snapshot sequence is invalid");
    }
    if (
      query.after !== undefined &&
      query.snapshotSequence === undefined
    ) {
      throw new DurableLedgerInvariantError(
        "Work snapshot continuation requires its snapshot sequence");
    }
    if (query.after !== undefined) {
      if (
        query.after.rowCase !== "workItem" &&
        query.after.rowCase !== "workAttempt" &&
        query.after.rowCase !== "bridge"
      ) {
        throw new DurableLedgerInvariantError(
          "Work snapshot continuation row case is invalid");
      }
      requireTypedUID(
        query.after.uid,
        query.after.rowCase === "workItem"
          ? "wrk"
          : query.after.rowCase === "workAttempt"
          ? "run"
          : "brg",
        "Work snapshot continuation uid");
    }
    const transaction = database.transaction(() => {
      requireLiveSpace(database, query.spaceUid);
      const currentSequence =
        boardLastSequenceInsideTransaction(database, query.spaceUid);
      const snapshotSequence =
        query.snapshotSequence ?? currentSequence;
      if (snapshotSequence > currentSequence) {
        throw new DurableLedgerInvariantError(
          "Work snapshot sequence is newer than the Board stream");
      }
      const eventRows = database.query(
        `SELECT seq, envelope, envelope_sha256
         FROM board_events
         WHERE space_uid = ? AND seq <= ?
         ORDER BY seq`).all(
        query.spaceUid,
        encodeSequence(snapshotSequence)) as Array<{
        seq: SQLiteBlob;
        envelope: SQLiteBlob;
        envelope_sha256: SQLiteBlob;
      }>;
      if (BigInt(eventRows.length) !== snapshotSequence) {
        throw new DurableLedgerInvariantError(
          "Work snapshot Board history is incomplete");
      }
      const items = new Map<string, WorkItem>();
      const attempts = new Map<string, WorkAttempt>();
      const bridges = new Map<string, BridgeConfiguration>();
      let pendingOwnerPairAttemptUid: string | undefined;
      eventRows.forEach((row, index) => {
        const expectedSequence = BigInt(index + 1);
        const envelope = decodeStoredCanonical(
          EventEnvelopeSchema,
          row.envelope,
          "stored Work snapshot EventEnvelope is invalid");
        if (
          decodeSequence(row.seq) !== expectedSequence ||
          envelope.seq !== expectedSequence ||
          envelope.stream?.kind !== StreamKind.BOARD_EVENTS ||
          envelope.stream.scopeUid !== query.spaceUid ||
          !bytesEqual(row.envelope_sha256, sha256(row.envelope))
        ) {
          throw new DurableLedgerInvariantError(
            "Work snapshot Board history is invalid");
        }
        if (envelope.event.case === "end") return;
        if (envelope.event.case !== "board") {
          throw new DurableLedgerInvariantError(
            "Work snapshot Board envelope arm is invalid");
        }
        const event = envelope.event.value.event;
        if (event.case === "workItemCreated") {
          const item = requireMessage(
            event.value.workItem,
            "Work snapshot WorkItemCreated.work_item");
          items.set(item.workItemUid, clone(WorkItemSchema, item));
          return;
        }
        if (event.case === "workItemUpdated") {
          const item = requireMessage(
            event.value.workItem,
            "Work snapshot WorkItemUpdated.work_item");
          if (
            pendingOwnerPairAttemptUid !== undefined &&
            item.lastAttemptUid === pendingOwnerPairAttemptUid
          ) {
            pendingOwnerPairAttemptUid = undefined;
          }
          items.set(item.workItemUid, clone(WorkItemSchema, item));
          return;
        }
        if (event.case === "workAttemptCreated") {
          const attempt = requireMessage(
            event.value.workAttempt,
            "Work snapshot WorkAttemptCreated.work_attempt");
          pendingOwnerPairAttemptUid = attempt.workAttemptUid;
          attempts.set(
            attempt.workAttemptUid,
            clone(WorkAttemptSchema, attempt));
          return;
        }
        if (event.case === "workAttemptUpdated") {
          const attempt = requireMessage(
            event.value.workAttempt,
            "Work snapshot WorkAttemptUpdated.work_attempt");
          const prior = attempts.get(attempt.workAttemptUid);
          if (
            prior !== undefined &&
            (
              (
                prior.state === WorkAttemptState.PENDING &&
                (
                  attempt.state === WorkAttemptState.BLOCKED ||
                  attempt.state === WorkAttemptState.CANCELLED
                )
              ) ||
              (
                prior.state === WorkAttemptState.DISPATCHED &&
                (
                  attempt.state === WorkAttemptState.SUCCEEDED ||
                  attempt.state === WorkAttemptState.FAILED ||
                  attempt.state === WorkAttemptState.CANCELLED
                )
              )
            )
          ) {
            pendingOwnerPairAttemptUid = attempt.workAttemptUid;
          }
          attempts.set(
            attempt.workAttemptUid,
            clone(WorkAttemptSchema, attempt));
          return;
        }
        if (event.case === "bridgeCreated" || event.case === "bridgeUpdated") {
          const bridge = requireMessage(
            event.value.bridge,
            `${event.case}.bridge`);
          bridges.set(
            bridge.bridgeUid,
            clone(BridgeConfigurationSchema, bridge));
          return;
        }
        if (event.case === "bridgeDeliveryStateChanged") return;
        throw new DurableLedgerInvariantError(
          "Work snapshot Board event arm is unsupported");
      });
      if (pendingOwnerPairAttemptUid !== undefined) {
        throw new DurableLedgerInvariantError(
          "Work snapshot sequence cuts an atomic attempt/owner transition");
      }
      const rows = [
        ...[...items.values()].map((workItem) =>
          create(WorkSnapshotRowSchema, {
            row: { case: "workItem", value: workItem },
          })
        ),
        ...[...attempts.values()].map((workAttempt) =>
          create(WorkSnapshotRowSchema, {
            row: { case: "workAttempt", value: workAttempt },
          })
        ),
        ...[...bridges.values()].map((bridge) =>
          create(WorkSnapshotRowSchema, {
            row: { case: "bridge", value: bridge },
          })
        ),
      ].sort((left, right) =>
        compareWorkSnapshotOrder(
          workSnapshotOrderKey(left),
          workSnapshotOrderKey(right))
      );
      const matching = query.after === undefined
        ? rows
        : rows.filter((row) =>
          compareWorkSnapshotOrder(
            workSnapshotOrderKey(row),
            query.after!) > 0
        );
      const pageRows = matching.slice(0, query.limit);
      return {
        rows: pageRows,
        snapshotSequence,
        ...(matching.length > pageRows.length
          ? { next: workSnapshotOrderKey(pageRows.at(-1)!) }
          : {}),
      };
    });
    return transaction.deferred();
  }
