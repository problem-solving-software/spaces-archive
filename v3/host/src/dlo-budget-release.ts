import { Database } from "bun:sqlite";
import type { MessageShape } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import { nextBudgetChangeSequenceInsideTransaction } from "./durable-space-ledger-validators.ts";
import type { SQLiteBlob } from "./durable-host-security-utils.ts";
import { decodeSequence, encodeSequence } from "./durable-space-ledger-support.ts";

export interface ReleasedBudgetReservation {
  readonly budgetUid: string;
  readonly windowKey: Uint8Array;
  readonly reservationSha256: Uint8Array;
  readonly releasedChangeSeq: Uint8Array;
}

export function releaseBudgetReservationsForTurnBudgetsInsideTransaction(
  database: Database,
  turnUid: string,
  budgetUids: readonly string[] | undefined,
  releasedAt: MessageShape<typeof TimestampSchema>,
): readonly ReleasedBudgetReservation[] {
  const selected = budgetUids === undefined ? undefined : new Set(budgetUids);
  const rows = database.query(
    `SELECT budget_uid, window_key, reservation_sha256,
            remaining_token_count, remaining_cost_micros
     FROM budget_reservations
     WHERE turn_uid = ? AND released_at IS NULL
     ORDER BY budget_uid`,
  ).all(turnUid) as Array<{
    budget_uid: string;
    window_key: SQLiteBlob;
    reservation_sha256: SQLiteBlob;
    remaining_token_count: SQLiteBlob | null;
    remaining_cost_micros: SQLiteBlob | null;
  }>;
  const released: ReleasedBudgetReservation[] = [];
  for (const row of rows) {
    if (selected !== undefined && !selected.has(row.budget_uid)) continue;
    const changeSeq = nextBudgetChangeSequenceInsideTransaction(database);
    const window = database.query(
      `SELECT reserved_token_count, reserved_cost_micros
       FROM budget_windows WHERE budget_uid = ? AND window_key = ?`,
    ).get(row.budget_uid, row.window_key) as {
      reserved_token_count: SQLiteBlob;
      reserved_cost_micros: SQLiteBlob | null;
    } | null;
    if (window === null) {
      throw new DurableLedgerInvariantError(
        "Budget reservation lost its concrete window",
      );
    }
    const remainingTokens = row.remaining_token_count === null
      ? 0n
      : decodeSequence(row.remaining_token_count);
    const remainingCost = row.remaining_cost_micros === null
      ? 0n
      : decodeSequence(row.remaining_cost_micros);
    const reservedTokens = decodeSequence(window.reserved_token_count);
    const reservedCost = window.reserved_cost_micros === null
      ? 0n
      : decodeSequence(window.reserved_cost_micros);
    if (remainingTokens > reservedTokens || remainingCost > reservedCost) {
      throw new DurableLedgerInvariantError(
        "Budget reservation exceeds its window projection",
      );
    }
    database.query(
      `UPDATE budget_windows
       SET reserved_token_count = ?,
           reserved_cost_micros = CASE
             WHEN reserved_cost_micros IS NULL THEN NULL ELSE ? END,
           updated_change_seq = ?
       WHERE budget_uid = ? AND window_key = ?`,
    ).run(
      encodeSequence(reservedTokens - remainingTokens),
      encodeSequence(reservedCost - remainingCost),
      changeSeq,
      row.budget_uid,
      row.window_key,
    );
    const changed = database.query(
      `UPDATE budget_reservations
       SET remaining_token_count = CASE
             WHEN remaining_token_count IS NULL THEN NULL ELSE zeroblob(8) END,
           remaining_cost_micros = CASE
             WHEN remaining_cost_micros IS NULL THEN NULL ELSE zeroblob(8) END,
           released_at = ?, released_change_seq = ?
       WHERE budget_uid = ? AND turn_uid = ? AND window_key = ?
         AND reservation_sha256 = ? AND released_at IS NULL`,
    ).run(
      canonicalProtoBytes(TimestampSchema, releasedAt),
      changeSeq,
      row.budget_uid,
      turnUid,
      row.window_key,
      row.reservation_sha256,
    );
    if (changed.changes !== 1) {
      throw new DurableLedgerInvariantError(
        "Budget reservation release lost its live-row CAS",
      );
    }
    released.push({
      budgetUid: row.budget_uid,
      windowKey: Uint8Array.from(row.window_key),
      reservationSha256: Uint8Array.from(row.reservation_sha256),
      releasedChangeSeq: Uint8Array.from(changeSeq),
    });
  }
  if (selected !== undefined && released.length !== selected.size) {
    throw new DurableLedgerInvariantError(
      "Budget reservation release selection is incomplete",
    );
  }
  return released;
}
