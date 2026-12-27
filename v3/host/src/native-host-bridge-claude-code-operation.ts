import { fromBinary } from "@bufbuild/protobuf";
import { WorkerHarnessAccountProbeResponseSchema, WorkerHarnessAuthenticationStartResponseSchema,
  WorkerHarnessAuthenticationStartState } from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { decodeClaudeCodeAccountProbeRequestBody, decodeClaudeCodeEnrollmentStartRequestBody } from "./native-host-bridge-claude-code-enrollment-protocol.ts";
import { canonicalClaudeCodeBrowserAuthorizationUrl } from "../../shared/ts/claude-code-browser-authorization-url.ts";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import { NativeHostBridgeKind, NativeHostBridgeOperation, NativeHostBridgeStatus } from "./native-host-bridge-protocol.ts";

export function validateClaudeEnrollmentStartFrame(
  kind: NativeHostBridgeKind, operation: NativeHostBridgeOperation,
  status: NativeHostBridgeStatus, body: Uint8Array,
): void {
  if (operation !== NativeHostBridgeOperation.WORKER_BEGIN_CLAUDE_CODE_ENROLLMENT) return;
  try {
    if (kind === NativeHostBridgeKind.REQUEST) {
      if (status !== NativeHostBridgeStatus.OK) throw new Error();
      decodeClaudeCodeEnrollmentStartRequestBody(body);
      return;
    }
    if (kind !== NativeHostBridgeKind.RESPONSE) throw new Error();
    if (status !== NativeHostBridgeStatus.OK) {
      if (body.byteLength !== 0) throw new Error();
      return;
    }
    const value = fromBinary(WorkerHarnessAuthenticationStartResponseSchema, body, { readUnknownFields: false });
    if (!equal(canonicalProtoBytes(WorkerHarnessAuthenticationStartResponseSchema, value), body) ||
        !value.authenticationRef || Buffer.byteLength(value.authenticationRef) > 128 ||
        /[\u0000-\u001f\u007f]/u.test(value.authenticationRef) ||
        value.expiresAt === undefined || value.expiresAt.seconds < 0n ||
        value.expiresAt.nanos < 0 || value.expiresAt.nanos >= 1_000_000_000) throw new Error();
    if (value.state === WorkerHarnessAuthenticationStartState.WAITING_FOR_USER) {
      if (value.authorizationUrl === undefined || value.accountDisplayName !== undefined) throw new Error();
      canonicalClaudeCodeBrowserAuthorizationUrl(value.authorizationUrl);
    } else if (value.state === WorkerHarnessAuthenticationStartState.ACCOUNT_ALREADY_PRESENT) {
      if (value.authorizationUrl !== undefined || (value.accountDisplayName !== undefined &&
          (!value.accountDisplayName || Buffer.byteLength(value.accountDisplayName) > 256 ||
            /[\u0000-\u001f\u007f]/u.test(value.accountDisplayName)))) throw new Error();
    } else throw new Error();
  } catch { throw new NativeHostBridgeError("malformed"); }
}

export function validateClaudeAccountProbeFrame(
  kind: NativeHostBridgeKind, operation: NativeHostBridgeOperation,
  status: NativeHostBridgeStatus, body: Uint8Array,
): void {
  if (operation !== NativeHostBridgeOperation.WORKER_PROBE_CLAUDE_CODE_ACCOUNT) return;
  if (kind === NativeHostBridgeKind.REQUEST) {
    if (status !== NativeHostBridgeStatus.OK) throw new NativeHostBridgeError("malformed");
    try { decodeClaudeCodeAccountProbeRequestBody(body); } catch { throw new NativeHostBridgeError("malformed"); }
    return;
  }
  if (kind !== NativeHostBridgeKind.RESPONSE) throw new NativeHostBridgeError("malformed");
  if (status !== NativeHostBridgeStatus.OK) {
    if (body.byteLength !== 0) throw new NativeHostBridgeError("malformed");
    return;
  }
  try {
    const value = fromBinary(WorkerHarnessAccountProbeResponseSchema, body, { readUnknownFields: false });
    const canonical = canonicalProtoBytes(WorkerHarnessAccountProbeResponseSchema, value);
    if (!equal(canonical, body) || value.models.length !== 0 || value.modelCatalogueErrorRef !== undefined
        || (!value.accountPresent && value.accountDisplayName !== undefined) ||
        (value.accountDisplayName !== undefined && (value.accountDisplayName.length === 0 ||
          new TextEncoder().encode(value.accountDisplayName).byteLength > 256 ||
          /[\u0000-\u001f\u007f-\u009f]/u.test(value.accountDisplayName)))) throw new Error();
  } catch { throw new NativeHostBridgeError("malformed"); }
}


function equal(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((value, index) => value === right[index]);
}
