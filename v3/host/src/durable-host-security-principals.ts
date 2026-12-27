import { clone } from "@bufbuild/protobuf";
import { create } from "@bufbuild/protobuf";
import type { Principal } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import type { PublicSigningKey } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PrincipalKeySchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PrincipalKind } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PrincipalSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PublicSigningKeySchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PrincipalLifecycleState } from "../../sdk/ts/src/gen/spaces/v1/principal_service_pb.ts";
import { publicSigningKeyFingerprint } from "../../sdk/ts/src/session-auth.ts";
import { validUid } from "./host-router.ts";
import type { ApprovedTrustMutation } from "./durable-host-security-types.ts";
import type { AuthoritativePrincipalPageQuery } from "./durable-host-security-types.ts";
import type { AuthoritativePrincipalPage } from "./durable-host-security-types.ts";
import type { SQLiteBlob } from "./durable-host-security-utils.ts";
import { HostSecurityInvariantError } from "./durable-host-security-utils.ts";
import { timestamp } from "./durable-host-security-utils.ts";
import { requireDate } from "./durable-host-security-utils.ts";
import { requireTypedUid } from "./durable-host-security-utils.ts";
import { validateSigningKey } from "./durable-host-security-utils.ts";
import { messageBytes } from "./durable-host-security-utils.ts";
import { parseMessage } from "./durable-host-security-utils.ts";
import { hex } from "./durable-host-security-utils.ts";
import { requireFingerprintHex } from "./durable-host-security-utils.ts";
import { normalizeSecurityError } from "./durable-host-security-utils.ts";
import { DurableHostIdentityStore } from "./durable-host-security-identity.ts";

export class DurableHostPrincipalStore extends DurableHostIdentityStore {
  findPrincipal(principalUid: string): Principal | undefined {
    this._requireOpen();
    if (!validUid(principalUid, "pri")) return undefined;
    const row = this._database.query(
      "SELECT message FROM principals WHERE principal_uid = ?",
    ).get(principalUid) as { message: SQLiteBlob } | null;
    return row === null
      ? undefined
      : clone(
        PrincipalSchema,
        parseMessage(PrincipalSchema, row.message),
      );
  }

  listPrincipalPage(
    query: AuthoritativePrincipalPageQuery,
  ): AuthoritativePrincipalPage {
    this._requireOpen();
    if (
      !Number.isSafeInteger(query.limit) ||
      query.limit < 1 ||
      query.limit > 0xffff_ffff ||
      query.kinds.length === 0 ||
      query.states.length === 0 ||
      query.kinds.some((kind) =>
        ![
          PrincipalKind.HUMAN,
          PrincipalKind.HOSTED_AGENT,
          PrincipalKind.EXTERNAL_AGENT,
          PrincipalKind.PAIRED_HOST,
        ].includes(kind)
      ) ||
      query.states.some((state) =>
        state !== PrincipalLifecycleState.ACTIVE &&
        state !== PrincipalLifecycleState.DISABLED
      ) ||
      new Set(query.kinds).size !== query.kinds.length ||
      new Set(query.states).size !== query.states.length ||
      (
        query.afterPrincipalUid !== undefined &&
        !validUid(query.afterPrincipalUid, "pri")
      )
    ) {
      throw new TypeError("Principal page query is invalid");
    }
    const candidates: Array<{
      principal_uid: string;
      message: SQLiteBlob;
    }> = [];
    for (const kind of query.kinds) {
      for (const state of query.states) {
        candidates.push(...this._database.query(
          `SELECT principal_uid, message
           FROM principals INDEXED BY principals_directory
           WHERE kind = ?
             AND lifecycle_state = ?
             AND (? IS NULL OR principal_uid > ?)
           ORDER BY principal_uid
           LIMIT ?`,
        ).all(
          kind,
          state,
          query.afterPrincipalUid ?? null,
          query.afterPrincipalUid ?? null,
          query.limit + 1,
        ) as Array<{
          principal_uid: string;
          message: SQLiteBlob;
        }>);
      }
    }
    candidates.sort((left, right) =>
      left.principal_uid < right.principal_uid
        ? -1
        : left.principal_uid > right.principal_uid
        ? 1
        : 0
    );
    const rows = candidates.slice(0, query.limit + 1);
    const pageRows = rows.slice(0, query.limit);
    const principals = pageRows.map((row) => {
      const principal = parseMessage(PrincipalSchema, row.message);
      if (
        principal.principalUid !== row.principal_uid ||
        !query.kinds.includes(principal.kind) ||
        !query.states.includes(
          principal.disabledAt === undefined
            ? PrincipalLifecycleState.ACTIVE
            : PrincipalLifecycleState.DISABLED,
        )
      ) {
        throw new HostSecurityInvariantError(
          "authoritative Principal directory projection is inconsistent",
        );
      }
      return clone(PrincipalSchema, principal);
    });
    return {
      principals,
      ...(rows.length > pageRows.length && pageRows.length > 0
        ? { nextPrincipalUid: pageRows.at(-1)!.principal_uid }
        : {}),
    };
  }

