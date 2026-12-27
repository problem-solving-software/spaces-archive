import { clone } from "@bufbuild/protobuf";
import { create } from "@bufbuild/protobuf";
import { ParticipantKind } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { ParticipantSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type { ServerHello } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PrincipalKeySchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PrincipalKind } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PrincipalSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PublicSigningKeySchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { ServerHelloSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PrincipalLifecycleState } from "../../sdk/ts/src/gen/spaces/v1/principal_service_pb.ts";
import { publicSigningKeyFingerprint } from "../../sdk/ts/src/session-auth.ts";
import { validUid } from "./host-router.ts";
import type { ApprovedTrustMutation } from "./durable-host-security-types.ts";
import type { LocalOwnerBootstrap } from "./durable-host-security-types.ts";
import type { HostSecurityIdentity } from "./durable-host-security-types.ts";
import type { RetiredHostSigningKey } from "./durable-host-security-types.ts";
import type { SQLiteBlob } from "./durable-host-security-utils.ts";
import { HostSecurityInvariantError } from "./durable-host-security-utils.ts";
import { timestamp } from "./durable-host-security-utils.ts";
import { requireDate } from "./durable-host-security-utils.ts";
import { requireDisplayName } from "./durable-host-security-utils.ts";
import { requireTypedUid } from "./durable-host-security-utils.ts";
import { validateSigningKey } from "./durable-host-security-utils.ts";
import { parseProtection } from "./durable-host-security-utils.ts";
import { messageBytes } from "./durable-host-security-utils.ts";
import { parseMessage } from "./durable-host-security-utils.ts";
import { hex } from "./durable-host-security-utils.ts";
import { bytesFromHex } from "./durable-host-security-utils.ts";
import { bytesEqual } from "./durable-host-security-utils.ts";
import { normalizeSecurityError } from "./durable-host-security-utils.ts";
import { DurableHostPrincipalKeyHistoryStore } from "./durable-host-security-principal-key-history.ts";

export class DurableHostIdentityStore extends DurableHostPrincipalKeyHistoryStore {
  initialize(bootstrap: LocalOwnerBootstrap): HostSecurityIdentity {
    this._requireOpen();
    const existing = this._identityRow();
    if (existing !== null) return this.identity();
    if (!this._configuration.verifyBootstrapEvidence(bootstrap.evidence)) {
      throw new HostSecurityInvariantError("trust bootstrap evidence was not verified");
    }
    requireDisplayName(bootstrap.principalDisplayName, "principal display name");
    requireDisplayName(bootstrap.participantDisplayName, "participant display name");
    validateSigningKey(bootstrap.authenticationKey);

    const hostUid = this._configuration.uid("host");
    const principalUid = this._configuration.uid("pri");
    const participantUid = this._configuration.uid("prt");
    requireTypedUid(hostUid, "host");
    requireTypedUid(principalUid, "pri");
    requireTypedUid(participantUid, "prt");
    const descriptor = this._createHostKey("initialize");
    const createdAt = this._clock();
    requireDate(createdAt, "security clock");
    const principalFingerprint = publicSigningKeyFingerprint(
      bootstrap.authenticationKey,
    );
    const principal = create(PrincipalSchema, {
      principalUid,
      kind: PrincipalKind.HUMAN,
      displayName: bootstrap.principalDisplayName,
      localOwner: true,
      keys: [create(PrincipalKeySchema, {
        publicKey: bootstrap.authenticationKey,
        fingerprintSha256: principalFingerprint,
        purposeRef: "authentication",
        createdAt: timestamp(createdAt),
      })],
    });
    this._requirePrincipalReadFrameCapacity(principal);
    const participant = create(ParticipantSchema, {
      participantUid,
      kind: ParticipantKind.HUMAN,
      displayName: bootstrap.participantDisplayName,
      principalUid,
      createdAt: timestamp(createdAt),
    });
    const activeFingerprint = publicSigningKeyFingerprint(descriptor.publicKey);
    const transaction = this._database.transaction(() => {
      this._database.query(
        "INSERT INTO host_identity(singleton, host_uid, active_key_handle, active_public_key, active_fingerprint, protection_ref, created_at_ms, rotated_at_ms) VALUES (1, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        hostUid,
        descriptor.handle,
        messageBytes(PublicSigningKeySchema, descriptor.publicKey),
        activeFingerprint,
        descriptor.protection,
        createdAt.getTime(),
        createdAt.getTime(),
      );
      this._database.query(
        "INSERT INTO principals(principal_uid, message, local_owner, disabled_at_ms, kind, lifecycle_state) VALUES (?, ?, 1, NULL, ?, ?)",
      ).run(
        principalUid,
        messageBytes(PrincipalSchema, principal),
        principal.kind,
        PrincipalLifecycleState.ACTIVE,
      );
      this._database.query(
        "INSERT INTO principal_authorization_head(singleton, host_uid, last_seq, last_digest_sha256) VALUES (1, ?, 0, zeroblob(32))",
      ).run(hostUid);
      this._appendPrincipalAuthorizationChangeInsideTransaction(
        hostUid,
        principal,
        "created",
        createdAt,
      );
      this._database.query(
        "INSERT INTO participants(participant_uid, principal_uid, message) VALUES (?, ?, ?)",
      ).run(participantUid, principalUid, messageBytes(ParticipantSchema, participant));
      this._database.query(
        "INSERT INTO principal_authentication_keys(fingerprint_hex, principal_uid, public_key, created_at_ms, removed_at_ms) VALUES (?, ?, ?, ?, NULL)",
      ).run(
        hex(principalFingerprint),
        principalUid,
        messageBytes(PublicSigningKeySchema, bootstrap.authenticationKey),
        createdAt.getTime(),
      );
      this._appendPrincipalKeyHistoryInsideTransaction(
        principal,
        "baseline",
        undefined,
        createdAt,
      );
      this._database.query(
        "DELETE FROM pending_host_key_creations WHERE key_handle = ?",
      ).run(descriptor.handle);
    });
    try {
      transaction.immediate();
    } catch (error) {
      this._reconcilePendingHostKeys();
      if (this._identityRow() !== null) return this.identity();
      throw normalizeSecurityError(error);
    }
    return this.identity();
  }

