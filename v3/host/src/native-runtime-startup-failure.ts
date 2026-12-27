import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import { HostListenerBindError } from "./host-listener-bind-error.ts";

export function productionStartupFailureExitCode(error: unknown, stage: string): number {
  if (error instanceof NativeHostBridgeError) return nativeBridgeFailureExitCode(error);
  if (stage === "conversation-start" && error instanceof HostListenerBindError) {
    return error.reason === "EACCES" ? 129 : error.reason === "EPERM" ? 130 : error.reason === "EADDRINUSE" ? 131 : 128;
  }
  if (!Object.prototype.hasOwnProperty.call(stageCodes, stage)) return 70;
  return stageCodes[stage as keyof typeof stageCodes];
}

const stageCodes = {
  "identity-bootstrap": 120, "codex-activation": 121, "workspace-prepare": 122,
  "hosted-identity-read": 123, "conversation-compose": 124,
  "conversation-start": 125, "endpoint-publish": 126, "ready-send": 127,
};

export function nativeBridgeFailureExitCode(error: NativeHostBridgeError): number {
  switch (error.kind) {
  case "native-addon": return 81;
  case "unavailable": return 82;
  case "provider-failure": return 83;
  case "invalid": return 84;
  case "not-found": return 85;
  case "protocol": return 86;
  case "closed": return 87;
  case "malformed": return 88;
  default: return 89;
  }
}
