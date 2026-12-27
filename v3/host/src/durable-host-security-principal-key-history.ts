import { clone } from "@bufbuild/protobuf";
import { equals } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import type { Principal } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PrincipalKeySchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PrincipalSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import type { SQLiteBlob } from "./durable-host-security-utils.ts";
import { HostSecurityInvariantError } from "./durable-host-security-utils.ts";
import { messageBytes } from "./durable-host-security-utils.ts";
import { requirePrincipalKeyHistoryKind } from "./durable-host-security-utils.ts";
import { principalKeyHistoryDigestSha256 } from "./durable-host-security-utils.ts";
import { principalKeysBytes } from "./durable-host-security-utils.ts";
import { canonicalSecuritySql } from "./durable-host-security-utils.ts";
import { parseMessage } from "./durable-host-security-utils.ts";
import { hex } from "./durable-host-security-utils.ts";
import { bytesEqual } from "./durable-host-security-utils.ts";
import { DurableHostPrincipalAuthorizationStore } from "./durable-host-security-principal-authorization.ts";

export class DurableHostPrincipalKeyHistoryStore extends DurableHostPrincipalAuthorizationStore {
  protected _appendPrincipalKeyHistoryInsideTransaction(
    principal: Principal,
    kind: "baseline" | "added" | "removed",
    fingerprintHex: string | undefined,
    committedAt: Date,
  ): void {
    const previous = this._database.query(
      `SELECT seq, row_digest_sha256
       FROM principal_key_history ORDER BY seq DESC LIMIT 1`,
    ).get() as {
      seq: number;
      row_digest_sha256: SQLiteBlob;
    } | null;
    const seq = (previous?.seq ?? 0) + 1;
    const previousDigest = previous === null
      ? new Uint8Array(32)
      : new Uint8Array(previous.row_digest_sha256);
    const principalBytes = messageBytes(PrincipalSchema, principal);
    const digest = principalKeyHistoryDigestSha256({
      seq,
      principalUid: principal.principalUid,
      principalBytes,
      kind,
      fingerprintHex,
      previousDigest,
      committedAtMs: committedAt.getTime(),
    });
    this._database.query(
      `INSERT INTO principal_key_history(
         seq, principal_uid, principal_message, kind, fingerprint_hex,
         previous_digest_sha256, row_digest_sha256, committed_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      seq,
      principal.principalUid,
      principalBytes,
      kind,
      fingerprintHex ?? null,
      previousDigest,
      digest,
      committedAt.getTime(),
    );
  }


  protected _validatePrincipalKeyHistory(): void {
    for (
      const [name, expected] of [
        [
          "principal_key_history_update",
          `CREATE TRIGGER principal_key_history_update
           BEFORE UPDATE ON principal_key_history BEGIN
             SELECT RAISE(ABORT, 'Principal key history is append-only');
           END`,
        ],
        [
          "principal_key_history_delete",
          `CREATE TRIGGER principal_key_history_delete
           BEFORE DELETE ON principal_key_history BEGIN
             SELECT RAISE(ABORT, 'Principal key history is append-only');
           END`,
        ],
      ] as const
    ) {
      const trigger = this._database.query(
        "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?",
      ).get(name) as { sql: string | null } | null;
      if (
        canonicalSecuritySql(trigger?.sql) !== canonicalSecuritySql(expected)
      ) {
        throw new HostSecurityInvariantError(
          "Principal key history immutability trigger is invalid",
        );
      }
    }
    const createdRows = this._database.query(
      `SELECT principal_uid, principal_message
       FROM principal_authorization_changes
       WHERE kind = 'created' ORDER BY seq`,
    ).all() as Array<{
      principal_uid: string;
      principal_message: SQLiteBlob;
    }>;
    const snapshots = new Map<string, Principal>(
      createdRows.map((row) => [
        row.principal_uid,
        parseMessage(PrincipalSchema, row.principal_message),
      ]),
    );
    const historyRows = this._database.query(
      `SELECT seq, principal_uid, principal_message, kind, fingerprint_hex,
              previous_digest_sha256, row_digest_sha256, committed_at_ms
       FROM principal_key_history ORDER BY seq`,
    ).all() as Array<{
      seq: number;
      principal_uid: string;
      principal_message: SQLiteBlob;
      kind: string;
      fingerprint_hex: string | null;
      previous_digest_sha256: SQLiteBlob;
      row_digest_sha256: SQLiteBlob;
      committed_at_ms: number;
    }>;
    let previousDigest = new Uint8Array(32);
    for (let index = 0; index < historyRows.length; index += 1) {
      const row = historyRows[index]!;
      const principal = parseMessage(PrincipalSchema, row.principal_message);
      const kind = requirePrincipalKeyHistoryKind(row.kind);
      const fingerprintHex = row.fingerprint_hex ?? undefined;
      const digest = principalKeyHistoryDigestSha256({
        seq: row.seq,
        principalUid: row.principal_uid,
        principalBytes: row.principal_message,
        kind,
        fingerprintHex,
        previousDigest,
        committedAtMs: row.committed_at_ms,
      });
      const prior = snapshots.get(row.principal_uid);
      if (
        row.seq !== index + 1 ||
        principal.principalUid !== row.principal_uid ||
        !bytesEqual(
          messageBytes(PrincipalSchema, principal),
          row.principal_message,
        ) ||
        !bytesEqual(row.previous_digest_sha256, previousDigest) ||
        !bytesEqual(row.row_digest_sha256, digest) ||
        !Number.isSafeInteger(row.committed_at_ms) ||
        prior === undefined
      ) {
        throw new HostSecurityInvariantError(
          "Principal key history chain is invalid",
        );
      }
      if (kind === "baseline") {
        if (
          fingerprintHex !== undefined ||
          historyRows.slice(0, index).some((candidate) =>
            candidate.principal_uid === row.principal_uid
          )
        ) {
          throw new HostSecurityInvariantError(
            "Principal key history baseline is invalid",
          );
        }
      } else {
        if (fingerprintHex === undefined) {
          throw new HostSecurityInvariantError(
            "Principal key history transition is invalid",
          );
        }
        const expected = clone(PrincipalSchema, prior);
        expected.disabledAt = principal.disabledAt;
        if (kind === "added") {
          if (
            expected.keys.some((key) =>
              hex(key.fingerprintSha256) === fingerprintHex
            )
          ) {
            throw new HostSecurityInvariantError(
              "Principal key addition history is invalid",
            );
          }
          const added = principal.keys.find((key) =>
            hex(key.fingerprintSha256) === fingerprintHex
          );
          if (added === undefined || added.removedAt !== undefined) {
            throw new HostSecurityInvariantError(
              "Principal key addition history is invalid",
            );
          }
          expected.keys.push(clone(PrincipalKeySchema, added));
        } else {
          const removed = expected.keys.find((key) =>
            hex(key.fingerprintSha256) === fingerprintHex
          );
          const current = principal.keys.find((key) =>
            hex(key.fingerprintSha256) === fingerprintHex
          );
          if (
            removed === undefined ||
            removed.removedAt !== undefined ||
            current?.removedAt === undefined
          ) {
            throw new HostSecurityInvariantError(
              "Principal key removal history is invalid",
            );
          }
          removed.removedAt = clone(TimestampSchema, current.removedAt);
        }
        if (!equals(PrincipalSchema, expected, principal)) {
          throw new HostSecurityInvariantError(
            "Principal key history transition is inconsistent",
          );
        }
      }
      snapshots.set(row.principal_uid, principal);
      previousDigest = new Uint8Array(row.row_digest_sha256);
    }
    const currentRows = this._database.query(
      "SELECT principal_uid, message FROM principals ORDER BY principal_uid",
    ).all() as Array<{
      principal_uid: string;
      message: SQLiteBlob;
    }>;
    for (const row of currentRows) {
      const historical = snapshots.get(row.principal_uid);
      const current = parseMessage(PrincipalSchema, row.message);
      if (
        historical === undefined ||
        !bytesEqual(
          principalKeysBytes(historical),
          principalKeysBytes(current),
        )
      ) {
        throw new HostSecurityInvariantError(
          "Principal key history does not match current Principal state",
        );
      }
    }
  }

}