  identity(): HostSecurityIdentity {
    this._requireOpen();
    const row = this._identityRow();
    if (row === null) throw new HostSecurityInvariantError("Host security is not initialized");
    const publicKey = parseMessage(PublicSigningKeySchema, row.active_public_key);
    requireTypedUid(row.host_uid, "host");
    validateSigningKey(publicKey);
    if (!bytesEqual(publicSigningKeyFingerprint(publicKey), row.active_fingerprint)) {
      throw new HostSecurityInvariantError("active Host signing fingerprint is inconsistent");
    }
    this._requireProviderKey(row.active_key_handle, publicKey);
    const principalRow = this._database.query(
      "SELECT message FROM principals WHERE local_owner = 1",
    ).get() as { message: SQLiteBlob } | null;
    if (principalRow === null) {
      throw new HostSecurityInvariantError("local-owner Principal is missing");
    }
    const principal = parseMessage(PrincipalSchema, principalRow.message);
    if (
      !validUid(principal.principalUid, "pri") ||
      principal.kind !== PrincipalKind.HUMAN ||
      !principal.localOwner ||
      principal.disabledAt !== undefined
    ) {
      throw new HostSecurityInvariantError("local-owner Principal metadata is invalid");
    }
    const participantRow = this._database.query(
      "SELECT message FROM participants WHERE principal_uid = ?",
    ).get(principal.principalUid) as { message: SQLiteBlob } | null;
    if (participantRow === null) {
      throw new HostSecurityInvariantError("local-owner Participant is missing");
    }
    const participant = parseMessage(ParticipantSchema, participantRow.message);
    if (
      !validUid(participant.participantUid, "prt") ||
      participant.kind !== ParticipantKind.HUMAN ||
      participant.principalUid !== principal.principalUid ||
      participant.deactivatedAt !== undefined
    ) {
      throw new HostSecurityInvariantError("local-owner Participant metadata is invalid");
    }
    return {
      hostUid: row.host_uid,
      activeSigningKey: publicKey,
      activeSigningKeyFingerprint: new Uint8Array(row.active_fingerprint),
      activeKeyProtection: parseProtection(row.protection_ref),
      localOwnerPrincipal: principal,
      localOwnerParticipant: participant,
    };
  }


