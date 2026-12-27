import {
  DurableLedgerInvariantError,
  type DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import type { DurableHostSecurityStore } from "./durable-host-security.ts";

/** Synchronize the source into the ledger mirror while the coordinator gate is held. */
export function synchronizePrincipalAuthorizationInsideGate(
  security: DurableHostSecurityStore,
  ledger: DurableSpaceLedgerRepository,
): void {
  ledger.invalidatePrincipalAuthorizationReadiness();
  for (let pass = 0; pass < 1_024; pass += 1) {
    const sourceHead = security.principalAuthorizationHead();
    if (sourceHead === undefined) {
      throw new DurableLedgerInvariantError(
        "initialized Principal authorization source is unavailable");
    }
    const mirrorHead = ledger.principalAuthorizationMirrorHead();
    if (mirrorHead !== undefined &&
      (mirrorHead.hostUid !== sourceHead.hostUid ||
        mirrorHead.lastSeq > sourceHead.lastSeq)) {
      throw new DurableLedgerInvariantError(
        "Principal authorization mirror cannot descend to the source head");
    }
    let cursor = mirrorHead?.lastSeq ?? 0;
    while (cursor < sourceHead.lastSeq) {
      const changes = security.readPrincipalAuthorizationChanges(cursor, 256);
      if (changes.length === 0 || changes[0]!.seq !== cursor + 1) {
        throw new DurableLedgerInvariantError(
          "Principal authorization source cursor made no contiguous progress");
      }
      const applied = ledger.applyPrincipalAuthorizationChanges(changes);
      if (applied === undefined || applied.lastSeq <= cursor) {
        throw new DurableLedgerInvariantError(
          "Principal authorization mirror made no progress");
      }
      cursor = applied.lastSeq;
    }
    const confirmedSourceHead = security.principalAuthorizationHead();
    if (confirmedSourceHead === undefined) {
      throw new DurableLedgerInvariantError("Principal authorization source head disappeared");
    }
    const confirmedMirrorHead = ledger.principalAuthorizationMirrorHead();
    if (confirmedMirrorHead !== undefined &&
      confirmedMirrorHead.hostUid === confirmedSourceHead.hostUid &&
      confirmedMirrorHead.lastSeq === confirmedSourceHead.lastSeq &&
      sameBytes(
        confirmedMirrorHead.lastDigestSha256,
        confirmedSourceHead.lastDigestSha256)) {
      ledger.activatePrincipalAuthorizationMirror(confirmedSourceHead);
      return;
    }
  }
  throw new DurableLedgerInvariantError(
    "Principal authorization source did not reach a stable head");
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength &&
    left.every((byte, index) => byte === right[index]);
}
