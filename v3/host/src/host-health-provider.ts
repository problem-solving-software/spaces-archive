import type { HealthState, HostedProviderInventory } from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
import type { HostHealthReading } from "./hrouter-group1.ts";
import type { HostHealthSubsystemRef } from "./host-health-registry.ts";

export interface HostHealthProvider {
  readonly configuredSubsystems: readonly HostHealthSubsystemRef[];
  hostedProviderInventory?(readings: readonly HostHealthReading[]): HostedProviderInventory;
  snapshot(): readonly HostHealthReading[] | Promise<readonly HostHealthReading[]>;
}

export interface DerivedHostHealthSnapshot {
  readonly state: HealthState;
  readonly subsystems: readonly HostHealthReading[];
}
