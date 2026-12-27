import { nativeHostedProviderInventory, type HostedProviderBindings } from "./hosted-provider-inventory.ts";
import { HealthState } from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
import type { HostHealthProvider, HostHealthReading } from "./host-router.ts";

import type { IntelligenceAvailability } from "./native-host-intelligence-bridge.ts";

const unavailableDiagnostics = {
  PROVIDER_UNAVAILABLE: "intelligence.provider_unavailable",
  DEVICE_NOT_ELIGIBLE: "intelligence.device_not_eligible",
  NOT_ENABLED: "intelligence.not_enabled",
  MODEL_NOT_READY: "intelligence.model_not_ready",
} as const;

interface NativeIntelligenceHealthOptions extends HostedProviderBindings {
  readonly pairingHealth?: () => HostHealthReading | undefined;
  readonly hostedIntelligence?: object | undefined;
  readonly intelligenceBridge?: {
    availability(): Promise<IntelligenceAvailability>;
  } | undefined;
}

export function createNativeIntelligenceHealthProvider(
  options: NativeIntelligenceHealthOptions,
): HostHealthProvider {
  const configuredIntelligence = options.hostedIntelligence !== undefined ||
    options.intelligenceBridge !== undefined;
  return {
    hostedProviderInventory: readings => nativeHostedProviderInventory(options, readings),
    get configuredSubsystems() {
      const refs: HostHealthReading["subsystemRef"][] = ["host.store", "host.transport"];
      if (configuredIntelligence) refs.push("host.intelligence");
      if (options.pairingHealth?.()) refs.push("host.pairing");
      return refs;
    },
    snapshot: async (): Promise<readonly HostHealthReading[]> => {
      const readings: HostHealthReading[] = [
        { subsystemRef: "host.store", state: HealthState.HEALTHY },
        { subsystemRef: "host.transport", state: HealthState.HEALTHY },
      ];
      const finish = () => {
        const pairing = options.pairingHealth?.();
        if (pairing) readings.push(pairing);
        return readings;
      };
      if (!configuredIntelligence) return finish();
      if (options.intelligenceBridge === undefined || options.hostedIntelligence === undefined) {
        throw new Error("Intelligence health probe is unavailable");
      }
      const availability = await options.intelligenceBridge.availability();
      readings.push(availability === "AVAILABLE"
        ? { subsystemRef: "host.intelligence", state: HealthState.HEALTHY }
        : {
          subsystemRef: "host.intelligence",
          state: HealthState.UNAVAILABLE,
          diagnosticRef: unavailableDiagnostics[availability],
        });
      return finish();
    },
  };
}
