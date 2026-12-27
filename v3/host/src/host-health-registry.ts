export const HEALTH_DIAGNOSTIC_REF = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;

export const HOST_HEALTH_SUBSYSTEMS = [
  { subsystemRef: "host.store", required: true },
  { subsystemRef: "host.transport", required: true },
  { subsystemRef: "host.worker", required: false },
  { subsystemRef: "host.intelligence", required: false },
  { subsystemRef: "host.pairing", required: false },
] as const;

export type HostHealthSubsystemRef =
  (typeof HOST_HEALTH_SUBSYSTEMS)[number]["subsystemRef"];

export const HOST_HEALTH_DIAGNOSTICS = {
  "host.store": ["store.busy", "store.integrity_failed", "store.unavailable"],
  "host.transport": ["transport.backpressure", "transport.listener_unavailable"],
  "host.worker": ["worker.starting", "worker.not_running", "worker.unavailable"],
  "host.pairing": ["pairing.configuration_unavailable", "pairing.listener_unavailable"],
  "host.intelligence": [
    "intelligence.authentication_required",
    "intelligence.provider_unavailable",
    "intelligence.rate_limited",
    "intelligence.device_not_eligible",
    "intelligence.not_enabled",
    "intelligence.model_not_ready",
  ],
} as const satisfies Record<HostHealthSubsystemRef, readonly string[]>;

export type HostHealthDiagnosticRef =
  (typeof HOST_HEALTH_DIAGNOSTICS)[HostHealthSubsystemRef][number];
