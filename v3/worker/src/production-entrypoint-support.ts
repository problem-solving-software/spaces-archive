/**
 * The cleanup entrypoint's single test seam, held outside the entrypoint
 * module.
 *
 * The entrypoint dispatches as soon as it is imported, so a wrapper cannot
 * pass it an argument — by the time the import resolves, the work is already
 * scheduled. Keeping the seam in a separate module lets a wrapper install it
 * first and then trigger the entrypoint, without the entrypoint growing a flag
 * or an environment variable that production could also reach.
 *
 * What this seam can substitute is deliberately narrow: the transport that
 * starts the provider, and nothing else. It cannot name the executable — the
 * entrypoint resolves that from a pinned constant — and it cannot relax the
 * forbidden-environment, framing, or canonical-encoding checks, all of which
 * still run in the real entrypoint. Production never imports this module.
 */

import type { VerifiedCodexTransport } from "./verified-codex-transport.ts";

export type ProviderTurnCleanupTransportFactory = (
  providerHome: string,
) => VerifiedCodexTransport;

/**
 * The executable the version probe runs, when a wrapper substitutes one.
 *
 * The version check is a separate bounded command against the provider
 * binary, so a fixture-backed cleanup run has to be able to point it at the
 * fixture as well — otherwise it would probe the pinned production path, which
 * does not exist on a test host, and the version-rejection cases could never
 * be reached. Production leaves this unset and always probes the pinned
 * constant.
 */
let executableOverride: string | undefined;

export function setProviderTurnCleanupExecutableForTests(path: string): void {
  executableOverride = path;
}

export function providerTurnCleanupExecutableOverride(): string | undefined {
  return executableOverride;
}

let override: ProviderTurnCleanupTransportFactory | undefined;

/** Installs the fixture transport. Test-only; production never calls this. */
export function setProviderTurnCleanupTransportForTests(
  factory: ProviderTurnCleanupTransportFactory,
): void {
  override = factory;
}

/** The installed fixture transport, if a test wrapper set one. */
export function providerTurnCleanupTransportOverride():
  | ProviderTurnCleanupTransportFactory
  | undefined {
  return override;
}