  signWithHostIdentity(payload: Uint8Array): Uint8Array {
    this._requireOpen();
    const row = this._identityRow();
    if (row === null) throw new HostSecurityInvariantError("Host security is not initialized");
    const publicKey = parseMessage(PublicSigningKeySchema, row.active_public_key);
    this._requireProviderKey(row.active_key_handle, publicKey);
    const signature = new Uint8Array(this._configuration.keyProvider.sign(
      row.active_key_handle,
      new Uint8Array(payload),
    ));
    if (signature.byteLength !== 64) {
      throw new HostSecurityInvariantError(
        "secure Host signing provider returned a non-canonical signature",
      );
    }
    return signature;
  }

  serverHello(template: ServerHello): ServerHello {
    const identity = this.identity();
    const hello = clone(ServerHelloSchema, template);
    hello.hostUid = identity.hostUid;
    hello.hostSigningKey = clone(PublicSigningKeySchema, identity.activeSigningKey);
    hello.authChallenge = new Uint8Array();
    return hello;
  }

  rotateHostSigningKey(authorization: ApprovedTrustMutation): HostSecurityIdentity {
    this._authorize("rotate-host-signing-key", authorization);
    const current = this._identityRow();
    if (current === null) throw new HostSecurityInvariantError("Host security is not initialized");
    this._requireProviderKey(
      current.active_key_handle,
      parseMessage(PublicSigningKeySchema, current.active_public_key),
    );
    const replacement = this._createHostKey("rotate");
    const replacementFingerprint = publicSigningKeyFingerprint(replacement.publicKey);
    const retiredAt = this._clock();
    requireDate(retiredAt, "security clock");
    const transaction = this._database.transaction(() => {
      const active = this._identityRow();
      if (
        active === null ||
        active.active_key_handle !== current.active_key_handle ||
        !bytesEqual(active.active_fingerprint, current.active_fingerprint)
      ) {
        throw new HostSecurityInvariantError(
          "active Host signing key changed during rotation",
        );
      }
      this._database.query(
        "INSERT INTO retired_host_signing_keys(fingerprint_hex, public_key, retired_at_ms) VALUES (?, ?, ?)",
      ).run(
        hex(current.active_fingerprint),
        current.active_public_key,
        retiredAt.getTime(),
      );
      this._database.query(
        "UPDATE host_identity SET active_key_handle = ?, active_public_key = ?, active_fingerprint = ?, protection_ref = ?, rotated_at_ms = ? WHERE singleton = 1",
      ).run(
        replacement.handle,
        messageBytes(PublicSigningKeySchema, replacement.publicKey),
        replacementFingerprint,
        replacement.protection,
        retiredAt.getTime(),
      );
      this._database.query(
        "INSERT INTO pending_host_key_destructions(key_handle, queued_at_ms) VALUES (?, ?)",
      ).run(current.active_key_handle, retiredAt.getTime());
      this._database.query(
        "DELETE FROM pending_host_key_creations WHERE key_handle = ?",
      ).run(replacement.handle);
    });
    try {
      transaction.immediate();
    } catch (error) {
      this._reconcilePendingHostKeys();
      throw normalizeSecurityError(error);
    }
    this._reconcilePendingHostKeys();
    return this.identity();
  }

  retiredHostSigningKeys(): readonly RetiredHostSigningKey[] {
    this._requireOpen();
    const rows = this._database.query(
      "SELECT public_key, fingerprint_hex, retired_at_ms FROM retired_host_signing_keys ORDER BY retired_at_ms, fingerprint_hex",
    ).all() as Array<{
      public_key: SQLiteBlob;
      fingerprint_hex: string;
      retired_at_ms: number;
    }>;
    return rows.map((row) => {
      const publicKey = parseMessage(PublicSigningKeySchema, row.public_key);
      validateSigningKey(publicKey);
      const fingerprint = bytesFromHex(row.fingerprint_hex);
      if (!bytesEqual(publicSigningKeyFingerprint(publicKey), fingerprint)) {
        throw new HostSecurityInvariantError("retired Host signing fingerprint is inconsistent");
      }
      const retiredAt = new Date(row.retired_at_ms);
      requireDate(retiredAt, "retired Host signing timestamp");
      return { publicKey, fingerprint, retiredAt };
    });
  }

}
