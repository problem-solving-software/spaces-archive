import { fromBinary, type DescMessage, type MessageShape } from "@bufbuild/protobuf";
import * as Wire from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { NativeHostBridgeOperation as Op } from "./native-host-bridge-operation.ts";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import { decodeClaudeCodeAccountProbeRequestBody, decodeClaudeCodeEnrollmentStartRequestBody } from "./native-host-bridge-claude-code-enrollment-protocol.ts";
import { validateClaudeAccountProbeFrame, validateClaudeEnrollmentStartFrame } from "./native-host-bridge-claude-code-operation.ts";
import { NativeHostBridgeKind, NativeHostBridgeStatus } from "./native-host-bridge-protocol.ts";

type Owner = {
  generation: bigint;
  kind: "execution" | "enrollment" | "probe" | "recovery";
  authenticationRef?: string;
  pending: number;
  reaped: boolean;
  startOperation?: Op;
};
export interface NativeWorkerGenerationAdmissionTicket { readonly operation: Op }
type Exchange = { operation: Op; request: Uint8Array; owner: Owner | undefined };
const starts = new Set([Op.WORKER_START, Op.WORKER_START_PERSISTENT_CODEX,
  Op.WORKER_START_PERSISTENT_CLAUDE_CODE, Op.WORKER_BEGIN_CODEX_ENROLLMENT, Op.WORKER_BEGIN_CLAUDE_CODE_ENROLLMENT,
  Op.WORKER_PROBE_CODEX_ACCOUNT, Op.WORKER_PROBE_CLAUDE_CODE_ACCOUNT]);
const cleanups = new Set([Op.WORKER_FORCE_CLEANUP, Op.WORKER_PROVE_ABSENCE,
  Op.WORKER_RECOVERY_SUCCESSOR_TEARDOWN]);

