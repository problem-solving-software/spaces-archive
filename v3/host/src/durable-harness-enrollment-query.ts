import type { Database } from "bun:sqlite";

export interface HarnessEnrollmentRecoveryObligation {
  readonly generation: number;
  readonly harnessRef: string;
  readonly authenticationRef?: string;
  readonly acknowledgeTerminal?: boolean;
  readonly cleanupRecorded?: boolean;
  readonly terminalState?: "COMPLETED" | "CANCELLED" | "EXPIRED" | "FAILED";
  readonly accountPresent?: boolean;
  readonly accountDisplayName?: string;
  readonly failureReason?: string;
}

export interface HarnessEnrollmentReplay {
  readonly generation: number;
  readonly response: Uint8Array;
}

type BlobValue = Uint8Array | ArrayBuffer;

function bytes(value: BlobValue): Uint8Array {
  return value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(value);
}

export function harnessEnrollmentRecoveryRequired(database: Database): boolean {
  return database.query(
    "SELECT 1 AS present FROM harness_enrollment_flows WHERE state IN (1, 2, 4, 5) LIMIT 1",
  ).get() !== null;
}

export function harnessEnrollmentReplay(
  database: Database,
  principalUid: string,
  method: string,
  idempotencyKey: string,
  request: Uint8Array,
): HarnessEnrollmentReplay | undefined {
  const row = database.query(`
    SELECT generation, request, response
    FROM harness_enrollment_idempotency
    WHERE principal_uid = ? AND method = ? AND idempotency_key = ?
  `).get(principalUid, method, idempotencyKey) as {
    generation: number;
    request: BlobValue;
    response: BlobValue;
  } | null;
  if (row === null) return undefined;
  const storedRequest = bytes(row.request);
  if (
    storedRequest.byteLength !== request.byteLength ||
    storedRequest.some((value, index) => value !== request[index])
  ) throw new Error("harness enrollment idempotency key conflicts");
  return { generation: row.generation, response: bytes(row.response) };
}

export function harnessEnrollmentActiveBinding(database: Database): {
  readonly generation: number;
  readonly harnessRef: string;
  readonly principalUid: string;
  readonly sessionUid: string;
  readonly clientUid?: string;
  readonly governingGrantUid?: string;
  readonly authenticationRef?: string;
  readonly expiresAtMilliseconds: number;
  readonly flowPhaseRef: string;
} | undefined {
  const row = database.query(`
    SELECT generation, harness_ref, principal_uid, session_uid, client_uid,
      governing_grant_uid, authentication_ref, expires_at_ms
      , flow_phase_ref
    FROM harness_enrollment_flows
    WHERE state IN (1, 2, 4, 5)
  `).get() as {
    generation: number;
    harness_ref: string;
    principal_uid: string;
    session_uid: string;
    client_uid: string | null;
    governing_grant_uid: string | null;
    authentication_ref: string | null;
    expires_at_ms: number;
    flow_phase_ref: string;
  } | null;
  if (row === null) return undefined;
  return {
    generation: row.generation,
    harnessRef: row.harness_ref,
    principalUid: row.principal_uid,
    sessionUid: row.session_uid,
    ...(row.client_uid === null ? {} : { clientUid: row.client_uid }),
    ...(row.governing_grant_uid === null ? {} : { governingGrantUid: row.governing_grant_uid }),
    ...(row.authentication_ref === null ? {} : { authenticationRef: row.authentication_ref }),
    expiresAtMilliseconds: row.expires_at_ms,
    flowPhaseRef: row.flow_phase_ref,
  };
}

export function harnessEnrollmentTerminalBinding(
  database: Database,
  harnessRef: string,
  authenticationRef: string,
): { readonly principalUid: string; readonly terminalState: string } | undefined {
  const row = database.query(`
    SELECT principal_uid, terminal_state FROM harness_enrollment_flows
    WHERE harness_ref = ? AND authentication_ref = ? AND state = 3
  `).get(harnessRef, authenticationRef) as {
    principal_uid: string;
    terminal_state: string;
  } | null;
  return row === null ? undefined : {
    principalUid: row.principal_uid,
    terminalState: row.terminal_state,
  };
}
