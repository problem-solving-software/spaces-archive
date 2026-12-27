import type { Principal } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PrincipalSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { principalAuthorizationChangeDigestSha256 } from "./principal-authorization-feed.ts";
import type { PrincipalAuthorizationChange } from "./principal-authorization-feed.ts";
import type { PrincipalAuthorizationChangeKind } from "./principal-authorization-feed.ts";
import type { PrincipalAuthorizationHead } from "./principal-authorization-feed.ts";
import type { SQLiteBlob } from "./durable-host-security-utils.ts";
import type { PrincipalAuthorizationHeadRow } from "./durable-host-security-utils.ts";
import type { PrincipalAuthorizationChangeRow } from "./durable-host-security-utils.ts";
import { HostSecurityInvariantError } from "./durable-host-security-utils.ts";
import { dateFromTimestamp } from "./durable-host-security-utils.ts";
import { messageBytes } from "./durable-host-security-utils.ts";
import { requirePrincipalAuthorizationChangeKind } from "./durable-host-security-utils.ts";
import { canonicalSecuritySql } from "./durable-host-security-utils.ts";
import { parseMessage } from "./durable-host-security-utils.ts";
import { bytesEqual } from "./durable-host-security-utils.ts";
import { DurableHostPrincipalCore } from "./durable-host-security-principal-core.ts";

export class DurableHostPrincipalAuthorizationStore extends DurableHostPrincipalCore {
  principalAuthorizationHead(): PrincipalAuthorizationHead | undefined {
    this._requireOpen();
    const row = this._database.query(
      "SELECT host_uid, last_seq, last_digest_sha256 FROM principal_authorization_head WHERE singleton = 1",
    ).get() as PrincipalAuthorizationHeadRow | null;
    if (row === null) return undefined;
    return {
      hostUid: row.host_uid,
      lastSeq: row.last_seq,
      lastDigestSha256: new Uint8Array(row.last_digest_sha256),
    };
  }

