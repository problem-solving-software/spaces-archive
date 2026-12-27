import { createHash } from "node:crypto";

import type { BridgeDestination } from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import { BridgeDestinationSchema } from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import type { StreamRef } from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import { canonicalProtoBytes } from "./canonical-proto.ts";

const BRIDGE_OPERATION_DOMAIN = new TextEncoder().encode("spaces.v1/bridge-operation\0");

export interface BridgeDeliveryOperation {
  readonly bridgeUid: string;
  readonly source: StreamRef;
  readonly seq: bigint;
  readonly purpose: "BRIDGE_WEBHOOK" | "BRIDGE_COMMAND";
  readonly bodySha256: Uint8Array;
  readonly idempotencyKey: string;
  readonly destination: BridgeDestination;
  readonly headers: Readonly<Record<string, string>>;
}

/** Canonical private Host↔Worker binding stored in operation_input_sha256. */
export function bridgeDeliveryOperationInputSha256(
  operation: BridgeDeliveryOperation,
): Uint8Array {
  const hash = createHash("sha256");
  hash.update(BRIDGE_OPERATION_DOMAIN);
  for (const value of [
    operation.bridgeUid,
    operation.source.scopeUid,
    String(operation.source.kind),
    operation.seq.toString(),
    operation.purpose,
    operation.idempotencyKey,
    canonicalHeaders(operation.headers),
  ]) {
    hash.update(value);
    hash.update(Uint8Array.of(0));
  }
  hash.update(operation.bodySha256);
  hash.update(Uint8Array.of(0));
  hash.update(canonicalProtoBytes(BridgeDestinationSchema, operation.destination));
  return hash.digest();
}

function canonicalHeaders(headers: Readonly<Record<string, string>>): string {
  return JSON.stringify(Object.entries(headers).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0
  ));
}
