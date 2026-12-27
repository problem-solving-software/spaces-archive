import { create } from "@bufbuild/protobuf";
import { ParticipantSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type { Participant } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type { Client } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { ClientSchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import type { Principal } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PrincipalKind } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PrincipalSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PublicSigningKeySchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { GetPrincipalResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/principal_service_pb.ts";
import { ListPrincipalsResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/principal_service_pb.ts";
import { PrincipalLifecycleState } from "../../sdk/ts/src/gen/spaces/v1/principal_service_pb.ts";
import { publicSigningKeyFingerprint } from "../../sdk/ts/src/session-auth.ts";
import { validUid } from "./host-router.ts";
import { protoJsonSuccessResponseFrameByteLength } from "./proto-json-frame-codec.ts";
import type { SQLiteBlob } from "./durable-host-security-utils.ts";
import type { IdentityRow } from "./durable-host-security-utils.ts";
import { HostSecurityInvariantError } from "./durable-host-security-utils.ts";
import { dateFromTimestamp } from "./durable-host-security-utils.ts";
import { validateSigningKey } from "./durable-host-security-utils.ts";
import { messageBytes } from "./durable-host-security-utils.ts";
import { canonicalSecuritySql } from "./durable-host-security-utils.ts";
import { parseMessage } from "./durable-host-security-utils.ts";
import { hex } from "./durable-host-security-utils.ts";
import { bytesEqual } from "./durable-host-security-utils.ts";
import { DurableHostKeyStore } from "./durable-host-security-keys.ts";

export class DurableHostPrincipalCore extends DurableHostKeyStore {
  protected _identityRow(): IdentityRow | null {
    return this._database.query(
      "SELECT host_uid, active_key_handle, active_public_key, active_fingerprint, protection_ref FROM host_identity WHERE singleton = 1",
    ).get() as IdentityRow | null;
  }

  protected _requiredPrincipal(principalUid: string): Principal {
    const row = this._database.query(
      "SELECT message FROM principals WHERE principal_uid = ?",
    ).get(principalUid) as { message: SQLiteBlob } | null;
    if (row === null) throw new HostSecurityInvariantError("Principal does not exist");
    return parseMessage(PrincipalSchema, row.message);
  }

  protected _requiredParticipant(participantUid: string): Participant {
    const row = this._database.query(
      "SELECT message FROM participants WHERE participant_uid = ?",
    ).get(participantUid) as { message: SQLiteBlob } | null;
    if (row === null) throw new HostSecurityInvariantError("Participant does not exist");
    return parseMessage(ParticipantSchema, row.message);
  }

  protected _requiredClient(clientUid: string): Client {
    const row = this._database.query(
      "SELECT message FROM clients WHERE client_uid = ?",
    ).get(clientUid) as { message: SQLiteBlob } | null;
    if (row === null) throw new HostSecurityInvariantError("Client does not exist");
    return parseMessage(ClientSchema, row.message);
  }

  protected _requirePrincipalReadFrameCapacity(
    principal: Principal,
    admission = this._principalReadFrameAdmission,
  ): void {
    if (admission === undefined) return;
    const pointBytes = protoJsonSuccessResponseFrameByteLength(
      GetPrincipalResponseSchema,
      create(GetPrincipalResponseSchema, { principal }),
    );
    const pageBytes = protoJsonSuccessResponseFrameByteLength(
      ListPrincipalsResponseSchema,
      create(ListPrincipalsResponseSchema, {
        principals: [principal],
        nextCursor: admission.maximumCursorToken,
      }),
    );
    if (
      pointBytes > admission.maximumFrameBytes ||
      pageBytes > admission.maximumFrameBytes
    ) {
      throw new HostSecurityInvariantError(
        "Principal exceeds negotiated response frame capacity",
      );
    }
  }

  protected _writePrincipal(principal: Principal): void {
    this._database.query(
      "UPDATE principals SET message = ?, disabled_at_ms = ?, kind = ?, lifecycle_state = ? WHERE principal_uid = ?",
    ).run(
      messageBytes(PrincipalSchema, principal),
      principal.disabledAt === undefined
        ? null
        : dateFromTimestamp(principal.disabledAt).getTime(),
      principal.kind,
      principal.disabledAt === undefined
        ? PrincipalLifecycleState.ACTIVE
        : PrincipalLifecycleState.DISABLED,
      principal.principalUid,
    );
  }


  protected _validateAuthoritativePrincipals(): void {
    const principalRows = this._database.query(
      `SELECT principal_uid, message, local_owner, disabled_at_ms, kind,
              lifecycle_state
       FROM principals ORDER BY principal_uid`,
    ).all() as Array<{
      principal_uid: string;
      message: SQLiteBlob;
      local_owner: number;
      disabled_at_ms: number | null;
      kind: number;
      lifecycle_state: number;
    }>;
    const keyRows = this._database.query(
      `SELECT fingerprint_hex, principal_uid, public_key,
              created_at_ms, removed_at_ms, client_uid
       FROM principal_authentication_keys
       ORDER BY fingerprint_hex`,
    ).all() as Array<{
      fingerprint_hex: string;
      principal_uid: string;
      public_key: SQLiteBlob;
      created_at_ms: number;
      removed_at_ms: number | null;
      client_uid: string | null;
    }>;
    const keysByFingerprint = new Map(
      keyRows.map((row) => [row.fingerprint_hex, row] as const),
    );
    if (this._identityRow() === null) {
      if (principalRows.length !== 0 || keyRows.length !== 0) {
        throw new HostSecurityInvariantError(
          "uninitialized Host has authoritative Principal truth",
        );
      }
      return;
    }
    const seenFingerprints = new Set<string>();
    let activeLocalOwners = 0;
    for (const row of principalRows) {
      const principal = parseMessage(PrincipalSchema, row.message);
      const disabledAtMs = principal.disabledAt === undefined
        ? null
        : dateFromTimestamp(principal.disabledAt).getTime();
      if (
        !bytesEqual(
          messageBytes(PrincipalSchema, principal),
          row.message,
        ) ||
        !validUid(row.principal_uid, "pri") ||
        principal.principalUid !== row.principal_uid ||
        ![
          PrincipalKind.HUMAN,
          PrincipalKind.HOSTED_AGENT,
          PrincipalKind.EXTERNAL_AGENT,
          PrincipalKind.PAIRED_HOST,
        ].includes(principal.kind) ||
        principal.displayName.trim().length === 0 ||
        principal.localOwner !== (row.local_owner === 1) ||
        principal.kind !== row.kind ||
        (
          principal.disabledAt === undefined
            ? row.lifecycle_state !== PrincipalLifecycleState.ACTIVE
            : row.lifecycle_state !== PrincipalLifecycleState.DISABLED
        ) ||
        disabledAtMs !== row.disabled_at_ms ||
        (
          principal.localOwner &&
          (
            principal.kind !== PrincipalKind.HUMAN ||
            principal.disabledAt !== undefined
          )
        )
      ) {
        throw new HostSecurityInvariantError(
          "authoritative Principal metadata is invalid",
        );
      }
      if (principal.localOwner) activeLocalOwners += 1;
      let activeAuthenticationKeys = 0;
      for (const key of principal.keys) {
        if (
          key.publicKey === undefined ||
          key.purposeRef !== "authentication" ||
          key.fingerprintSha256.byteLength !== 32 ||
          key.createdAt === undefined
        ) {
          throw new HostSecurityInvariantError(
            "authoritative Principal key metadata is invalid",
          );
        }
        validateSigningKey(key.publicKey);
        const fingerprintHex = hex(key.fingerprintSha256);
        const createdAtMs = dateFromTimestamp(key.createdAt).getTime();
        const removedAtMs = key.removedAt === undefined
          ? null
          : dateFromTimestamp(key.removedAt).getTime();
        const stored = keysByFingerprint.get(fingerprintHex);
        const client = stored?.client_uid === null || stored?.client_uid === undefined
          ? undefined
          : this._database.query(
            "SELECT principal_uid, authentication_fingerprint_hex, revoked_at_ms FROM clients WHERE client_uid = ?",
          ).get(stored.client_uid) as {
            principal_uid: string;
            authentication_fingerprint_hex: string;
            revoked_at_ms: number | null;
          } | null;
        if (
          seenFingerprints.has(fingerprintHex) ||
          !bytesEqual(
            publicSigningKeyFingerprint(key.publicKey),
            key.fingerprintSha256,
          ) ||
          stored === undefined ||
          stored.principal_uid !== principal.principalUid ||
          !bytesEqual(
            stored.public_key,
            messageBytes(PublicSigningKeySchema, key.publicKey),
          ) ||
          stored.created_at_ms !== createdAtMs ||
          stored.removed_at_ms !== removedAtMs ||
          (stored.client_uid !== null && client === null) ||
          (stored.client_uid !== null && client !== undefined && client !== null &&
            client.principal_uid !== principal.principalUid) ||
          (stored.client_uid !== null && removedAtMs === null &&
            (client === undefined || client === null || client.revoked_at_ms !== null ||
              client.authentication_fingerprint_hex !== fingerprintHex)) ||
          (
            removedAtMs !== null &&
            removedAtMs < createdAtMs
          )
        ) {
          throw new HostSecurityInvariantError(
            "authoritative Principal key projection is inconsistent",
          );
        }
        seenFingerprints.add(fingerprintHex);
        if (removedAtMs === null) activeAuthenticationKeys += 1;
      }
      if (principal.localOwner && activeAuthenticationKeys === 0) {
        throw new HostSecurityInvariantError(
          "the local-owner Principal has no active authentication key",
        );
      }
    }
    if (
      activeLocalOwners !== 1 ||
      seenFingerprints.size !== keyRows.length
    ) {
      throw new HostSecurityInvariantError(
        "authoritative Principal coverage is inconsistent",
      );
    }
    const directoryIndex = this._database.query(
      `SELECT sql FROM sqlite_schema
       WHERE type = 'index' AND name = 'principals_directory'`,
    ).get() as { sql: string | null } | null;
    if (
      canonicalSecuritySql(directoryIndex?.sql) !== canonicalSecuritySql(
        `CREATE INDEX principals_directory
         ON principals(kind, lifecycle_state, principal_uid)`,
      )
    ) {
      throw new HostSecurityInvariantError(
        "authoritative Principal directory index is invalid",
      );
    }
  }

}
