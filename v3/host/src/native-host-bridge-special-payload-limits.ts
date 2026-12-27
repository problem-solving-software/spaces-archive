import { NativeHostBridgeOperation } from "./native-host-bridge-operation.ts";

const HEADER = 36;

/** Payloads whose bounded body is larger than the ordinary control lane. */
export function specialNativeHostBridgePayloadLimit(operation: NativeHostBridgeOperation): number | undefined {
  if (operation === NativeHostBridgeOperation.PAIRING_NEXT) return HEADER + 4_115;
  if (operation === NativeHostBridgeOperation.PAIRING_BIND_TRANSCRIPT) return HEADER + 16_394;
  if (operation === NativeHostBridgeOperation.PAIRING_DELIVER_QR) return HEADER + 65_553;
  if (operation === NativeHostBridgeOperation.HOST_NOISE_SESSION) return HEADER + 65_546;
  return undefined;
}
