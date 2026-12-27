import type { Database } from "bun:sqlite";
import type { HarnessEnrollmentRecoveryObligation } from "./durable-harness-enrollment-query.ts";

export interface HarnessEnrollmentAllocation {
  readonly harnessRef: string;
  readonly principalUid: string;
  readonly sessionUid: string;
  readonly clientUid?: string;
  readonly governingGrantUid?: string;
  readonly method: string;
  readonly idempotencyKey: string;
  readonly request: Uint8Array;
  readonly expiresAtMilliseconds: number;
  readonly createdAtMilliseconds: number;
}

export type HarnessEnrollmentFlowPhase =
  | "starting"
  | "waiting_for_user"
  | "cancelling"
  | "verifying_account"
  | "teardown_required"
  | "completed"
  | "cancelled"
  | "expired"
  | "failed";

export function allocateHarnessWorkerGeneration(database: Database): number {
  const transaction = database.transaction(() => {
    const state = database.query(`
      SELECT next_generation FROM harness_enrollment_generation_state WHERE singleton = 1
    `).get() as { next_generation: number };
    if (!Number.isSafeInteger(state.next_generation) || state.next_generation <= 0) {
      throw new Error("harness enrollment generation is exhausted");
    }
    database.query(`
      UPDATE harness_enrollment_generation_state SET next_generation = ? WHERE singleton = 1
    `).run(state.next_generation + 1);
    return state.next_generation;
  });
  return transaction.immediate();
}

export function allocateHarnessEnrollmentFlow(
  database: Database,
  input: HarnessEnrollmentAllocation,
): { readonly generation: number } {
  const transaction = database.transaction(() => {
    const existing = database.query(`
      SELECT generation, request FROM harness_enrollment_flows
      WHERE principal_uid = ? AND method = ? AND idempotency_key = ?
        AND state IN (1, 2, 4, 5)
      ORDER BY generation DESC LIMIT 1
    `).get(input.principalUid, input.method, input.idempotencyKey) as {
      generation: number;
      request: Uint8Array;
    } | null;
    if (existing !== null) {
      const stored = new Uint8Array(existing.request);
      if (stored.byteLength !== input.request.byteLength ||
        stored.some((value, index) => value !== input.request[index])) {
        throw new Error("harness enrollment idempotency key conflicts");
      }
      return { generation: existing.generation };
    }
    const state = database.query(`
      SELECT next_generation FROM harness_enrollment_generation_state WHERE singleton = 1
    `).get() as { next_generation: number };
    if (!Number.isSafeInteger(state.next_generation) || state.next_generation <= 0) {
      throw new Error("harness enrollment generation is exhausted");
    }
    database.query(`
      INSERT INTO harness_enrollment_flows(
        generation, harness_ref, principal_uid, session_uid, client_uid,
        governing_grant_uid, method, idempotency_key, request, response,
        authentication_ref, flow_phase_ref, state, expires_at_ms, terminal_state,
        terminal_account_present, account_display_name, failure_reason_ref,
        reaped, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'starting', 1, ?, NULL,
        NULL, NULL, NULL, 0, ?, ?)
    `).run(
      state.next_generation,
      input.harnessRef,
      input.principalUid,
      input.sessionUid,
      input.clientUid ?? null,
      input.governingGrantUid ?? null,
      input.method,
      input.idempotencyKey,
      input.request,
      input.expiresAtMilliseconds,
      input.createdAtMilliseconds,
      input.createdAtMilliseconds,
    );
    database.query(`
      UPDATE harness_enrollment_generation_state SET next_generation = ? WHERE singleton = 1
    `).run(state.next_generation + 1);
    return { generation: state.next_generation };
  });
  return transaction.immediate();
}

