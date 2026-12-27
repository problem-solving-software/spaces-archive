import {
  Database,
} from "bun:sqlite";

import type {
  Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  DispatchSchema,
  TurnSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  requireSpace,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
} from "./durable-space-ledger-kernel.ts";

export function validateArtifactOrigin(
  database: Database,
  spaceUid: string,
  turnUid: string | undefined,
  dispatchUid: string | undefined,
): void {
  if (dispatchUid !== undefined && turnUid === undefined) {
    throw new DurableLedgerInvariantError("dispatch_uid requires turn_uid");
  }
  let turn: Turn | undefined;
  if (turnUid !== undefined) {
    turn = readRequired(database, "turns", "turn_uid", turnUid, TurnSchema);
    requireSpace(turn.spaceUid, spaceUid, "ArtifactVersion Turn");
  }
  if (dispatchUid !== undefined) {
    const dispatch = readRequired(database, "dispatches", "dispatch_uid", dispatchUid, DispatchSchema);
    requireSpace(dispatch.spaceUid, spaceUid, "ArtifactVersion Dispatch");
    if (!dispatch.targets.some((target) => target.turnUid === turn!.turnUid)) {
      throw new DurableLedgerInvariantError("ArtifactVersion Turn is not a Dispatch target");
    }
  }
}

export function validateUsageAccountingCoverage(
  database: Database,
  allowedSpaceUids: readonly string[] | undefined,
): void {
  if (allowedSpaceUids?.length === 0) return;
  const predicate = allowedSpaceUids === undefined
    ? ""
    : ` WHERE space_uid IN (${allowedSpaceUids.map(() => "?").join(", ")})`;
  const entries = database.query(
    `SELECT COUNT(*) AS entry_count
     FROM usage_accounting_entries${predicate}`,
  ).get(...(allowedSpaceUids ?? [])) as { entry_count: number };
  const revisionPredicate = allowedSpaceUids === undefined
    ? ""
    : ` WHERE turn.space_uid IN (${
      allowedSpaceUids.map(() => "?").join(", ")
    })`;
  const revisions = database.query(
    `SELECT COUNT(*) AS revision_count
     FROM usage_attribution_revisions AS revision
     JOIN turns AS turn ON turn.turn_uid = revision.turn_uid${revisionPredicate}`,
  ).get(...(allowedSpaceUids ?? [])) as { revision_count: number };
  if (
    !Number.isSafeInteger(entries.entry_count) ||
    !Number.isSafeInteger(revisions.revision_count) ||
    entries.entry_count !== revisions.revision_count
  ) {
    throw new DurableLedgerInvariantError(
      "usage accounting projection lost authorized canonical coverage",
    );
  }
}
