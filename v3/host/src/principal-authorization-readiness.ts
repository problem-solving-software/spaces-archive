import type { DurableHostSecurityStore } from "./durable-host-security.ts";
import type { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";

/** Reads only: callers must not turn a dry-run into source-feed maintenance. */
export function hasCurrentPrincipalAuthorization(
  security: DurableHostSecurityStore,
  ledger: DurableSpaceLedgerRepository,
): boolean {
  if (!ledger.principalAuthorizationReady()) return false;
  const source = security.principalAuthorizationHead();
  const mirror = ledger.principalAuthorizationMirrorHead();
  return source !== undefined && mirror !== undefined &&
    source.hostUid === mirror.hostUid && source.lastSeq === mirror.lastSeq &&
    source.lastDigestSha256.length === mirror.lastDigestSha256.length &&
    source.lastDigestSha256.every((byte, index) => byte === mirror.lastDigestSha256[index]);
}
