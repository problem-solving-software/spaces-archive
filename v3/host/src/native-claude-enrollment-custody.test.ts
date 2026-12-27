import { create, toBinary } from "@bufbuild/protobuf";
import { expect, test } from "bun:test";
import * as Wire from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { NativeWorkerGenerationAdmission } from "./native-worker-generation-admission.ts";
import { NativeHostBridgeOperation as Op } from "./native-host-bridge-operation.ts";
import { encodeClaudeCodeEnrollmentStartRequestBody } from "./native-host-bridge-claude-code-enrollment-protocol.ts";
import { encodeNativeHostBridgeFrame, decodeNativeHostBridgeFrame, NativeHostBridgeKind as Kind,
  NativeHostBridgeStatus as Status } from "./native-host-bridge-protocol.ts";
import { isNativeHostControlOperation } from "./native-host-bridge-operation.ts";

const start = () => encodeClaudeCodeEnrollmentStartRequestBody({ generation: 7n, sealSha256: new Uint8Array(32) });
const reply = () => toBinary(Wire.WorkerHarnessAuthenticationStartResponseSchema,
  create(Wire.WorkerHarnessAuthenticationStartResponseSchema, {
    authenticationRef: "auth-seven", state: Wire.WorkerHarnessAuthenticationStartState.ACCOUNT_ALREADY_PRESENT,
    expiresAt: { seconds: 100n, nanos: 0 },
  }));

test("Claude Begin frame stays on request lane and validates canonical response shape", () => {
  const frame = { kind: Kind.REQUEST, operation: Op.WORKER_BEGIN_CLAUDE_CODE_ENROLLMENT,
    requestId: 1n, launchNonce: new Uint8Array(16), status: Status.OK, body: start() };
  expect(decodeNativeHostBridgeFrame(encodeNativeHostBridgeFrame(frame)).body).toEqual(start());
  expect(isNativeHostControlOperation(frame.operation)).toBe(false);
  expect(() => encodeNativeHostBridgeFrame({ ...frame, kind: Kind.RESPONSE, body: reply() })).not.toThrow();
  expect(() => encodeNativeHostBridgeFrame({ ...frame, kind: Kind.RESPONSE,
    body: new Uint8Array([...reply(), 0x28, 0]) })).toThrow();
  for (const authorizationUrl of ["https://auth.openai.com/", "https://claude.com/cai/oauth/authorize?code=manual"]) {
    const body = toBinary(Wire.WorkerHarnessAuthenticationStartResponseSchema,
      create(Wire.WorkerHarnessAuthenticationStartResponseSchema, { authenticationRef: "auth-seven",
        state: Wire.WorkerHarnessAuthenticationStartState.WAITING_FOR_USER,
        authorizationUrl, expiresAt: { seconds: 100n, nanos: 0 } }));
    expect(() => encodeNativeHostBridgeFrame({ ...frame, kind: Kind.RESPONSE, body })).toThrow();
  }
});

test("Claude Begin reserves shared custody and failure cannot release it", () => {
  const admission = new NativeWorkerGenerationAdmission();
  const ticket = admission.begin(Op.WORKER_BEGIN_CLAUDE_CODE_ENROLLMENT, start());
  expect(ticket).toBeDefined();
  expect(admission.hasCustody).toBe(true);
  expect(() => admission.begin(Op.WORKER_BEGIN_CLAUDE_CODE_ENROLLMENT, start())).toThrow();
  admission.failed(ticket!);
  expect(admission.hasCustody).toBe(true);
});

test("Claude account-already-present still waits for terminal acknowledgement", () => {
  const admission = new NativeWorkerGenerationAdmission();
  const ticket = admission.begin(Op.WORKER_BEGIN_CLAUDE_CODE_ENROLLMENT, start());
  expect(ticket).toBeDefined();
  admission.succeeded(ticket!, reply());
  for (const acknowledgeTerminal of [false, true]) {
    const request = toBinary(Wire.WorkerHarnessAuthenticationStatusRequestSchema,
      create(Wire.WorkerHarnessAuthenticationStatusRequestSchema, {
        generation: 7n, authenticationRef: "auth-seven", acknowledgeTerminal,
      }));
    const result = toBinary(Wire.WorkerHarnessAuthenticationStatusResponseSchema,
      create(Wire.WorkerHarnessAuthenticationStatusResponseSchema, {
        generation: 7n, authenticationRef: "auth-seven", state: Wire.WorkerHarnessAuthenticationStatusState.COMPLETED,
        reaped: true, accountPresent: true,
      }));
    admission.succeeded(admission.begin(Op.WORKER_POLL_HARNESS_AUTHENTICATION, request)!, result);
    expect(admission.hasCustody).toBe(!acknowledgeTerminal);
  }
});

test("cancelling a known enrollment retains custody until terminal acknowledgement", () => {
  const admission = new NativeWorkerGenerationAdmission();
  admission.succeeded(admission.begin(Op.WORKER_BEGIN_CLAUDE_CODE_ENROLLMENT, start())!, reply());
  const request = toBinary(Wire.WorkerHarnessAuthenticationCancelRequestSchema,
    create(Wire.WorkerHarnessAuthenticationCancelRequestSchema, { generation: 7n, authenticationRef: "auth-seven" }));
  const response = toBinary(Wire.WorkerHarnessAuthenticationCancelResponseSchema,
    create(Wire.WorkerHarnessAuthenticationCancelResponseSchema,
      { generation: 7n, authenticationRef: "auth-seven", reaped: true }));
  admission.succeeded(admission.begin(Op.WORKER_CANCEL_CODEX_ENROLLMENT, request)!, response);
  expect(admission.hasCustody).toBe(true);
  expect(() => admission.begin(Op.WORKER_BEGIN_CLAUDE_CODE_ENROLLMENT, start())).toThrow();
  const ack = toBinary(Wire.WorkerHarnessAuthenticationStatusRequestSchema,
    create(Wire.WorkerHarnessAuthenticationStatusRequestSchema,
      { generation: 7n, authenticationRef: "auth-seven", acknowledgeTerminal: true }));
  const terminal = toBinary(Wire.WorkerHarnessAuthenticationStatusResponseSchema,
    create(Wire.WorkerHarnessAuthenticationStatusResponseSchema,
      { generation: 7n, authenticationRef: "auth-seven", state: Wire.WorkerHarnessAuthenticationStatusState.CANCELLED,
        reaped: true, accountPresent: false }));
  admission.succeeded(admission.begin(Op.WORKER_POLL_HARNESS_AUTHENTICATION, ack)!, terminal);
  expect(admission.hasCustody).toBe(false);
});