/** Closed native generation admission. Control remains usable while a generation is occupied. */
export class NativeWorkerGenerationAdmission {
  #owner: Owner | undefined;
  readonly #exchanges = new WeakMap<NativeWorkerGenerationAdmissionTicket, Exchange>();
  readonly #failureListeners = new Set<(operation: Op) => void>();
  get hasCustody(): boolean { return this.#owner !== undefined; }
  observeExecutionFailure(listener: (operation: Op) => void): () => void {
    this.#failureListeners.add(listener);
    return () => { this.#failureListeners.delete(listener); };
  }

  begin(operation: Op, bytes: Uint8Array): NativeWorkerGenerationAdmissionTicket | undefined {
    let owner: Owner | undefined;
    const request = Uint8Array.from(bytes);
    if (starts.has(operation)) {
      if (this.#owner !== undefined) throw new NativeHostBridgeError("unavailable");
      owner = { generation: startGeneration(operation, request), kind:
        operation === Op.WORKER_BEGIN_CODEX_ENROLLMENT || operation === Op.WORKER_BEGIN_CLAUDE_CODE_ENROLLMENT ? "enrollment" :
        operation === Op.WORKER_PROBE_CODEX_ACCOUNT || operation === Op.WORKER_PROBE_CLAUDE_CODE_ACCOUNT
          ? "probe" : "execution", pending: 0, reaped: false, startOperation: operation };
      this.#owner = owner;
    } else if (cleanups.has(operation) || operation === Op.WORKER_CANCEL_CODEX_ENROLLMENT ||
        operation === Op.WORKER_POLL_HARNESS_AUTHENTICATION) {
      const generation = controlGeneration(operation, request);
      if (this.#owner === undefined) {
        this.#owner = { generation, kind: "recovery", pending: 0, reaped: false };
      }
      if (this.#owner.generation === generation && (cleanups.has(operation) ||
          this.#owner.kind === "enrollment" || this.#owner.kind === "recovery")) owner = this.#owner;
    } else if (operation === Op.WORKER_FINISH || operation === Op.WORKER_ABORT || operation === Op.WORKER_ADVANCE) {
      if (this.#owner?.kind === "execution") owner = this.#owner;
    } else return undefined;
    if (owner !== undefined) owner.pending++;
    const ticket = Object.freeze({ operation });
    this.#exchanges.set(ticket, { operation, request, owner });
    return ticket;
  }

  succeeded(ticket: NativeWorkerGenerationAdmissionTicket, response: Uint8Array): void {
    const exchange = this.#take(ticket);
    try {
      const proof = validatesReap(exchange, response);
      if (proof && exchange.owner !== undefined) exchange.owner.reaped = true;
    } catch (error) { this.#notifyFailure(exchange.owner); throw error; }
    finally { this.#settle(exchange.owner); }
  }

  /** Failure is not proof of process absence. Retain the fence until exact cleanup. */
  failed(ticket: NativeWorkerGenerationAdmissionTicket): void {
    const { owner } = this.#take(ticket);
    this.#notifyFailure(owner);
    this.#settle(owner);
  }

  #notifyFailure(owner: Owner | undefined): void {
    if (owner?.kind !== "execution" || owner.startOperation === undefined) return;
    for (const listener of this.#failureListeners) {
      try { listener(owner.startOperation); } catch { /* Cleanup custody must survive observer failure. */ }
    }
  }

  #take(ticket: NativeWorkerGenerationAdmissionTicket): Exchange {
    const exchange = this.#exchanges.get(ticket);
    if (exchange === undefined) throw new NativeHostBridgeError("invalid");
    this.#exchanges.delete(ticket);
    return exchange;
  }
  #settle(owner: Owner | undefined): void {
    if (owner === undefined) return;
    owner.pending--;
    // A control proof cannot release the slot while its original start/probe exchange is pending.
    if (this.#owner === owner && owner.reaped && owner.pending === 0) this.#owner = undefined;
  }
}

function canonical<S extends DescMessage>(schema: S, bytes: Uint8Array): MessageShape<S> {
  const value = fromBinary(schema, bytes, { readUnknownFields: false });
  if (!equal(canonicalProtoBytes(schema, value), bytes)) throw new NativeHostBridgeError("malformed");
  return value;
}
function positive(value: bigint): bigint {
  if (value <= 0n) throw new NativeHostBridgeError("invalid");
  return value;
}
function fixedGeneration(bytes: Uint8Array, length?: number): bigint {
  if (bytes.length < 8 || (length !== undefined && bytes.length !== length)) throw new NativeHostBridgeError("malformed");
  return positive(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(0, false));
}
function startGeneration(operation: Op, request: Uint8Array): bigint {
  if (operation === Op.WORKER_BEGIN_CLAUDE_CODE_ENROLLMENT) return decodeClaudeCodeEnrollmentStartRequestBody(request).generation;
  if (operation === Op.WORKER_PROBE_CLAUDE_CODE_ACCOUNT) return decodeClaudeCodeAccountProbeRequestBody(request).generation;
  if (operation === Op.WORKER_PROBE_CODEX_ACCOUNT) {
    const value = canonical(Wire.WorkerHarnessAccountProbeRequestSchema, request);
    if (value.harnessRef !== "openai.codex-app-server" ||
        value.providerStateRef !== "spaces.provider-state.codex.default.v1" || value.sealSha256.length !== 32)
      throw new NativeHostBridgeError("invalid");
    return positive(value.generation);
  }
  if (operation === Op.WORKER_BEGIN_CODEX_ENROLLMENT) {
    const value = canonical(Wire.WorkerHarnessAuthenticationStartRequestSchema, request);
    if (value.harnessRef !== "openai.codex-app-server" ||
        value.providerStateRef !== "spaces.provider-state.codex.default.v1" || value.sealSha256.length !== 32)
      throw new NativeHostBridgeError("invalid");
    return positive(value.generation);
  }
  return fixedGeneration(request);
}
function controlGeneration(operation: Op, request: Uint8Array): bigint {
  if (operation === Op.WORKER_CANCEL_CODEX_ENROLLMENT)
    return positive(canonical(Wire.WorkerHarnessAuthenticationCancelRequestSchema, request).generation);
  if (operation === Op.WORKER_POLL_HARNESS_AUTHENTICATION)
    return positive(canonical(Wire.WorkerHarnessAuthenticationStatusRequestSchema, request).generation);
  return fixedGeneration(request, operation === Op.WORKER_PROVE_ABSENCE ? 8 : 40);
}
function validatesReap(exchange: Exchange, body: Uint8Array): boolean {
  const { operation, request, owner } = exchange;
  if (operation === Op.WORKER_PROBE_CODEX_ACCOUNT || operation === Op.WORKER_PROBE_CLAUDE_CODE_ACCOUNT) {
    // Both operations use the same canonical present/absent response grammar.
    validateClaudeAccountProbeFrame(NativeHostBridgeKind.RESPONSE, Op.WORKER_PROBE_CLAUDE_CODE_ACCOUNT,
      NativeHostBridgeStatus.OK, body);
    return true;
  }
  if (cleanups.has(operation)) {
    if (!equal(request, body)) throw new NativeHostBridgeError("malformed");
    return true;
  }
  if (operation === Op.WORKER_FINISH || operation === Op.WORKER_ABORT) {
    if (body.length !== 0) throw new NativeHostBridgeError("malformed");
    return true;
  }
  if (operation === Op.WORKER_BEGIN_CODEX_ENROLLMENT || operation === Op.WORKER_BEGIN_CLAUDE_CODE_ENROLLMENT) {
    validateClaudeEnrollmentStartFrame(NativeHostBridgeKind.RESPONSE, operation, NativeHostBridgeStatus.OK, body);
    const value = canonical(Wire.WorkerHarnessAuthenticationStartResponseSchema, body);
    if (!value.authenticationRef || ![Wire.WorkerHarnessAuthenticationStartState.WAITING_FOR_USER,
      Wire.WorkerHarnessAuthenticationStartState.ACCOUNT_ALREADY_PRESENT].includes(value.state))
      throw new NativeHostBridgeError("malformed");
    if (owner !== undefined) owner.authenticationRef = value.authenticationRef;
    return false;
  }
  if (operation === Op.WORKER_CANCEL_CODEX_ENROLLMENT) {
    const expected = canonical(Wire.WorkerHarnessAuthenticationCancelRequestSchema, request);
    const value = canonical(Wire.WorkerHarnessAuthenticationCancelResponseSchema, body);
    if (value.generation !== expected.generation || value.authenticationRef !== expected.authenticationRef ||
        !value.reaped || (owner?.authenticationRef !== undefined && owner.authenticationRef !== value.authenticationRef))
      throw new NativeHostBridgeError("malformed");
    // Known enrollment terminal state remains native-owned until operation24 ack.
    // Ref-absent orphan cleanup has no published authentication flow to acknowledge.
    return owner?.kind !== "enrollment" || expected.authenticationRef === undefined;
  }
  if (operation === Op.WORKER_POLL_HARNESS_AUTHENTICATION) {
    const expected = canonical(Wire.WorkerHarnessAuthenticationStatusRequestSchema, request);
    const value = canonical(Wire.WorkerHarnessAuthenticationStatusResponseSchema, body);
    if (value.generation !== expected.generation || value.authenticationRef !== expected.authenticationRef ||
        (owner?.authenticationRef !== undefined && owner.authenticationRef !== value.authenticationRef))
      throw new NativeHostBridgeError("malformed");
    const terminal = [Wire.WorkerHarnessAuthenticationStatusState.COMPLETED, Wire.WorkerHarnessAuthenticationStatusState.CANCELLED,
      Wire.WorkerHarnessAuthenticationStatusState.EXPIRED, Wire.WorkerHarnessAuthenticationStatusState.FAILED].includes(value.state);
    if (terminal && (value.state === Wire.WorkerHarnessAuthenticationStatusState.COMPLETED
      ? !value.accountPresent || value.failureReasonRef !== undefined
      : value.accountPresent || value.accountDisplayName !== undefined ||
        (value.state === Wire.WorkerHarnessAuthenticationStatusState.FAILED
          ? !["provider_login_failed", "account_not_authenticated", "provider_protocol_violation",
            "provider_process_exited", "provider_unavailable"].includes(value.failureReasonRef ?? "")
          : value.failureReasonRef !== undefined))) throw new NativeHostBridgeError("malformed");
    return expected.acknowledgeTerminal && terminal && value.reaped;
  }
  if (body.length === 0) throw new NativeHostBridgeError("malformed");
  return false;
}
function equal(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function withNativeWorkerAdmission(
  admission: NativeWorkerGenerationAdmission, operation: Op, body: Uint8Array,
  exchange: () => Uint8Array,
): Uint8Array {
  const ticket = admission.begin(operation, body);
  let result: Uint8Array;
  try { result = exchange(); }
  catch (error) { if (ticket) admission.failed(ticket); throw error; }
  if (ticket) admission.succeeded(ticket, result);
  return result;
}

export async function withNativeWorkerAdmissionAsync(
  admission: NativeWorkerGenerationAdmission, operation: Op, body: Uint8Array,
  exchange: () => Promise<Uint8Array>,
): Promise<Uint8Array> {
  const ticket = admission.begin(operation, body);
  let result: Uint8Array;
  try { result = await exchange(); }
  catch (error) { if (ticket) admission.failed(ticket); throw error; }
  if (ticket) admission.succeeded(ticket, result);
  return result;
}
