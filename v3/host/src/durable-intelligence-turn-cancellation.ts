import type { Database } from "bun:sqlite";
import { create } from "@bufbuild/protobuf";
import {
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { encodeSequence } from "./durable-space-ledger-support.ts";

export type IntelligenceCancellationReason =
  | "accounting_cap_exceeded"
  | "budget_replanned";

export interface StaleIntelligenceTurn {
  readonly turnUid: string;
  readonly hostGeneration: Uint8Array;
  readonly cancellationReason?: IntelligenceCancellationReason;
}

export function requestedIntelligenceTurnCancellation(
  database: Database,
  turnUid: string,
) {
  const row = database.query(
    `SELECT reason_ref FROM intelligence_turn_cancellation_requests
     WHERE turn_uid = ?`,
  ).get(turnUid) as { reason_ref: IntelligenceCancellationReason } | null;
  return row === null ? undefined : staleIntelligenceTurnOutcome(row.reason_ref);
}

export function listStaleIntelligenceTurns(
  database: Database,
  hostGeneration: bigint,
): readonly StaleIntelligenceTurn[] {
  const rows = database.query(
    `SELECT execution.turn_uid, execution.host_generation,
            request.reason_ref
     FROM intelligence_turn_executions AS execution
     LEFT JOIN intelligence_turn_cancellation_requests AS request
       ON request.turn_uid = execution.turn_uid
     WHERE execution.state = 1 AND execution.host_generation != ?
     ORDER BY execution.turn_uid`,
  ).all(encodeSequence(hostGeneration)) as Array<{
    turn_uid: string;
    host_generation: Uint8Array;
    reason_ref: IntelligenceCancellationReason | null;
  }>;
  return rows.map((row) => ({
    turnUid: row.turn_uid,
    hostGeneration: row.host_generation,
    ...(row.reason_ref === null ? {} : { cancellationReason: row.reason_ref }),
  }));
}

export function staleIntelligenceTurnOutcome(
  cancellationReason: IntelligenceCancellationReason | undefined,
) {
  if (cancellationReason !== undefined) {
    return {
      status: TurnStatus.CANCELLED as const,
      error: create(ErrorSchema, {
        code: ErrorCode.CANCELLED,
        message: cancellationReason,
        retryable: false,
      }),
    };
  }
  return {
    status: TurnStatus.FAILED as const,
    error: create(ErrorSchema, {
      code: ErrorCode.UNAVAILABLE,
      message: "intelligence turn did not survive host restart",
      retryable: true,
    }),
  };
}
