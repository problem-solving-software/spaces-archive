import {
  Database,
} from "bun:sqlite";

import {
  AskSchema,
  AskState,
  DispatchSchema,
  TurnSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  type PrincipalAuthorizationHead,
} from "./principal-authorization-feed.ts";
import {
  type BundleStagingStore,
} from "./bundle-staging.ts";

import {
  bytesEqual,
  terminal,
  terminalDispatch,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";

import {
  principalAuthorizationSnapshotAtInsideTransaction,
} from "./durable-space-ledger-validators.ts";

import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  DurableIdempotencyKey,
  DurablePrincipalAuthorizationSnapshot,
} from "./durable-space-ledger.ts";

import {
  readMessages,
} from "./dlo-misc-group3.ts";

export function requirePrincipalAuthorizationAtHeadInsideTransaction(
  database: Database,
  principalUid: string,
  head: PrincipalAuthorizationHead): DurablePrincipalAuthorizationSnapshot {
  const snapshot = principalAuthorizationSnapshotAtInsideTransaction(database, 
    principalUid,
    head.lastSeq);
  if (snapshot === undefined) {
    throw new DurableLedgerInvariantError(
      "Work eligibility Principal is absent from the authorization mirror");
  }
  return snapshot;
}

export function requireMatchingIdempotency(
  existing: { request: SQLiteBlob; result_type: string },
  idempotency: DurableIdempotencyKey,
  resultType: string): void {
  if (!bytesEqual(existing.request, idempotency.requestBytes)) {
    throw new DurableLedgerInvariantError("idempotency key was already used with a different request");
  }
  if (existing.result_type !== resultType) {
    throw new DurableLedgerInvariantError(`stored idempotency result type is invalid for ${resultType}`);
  }
}

export function requireNoLiveProducers(
  database: Database,
  spaceUid: string): void {
  const turns = readMessages(database, 
    "turns",
    "space_uid",
    spaceUid,
    "turn_uid",
    TurnSchema);
  const dispatches = readMessages(database, 
    "dispatches",
    "space_uid",
    spaceUid,
    "dispatch_uid",
    DispatchSchema);
  const asks = readMessages(database, 
    "asks",
    "space_uid",
    spaceUid,
    "ask_uid",
    AskSchema);
  const liveWorkItem = database.query(
    `SELECT 1 FROM work_items
     WHERE space_uid = ? AND state IN (1, 2, 3, 4) LIMIT 1`).get(spaceUid);
  const liveWorkAttempt = database.query(
    `SELECT 1 FROM work_attempts
     WHERE space_uid = ? AND state IN (1, 2, 3, 4, 5) LIMIT 1`).get(spaceUid);
  if (
    turns.some((turn) => !terminal(turn.status)) ||
    dispatches.some((dispatch) => !terminalDispatch(dispatch.status)) ||
    asks.some((ask) => ask.state === AskState.PENDING) ||
    liveWorkItem !== null ||
    liveWorkAttempt !== null
  ) {
    throw new DurableLedgerInvariantError(
      "Space has live ledger producers");
  }
}

export function requireBundleStaging(
  bundleStaging: BundleStagingStore | undefined): BundleStagingStore {
  if (bundleStaging === undefined) {
    throw new DurableLedgerInvariantError("protected Bundle staging is not configured");
  }
  return bundleStaging;
}
