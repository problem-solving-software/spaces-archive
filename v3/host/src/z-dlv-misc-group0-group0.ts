import {
  Database,
} from "bun:sqlite";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  createHash,
} from "node:crypto";

import {
  AutonomyEnvelopeSchema,
  AutonomySessionSchema,
  BudgetLimitKind,
  DispatchStatus,
  DispatchSchema,
  GrantSchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentSessionSchema,
  ExecutionLeaseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  UsageAttributionRevision,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  canonicalRecoverySuccessorPendingGenerationTeardownReceipt,
} from "./recovery-successor-cleanup-proof.ts";
import {
  autonomyGrantSetSha256,
  autonomyLeaseBindingSha256,
} from "./autonomy-lease-authority.ts";
import {
  bytesEqual,
  decodeSequence,
  decodeStoredCanonical,
  dispatchAggregateChargeDigest,
  dispatchAggregateReservationDigest,
  requireMessage,
  signedEntryValue,
  timestampScalar,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
} from "./durable-space-ledger-kernel.ts";
import {
  RecoverySuccessorPendingGenerationTeardown,
  SQLiteBlob,
} from "./durable-space-ledger.ts";

export function validateRecoverySuccessorPendingGenerationTeardown(
  successorExecutionLeaseUid: string,
  cancellationRequestSha256: SQLiteBlob,
  workerGeneration: bigint | undefined,
  nativeProof: SQLiteBlob | null,
  observedAtBytes: SQLiteBlob | null,
  confirmedAtBytes: SQLiteBlob | null,
  receiptSha256: SQLiteBlob | null,
): Omit<
  RecoverySuccessorPendingGenerationTeardown,
  "successorExecutionLeaseUid" | "cancellationRequestSha256" | "workerGeneration"
> | undefined {
  const values = [
    nativeProof,
    observedAtBytes,
    confirmedAtBytes,
    receiptSha256,
  ];
  if (workerGeneration === undefined) {
    if (values.some((value) => value !== null)) {
      throw new DurableLedgerInvariantError(
        "stored recovery successor teardown exists without a generation",
      );
    }
    return undefined;
  }
  if (values.every((value) => value === null)) return undefined;
  if (values.some((value) => value === null)) {
    throw new DurableLedgerInvariantError(
      "stored recovery successor teardown confirmation is partial",
    );
  }
  const proof = Uint8Array.from(nativeProof!);
  if (
    proof.byteLength !== 40 ||
    new DataView(
      proof.buffer,
      proof.byteOffset,
      proof.byteLength,
    ).getBigUint64(0, false) !== workerGeneration ||
    !bytesEqual(proof.subarray(8), cancellationRequestSha256)
  ) {
    throw new DurableLedgerInvariantError(
      "stored recovery successor teardown proof is invalid",
    );
  }
  const observedAt = decodeStoredCanonical(
    TimestampSchema,
    observedAtBytes!,
    "stored recovery successor teardown observation time is invalid",
  );
  const confirmedAt = decodeStoredCanonical(
    TimestampSchema,
    confirmedAtBytes!,
    "stored recovery successor teardown confirmation time is invalid",
  );
  if (
    timestampScalar(
      confirmedAt,
      "recovery successor teardown confirmation time",
    ) <
      timestampScalar(
        observedAt,
        "recovery successor teardown observation time",
      )
  ) {
    throw new DurableLedgerInvariantError(
      "stored recovery successor teardown confirmation predates observation",
    );
  }
  const expectedReceiptSha256 = createHash("sha256")
    .update(canonicalRecoverySuccessorPendingGenerationTeardownReceipt({
      successorExecutionLeaseUid,
      cancellationRequestSha256: Uint8Array.from(cancellationRequestSha256),
      workerGeneration,
      nativeProof: proof,
      observedAt,
      confirmedAt,
    }))
    .digest();
  if (!bytesEqual(receiptSha256!, expectedReceiptSha256)) {
    throw new DurableLedgerInvariantError(
      "stored recovery successor teardown receipt is inconsistent",
    );
  }
  return {
    nativeProof: proof,
    observedAt,
    confirmedAt,
    receiptSha256: Uint8Array.from(receiptSha256!),
  };
}

