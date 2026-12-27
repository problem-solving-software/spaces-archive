import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { HealthState } from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
import {
  deriveHostHealthSnapshot,
  type HostHealthDiagnosticRef,
  type HostHealthReading,
  type HostHealthSubsystemRef,
} from "../../host/src/host-router.ts";

interface Fixture {
  readonly version: number;
  readonly cases: readonly {
    readonly name: string;
    readonly readings: readonly {
      readonly subsystem_ref: HostHealthSubsystemRef;
      readonly state: keyof typeof states;
      readonly diagnostic_ref?: HostHealthDiagnosticRef;
    }[];
    readonly expected_state: keyof typeof states;
    readonly expected_refs: readonly HostHealthSubsystemRef[];
  }[];
}

const states = {
  HEALTHY: HealthState.HEALTHY,
  DEGRADED: HealthState.DEGRADED,
  UNAVAILABLE: HealthState.UNAVAILABLE,
} as const;
const root = join(import.meta.dir, "../..");
const fixture = JSON.parse(
  readFileSync(join(root, "conformance/fixtures/v1/health.json"), "utf8"),
) as Fixture;

describe("spec 10 Host health conformance", () => {
  test("H1 shared vectors derive aggregate and canonical registry order", () => {
    expect(fixture.version).toBe(1);
    for (const value of fixture.cases) {
      const readings: HostHealthReading[] = value.readings.map((reading) => ({
        subsystemRef: reading.subsystem_ref,
        state: states[reading.state],
        ...(reading.diagnostic_ref === undefined
          ? {}
          : { diagnosticRef: reading.diagnostic_ref }),
      }));
      const snapshot = deriveHostHealthSnapshot(value.expected_refs, readings);
      expect(snapshot, value.name).not.toBeInstanceOf(Error);
      if (snapshot instanceof Error) throw snapshot;
      expect(snapshot.state, value.name).toBe(states[value.expected_state]);
      expect(snapshot.subsystems.map((reading) => reading.subsystemRef), value.name)
        .toEqual([...value.expected_refs]);
    }
  });

  test("H2 invalid, unbounded, duplicate, and incomplete snapshots fail closed", () => {
    const healthy: HostHealthReading[] = [
      { subsystemRef: "host.store", state: HealthState.HEALTHY },
      { subsystemRef: "host.transport", state: HealthState.HEALTHY },
    ];
    const invalid = [
      healthy.slice(0, 1),
      [...healthy, healthy[0]!],
      [{ ...healthy[0]!, state: HealthState.UNSPECIFIED }, healthy[1]!],
      [{ ...healthy[0]!, diagnosticRef: "Contains Secret Text" }, healthy[1]!],
      [{ ...healthy[0]!, diagnosticRef: "credential.abcd1234" }, healthy[1]!],
      [{ ...healthy[0]!, diagnosticRef: `a.${"x".repeat(64)}` }, healthy[1]!],
      [{ ...healthy[0]!, subsystemRef: "host.unknown" }, healthy[1]!],
    ];
    for (const readings of invalid) {
      expect(deriveHostHealthSnapshot(
        ["host.store", "host.transport"],
        readings as HostHealthReading[],
      )).toBeInstanceOf(Error);
    }
  });
});