  bindPrincipalReadFrameAdmission(
    maximumFrameBytes: number,
    maximumCursorToken: string,
  ): void {
    this._requireOpen();
    if (
      !Number.isSafeInteger(maximumFrameBytes) ||
      maximumFrameBytes < 1 ||
      maximumCursorToken.length === 0
    ) {
      throw new TypeError("Principal read frame admission is invalid");
    }
    const existing = this._principalReadFrameAdmission;
    if (
      existing !== undefined &&
      (
        existing.maximumFrameBytes !== maximumFrameBytes ||
        existing.maximumCursorToken !== maximumCursorToken
      )
    ) {
      throw new HostSecurityInvariantError(
        "Principal read frame admission is already bound differently",
      );
    }
    const admission = { maximumFrameBytes, maximumCursorToken };
    const rows = this._database.query(
      "SELECT message FROM principals ORDER BY principal_uid",
    ).all() as Array<{ message: SQLiteBlob }>;
    for (const row of rows) {
      this._requirePrincipalReadFrameCapacity(
        parseMessage(PrincipalSchema, row.message),
        admission,
      );
    }
    this._principalReadFrameAdmission = admission;
  }


  addPrincipalAuthenticationKey(
    principalUid: string,
    publicKey: PublicSigningKey,
    authorization: ApprovedTrustMutation,
  ): void {
    this._authorize("add-principal-key", authorization);
    requireTypedUid(principalUid, "pri");
    validateSigningKey(publicKey);
    const now = this._clock();
    requireDate(now, "security clock");
    const transaction = this._database.transaction(() => {
      this._addPrincipalAuthenticationKeyInsideTransaction(
        principalUid, publicKey, now,
      );
    });
    try {
      transaction.immediate();
    } catch (error) {
      throw normalizeSecurityError(error);
    }
  }

  protected _addPrincipalAuthenticationKeyInsideTransaction(
    principalUid: string,
    publicKey: PublicSigningKey,
    now: Date,
    clientUid?: string,
  ): string {
    const principal = this._requiredPrincipal(principalUid);
    if (principal.disabledAt !== undefined) {
      throw new HostSecurityInvariantError("cannot add a key to a disabled Principal");
    }
    const fingerprintHex = hex(publicSigningKeyFingerprint(publicKey));
    const existing = this._database.query(
      "SELECT removed_at_ms FROM principal_authentication_keys WHERE fingerprint_hex = ?",
    ).get(fingerprintHex) as { removed_at_ms: number | null } | null;
    if (existing !== null) {
      throw new HostSecurityInvariantError("authentication key fingerprint already exists");
    }
    principal.keys.push(create(PrincipalKeySchema, {
      publicKey,
      fingerprintSha256: publicSigningKeyFingerprint(publicKey),
      purposeRef: "authentication",
      createdAt: timestamp(now),
    }));
    this._requirePrincipalReadFrameCapacity(principal);
    this._writePrincipal(principal);
    this._database.query(
      "INSERT INTO principal_authentication_keys(fingerprint_hex, principal_uid, public_key, created_at_ms, removed_at_ms, client_uid) VALUES (?, ?, ?, ?, NULL, ?)",
    ).run(
      fingerprintHex,
      principalUid,
      messageBytes(PublicSigningKeySchema, publicKey),
      now.getTime(),
      clientUid ?? null,
    );
    this._appendPrincipalKeyHistoryInsideTransaction(principal, "added", fingerprintHex, now);
    return fingerprintHex;
  }

