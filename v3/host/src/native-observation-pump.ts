import { NativeHostBridgeOperation } from "./native-host-bridge-protocol.ts";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import { decodeNativeObservationNext, encodeNativeObservationReceipt, type NativeObservationReceipt } from "./native-observation-protocol.ts";

export interface ObservationControlBridge {
  controlRequest(operation: NativeHostBridgeOperation, body: Uint8Array): Promise<Uint8Array>;
}

/** One bounded exchange; success is acknowledged only after the synchronous durable commit. */
export async function deliverNextObservation(bridge: ObservationControlBridge, options: {
  readonly stopped: () => boolean;
  readonly commit: (receipt: NativeObservationReceipt) => void;
}): Promise<boolean> {
  const body = await bridge.controlRequest(NativeHostBridgeOperation.OBSERVATION_NEXT, new Uint8Array());
  if (options.stopped()) return false;
  const receipt = decodeNativeObservationNext(body);
  if (receipt === undefined) return false;
  options.commit(receipt);
  if (options.stopped()) return false;
  const acknowledgement = await bridge.controlRequest(
    NativeHostBridgeOperation.OBSERVATION_ACKNOWLEDGE, encodeNativeObservationReceipt(receipt),
  );
  if (acknowledgement.byteLength !== 0) throw new NativeHostBridgeError("protocol");
  return true;
}
