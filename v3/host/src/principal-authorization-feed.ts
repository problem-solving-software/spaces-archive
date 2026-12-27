import type { Principal } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PrincipalSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { createHash } from "node:crypto";

export type PrincipalAuthorizationChangeKind = "created" | "disabled";

export interface PrincipalAuthorizationChange {
  readonly seq: number;
  readonly hostUid: string;
  readonly principalUid: string;
  readonly principal: Principal;
  readonly localOwner: boolean;
  readonly disabledAt: Date | undefined;
  readonly kind: PrincipalAuthorizationChangeKind;
  readonly previousDigestSha256: Uint8Array;
  readonly rowDigestSha256: Uint8Array;
  readonly committedAt: Date;
}

export interface PrincipalAuthorizationHead {
  readonly hostUid: string;
  readonly lastSeq: number;
  readonly lastDigestSha256: Uint8Array;
}

export function principalAuthorizationChangeDigestSha256(
  change: Omit<PrincipalAuthorizationChange, "rowDigestSha256">,
): Uint8Array {
  const components = [
    uint64Bytes(change.seq),
    new TextEncoder().encode(change.hostUid),
    new TextEncoder().encode(change.principalUid),
    canonicalProtoBytes(PrincipalSchema, change.principal),
    Uint8Array.of(change.localOwner ? 1 : 0),
    change.disabledAt === undefined
      ? Uint8Array.of(0)
      : Uint8Array.of(1, ...uint64Bytes(change.disabledAt.getTime())),
    new TextEncoder().encode(change.kind),
    change.previousDigestSha256,
    uint64Bytes(change.committedAt.getTime()),
  ];
  const hash = createHash("sha256");
  hash.update("spaces.v1/principal-authorization-change/1");
  for (const component of components) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(component.byteLength));
    hash.update(length);
    hash.update(component);
  }
  return new Uint8Array(hash.digest());
}

function uint64Bytes(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("Principal authorization integer is invalid");
  }
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(value));
  return bytes;
}
