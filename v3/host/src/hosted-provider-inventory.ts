import { clone, create } from "@bufbuild/protobuf";
import {
  HostedProviderConfiguration as Configuration,
  HostedProviderReadiness as Readiness,
  HostedProviderInventorySchema,
  HostedProviderStatusSchema,
  HealthState,
  type HostedProviderInventory,
} from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
import { HOST_HEALTH_DIAGNOSTICS } from "./host-health-registry.ts";
import type { HostHealthReading } from "./host-router.ts";

export interface HostedProviderBindings {
  readonly hostedCodex?: object | undefined;
  readonly codexReadiness?: (() => Readiness) | undefined;
  readonly hostedClaudeCode?: object | undefined;
  readonly claudeCodeReadiness?: (() => Readiness) | undefined;
  readonly hostedIntelligence?: object | undefined;
  readonly intelligenceBridge?: object | undefined;
}

/** Projects bindings and current admission evidence without caching or enrolling providers. */
export function nativeHostedProviderInventory(
  bindings: HostedProviderBindings,
  readings: readonly HostHealthReading[],
): HostedProviderInventory {
  const intelligence = readings.find(row => row.subsystemRef === "host.intelligence");
  const entries = [
    ["anthropic.claude-code", bindings.hostedClaudeCode !== undefined],
    ["apple.foundation-models", bindings.hostedIntelligence !== undefined || bindings.intelligenceBridge !== undefined],
    ["openai.codex-app-server", bindings.hostedCodex !== undefined],
  ] as const;
  return create(HostedProviderInventorySchema, {
    providers: entries.map(([harnessRef, configured]) => {
      const appleReading = configured && harnessRef === "apple.foundation-models" ? intelligence : undefined;
      const readiness = configured && harnessRef === "openai.codex-app-server"
        ? bindings.codexReadiness?.() ?? Readiness.UNKNOWN
        : configured && harnessRef === "anthropic.claude-code"
        ? bindings.claudeCodeReadiness?.() ?? Readiness.UNKNOWN
        : appleReading?.state === HealthState.HEALTHY && appleReading.diagnosticRef === undefined
        ? Readiness.READY
        : appleReading?.state === HealthState.UNAVAILABLE || appleReading?.state === HealthState.DEGRADED
        ? Readiness.UNAVAILABLE : Readiness.UNKNOWN;
      return create(HostedProviderStatusSchema, {
        harnessRef,
        configuration: configured ? Configuration.CONFIGURED : Configuration.NOT_CONFIGURED,
        readiness,
        ...(readiness === Readiness.UNAVAILABLE && appleReading?.diagnosticRef !== undefined
          ? { diagnosticRef: appleReading.diagnosticRef } : {}),
      });
    }),
  });
}

/** Validate before emitting a generated public value; never reflect arbitrary probe text. */
export function validatedHostedProviderInventory(value: HostedProviderInventory): HostedProviderInventory {
  if (value.providers.length > 32) throw new TypeError("Invalid provider inventory");
  let previous: Buffer | undefined;
  for (const row of value.providers) {
    const ref = Buffer.from(row.harnessRef, "utf8");
    if (ref.length < 1 || ref.length > 256 || ref.toString("utf8") !== row.harnessRef ||
        /[\u0000-\u001f\u007f-\u009f]/u.test(row.harnessRef) ||
        (previous !== undefined && Buffer.compare(previous, ref) >= 0) ||
        ![Configuration.NOT_CONFIGURED, Configuration.CONFIGURED].includes(row.configuration) ||
        ![Readiness.UNKNOWN, Readiness.READY, Readiness.UNAVAILABLE].includes(row.readiness)) {
      throw new TypeError("Invalid provider inventory");
    }
    previous = ref;
    if (row.configuration === Configuration.NOT_CONFIGURED &&
        (row.readiness !== Readiness.UNKNOWN || row.diagnosticRef !== undefined)) {
      throw new TypeError("Invalid provider inventory");
    }
    if (row.diagnosticRef !== undefined &&
        (row.readiness !== Readiness.UNAVAILABLE || row.harnessRef !== "apple.foundation-models" ||
         !(HOST_HEALTH_DIAGNOSTICS["host.intelligence"] as readonly string[]).includes(row.diagnosticRef))) {
      throw new TypeError("Invalid provider inventory");
    }
  }
  return clone(HostedProviderInventorySchema, value);
}
