import { NativeHostBridgeOperation } from "./native-host-bridge-operation.ts";
import {
  NATIVE_HOST_BRIDGE_ABSENCE_BODY_SIZE, NATIVE_HOST_BRIDGE_HEADER_SIZE, NATIVE_HOST_BRIDGE_FORCE_CLEANUP_BODY_SIZE,
  NATIVE_HOST_BRIDGE_LOCAL_OWNER_BOOTSTRAP_KEY_BODY_SIZE, NATIVE_HOST_BRIDGE_MAX_CONTROL_PAYLOAD,
  NATIVE_HOST_BRIDGE_MAX_WORKER_BODY, NATIVE_HOST_BRIDGE_MAX_WORKER_ENVELOPE_PAYLOAD,
  NATIVE_HOST_BRIDGE_PROVIDER_CLEANUP_PREFIX_SIZE,
} from "./native-host-bridge-protocol.ts";
import { NATIVE_HOST_BRIDGE_MAX_CLAUDE_CODE_PAYLOAD } from "./native-host-bridge-persistent-claude-code-protocol.ts";
import { specialNativeHostBridgePayloadLimit } from "./native-host-bridge-special-payload-limits.ts";


export function maximumPayloadForOperation(operation: NativeHostBridgeOperation): number {
  const specialLimit = specialNativeHostBridgePayloadLimit(operation);
  if (specialLimit !== undefined) return specialLimit;
  if (operation === NativeHostBridgeOperation.WORKER_START || operation === NativeHostBridgeOperation.WORKER_INTERRUPT ||
      operation === NativeHostBridgeOperation.WORKER_START_PERSISTENT_CODEX) return NATIVE_HOST_BRIDGE_MAX_WORKER_ENVELOPE_PAYLOAD;
  if (operation === NativeHostBridgeOperation.WORKER_START_PERSISTENT_CLAUDE_CODE) return NATIVE_HOST_BRIDGE_MAX_CLAUDE_CODE_PAYLOAD;
  if (operation === NativeHostBridgeOperation.WORKER_PROVIDER_CLEANUP) return NATIVE_HOST_BRIDGE_HEADER_SIZE + NATIVE_HOST_BRIDGE_MAX_WORKER_BODY + NATIVE_HOST_BRIDGE_PROVIDER_CLEANUP_PREFIX_SIZE;
  if (operation === NativeHostBridgeOperation.WORKER_PROVE_ABSENCE) return NATIVE_HOST_BRIDGE_HEADER_SIZE + NATIVE_HOST_BRIDGE_ABSENCE_BODY_SIZE;
  if (operation === NativeHostBridgeOperation.LOCAL_OWNER_BOOTSTRAP_KEY) return NATIVE_HOST_BRIDGE_HEADER_SIZE + NATIVE_HOST_BRIDGE_LOCAL_OWNER_BOOTSTRAP_KEY_BODY_SIZE;
  if (operation === NativeHostBridgeOperation.CODEX_PREFLIGHT || operation === NativeHostBridgeOperation.CLAUDE_CODE_PREFLIGHT ||
      operation === NativeHostBridgeOperation.WORKER_BEGIN_CODEX_ENROLLMENT || operation === NativeHostBridgeOperation.WORKER_BEGIN_CLAUDE_CODE_ENROLLMENT || operation === NativeHostBridgeOperation.WORKER_PROBE_CODEX_ACCOUNT ||
      operation === NativeHostBridgeOperation.WORKER_PROBE_CLAUDE_CODE_ACCOUNT || operation === NativeHostBridgeOperation.CONSUME_LOCAL_HARNESS_AUTHENTICATION_PRESENCE) {
    return NATIVE_HOST_BRIDGE_HEADER_SIZE + NATIVE_HOST_BRIDGE_MAX_CONTROL_PAYLOAD;
  }
  if (operation === NativeHostBridgeOperation.INTELLIGENCE_PROMPT) return NATIVE_HOST_BRIDGE_HEADER_SIZE + 262_400;
  if (operation === NativeHostBridgeOperation.WORKER_RECOVERY_SUCCESSOR_TEARDOWN) return NATIVE_HOST_BRIDGE_HEADER_SIZE + NATIVE_HOST_BRIDGE_FORCE_CLEANUP_BODY_SIZE;
  return operation === NativeHostBridgeOperation.WORKER_ADVANCE || operation === NativeHostBridgeOperation.WORKER_ABORT || operation === NativeHostBridgeOperation.WORKER_FINISH
    ? NATIVE_HOST_BRIDGE_HEADER_SIZE + NATIVE_HOST_BRIDGE_MAX_WORKER_BODY : NATIVE_HOST_BRIDGE_MAX_CONTROL_PAYLOAD;
}