export function validateAgentSessionAttentionStatesInsideTransaction(
  database: Database,
): void {
  const missing = database.query(
    `SELECT session.agent_session_uid
     FROM agent_sessions AS session
     LEFT JOIN agent_session_attention_states AS attention
       ON attention.agent_session_uid = session.agent_session_uid
     WHERE attention.agent_session_uid IS NULL
     ORDER BY session.agent_session_uid
     LIMIT 1`,
  ).get() as { agent_session_uid: string } | null;
  const orphan = database.query(
    `SELECT attention.agent_session_uid
     FROM agent_session_attention_states AS attention
     LEFT JOIN agent_sessions AS session
       ON session.agent_session_uid = attention.agent_session_uid
     WHERE session.agent_session_uid IS NULL
     ORDER BY attention.agent_session_uid
     LIMIT 1`,
  ).get() as { agent_session_uid: string } | null;
  if (missing !== null || orphan !== null) {
    throw new DurableLedgerInvariantError(
      "AgentSession Attention state cardinality is invalid",
    );
  }
  const rows = database.query(
    `SELECT session.agent_session_uid, session.message,
            attention.state, attention.state_changed_at
     FROM agent_sessions AS session
     JOIN agent_session_attention_states AS attention
       ON attention.agent_session_uid = session.agent_session_uid
     ORDER BY session.agent_session_uid`,
  ).all() as Array<{
    agent_session_uid: string;
    message: SQLiteBlob;
    state: number;
    state_changed_at: SQLiteBlob;
  }>;
  for (const row of rows) {
    const session = decodeStoredCanonical(
      AgentSessionSchema,
      row.message,
      "stored AgentSession is invalid during Attention audit",
    );
    decodeStoredCanonical(
      TimestampSchema,
      row.state_changed_at,
      "stored AgentSession Attention transition time is invalid",
    );
    if (
      session.agentSessionUid !== row.agent_session_uid ||
      session.state !== row.state
    ) {
      throw new DurableLedgerInvariantError(
        "stored AgentSession Attention state is inconsistent",
      );
    }
  }
}

export function validateDispatchAggregateChargeSetForAttributionInsideTransaction(
  database: Database,
  attribution: UsageAttributionRevision,
): void {
  const bindings = database.query(
    `SELECT limit_kind, dispatch_uid, turn_uid,
            aggregate_reservation_sha256, allocation_sha256,
            binding_sha256
     FROM execution_lease_aggregate_bindings
     WHERE execution_lease_uid = ?
     ORDER BY limit_kind`,
  ).all(attribution.executionLeaseUid!) as Array<{
    limit_kind: number;
    dispatch_uid: string;
    turn_uid: string;
    aggregate_reservation_sha256: SQLiteBlob;
    allocation_sha256: SQLiteBlob;
    binding_sha256: SQLiteBlob;
  }>;
  const charges = database.query(
    `SELECT limit_kind, dispatch_uid, turn_uid,
            aggregate_reservation_sha256, allocation_sha256,
            lease_binding_sha256, amount_delta, charge_sha256
     FROM dispatch_aggregate_charge_entries
     WHERE turn_uid = ? AND revision_count = ?
     ORDER BY limit_kind`,
  ).all(
    attribution.turnUid,
    attribution.usageRevisionCount,
  ) as Array<{
    limit_kind: number;
    dispatch_uid: string;
    turn_uid: string;
    aggregate_reservation_sha256: SQLiteBlob;
    allocation_sha256: SQLiteBlob;
    lease_binding_sha256: SQLiteBlob;
    amount_delta: SQLiteBlob;
    charge_sha256: SQLiteBlob;
  }>;
  const accounting = database.query(
    `SELECT prompt_token_delta, completion_token_delta,
            cost_delta_micros
     FROM usage_accounting_entries
     WHERE turn_uid = ? AND revision_count = ?`,
  ).get(
    attribution.turnUid,
    attribution.usageRevisionCount,
  ) as {
    prompt_token_delta: SQLiteBlob;
    completion_token_delta: SQLiteBlob;
    cost_delta_micros: SQLiteBlob | null;
  } | null;
  if (accounting === null || bindings.length !== charges.length) {
    throw new DurableLedgerInvariantError(
      "Dispatch aggregate charge set is incomplete for its usage attribution",
    );
  }
  const tokenDelta = decodeSequence(accounting.prompt_token_delta) +
    decodeSequence(accounting.completion_token_delta);
  for (let index = 0; index < bindings.length; index += 1) {
    const binding = bindings[index]!;
    const charge = charges[index]!;
    const limitKind = binding.limit_kind as
      | BudgetLimitKind.TOKEN_COUNT
      | BudgetLimitKind.COST;
    const amountDelta = limitKind === BudgetLimitKind.TOKEN_COUNT
      ? tokenDelta
      : accounting.cost_delta_micros === null
      ? 0n
      : decodeSequence(accounting.cost_delta_micros);
    if (
      charge.limit_kind !== limitKind ||
      charge.dispatch_uid !== binding.dispatch_uid ||
      charge.turn_uid !== binding.turn_uid ||
      !bytesEqual(
        charge.aggregate_reservation_sha256,
        binding.aggregate_reservation_sha256,
      ) ||
      !bytesEqual(charge.allocation_sha256, binding.allocation_sha256) ||
      !bytesEqual(
        charge.lease_binding_sha256,
        binding.binding_sha256,
      ) ||
      decodeSequence(charge.amount_delta) !== amountDelta ||
      !bytesEqual(
        charge.charge_sha256,
        dispatchAggregateChargeDigest({
          attribution,
          limitKind,
          amountDelta,
          leaseBindingSha256: binding.binding_sha256,
        }),
      )
    ) {
      throw new DurableLedgerInvariantError(
        "Dispatch aggregate charge set conflicts with its usage attribution",
      );
    }
  }
}

