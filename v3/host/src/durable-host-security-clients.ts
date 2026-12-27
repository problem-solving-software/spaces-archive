import { clone } from "@bufbuild/protobuf";
import { create } from "@bufbuild/protobuf";
import { ParticipantSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type { Client } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import type { PurposeBoundEncryptionKey } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { ClientKeyPurpose } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { ClientSchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { PurposeBoundEncryptionKeySchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { PurposeBoundSigningKeySchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import type { PublicSigningKey } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PrincipalSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PublicSigningKeySchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { publicSigningKeyFingerprint } from "../../sdk/ts/src/session-auth.ts";
import type { TrustedClientRecord } from "./host-router.ts";
import type { TrustedPrincipalRecord } from "./host-router.ts";
import { validUid } from "./host-router.ts";
import type { ApprovedTrustMutation } from "./durable-host-security-types.ts";
import type { SQLiteBlob } from "./durable-host-security-utils.ts";
import { HostSecurityInvariantError } from "./durable-host-security-utils.ts";
import { timestamp } from "./durable-host-security-utils.ts";
import { dateFromTimestamp } from "./durable-host-security-utils.ts";
import { requireDate } from "./durable-host-security-utils.ts";
import { requireTypedUid } from "./durable-host-security-utils.ts";
import { validateSigningKey } from "./durable-host-security-utils.ts";
import { messageBytes } from "./durable-host-security-utils.ts";
import { parseMessage } from "./durable-host-security-utils.ts";
import { hex } from "./durable-host-security-utils.ts";
import { isFingerprintHex } from "./durable-host-security-utils.ts";
import { bytesEqual } from "./durable-host-security-utils.ts";
import { normalizeSecurityError } from "./durable-host-security-utils.ts";
import { DurableHostPrincipalStore } from "./durable-host-security-principals.ts";
import { validatePairingEncryptionKeys } from "../../shared/ts/pairing-encryption-keys.ts";

export class DurableHostClientStore extends DurableHostPrincipalStore {
  registerApprovedClient(
    client: Client,
    authorization: ApprovedTrustMutation,
  ): void {
    this._authorize("register-client", authorization);
    const now = this._clock();
    requireDate(now, "security clock");
    const transaction = this._database.transaction(() => {
      this._registerClientInsideTransaction(client, now);
    });
    try {
      transaction.immediate();
    } catch (error) {
      throw normalizeSecurityError(error);
    }
  }

  /**
   * Registers the Client and derived Principal key inside a caller-owned transaction.
   * The ceremony caller must verify approval and all pairing evidence before entering this seam.
   */
  protected _registerClientInsideTransaction(client: Client, now: Date): void {
    if (!this._database.inTransaction) {
      throw new HostSecurityInvariantError(
        "Client registration must run inside a SQLite transaction",
      );
    }
    requireDate(now, "security clock");
    const { authenticationKey, fingerprintHex } = this._validateClient(client);
    if (client.revokedAt !== undefined) {
      throw new HostSecurityInvariantError("cannot register a revoked Client");
    }
    this._requiredPrincipal(client.principalUid);
    const participant = this._requiredParticipant(client.participantUid);
    if (participant.principalUid !== client.principalUid) {
      throw new HostSecurityInvariantError("Client Participant is bound to another Principal");
    }
    this._database.query(
      "INSERT INTO clients(client_uid, principal_uid, participant_uid, message, authentication_key, authentication_fingerprint_hex, revoked_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      client.clientUid,
      client.principalUid,
      client.participantUid,
      messageBytes(ClientSchema, client),
      messageBytes(PublicSigningKeySchema, authenticationKey),
      fingerprintHex,
      client.revokedAt === undefined ? null : dateFromTimestamp(client.revokedAt).getTime(),
    );
    this._addPrincipalAuthenticationKeyInsideTransaction(
      client.principalUid,
      authenticationKey,
      now,
      client.clientUid,
    );
  }

  rotateApprovedClientAuthenticationKey(
    clientUid: string,
    publicKey: PublicSigningKey,
    authorization: ApprovedTrustMutation,
  ): Client {
    this._authorize("rotate-client-authentication-key", authorization);
    requireTypedUid(clientUid, "clt");
    validateSigningKey(publicKey);
    const fingerprint = publicSigningKeyFingerprint(publicKey);
    let updated: Client | undefined;
    let oldFingerprintHex: string | undefined;
    const now = this._clock();
    requireDate(now, "security clock");
    const transaction = this._database.transaction(() => {
      const client = this._requiredClient(clientUid);
      if (client.revokedAt !== undefined) {
        throw new HostSecurityInvariantError("cannot rotate a revoked Client");
      }
      const current = client.signingKeys.find((key) =>
        key.purpose === ClientKeyPurpose.AUTHENTICATION
      );
      if (current?.key === undefined) {
        throw new HostSecurityInvariantError("Client authentication key is missing");
      }
      if (current !== undefined && bytesEqual(current.fingerprintSha256, fingerprint)) {
        throw new HostSecurityInvariantError("replacement Client key is unchanged");
      }
      const replacement = create(PurposeBoundSigningKeySchema, {
        key: publicKey,
        purpose: ClientKeyPurpose.AUTHENTICATION,
        fingerprintSha256: fingerprint,
      });
      oldFingerprintHex = hex(publicSigningKeyFingerprint(current.key));
      if (this._clientKeyHasProvenance(oldFingerprintHex, clientUid, client.principalUid)) {
        this._removePrincipalAuthenticationKeyInsideTransaction(oldFingerprintHex, now, clientUid, client.principalUid);
      } else {
        oldFingerprintHex = undefined;
      }
      this._addPrincipalAuthenticationKeyInsideTransaction(
        client.principalUid,
        publicKey,
        now,
        clientUid,
      );
      client.signingKeys = [
        ...client.signingKeys.filter((key) =>
          key.purpose !== ClientKeyPurpose.AUTHENTICATION
        ),
        replacement,
      ];
      this._database.query(
        "UPDATE clients SET message = ?, authentication_key = ?, authentication_fingerprint_hex = ? WHERE client_uid = ?",
      ).run(
        messageBytes(ClientSchema, client),
        messageBytes(PublicSigningKeySchema, publicKey),
        hex(fingerprint),
        clientUid,
      );
      updated = client;
    });
    try {
      transaction.immediate();
    } catch (error) {
      throw normalizeSecurityError(error);
    }
    this._publish({ case: "client-authentication-changed", clientUid });
    if (oldFingerprintHex !== undefined) {
      this._publish({
        case: "principal-key-removed",
        principalUid: updated!.principalUid,
        fingerprintHex: oldFingerprintHex,
      });
    }
    return clone(ClientSchema, updated!);
  }

  revokeApprovedClient(
    clientUid: string,
    authorization: ApprovedTrustMutation,
  ): Client {
    this._authorize("revoke-client", authorization);
    requireTypedUid(clientUid, "clt");
    const revokedAt = this._clock();
    requireDate(revokedAt, "security clock");
    let updated: Client | undefined;
    let removedFingerprintHex: string | undefined;
    const transaction = this._database.transaction(() => {
      const client = this._requiredClient(clientUid);
      if (client.revokedAt === undefined) client.revokedAt = timestamp(revokedAt);
      const authenticationKey = client.signingKeys.find((key) =>
        key.purpose === ClientKeyPurpose.AUTHENTICATION
      )?.key;
      if (authenticationKey === undefined) {
        throw new HostSecurityInvariantError("Client authentication key is missing");
      }
      removedFingerprintHex = hex(publicSigningKeyFingerprint(authenticationKey));
      if (this._clientKeyHasProvenance(removedFingerprintHex, clientUid, client.principalUid)) {
        this._removePrincipalAuthenticationKeyInsideTransaction(removedFingerprintHex, revokedAt, clientUid, client.principalUid);
      } else {
        removedFingerprintHex = undefined;
      }
      this._database.query(
        "UPDATE clients SET message = ?, revoked_at_ms = ? WHERE client_uid = ?",
      ).run(
        messageBytes(ClientSchema, client),
        dateFromTimestamp(client.revokedAt).getTime(),
        clientUid,
      );
      updated = client;
    });
    try {
      transaction.immediate();
    } catch (error) {
      throw normalizeSecurityError(error);
    }
    this._publish({ case: "client-revoked", clientUid });
    if (removedFingerprintHex !== undefined) {
      this._publish({
        case: "principal-key-removed",
        principalUid: updated!.principalUid,
        fingerprintHex: removedFingerprintHex,
      });
    }
    return clone(ClientSchema, updated!);
  }

  private _clientKeyHasProvenance(
    fingerprintHex: string,
    clientUid: string,
    principalUid: string,
  ): boolean {
    const row = this._database.query(
      "SELECT client_uid, principal_uid FROM principal_authentication_keys WHERE fingerprint_hex = ?",
    ).get(fingerprintHex) as { client_uid: string | null; principal_uid: string } | null;
    if (row === null || row.client_uid === null) return false;
    if (row.client_uid !== clientUid || row.principal_uid !== principalUid) {
      throw new HostSecurityInvariantError("Client-derived key provenance is inconsistent");
    }
    return true;
  }

  principalByAuthenticationFingerprint(
    fingerprintHex: string,
  ): TrustedPrincipalRecord | undefined {
    this._requireOpen();
    if (!isFingerprintHex(fingerprintHex)) return undefined;
    const row = this._database.query(
      `SELECT p.message AS principal, t.message AS participant, k.public_key AS public_key
       FROM principal_authentication_keys k
       JOIN principals p ON p.principal_uid = k.principal_uid
       JOIN participants t ON t.principal_uid = p.principal_uid
       WHERE k.fingerprint_hex = ? AND k.removed_at_ms IS NULL AND p.disabled_at_ms IS NULL`,
    ).get(fingerprintHex) as {
      principal: SQLiteBlob;
      participant: SQLiteBlob;
      public_key: SQLiteBlob;
    } | null;
    return row === null
      ? undefined
      : {
        principal: parseMessage(PrincipalSchema, row.principal),
        participant: parseMessage(ParticipantSchema, row.participant),
        authenticationKey: parseMessage(PublicSigningKeySchema, row.public_key),
      };
  }

  client(clientUid: string): TrustedClientRecord | undefined {
    this._requireOpen();
    if (!validUid(clientUid, "clt")) return undefined;
    const row = this._database.query(
      "SELECT principal_uid, authentication_key, message, revoked_at_ms FROM clients WHERE client_uid = ?",
    ).get(clientUid) as {
      principal_uid: string;
      authentication_key: SQLiteBlob;
      message: SQLiteBlob;
      revoked_at_ms: number | null;
    } | null;
    if (row === null) return undefined;
    const client = parseMessage(ClientSchema, row.message);
    const validated = this._validateClient(client);
    return {
      clientUid,
      principalUid: row.principal_uid,
      authenticationKey: parseMessage(PublicSigningKeySchema, row.authentication_key),
      ...(validated.approvalKey === undefined
        ? {}
        : {
          approvalKey: clone(PublicSigningKeySchema, validated.approvalKey),
          approvalKeyFingerprintSha256:
            new Uint8Array(validated.approvalKeyFingerprintSha256!),
        }),
      revoked: row.revoked_at_ms !== null,
    };
  }

  /**
   * Returns the validated registered Noise-static declaration for a live Client.
   * The declaration is public projection only; private agreement material remains
   * on the paired device. Missing or revoked Clients return no key; malformed or
   * wrong-purpose stored declarations are security invariants and throw.
   */
  clientNoiseStaticKey(clientUid: string): PurposeBoundEncryptionKey | undefined {
    const client = this.clientNoiseBinding(clientUid);
    const key = client?.encryptionKeys.find(candidate => candidate.purpose === ClientKeyPurpose.NOISE_STATIC);
    return key === undefined ? undefined : clone(PurposeBoundEncryptionKeySchema, key);
  }

  /** Validated pairing evidence for direct-route admission; not session authentication. */
  clientNoiseBinding(clientUid: string): Client | undefined {
    this._requireOpen();
    if (!validUid(clientUid, "clt")) return undefined;
    const row = this._database.query(
      "SELECT message, revoked_at_ms FROM clients WHERE client_uid = ?",
    ).get(clientUid) as { message: SQLiteBlob; revoked_at_ms: number | null } | null;
    if (row === null || row.revoked_at_ms !== null) return undefined;
    const client = parseMessage(ClientSchema, row.message);
    if (client.clientUid !== clientUid || client.revokedAt !== undefined) return undefined;
    this._validateClient(client);
    try { validatePairingEncryptionKeys(client.encryptionKeys); }
    catch (error) {
      throw new HostSecurityInvariantError(
        error instanceof Error ? `stored Client Noise key is invalid: ${error.message}` :
          "stored Client Noise key is invalid",
      );
    }
    if (client.pairingTranscriptSha256.length !== 32) {
      throw new HostSecurityInvariantError("stored Client pairing digest is invalid");
    }
    return clone(ClientSchema, client);
  }

  /**
   * Consumes the signed approval challenge in the security database before the cryptographic
   * attempt. A valid exact receipt may be replayed after a later ledger failure; an invalid or
   * interrupted attempt remains burned and can never create authority.
   */

  protected _validateStoredClients(): void {
    const rows = this._database.query(
      `SELECT client_uid, principal_uid, participant_uid, revoked_at_ms,
              message, authentication_key, authentication_fingerprint_hex
       FROM clients ORDER BY client_uid`,
    ).all() as Array<{
      client_uid: string;
      principal_uid: string;
      participant_uid: string;
      revoked_at_ms: number | null;
      message: SQLiteBlob;
      authentication_key: SQLiteBlob;
      authentication_fingerprint_hex: string;
    }>;
    for (const row of rows) {
      const client = parseMessage(ClientSchema, row.message);
      const validated = this._validateClient(client);
      if (
        client.clientUid !== row.client_uid ||
        client.principalUid !== row.principal_uid ||
        client.participantUid !== row.participant_uid ||
        (client.revokedAt === undefined ? null : dateFromTimestamp(client.revokedAt).getTime()) !==
          row.revoked_at_ms ||
        !bytesEqual(
          messageBytes(PublicSigningKeySchema, validated.authenticationKey),
          row.authentication_key,
        ) ||
        validated.fingerprintHex !== row.authentication_fingerprint_hex
      ) {
        throw new HostSecurityInvariantError(
          "stored Client signing-key projection is invalid",
        );
      }
    }
  }


  protected _validateClient(client: Client): {
    authenticationKey: PublicSigningKey;
    fingerprintHex: string;
    approvalKey?: PublicSigningKey;
    approvalKeyFingerprintSha256?: Uint8Array;
  } {
    requireTypedUid(client.clientUid, "clt");
    requireTypedUid(client.hostUid, "host");
    requireTypedUid(client.principalUid, "pri");
    requireTypedUid(client.participantUid, "prt");
    const identity = this.identity();
    if (client.hostUid !== identity.hostUid) {
      throw new HostSecurityInvariantError("Client belongs to another Host");
    }
    const purposes = new Set<ClientKeyPurpose>();
    for (const signingKey of client.signingKeys) {
      if (
        signingKey.purpose === ClientKeyPurpose.UNSPECIFIED ||
        purposes.has(signingKey.purpose) ||
        signingKey.key === undefined
      ) {
        throw new HostSecurityInvariantError(
          "Client signing-key purposes must be unique and specified",
        );
      }
      validateSigningKey(signingKey.key);
      const actualFingerprint = publicSigningKeyFingerprint(signingKey.key);
      if (!bytesEqual(actualFingerprint, signingKey.fingerprintSha256)) {
        throw new HostSecurityInvariantError("Client signing-key fingerprint is invalid");
      }
      purposes.add(signingKey.purpose);
    }
    const authenticationKeys = client.signingKeys.filter((key) =>
      key.purpose === ClientKeyPurpose.AUTHENTICATION
    );
    if (authenticationKeys.length !== 1 || authenticationKeys[0]?.key === undefined) {
      throw new HostSecurityInvariantError("Client requires exactly one authentication key");
    }
    const authenticationKey = authenticationKeys[0].key;
    validateSigningKey(authenticationKey);
    const fingerprint = publicSigningKeyFingerprint(authenticationKey);
    const approval = client.signingKeys.find((key) =>
      key.purpose === ClientKeyPurpose.APPROVAL
    );
    return {
      authenticationKey,
      fingerprintHex: hex(fingerprint),
      ...(approval?.key === undefined
        ? {}
        : {
          approvalKey: approval.key,
          approvalKeyFingerprintSha256: new Uint8Array(
            approval.fingerprintSha256,
          ),
        }),
    };
  }

}
