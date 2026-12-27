import { create, toBinary } from "@bufbuild/protobuf";
import { expect, test } from "bun:test";
import {
  WorkerHarnessAuthenticationCancelRequestSchema, WorkerHarnessAuthenticationCancelResponseSchema,
  WorkerHarnessAccountProbeRequestSchema, WorkerHarnessAccountProbeResponseSchema,
  WorkerHarnessAuthenticationStartRequestSchema, WorkerHarnessAuthenticationStartResponseSchema,
  WorkerHarnessAuthenticationStartState, WorkerHarnessAuthenticationStatusRequestSchema,
  WorkerHarnessAuthenticationStatusResponseSchema, WorkerHarnessAuthenticationStatusState,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import { NativeHostBridgeOperation as Op } from "./native-host-bridge-operation.ts";
import { NativeWorkerGenerationAdmission } from "./native-worker-generation-admission.ts";

const seal = new Uint8Array(32).fill(7);
const probeResponse = toBinary(WorkerHarnessAccountProbeResponseSchema, create(WorkerHarnessAccountProbeResponseSchema, { accountPresent: true }));
function u64(value: bigint): Uint8Array { const out = new Uint8Array(8); new DataView(out.buffer).setBigUint64(0, value, false); return out; }
function cleanup(value: bigint): Uint8Array { const out = new Uint8Array(40); out.set(u64(value)); out.fill(3, 8); return out; }
function probe(value: bigint): Uint8Array {
  return toBinary(WorkerHarnessAccountProbeRequestSchema, create(WorkerHarnessAccountProbeRequestSchema, {
    generation: value, harnessRef: "openai.codex-app-server", providerStateRef: "spaces.provider-state.codex.default.v1", sealSha256: seal,
  }));
}
function enrollment(value: bigint): Uint8Array {
  return toBinary(WorkerHarnessAuthenticationStartRequestSchema, create(WorkerHarnessAuthenticationStartRequestSchema, {
    generation: value, harnessRef: "openai.codex-app-server", providerStateRef: "spaces.provider-state.codex.default.v1", modeRef: "auth.host_login", sealSha256: seal,
  }));
}
function enrollmentResponse(ref: string): Uint8Array {
  return toBinary(WorkerHarnessAuthenticationStartResponseSchema, create(WorkerHarnessAuthenticationStartResponseSchema, {
    authenticationRef: ref, state: WorkerHarnessAuthenticationStartState.WAITING_FOR_USER, authorizationUrl: "https://example.invalid/auth",
  }));
}
function poll(value: bigint, ref: string, acknowledgeTerminal = false): Uint8Array {
  return toBinary(WorkerHarnessAuthenticationStatusRequestSchema, create(WorkerHarnessAuthenticationStatusRequestSchema, { generation: value, authenticationRef: ref, acknowledgeTerminal }));
}
function pollResponse(value: bigint, ref: string, reaped: boolean): Uint8Array {
  return toBinary(WorkerHarnessAuthenticationStatusResponseSchema, create(WorkerHarnessAuthenticationStatusResponseSchema, { generation: value, authenticationRef: ref, state: WorkerHarnessAuthenticationStatusState.COMPLETED, accountPresent: true, reaped }));
}

test("probe owns the slot against execution and enrollment, then success releases it", () => {
  const admission = new NativeWorkerGenerationAdmission();
  const ticket = admission.begin(Op.WORKER_PROBE_CODEX_ACCOUNT, probe(42n))!;
  expect(() => admission.begin(Op.WORKER_START, u64(43n))).toThrow(NativeHostBridgeError);
  expect(() => admission.begin(Op.WORKER_BEGIN_CODEX_ENROLLMENT, enrollment(43n))).toThrow(NativeHostBridgeError);
  expect(admission.hasCustody).toBe(true);
  admission.succeeded(ticket, probeResponse);
  expect(admission.hasCustody).toBe(false);
});

test("failed probe remains fenced until matching absence proof succeeds", () => {
  const admission = new NativeWorkerGenerationAdmission();
  const probeTicket = admission.begin(Op.WORKER_PROBE_CODEX_ACCOUNT, probe(42n))!;
  admission.failed(probeTicket);
  expect(admission.hasCustody).toBe(true);
  const absence = admission.begin(Op.WORKER_PROVE_ABSENCE, u64(42n))!;
  admission.succeeded(absence, u64(42n));
  expect(admission.hasCustody).toBe(false);
});

test("pending matching cleanup cannot release until the initial probe settles", () => {
  const admission = new NativeWorkerGenerationAdmission();
  const probeTicket = admission.begin(Op.WORKER_PROBE_CODEX_ACCOUNT, probe(42n))!;
  const cleanupTicket = admission.begin(Op.WORKER_FORCE_CLEANUP, cleanup(42n))!;
  const mismatched = admission.begin(Op.WORKER_FORCE_CLEANUP, cleanup(99n));
  expect(mismatched).toBeDefined();
  admission.succeeded(mismatched!, cleanup(99n));
  expect(admission.hasCustody).toBe(true);
  admission.succeeded(cleanupTicket, cleanup(42n));
  expect(admission.hasCustody).toBe(true);
  admission.failed(probeTicket);
  expect(admission.hasCustody).toBe(false);
});

test("execution success retains custody through finish, including failed finish", () => {
  const admission = new NativeWorkerGenerationAdmission();
  const start = admission.begin(Op.WORKER_START, u64(7n))!;
  admission.succeeded(start, new Uint8Array([1]));
  const finish = admission.begin(Op.WORKER_FINISH, new Uint8Array())!;
  admission.failed(finish);
  expect(admission.hasCustody).toBe(true);
  const recovery = admission.begin(Op.WORKER_RECOVERY_SUCCESSOR_TEARDOWN, cleanup(7n))!;
  admission.succeeded(recovery, cleanup(7n));
  expect(admission.hasCustody).toBe(false);
});

test("enrollment terminal poll retains custody until exact acknowledged reaped response", () => {
  const admission = new NativeWorkerGenerationAdmission();
  const start = admission.begin(Op.WORKER_BEGIN_CODEX_ENROLLMENT, enrollment(12n))!;
  admission.succeeded(start, enrollmentResponse("auth-12"));
  const pending = admission.begin(Op.WORKER_POLL_HARNESS_AUTHENTICATION, poll(12n, "auth-12"))!;
  admission.succeeded(pending, pollResponse(12n, "auth-12", false));
  expect(admission.hasCustody).toBe(true);
  const acknowledged = admission.begin(Op.WORKER_POLL_HARNESS_AUTHENTICATION, poll(12n, "auth-12", true))!;
  admission.succeeded(acknowledged, pollResponse(12n, "auth-12", true));
  expect(admission.hasCustody).toBe(false);
});

test("cancel with wrong authentication reference is rejected and custody remains", () => {
  const admission = new NativeWorkerGenerationAdmission();
  const start = admission.begin(Op.WORKER_BEGIN_CODEX_ENROLLMENT, enrollment(20n))!;
  admission.succeeded(start, enrollmentResponse("auth-20"));
  const cancel = admission.begin(Op.WORKER_CANCEL_CODEX_ENROLLMENT, toBinary(WorkerHarnessAuthenticationCancelRequestSchema, create(WorkerHarnessAuthenticationCancelRequestSchema, { generation: 20n, authenticationRef: "wrong-ref" })));
  expect(cancel).toBeDefined();
  expect(() => admission.succeeded(cancel!, toBinary(WorkerHarnessAuthenticationCancelResponseSchema, create(WorkerHarnessAuthenticationCancelResponseSchema, { generation: 20n, authenticationRef: "wrong-ref", reaped: true })))).toThrow();
  expect(admission.hasCustody).toBe(true);
});


test("enrollment status cannot release an execution owner with the same generation", () => {
  const admission = new NativeWorkerGenerationAdmission();
  const start = admission.begin(Op.WORKER_START, u64(7n))!;
  admission.succeeded(start, new Uint8Array([1]));
  const status = admission.begin(Op.WORKER_POLL_HARNESS_AUTHENTICATION, poll(7n, "old-auth", true))!;
  admission.succeeded(status, pollResponse(7n, "old-auth", true));
  expect(admission.hasCustody).toBe(true);
  const finish = admission.begin(Op.WORKER_FINISH, new Uint8Array([1]))!;
  admission.succeeded(finish, new Uint8Array());
  expect(admission.hasCustody).toBe(false);
});

test("verified cleanup holds the slot until an outstanding execution advance returns", () => {
  const admission = new NativeWorkerGenerationAdmission();
  admission.succeeded(admission.begin(Op.WORKER_START, u64(7n))!, new Uint8Array([1]));
  const advance = admission.begin(Op.WORKER_ADVANCE, new Uint8Array([1]))!;
  admission.succeeded(admission.begin(Op.WORKER_FORCE_CLEANUP, cleanup(7n))!, cleanup(7n));
  expect(() => admission.begin(Op.WORKER_PROBE_CODEX_ACCOUNT, probe(8n))).toThrow();
  admission.failed(advance);
  expect(admission.hasCustody).toBe(false);
});

test("recovery from idle fences starts after failed cleanup and rejects malformed proof", () => {
  const admission = new NativeWorkerGenerationAdmission();
  admission.failed(admission.begin(Op.WORKER_FORCE_CLEANUP, cleanup(7n))!);
  expect(admission.hasCustody).toBe(true);
  const bad = admission.begin(Op.WORKER_PROVE_ABSENCE, u64(7n))!;
  expect(() => admission.succeeded(bad, u64(8n))).toThrow();
  expect(admission.hasCustody).toBe(true);
  admission.succeeded(admission.begin(Op.WORKER_PROVE_ABSENCE, u64(7n))!, u64(7n));
  expect(admission.hasCustody).toBe(false);
});

test("execution failure identifies the owning provider and cannot be hidden by a throwing observer", () => {
  const admission = new NativeWorkerGenerationAdmission();
  const failures: Op[] = [];
  admission.observeExecutionFailure(() => { throw new Error("observer failed"); });
  const unsubscribe = admission.observeExecutionFailure((operation) => { failures.push(operation); });
  const start = admission.begin(Op.WORKER_START_PERSISTENT_CLAUDE_CODE, u64(7n))!;
  admission.failed(start);
  expect(failures).toEqual([Op.WORKER_START_PERSISTENT_CLAUDE_CODE]);
  expect(admission.hasCustody).toBe(true);
  admission.succeeded(admission.begin(Op.WORKER_PROVE_ABSENCE, u64(7n))!, u64(7n));
  admission.failed(admission.begin(Op.WORKER_PROBE_CODEX_ACCOUNT, probe(8n))!);
  expect(failures).toHaveLength(1);
  unsubscribe();
});
