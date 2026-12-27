import { create, toBinary } from "@bufbuild/protobuf";
import { expect, test } from "bun:test";
import { WorkerHarnessAccountProbeResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { isNativeHostControlOperation } from "./native-host-bridge-operation.ts";
import { NativeHostBridgeError, NativeHostBridgeKind, NativeHostBridgeOperation, NativeHostBridgeStatus,
  decodeNativeHostBridgeFrame, encodeNativeHostBridgeFrame } from "./native-host-bridge-protocol.ts";
import { decodeClaudeCodeAccountProbeRequestBody, encodeClaudeCodeAccountProbeRequestBody } from "./native-host-bridge-claude-code-enrollment-protocol.ts";

const nonce = new Uint8Array(16).fill(3);
const requestBody = encodeClaudeCodeAccountProbeRequestBody({ generation: 7n, sealSha256: new Uint8Array(32).fill(8) });
const frame = (kind: NativeHostBridgeKind, status: NativeHostBridgeStatus, body: Uint8Array) =>
  ({ kind, launchNonce: nonce, requestId: 4n, operation: NativeHostBridgeOperation.WORKER_PROBE_CLAUDE_CODE_ACCOUNT,
    status, body });

test("operation 29 is a request-lane canonical Claude account probe", () => {
  const decoded = decodeNativeHostBridgeFrame(encodeNativeHostBridgeFrame(frame(
    NativeHostBridgeKind.REQUEST, NativeHostBridgeStatus.OK, requestBody)));
  expect(decoded.operation).toBe(NativeHostBridgeOperation.WORKER_PROBE_CLAUDE_CODE_ACCOUNT);
  expect(decodeClaudeCodeAccountProbeRequestBody(decoded.body).generation).toBe(7n);
  expect((NativeHostBridgeOperation.WORKER_PROBE_CLAUDE_CODE_ACCOUNT as number)).toBe(29);
});

test("operation 29 validates the bounded response and rejects private or noncanonical data", () => {
  const good = toBinary(WorkerHarnessAccountProbeResponseSchema,
    create(WorkerHarnessAccountProbeResponseSchema, { accountPresent: true }));
  expect(decodeNativeHostBridgeFrame(encodeNativeHostBridgeFrame(
    frame(NativeHostBridgeKind.RESPONSE, NativeHostBridgeStatus.OK, good))).body).toEqual(good);
  const privateName = toBinary(WorkerHarnessAccountProbeResponseSchema,
    create(WorkerHarnessAccountProbeResponseSchema, { accountPresent: false, accountDisplayName: "private" }));
  expect(() => encodeNativeHostBridgeFrame(frame(NativeHostBridgeKind.RESPONSE, NativeHostBridgeStatus.OK, privateName)))
    .toThrow(NativeHostBridgeError);
  expect(() => encodeNativeHostBridgeFrame(frame(NativeHostBridgeKind.RESPONSE, NativeHostBridgeStatus.OK,
    new Uint8Array([...good, 0])))).toThrow();
  for (const name of ["", "\u0080", "x".repeat(257)]) {
    const invalid = toBinary(WorkerHarnessAccountProbeResponseSchema,
      create(WorkerHarnessAccountProbeResponseSchema, { accountPresent: true, accountDisplayName: name }));
    expect(() => encodeNativeHostBridgeFrame(frame(NativeHostBridgeKind.RESPONSE, NativeHostBridgeStatus.OK, invalid))).toThrow();
  }
});

test("operation 29 remains outside the control lane and error replies have empty bodies", () => {
  expect(isNativeHostControlOperation(NativeHostBridgeOperation.WORKER_PROBE_CLAUDE_CODE_ACCOUNT)).toBe(false);
  expect(() => encodeNativeHostBridgeFrame(frame(NativeHostBridgeKind.RESPONSE,
    NativeHostBridgeStatus.UNAVAILABLE, new Uint8Array([1])))).toThrow();
});
