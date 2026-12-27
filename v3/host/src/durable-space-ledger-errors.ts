/**
 * Error classes for the durable space ledger (Task 2).
 *
 * Pure move from durable-space-ledger.ts. DurableLedgerInvariantError is the
 * base every other ledger error extends.
 */

import type {
  MessageShape,
} from "@bufbuild/protobuf";
import type {
  Ask,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  BudgetExceededSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

export class DurableLedgerInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DurableLedgerInvariantError";
  }
}

export class DurableBoardEventFrameCapacityError
  extends DurableLedgerInvariantError {
  constructor(
    readonly actualFrameBytes: number,
    readonly maximumFrameBytes: number,
  ) {
    super(
      `Board event frame requires ${actualFrameBytes} bytes but the configured maximum is ${maximumFrameBytes}`,
    );
    this.name = "DurableBoardEventFrameCapacityError";
  }
}

export class DurableGrantAuditEventFrameCapacityError
  extends DurableLedgerInvariantError {
  constructor(
    readonly actualFrameBytes: number,
    readonly maximumFrameBytes: number,
  ) {
    super(
      `Grant audit event frame requires ${actualFrameBytes} bytes but the configured maximum is ${maximumFrameBytes}`,
    );
    this.name = "DurableGrantAuditEventFrameCapacityError";
  }
}

export class DurableGrantAuditSnapshotUnavailableError
  extends DurableLedgerInvariantError {
  constructor() {
    super("Grant audit snapshot is newer than retained truth");
    this.name = "DurableGrantAuditSnapshotUnavailableError";
  }
}

export class DurableWorkResponseFrameCapacityError
  extends DurableLedgerInvariantError {
  constructor(
    readonly responseType: string,
    readonly actualFrameBytes: number,
    readonly maximumFrameBytes: number,
  ) {
    super(
      `${responseType} frame requires ${actualFrameBytes} bytes but the configured maximum is ${maximumFrameBytes}`,
    );
    this.name = "DurableWorkResponseFrameCapacityError";
  }
}

export class DurableAskAlreadyResolvedError
  extends DurableLedgerInvariantError {
  constructor(readonly ask: Ask) {
    super("Ask is already resolved");
    this.name = "DurableAskAlreadyResolvedError";
  }
}

export class DurableBudgetAskExceededError
  extends DurableLedgerInvariantError {
  constructor(readonly exceeded: MessageShape<typeof BudgetExceededSchema>) {
    super("Budget approval no longer fits current capacity");
    this.name = "DurableBudgetAskExceededError";
  }
}

export class DurableBudgetRolloverExceededError
  extends DurableLedgerInvariantError {
  constructor(readonly exceeded: MessageShape<typeof BudgetExceededSchema>) {
    super("Budget rollover no longer fits current capacity");
    this.name = "DurableBudgetRolloverExceededError";
  }
}

export class AgentTurnExecutionLeaseRaceError extends DurableLedgerInvariantError {
  constructor(
    readonly turnUid: string,
    readonly executionLeaseUid: string,
  ) {
    super("queued Turn cancellation requires execution-lease orchestration");
    this.name = "AgentTurnExecutionLeaseRaceError";
  }
}

export class BlockedDispatchCancellationRaceError
  extends DurableLedgerInvariantError {
  constructor(
    readonly dispatchUid: string,
    readonly turnUid: string,
  ) {
    super("queued Turn cancellation requires blocked-Dispatch orchestration");
    this.name = "BlockedDispatchCancellationRaceError";
  }
}

export class DurableBudgetConsumedControlUnavailableError
  extends DurableLedgerInvariantError {
  constructor(readonly executionLeaseUid: string) {
    super("live consumed Budget execution control is unavailable");
    this.name = "DurableBudgetConsumedControlUnavailableError";
  }
}

export class DurableContentEvictedError extends DurableLedgerInvariantError {
  constructor(
    readonly artifactUid: string,
    readonly version: number,
  ) {
    super(`ArtifactVersion content is evicted: ${artifactUid}/${version}`);
    this.name = "DurableContentEvictedError";
  }
}

export class DurableArtifactQuotaError extends DurableLedgerInvariantError {
  constructor(
    readonly spaceUid: string,
    readonly quotaBytes: bigint,
    readonly usedBytes: bigint,
    readonly requestedBytes: bigint,
  ) {
    super("artifact quota is exhausted");
    this.name = "DurableArtifactQuotaError";
  }
}

export class DurableWorkCapacityError extends DurableLedgerInvariantError {
  constructor(
    readonly limit:
      | "max_work_items_per_space"
      | "max_active_attempts_per_space"
      | "max_schedules_per_space",
    readonly maximum: number,
    readonly spaceUid: string,
  ) {
    super(`Work capacity is exhausted: ${limit}`);
    this.name = "DurableWorkCapacityError";
  }
}

export class DurableBudgetCapacityError extends DurableLedgerInvariantError {
  constructor(
    readonly limit:
      | "max_budgets_per_host"
      | "max_budgets_per_space"
      | "max_warning_threshold_count",
    readonly maximum: number,
    readonly spaceUid?: string,
  ) {
    super(`Budget capacity is exhausted: ${limit}`);
    this.name = "DurableBudgetCapacityError";
  }
}

export class DurableAskCapacityError extends DurableLedgerInvariantError {
  constructor(
    readonly limit:
      | "max_pending_asks_host_wide"
      | "max_pending_asks_per_space",
    readonly maximum: number,
    readonly spaceUid?: string,
  ) {
    super(`Ask capacity is exhausted: ${limit}`);
    this.name = "DurableAskCapacityError";
  }
}

export class DurableTransferIntegrityError extends DurableLedgerInvariantError {
  constructor(
    readonly expectedSha256: Uint8Array,
    readonly actualSha256: Uint8Array,
    readonly expectedSizeBytes: bigint,
    readonly actualSizeBytes: bigint,
  ) {
    super("transfer content does not match its declared integrity metadata");
    this.name = "DurableTransferIntegrityError";
  }
}

export class DurableBundleSpaceCollisionError extends DurableLedgerInvariantError {
  constructor(readonly spaceUid: string) {
    super(`Bundle space_uid already exists: ${spaceUid}`);
    this.name = "DurableBundleSpaceCollisionError";
  }
}