export function commitHarnessEnrollmentBeginResponse(database: Database, input: {
  readonly generation: number;
  readonly authenticationRef: string;
  readonly response: Uint8Array;
  readonly expiresAtMilliseconds: number;
  readonly updatedAtMilliseconds: number;
  readonly flowPhaseRef: "waiting_for_user" | "verifying_account";
}): void {
  const transaction = database.transaction(() => {
    const row = database.query(`
      SELECT principal_uid, method, idempotency_key, request, expires_at_ms, response,
        authentication_ref
      FROM harness_enrollment_flows WHERE generation = ?
    `).get(input.generation) as {
      principal_uid: string;
      method: string;
      idempotency_key: string;
      request: Uint8Array;
      expires_at_ms: number;
      response: Uint8Array | null;
      authentication_ref: string | null;
    } | null;
    if (row === null) throw new Error("harness enrollment generation is missing");
    if (row.response !== null) {
      const stored = new Uint8Array(row.response);
      if (row.authentication_ref !== input.authenticationRef ||
        stored.byteLength !== input.response.byteLength ||
        stored.some((value, index) => value !== input.response[index])) {
        throw new Error("harness enrollment response conflicts");
      }
      return;
    }
    const changed = database.query(`
      UPDATE harness_enrollment_flows
      SET response = ?, authentication_ref = ?, flow_phase_ref = ?, state = 2,
        expires_at_ms = ?, updated_at_ms = ?
      WHERE generation = ? AND state = 1 AND response IS NULL
    `).run(input.response, input.authenticationRef, input.flowPhaseRef, input.expiresAtMilliseconds,
      input.updatedAtMilliseconds, input.generation);
    if (changed.changes !== 1) throw new Error("harness enrollment response commit lost");
    database.query(`
      INSERT INTO harness_enrollment_idempotency(
        principal_uid, method, idempotency_key, request, response, generation, expires_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(row.principal_uid, row.method, row.idempotency_key, row.request,
      input.response, input.generation, input.expiresAtMilliseconds);
  });
  transaction.immediate();
}

export function prepareHarnessEnrollmentRecovery(
  database: Database,
  updatedAtMilliseconds: number,
): readonly HarnessEnrollmentRecoveryObligation[] {
  const transaction = database.transaction(() => {
    database.query(`
      UPDATE harness_enrollment_flows
      SET state = 4, flow_phase_ref = 'teardown_required', updated_at_ms = ?
      WHERE state IN (1, 2)
    `).run(updatedAtMilliseconds);
    return (database.query(`
      SELECT generation, harness_ref, authentication_ref, state, terminal_state,
        terminal_account_present, account_display_name, failure_reason_ref,
        EXISTS(SELECT 1 FROM harness_enrollment_cleanup_receipts receipts
          WHERE receipts.generation = harness_enrollment_flows.generation) AS cleanup_recorded
      FROM harness_enrollment_flows
      WHERE state IN (4, 5) ORDER BY generation
    `).all() as Array<{
      generation: number;
      harness_ref: string;
      authentication_ref: string | null;
      state: number;
      terminal_state: "COMPLETED" | "CANCELLED" | "EXPIRED" | "FAILED" | null;
      terminal_account_present: number | null;
      account_display_name: string | null;
      failure_reason_ref: string | null;
      cleanup_recorded: number;
    }>).map((row) => ({
      generation: row.generation,
      harnessRef: row.harness_ref,
      ...(row.authentication_ref === null ? {} : { authenticationRef: row.authentication_ref }),
      ...(row.state === 5 ? { acknowledgeTerminal: true } : {}),
      ...(row.terminal_state === null ? {} : { terminalState: row.terminal_state }),
      ...(row.terminal_account_present === null ? {} : {
        accountPresent: row.terminal_account_present === 1,
      }),
      ...(row.account_display_name === null ? {} : { accountDisplayName: row.account_display_name }),
      ...(row.failure_reason_ref === null ? {} : { failureReason: row.failure_reason_ref }),
      ...(row.cleanup_recorded === 1 ? { cleanupRecorded: true } : {}),
    }));
  });
  return transaction.immediate();
}

export function commitHarnessEnrollmentTerminalProjection(database: Database, input: {
  readonly generation: number;
  readonly terminalState: "COMPLETED" | "CANCELLED" | "EXPIRED" | "FAILED";
  readonly accountPresent: boolean;
  readonly accountDisplayName?: string;
  readonly failureReasonRef?: string;
  readonly updatedAtMilliseconds: number;
}): void {
  const changed = database.query(`
    UPDATE harness_enrollment_flows
    SET state = 5, terminal_state = ?, terminal_account_present = ?,
      flow_phase_ref = ?, account_display_name = ?,
      failure_reason_ref = ?, reaped = 1, updated_at_ms = ?
    WHERE generation = ? AND state IN (2, 4)
  `).run(input.terminalState, input.accountPresent ? 1 : 0,
    input.terminalState.toLowerCase(), input.accountDisplayName ?? null,
    input.failureReasonRef ?? null, input.updatedAtMilliseconds, input.generation);
  if (changed.changes !== 1) {
    const row = database.query(`
      SELECT state, flow_phase_ref, terminal_state, terminal_account_present,
        account_display_name, failure_reason_ref, reaped
      FROM harness_enrollment_flows WHERE generation = ?
    `).get(input.generation) as {
      state: number;
      flow_phase_ref: string;
      terminal_state: string | null;
      terminal_account_present: number | null;
      account_display_name: string | null;
      failure_reason_ref: string | null;
      reaped: number;
    } | null;
    if (row?.state !== 5 || row.flow_phase_ref !== input.terminalState.toLowerCase() ||
      row.terminal_state !== input.terminalState ||
      row.terminal_account_present !== (input.accountPresent ? 1 : 0) ||
      row.account_display_name !== (input.accountDisplayName ?? null) ||
      row.failure_reason_ref !== (input.failureReasonRef ?? null) || row.reaped !== 1) {
      throw new Error("harness enrollment terminal projection conflicts");
    }
  }
}

export function acknowledgeHarnessEnrollmentTerminal(
  database: Database,
  generation: number,
  updatedAtMilliseconds: number,
): void {
  const changed = database.query(`
    UPDATE harness_enrollment_flows SET state = 3, updated_at_ms = ?
    WHERE generation = ? AND state = 5
  `).run(updatedAtMilliseconds, generation);
  if (changed.changes !== 1) {
    const row = database.query(
      "SELECT state FROM harness_enrollment_flows WHERE generation = ?",
    ).get(generation) as { state: number } | null;
    if (row?.state !== 3) throw new Error("harness enrollment terminal acknowledgement conflicts");
  }
}

export function commitHarnessEnrollmentCleanup(database: Database, input: {
  readonly generation: number;
  readonly terminalState: "CANCELLED" | "EXPIRED" | "FAILED";
  readonly updatedAtMilliseconds: number;
}): void {
  const changed = database.query(`
    UPDATE harness_enrollment_flows
    SET state = 3, terminal_state = ?, terminal_account_present = 0,
      flow_phase_ref = ?, reaped = 1, updated_at_ms = ?
    WHERE generation = ? AND state IN (1, 2, 4)
  `).run(input.terminalState, input.terminalState.toLowerCase(),
    input.updatedAtMilliseconds, input.generation);
  if (changed.changes !== 1) {
    const replay = database.query(`
      SELECT terminal_state, reaped FROM harness_enrollment_flows WHERE generation = ?
    `).get(input.generation) as { terminal_state: string | null; reaped: number } | null;
    if (replay?.terminal_state !== input.terminalState || replay.reaped !== 1) {
      throw new Error("harness enrollment cleanup commit conflicts");
    }
  }
}

export function updateHarnessEnrollmentFlowPhase(database: Database, input: {
  readonly generation: number;
  readonly flowPhaseRef: "starting" | "waiting_for_user" | "cancelling" | "verifying_account";
  readonly updatedAtMilliseconds: number;
}): void {
  const changed = database.query(`
    UPDATE harness_enrollment_flows SET flow_phase_ref = ?, updated_at_ms = ?
    WHERE generation = ? AND state IN (1, 2)
  `).run(input.flowPhaseRef, input.updatedAtMilliseconds, input.generation);
  if (changed.changes !== 1) throw new Error("harness enrollment phase update lost");
}

export function recordHarnessEnrollmentCleanupReceipt(database: Database, input: {
  readonly generation: number;
  readonly authenticationRef?: string;
  readonly reasonRef: string;
  readonly recordedAtMilliseconds: number;
}): void {
  const existing = database.query(`
    SELECT authentication_ref, reason_ref FROM harness_enrollment_cleanup_receipts
    WHERE generation = ?
  `).get(input.generation) as { authentication_ref: string | null; reason_ref: string } | null;
  if (existing !== null) {
    if (existing.authentication_ref !== (input.authenticationRef ?? null) ||
      existing.reason_ref !== input.reasonRef) {
      throw new Error("harness enrollment cleanup receipt conflicts");
    }
    return;
  }
  database.query(`
    INSERT INTO harness_enrollment_cleanup_receipts(
      generation, authentication_ref, reason_ref, reaped, recorded_at_ms
    ) VALUES (?, ?, ?, 1, ?)
  `).run(input.generation, input.authenticationRef ?? null, input.reasonRef,
    input.recordedAtMilliseconds);
}

export function appendHarnessEnrollmentAudit(database: Database, input: {
  readonly principalUid: string;
  readonly sessionUid: string;
  readonly clientUid?: string;
  readonly method: string;
  readonly requestSha256: Uint8Array;
  readonly authorizationMethodRef: string;
  readonly decisionRef: "allow" | "deny";
  readonly consumedAtMilliseconds: number;
}): void {
  database.query(`
    INSERT INTO harness_enrollment_audit(
      principal_uid, session_uid, client_uid, method, request_sha256,
      authorization_method_ref, decision_ref, consumed_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(input.principalUid, input.sessionUid, input.clientUid ?? null, input.method,
    input.requestSha256, input.authorizationMethodRef, input.decisionRef,
    input.consumedAtMilliseconds);
}