  readPrincipalAuthorizationChanges(
    afterSeq: number,
    limit = 256,
  ): readonly PrincipalAuthorizationChange[] {
    this._requireOpen();
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
      throw new TypeError("Principal authorization cursor must be a non-negative safe integer");
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_024) {
      throw new TypeError("Principal authorization batch limit must be between 1 and 1024");
    }
    const rows = this._database.query(
      `SELECT seq, host_uid, principal_uid, principal_message, local_owner,
              disabled_at_ms, kind, previous_digest_sha256, row_digest_sha256, committed_at_ms
       FROM principal_authorization_changes
       WHERE seq > ?
       ORDER BY seq
       LIMIT ?`,
    ).all(afterSeq, limit) as PrincipalAuthorizationChangeRow[];
    return rows.map((row) => this._principalAuthorizationChange(row));
  }


  protected _appendPrincipalAuthorizationChangeInsideTransaction(
    hostUid: string,
    principal: Principal,
    kind: PrincipalAuthorizationChangeKind,
    committedAt: Date,
  ): void {
    const head = this._database.query(
      "SELECT host_uid, last_seq, last_digest_sha256 FROM principal_authorization_head WHERE singleton = 1",
    ).get() as PrincipalAuthorizationHeadRow | null;
    if (head === null || head.host_uid !== hostUid) {
      throw new HostSecurityInvariantError("Principal authorization head is unavailable");
    }
    const principalBytes = messageBytes(PrincipalSchema, principal);
    const disabledAtMs = principal.disabledAt === undefined
      ? undefined
      : dateFromTimestamp(principal.disabledAt).getTime();
    if (
      (kind === "created" && disabledAtMs !== undefined) ||
      (kind === "disabled" && disabledAtMs === undefined)
    ) {
      throw new HostSecurityInvariantError("Principal authorization change kind is inconsistent");
    }
    const seq = head.last_seq + 1;
    const digest = principalAuthorizationChangeDigestSha256({
      seq,
      hostUid,
      principalUid: principal.principalUid,
      principal,
      localOwner: principal.localOwner,
      disabledAt: disabledAtMs === undefined ? undefined : new Date(disabledAtMs),
      kind,
      previousDigestSha256: head.last_digest_sha256,
      committedAt,
    });
    this._database.query(
      `INSERT INTO principal_authorization_changes(
         seq, host_uid, principal_uid, principal_message, local_owner, disabled_at_ms, kind,
         previous_digest_sha256, row_digest_sha256, committed_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      seq,
      hostUid,
      principal.principalUid,
      principalBytes,
      principal.localOwner ? 1 : 0,
      disabledAtMs ?? null,
      kind,
      head.last_digest_sha256,
      digest,
      committedAt.getTime(),
    );
    this._database.query(
      "UPDATE principal_authorization_head SET last_seq = ?, last_digest_sha256 = ? WHERE singleton = 1",
    ).run(seq, digest);
  }


  protected _principalAuthorizationChange(
    row: PrincipalAuthorizationChangeRow,
  ): PrincipalAuthorizationChange {
    const principal = parseMessage(PrincipalSchema, row.principal_message);
    return {
      seq: row.seq,
      hostUid: row.host_uid,
      principalUid: row.principal_uid,
      principal,
      localOwner: row.local_owner === 1,
      disabledAt: row.disabled_at_ms === null ? undefined : new Date(row.disabled_at_ms),
      kind: requirePrincipalAuthorizationChangeKind(row.kind),
      previousDigestSha256: new Uint8Array(row.previous_digest_sha256),
      rowDigestSha256: new Uint8Array(row.row_digest_sha256),
      committedAt: new Date(row.committed_at_ms),
    };
  }

  protected _validatePrincipalAuthorizationFeed(): void {
    for (
      const [name, expected] of [
        [
          "principal_authorization_changes_update",
          `CREATE TRIGGER principal_authorization_changes_update
           BEFORE UPDATE ON principal_authorization_changes BEGIN
             SELECT RAISE(ABORT, 'Principal authorization changes are append-only');
           END`,
        ],
        [
          "principal_authorization_changes_delete",
          `CREATE TRIGGER principal_authorization_changes_delete
           BEFORE DELETE ON principal_authorization_changes BEGIN
             SELECT RAISE(ABORT, 'Principal authorization changes are append-only');
           END`,
        ],
      ] as const
    ) {
      const trigger = this._database.query(
        "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?",
      ).get(name) as { sql: string | null } | null;
      if (canonicalSecuritySql(trigger?.sql) !== canonicalSecuritySql(expected)) {
        throw new HostSecurityInvariantError(
          "Principal authorization immutability trigger is invalid",
        );
      }
    }
    const identity = this._identityRow();
    const head = this._database.query(
      "SELECT host_uid, last_seq, last_digest_sha256 FROM principal_authorization_head WHERE singleton = 1",
    ).get() as PrincipalAuthorizationHeadRow | null;
    if (identity === null) {
      if (head !== null) {
        throw new HostSecurityInvariantError(
          "uninitialized Host has a Principal authorization head",
        );
      }
      return;
    }
    if (head === null || head.host_uid !== identity.host_uid) {
      throw new HostSecurityInvariantError("Principal authorization head is inconsistent");
    }
    const rows = this._database.query(
      `SELECT seq, host_uid, principal_uid, principal_message, local_owner,
              disabled_at_ms, kind, previous_digest_sha256, row_digest_sha256, committed_at_ms
       FROM principal_authorization_changes ORDER BY seq`,
    ).all() as PrincipalAuthorizationChangeRow[];
    let expectedSeq = 1;
    let previousDigest = new Uint8Array(32);
    const current = new Map<string, PrincipalAuthorizationChangeRow>();
    for (const row of rows) {
      const principal = parseMessage(PrincipalSchema, row.principal_message);
      const kind = requirePrincipalAuthorizationChangeKind(row.kind);
      if (
        row.seq !== expectedSeq ||
        row.host_uid !== identity.host_uid ||
        row.principal_uid !== principal.principalUid ||
        row.local_owner !== (principal.localOwner ? 1 : 0) ||
        !bytesEqual(row.previous_digest_sha256, previousDigest) ||
        (row.disabled_at_ms === null) !== (principal.disabledAt === undefined) ||
        (row.disabled_at_ms !== null &&
          dateFromTimestamp(principal.disabledAt!).getTime() !== row.disabled_at_ms) ||
        (kind === "created" && row.disabled_at_ms !== null) ||
        (kind === "disabled" && row.disabled_at_ms === null)
      ) {
        throw new HostSecurityInvariantError("Principal authorization change is inconsistent");
      }
      const expectedDigest = principalAuthorizationChangeDigestSha256({
        seq: row.seq,
        hostUid: row.host_uid,
        principalUid: row.principal_uid,
        principal,
        localOwner: row.local_owner === 1,
        disabledAt: row.disabled_at_ms === null
          ? undefined
          : new Date(row.disabled_at_ms),
        kind,
        previousDigestSha256: row.previous_digest_sha256,
        committedAt: new Date(row.committed_at_ms),
      });
      if (!bytesEqual(expectedDigest, row.row_digest_sha256)) {
        throw new HostSecurityInvariantError("Principal authorization change digest is invalid");
      }
      const prior = current.get(row.principal_uid);
      if (
        (kind === "created" && prior !== undefined) ||
        (kind === "disabled" &&
          (prior === undefined || prior.disabled_at_ms !== null || row.local_owner === 1))
      ) {
        throw new HostSecurityInvariantError("Principal authorization history is invalid");
      }
      current.set(row.principal_uid, row);
      previousDigest = new Uint8Array(row.row_digest_sha256);
      expectedSeq += 1;
    }
    if (
      head.last_seq !== rows.length ||
      !bytesEqual(head.last_digest_sha256, previousDigest)
    ) {
      throw new HostSecurityInvariantError("Principal authorization head does not match history");
    }
    const principals = this._database.query(
      "SELECT principal_uid, message, local_owner, disabled_at_ms FROM principals ORDER BY principal_uid",
    ).all() as Array<{
      principal_uid: string;
      message: SQLiteBlob;
      local_owner: number;
      disabled_at_ms: number | null;
    }>;
    if (principals.length !== current.size) {
      throw new HostSecurityInvariantError("Principal authorization history has incomplete coverage");
    }
    for (const principalRow of principals) {
      const change = current.get(principalRow.principal_uid);
      const principal = parseMessage(PrincipalSchema, principalRow.message);
      if (
        change === undefined ||
        change.principal_uid !== principal.principalUid ||
        change.local_owner !== principalRow.local_owner ||
        change.disabled_at_ms !== principalRow.disabled_at_ms ||
        principal.localOwner !== (principalRow.local_owner === 1) ||
        (
          principal.disabledAt === undefined
            ? principalRow.disabled_at_ms !== null
            : dateFromTimestamp(principal.disabledAt).getTime() !==
              principalRow.disabled_at_ms
        )
      ) {
        throw new HostSecurityInvariantError(
          "Principal authorization history does not match current Principal state",
        );
      }
    }
  }

}
