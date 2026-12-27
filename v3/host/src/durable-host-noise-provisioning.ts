import type { Database } from "bun:sqlite";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { PurposeBoundEncryptionKeySchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { nativeHostNoiseDeclaration } from "./native-host-noise.ts";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";

export const HOST_NOISE_PROVISIONING_SQL = `CREATE TABLE host_noise_provisioning (
  host_uid TEXT PRIMARY KEY REFERENCES host_identity(host_uid),
  declaration BLOB
) STRICT;`;

type Bridge = Parameters<typeof nativeHostNoiseDeclaration>[0];

/** Only the authenticated local Begin composition may invoke this initial provisioning path.
 * A committed attempt survives every uncertain native outcome; no retry creates a replacement.
 */
export function prepareHostNoise(database: Database, hostUid: string, bridge: Bridge): void {
  if (database.inTransaction) refuse();
  const create = database.transaction(() => {
    const identity = database.query("SELECT host_uid FROM host_identity WHERE singleton = 1").get() as { host_uid: string } | null;
    if (identity?.host_uid !== hostUid) refuse();
    const previous = database.query("SELECT declaration FROM host_noise_provisioning WHERE host_uid = ?").get(hostUid) as { declaration: Uint8Array | null } | null;
    if (previous) {
      if (previous.declaration === null) refuse();
      return false;
    }
    const history = database.query("SELECT EXISTS(SELECT 1 FROM clients) OR EXISTS(SELECT 1 FROM pairing_records) AS present").get() as { present: number };
    if (history.present !== 0) refuse();
    database.query("INSERT INTO host_noise_provisioning(host_uid, declaration) VALUES (?, NULL)").run(hostUid);
    return true;
  }).immediate();
  if (!create) { loadPinnedHostNoise(database, hostUid, bridge); return; }
  const created = nativeHostNoiseDeclaration(bridge, hostUid, "create");
  const loaded = nativeHostNoiseDeclaration(bridge, hostUid, "load");
  const declaration = canonicalProtoBytes(PurposeBoundEncryptionKeySchema, created);
  if (!Buffer.from(declaration).equals(canonicalProtoBytes(PurposeBoundEncryptionKeySchema, loaded))) refuse();
  const result = database.query("UPDATE host_noise_provisioning SET declaration = ? WHERE host_uid = ? AND declaration IS NULL")
    .run(declaration, hostUid);
  if (result.changes !== 1) refuse();
}

export function loadPinnedHostNoise(database: Database, hostUid: string, bridge: Bridge) {
  const row = database.query("SELECT declaration FROM host_noise_provisioning WHERE host_uid = ?").get(hostUid) as { declaration: Uint8Array | null } | null;
  if (!row?.declaration) refuse();
  const loaded = nativeHostNoiseDeclaration(bridge, hostUid, "load");
  if (!Buffer.from(row.declaration).equals(canonicalProtoBytes(PurposeBoundEncryptionKeySchema, loaded))) refuse();
  return loaded;
}

function refuse(): never { throw new NativeHostBridgeError("unavailable"); }