export function validateDispatchAggregateAccountingInsideTransaction(
  database: Database,
): void {
  const rows = database.query(
    `SELECT dispatch_uid, limit_kind, cost_currency_ref, maximum_amount,
            spent_amount, reserved_amount, admitted_at,
            policy_revision_sha256, requested_caps_sha256,
            reservation_sha256
     FROM dispatch_aggregate_reservations
     ORDER BY dispatch_uid, limit_kind`,
  ).all() as Array<{
    dispatch_uid: string;
    limit_kind: number;
    cost_currency_ref: string | null;
    maximum_amount: SQLiteBlob;
    spent_amount: SQLiteBlob;
    reserved_amount: SQLiteBlob;
    admitted_at: SQLiteBlob;
    policy_revision_sha256: SQLiteBlob;
    requested_caps_sha256: SQLiteBlob;
    reservation_sha256: SQLiteBlob;
  }>;
  for (const row of rows) {
    const dispatch = readRequired(database, 
      "dispatches",
      "dispatch_uid",
      row.dispatch_uid,
      DispatchSchema,
    );
    const requested = dispatch.requestedUsageCaps?.aggregateCaps;
    const limitKind = row.limit_kind as
      | BudgetLimitKind.TOKEN_COUNT
      | BudgetLimitKind.COST;
    const expectedAmount = limitKind === BudgetLimitKind.TOKEN_COUNT
      ? requested?.maximumTokenCount
      : requested?.maximumCost?.amountMicros;
    const expectedCurrency = limitKind === BudgetLimitKind.COST
      ? requested?.maximumCost?.currencyRef
      : undefined;
    const maximumAmount = decodeSequence(row.maximum_amount);
    const admittedAt = decodeStoredCanonical(
      TimestampSchema,
      row.admitted_at,
      "stored Dispatch aggregate admission time is invalid",
    );
    if (
      requested === undefined ||
      expectedAmount === undefined ||
      maximumAmount !== expectedAmount ||
      row.cost_currency_ref !== (expectedCurrency ?? null)
    ) {
      throw new DurableLedgerInvariantError(
        "Dispatch aggregate reservation conflicts with its requested cap",
      );
    }
    const requestedCapsSha256 = createHash("sha256")
      .update(canonicalProtoBytes(UsageCapsSchema, requested))
      .digest();
    if (
      !bytesEqual(row.requested_caps_sha256, requestedCapsSha256) ||
      !bytesEqual(
        row.reservation_sha256,
        dispatchAggregateReservationDigest({
          dispatchUid: row.dispatch_uid,
          limitKind,
          ...(expectedCurrency === undefined
            ? {}
            : { currencyRef: expectedCurrency }),
          maximumAmount,
          admittedAt,
          policyRevisionSha256: row.policy_revision_sha256,
          requestedCapsSha256,
        }),
      )
    ) {
      throw new DurableLedgerInvariantError(
        "Dispatch aggregate reservation digest is invalid",
      );
    }
    const allocations = database.query(
      `SELECT remaining_amount, released_at
       FROM dispatch_target_aggregate_allocations
       WHERE dispatch_uid = ? AND limit_kind = ?
         AND aggregate_reservation_sha256 = ?`,
    ).all(
      row.dispatch_uid,
      limitKind,
      row.reservation_sha256,
    ) as Array<{
      remaining_amount: SQLiteBlob;
      released_at: SQLiteBlob | null;
    }>;
    if (allocations.length !== dispatch.targets.length) {
      throw new DurableLedgerInvariantError(
        "Dispatch aggregate reservation lost a target allocation",
      );
    }
    const projectedReserved = allocations.reduce(
      (sum, allocation) =>
        sum +
        (allocation.released_at === null
          ? decodeSequence(allocation.remaining_amount)
          : 0n),
      0n,
    );
    const charges = database.query(
      `SELECT amount_delta, amount_delta_negative
       FROM dispatch_aggregate_charge_entries
       WHERE dispatch_uid = ? AND limit_kind = ?`,
    ).all(row.dispatch_uid, limitKind) as Array<{
      amount_delta: SQLiteBlob;
      amount_delta_negative: number;
    }>;
    const projectedSpent = charges.reduce(
      (sum, charge) =>
        sum + signedEntryValue(
          charge.amount_delta,
          charge.amount_delta_negative,
        ),
      0n,
    );
    if (
      projectedReserved !== decodeSequence(row.reserved_amount) ||
      projectedSpent !== decodeSequence(row.spent_amount) ||
      projectedReserved > maximumAmount
    ) {
      throw new DurableLedgerInvariantError(
        "Dispatch aggregate accounting projection is inconsistent",
      );
    }
  }
  const dispatchRows = database.query(
    "SELECT message FROM dispatches ORDER BY dispatch_uid",
  ).all() as Array<{ message: SQLiteBlob }>;
  for (const { message } of dispatchRows) {
    const dispatch = decodeStoredCanonical(
      DispatchSchema,
      message,
      "stored Dispatch is invalid during aggregate accounting audit",
    );
    const requested = dispatch.requestedUsageCaps?.aggregateCaps;
    const expectedCount = requested === undefined ||
        dispatch.status === DispatchStatus.BLOCKED
      ? 0
      : Number(requested.maximumTokenCount !== undefined) +
        Number(requested.maximumCost !== undefined);
    const actualCount = rows.filter(
      (row) => row.dispatch_uid === dispatch.dispatchUid,
    ).length;
    if (actualCount !== expectedCount) {
      throw new DurableLedgerInvariantError(
        "Dispatch aggregate reservation component set is incomplete",
      );
    }
  }
}

