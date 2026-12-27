import { NativeHostBridgeOperation } from "./native-host-bridge-protocol.ts";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import type { ObservationControlBridge } from "./native-observation-pump.ts";
import {
  decodeObservationConfigurationNext, encodeObservationConfigurationAcknowledgement, encodeObservationSources,
  type ObservationConfigurationCommand, type ObservationSourceSnapshot,
} from "./native-observation-configuration-protocol.ts";

export async function synchronizeNativeObservationSources(
  bridge: ObservationControlBridge, sources: readonly ObservationSourceSnapshot[],
): Promise<void> {
  const reply = await bridge.controlRequest(NativeHostBridgeOperation.OBSERVATION_SOURCES_SYNCHRONIZE,
    encodeObservationSources(sources));
  if (reply.byteLength !== 0) throw new NativeHostBridgeError("protocol");
}

/** Commands originate only in the signed local Mac controller's native queue. */
export async function deliverObservationConfiguration(bridge: ObservationControlBridge, options: {
  readonly stopped: () => boolean;
  readonly apply: (command: ObservationConfigurationCommand) => {
    readonly status: 0 | 1; readonly sources: readonly ObservationSourceSnapshot[];
  };
}): Promise<boolean> {
  const body = await bridge.controlRequest(NativeHostBridgeOperation.OBSERVATION_CONFIG_NEXT, new Uint8Array());
  if (options.stopped()) return false;
  const command = decodeObservationConfigurationNext(body);
  if (!command) return false;
  const result = options.apply(command);
  if (options.stopped()) return false;
  const reply = await bridge.controlRequest(NativeHostBridgeOperation.OBSERVATION_CONFIG_ACKNOWLEDGE,
    encodeObservationConfigurationAcknowledgement(command.handle, result.status, result.sources));
  if (reply.byteLength !== 0) throw new NativeHostBridgeError("protocol");
  return true;
}
