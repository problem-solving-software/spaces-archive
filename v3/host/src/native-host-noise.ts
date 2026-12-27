import { create } from "@bufbuild/protobuf";
import { ClientKeyPurpose, PurposeBoundEncryptionKeySchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { NOISE_PAIRING_SUITE, pairingEncryptionKeyFingerprint } from "../../shared/ts/pairing-encryption-keys.ts";
import { BodyWriter, NativeHostBridgeOperation } from "./native-host-bridge-protocol.ts";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import { validUid } from "./host-router-support.ts";

/** Internal main-channel custody request. Caller supplies its durable Host identity; missing
 * load is never retried as create. Only the generated public declaration leaves this seam.
 */
export function nativeHostNoiseDeclaration(
  bridge: { request(operation: NativeHostBridgeOperation, body: Uint8Array): Uint8Array },
  hostUid: string, mode: "load" | "create",
) {
  if (!validUid(hostUid, "host") || (mode !== "load" && mode !== "create")) throw new NativeHostBridgeError("malformed");
  const body = new BodyWriter(); body.uint8(mode === "load" ? 0 : 1); body.text(hostUid, 37);
  const key = bridge.request(NativeHostBridgeOperation.HOST_NOISE_STATIC_KEY, body.finish());
  if (key.length !== 32) throw new NativeHostBridgeError("malformed");
  const declaration = create(PurposeBoundEncryptionKeySchema, { purpose: ClientKeyPurpose.NOISE_STATIC,
    suiteRef: NOISE_PAIRING_SUITE, publicKey: new Uint8Array(key) });
  declaration.fingerprintSha256 = pairingEncryptionKeyFingerprint(declaration);
  return declaration;
}