  removePrincipalAuthenticationKey(
    fingerprintHex: string,
    authorization: ApprovedTrustMutation,
  ): void {
    this._authorize("remove-principal-key", authorization);
    requireFingerprintHex(fingerprintHex);
    const removedAt = this._clock();
    requireDate(removedAt, "security clock");
    let principalUid = "";
    const transaction = this._database.transaction(() => {
      const row = this._database.query(
        "SELECT principal_uid, removed_at_ms, client_uid FROM principal_authentication_keys WHERE fingerprint_hex = ?",
      ).get(fingerprintHex) as {
        principal_uid: string;
        removed_at_ms: number | null;
        client_uid: string | null;
      } | null;
      if (row === null) throw new HostSecurityInvariantError("authentication key does not exist");
      if (row.client_uid !== null) {
        throw new HostSecurityInvariantError("Client-derived key must be revoked through its Client");
      }
      principalUid = row.principal_uid;
      if (row.removed_at_ms !== null) return;
      this._removePrincipalAuthenticationKeyInsideTransaction(fingerprintHex, removedAt);
    });
    try {
      transaction.immediate();
    } catch (error) {
      throw normalizeSecurityError(error);
    }
    this._publish({ case: "principal-key-removed", principalUid, fingerprintHex });
  }

  protected _removePrincipalAuthenticationKeyInsideTransaction(
    fingerprintHex: string,
    removedAt: Date,
    expectedClientUid?: string,
    expectedPrincipalUid?: string,
  ): string {
    const row = this._database.query(
      "SELECT principal_uid, removed_at_ms, client_uid FROM principal_authentication_keys WHERE fingerprint_hex = ?",
    ).get(fingerprintHex) as {
      principal_uid: string;
      removed_at_ms: number | null;
      client_uid: string | null;
    } | null;
    if (row === null) throw new HostSecurityInvariantError("authentication key does not exist");
    if (expectedClientUid !== undefined && row.client_uid !== expectedClientUid) {
      throw new HostSecurityInvariantError("Client-derived key provenance is inconsistent");
    }
    if (expectedPrincipalUid !== undefined && row.principal_uid !== expectedPrincipalUid) {
      throw new HostSecurityInvariantError("Client-derived key Principal binding is inconsistent");
    }
    if (row.removed_at_ms !== null) return row.principal_uid;
    const principal = this._requiredPrincipal(row.principal_uid);
    const key = principal.keys.find((candidate) =>
      hex(candidate.fingerprintSha256) === fingerprintHex && candidate.purposeRef === "authentication"
    );
    if (key === undefined) throw new HostSecurityInvariantError("Principal key metadata is inconsistent");
    if (principal.localOwner && row.client_uid === null) {
      const independent = this._database.query(
        `SELECT count(*) AS count FROM principal_authentication_keys
         WHERE principal_uid = ? AND removed_at_ms IS NULL AND client_uid IS NULL`,
      ).get(principal.principalUid) as { count: number };
      if (independent.count <= 1) {
        throw new HostSecurityInvariantError("the sole local-owner Principal must retain an authentication key");
      }
    }
    key.removedAt = timestamp(removedAt);
    this._requirePrincipalReadFrameCapacity(principal);
    this._writePrincipal(principal);
    this._database.query(
      "UPDATE principal_authentication_keys SET removed_at_ms = ? WHERE fingerprint_hex = ?",
    ).run(removedAt.getTime(), fingerprintHex);
    this._appendPrincipalKeyHistoryInsideTransaction(principal, "removed", fingerprintHex, removedAt);
    return row.principal_uid;
  }

  disablePrincipal(
    principalUid: string,
    authorization: ApprovedTrustMutation,
  ): void {
    this._authorize("disable-principal", authorization);
    requireTypedUid(principalUid, "pri");
    const disabledAt = this._clock();
    requireDate(disabledAt, "security clock");
    let changed = false;
    const transaction = this._database.transaction(() => {
      const principal = this._requiredPrincipal(principalUid);
      if (principal.localOwner) {
        throw new HostSecurityInvariantError("the sole local-owner Principal cannot be disabled");
      }
      if (principal.disabledAt === undefined) {
        principal.disabledAt = timestamp(disabledAt);
        this._requirePrincipalReadFrameCapacity(principal);
        this._writePrincipal(principal);
        const identity = this._identityRow();
        if (identity === null) {
          throw new HostSecurityInvariantError("Host security is not initialized");
        }
        this._appendPrincipalAuthorizationChangeInsideTransaction(
          identity.host_uid,
          principal,
          "disabled",
          disabledAt,
        );
        changed = true;
      }
    });
    try {
      transaction.immediate();
    } catch (error) {
      throw normalizeSecurityError(error);
    }
    if (changed) this._publish({ case: "principal-disabled", principalUid });
  }

}