export function validateAutonomyLeaseAuthorityProjectionInsideTransaction(
  database: Database,
): void {
  const leases = database.query(
    `SELECT lease.execution_lease_uid, lease.message,
            authority.autonomy_session_uid, authority.approval_ask_uid,
            authority.checked_at, authority.evaluation_revision_sha256,
            authority.session_message, authority.session_sha256,
            authority.envelope_sha256, authority.grant_set_sha256,
            authority.binding_sha256
     FROM execution_leases AS lease
     LEFT JOIN execution_lease_autonomy_authority AS authority
       ON authority.execution_lease_uid = lease.execution_lease_uid
     ORDER BY lease.execution_lease_uid`,
  ).all() as Array<{
    execution_lease_uid: string;
    message: SQLiteBlob;
    autonomy_session_uid: string | null;
    approval_ask_uid: string | null;
    checked_at: SQLiteBlob | null;
    evaluation_revision_sha256: SQLiteBlob | null;
    session_message: SQLiteBlob | null;
    session_sha256: SQLiteBlob | null;
    envelope_sha256: SQLiteBlob | null;
    grant_set_sha256: SQLiteBlob | null;
    binding_sha256: SQLiteBlob | null;
  }>;
  for (const row of leases) {
    const lease = decodeStoredCanonical(
      ExecutionLeaseSchema,
      row.message,
      "stored ExecutionLease is invalid during autonomy authority audit",
    );
    const tagged = lease.autonomySessionUid !== undefined;
    const dispatch = readRequired(database, 
      "dispatches",
      "dispatch_uid",
      lease.dispatchUid!,
      DispatchSchema,
    );
    if (
      tagged !== (lease.autonomyEnvelopeSha256 !== undefined) ||
      tagged !== (lease.missionDigestSha256 !== undefined)
    ) {
      throw new DurableLedgerInvariantError(
        "stored ExecutionLease autonomy authority tuple is incomplete",
      );
    }
    if (!tagged) {
      if (
        row.autonomy_session_uid !== null ||
        dispatch.autonomySessionUid !== undefined
      ) {
        throw new DurableLedgerInvariantError(
          "ordinary ExecutionLease has autonomy Dispatch authority",
        );
      }
      continue;
    }
    if (
      row.autonomy_session_uid === null ||
      row.approval_ask_uid === null ||
      row.checked_at === null ||
      row.evaluation_revision_sha256 === null ||
      row.session_message === null ||
      row.session_sha256 === null ||
      row.envelope_sha256 === null ||
      row.grant_set_sha256 === null ||
      row.binding_sha256 === null
    ) {
      throw new DurableLedgerInvariantError(
        "autonomy-tagged ExecutionLease lost its authority snapshot",
      );
    }
    decodeStoredCanonical(
      TimestampSchema,
      row.checked_at,
      "stored autonomy authority checked_at is invalid",
    );
    const session = decodeStoredCanonical(
      AutonomySessionSchema,
      row.session_message,
      "stored autonomy authority session is invalid",
    );
    const sessionSha256 = createHash("sha256")
      .update(row.session_message)
      .digest();
    const envelopeSha256 = createHash("sha256")
      .update(canonicalProtoBytes(
        AutonomyEnvelopeSchema,
        requireMessage(
          session.envelope,
          "stored autonomy authority envelope",
        ),
      ))
      .digest();
    if (
      row.autonomy_session_uid !== session.autonomySessionUid ||
      dispatch.autonomySessionUid !== session.autonomySessionUid ||
      lease.autonomySessionUid !== session.autonomySessionUid ||
      lease.approvalAskUid !== row.approval_ask_uid ||
      lease.approvalClientUid !== session.answeringClientUid ||
      (
        lease.approvalAssertionSha256 === undefined
          ? session.authorizationAssertionSha256 !== undefined
          : session.authorizationAssertionSha256 === undefined ||
            !bytesEqual(
              lease.approvalAssertionSha256,
              session.authorizationAssertionSha256,
            )
      ) ||
      session.authorizationMethodRef.length === 0 ||
      !bytesEqual(row.session_sha256, sessionSha256) ||
      !bytesEqual(row.envelope_sha256, envelopeSha256) ||
      !bytesEqual(lease.autonomyEnvelopeSha256!, envelopeSha256) ||
      !bytesEqual(lease.missionDigestSha256!, session.missionDigestSha256)
    ) {
      throw new DurableLedgerInvariantError(
        "stored autonomy authority snapshot differs from its lease",
      );
    }
    const grantRows = database.query(
      `SELECT ordinal, grant_uid, message, message_sha256
       FROM execution_lease_autonomy_grants
       WHERE execution_lease_uid = ?
       ORDER BY ordinal`,
    ).all(row.execution_lease_uid) as Array<{
      ordinal: number;
      grant_uid: string;
      message: SQLiteBlob;
      message_sha256: SQLiteBlob;
    }>;
    const grants = grantRows.map((grantRow, ordinal) => {
      if (grantRow.ordinal !== ordinal) {
        throw new DurableLedgerInvariantError(
          "stored autonomy Grant ordinals are not contiguous",
        );
      }
      const grant = decodeStoredCanonical(
        GrantSchema,
        grantRow.message,
        "stored autonomy authority Grant is invalid",
      );
      const messageSha256 = createHash("sha256")
        .update(grantRow.message)
        .digest();
      if (
        grant.grantUid !== grantRow.grant_uid ||
        lease.authorizingGrantUids[ordinal] !== grant.grantUid ||
        !session.grantUids.includes(grant.grantUid) ||
        !bytesEqual(grantRow.message_sha256, messageSha256)
      ) {
        throw new DurableLedgerInvariantError(
          "stored autonomy Grant snapshot differs from its lease",
        );
      }
      return {
        grantUid: grant.grantUid,
        messageSha256,
      };
    });
    if (grants.length !== lease.authorizingGrantUids.length) {
      throw new DurableLedgerInvariantError(
        "stored autonomy Grant coverage is incomplete",
      );
    }
    const grantSetSha256 = autonomyGrantSetSha256(grants);
    const bindingSha256 = autonomyLeaseBindingSha256({
      executionLeaseUid: row.execution_lease_uid,
      autonomySessionUid: row.autonomy_session_uid,
      approvalAskUid: row.approval_ask_uid,
      checkedAtBytes: row.checked_at,
      evaluationRevisionSha256: row.evaluation_revision_sha256,
      sessionSha256,
      envelopeSha256,
      grantSetSha256,
    });
    if (
      !bytesEqual(row.grant_set_sha256, grantSetSha256) ||
      !bytesEqual(row.binding_sha256, bindingSha256)
    ) {
      throw new DurableLedgerInvariantError(
        "stored autonomy authority digest is invalid",
      );
    }
  }
}
