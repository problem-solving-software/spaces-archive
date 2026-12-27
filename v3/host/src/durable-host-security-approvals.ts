import { createHash } from "node:crypto";
import { ClientSchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { PrincipalSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { prepareAutonomyApprovalProof } from "./autonomy-approval.ts";
import { verifyPreparedAutonomyApprovalProof } from "./autonomy-approval.ts";
import type { AutonomyApprovalVerificationRequest } from "./autonomy-approval.ts";
import type { PreparedAutonomyApprovalProof } from "./autonomy-approval.ts";
import type { VerifiedAutonomyApprovalReceipt } from "./autonomy-approval.ts";
import { prepareGrantApprovalProof } from "./grant-approval.ts";
import { prepareGrantApprovalReplayProof } from "./grant-approval.ts";
import { verifyPreparedGrantApprovalProof } from "./grant-approval.ts";
import type { GrantApprovalVerificationRequest } from "./grant-approval.ts";
import type { PreparedGrantApprovalProof } from "./grant-approval.ts";
import type { VerifiedGrantApprovalReceipt } from "./grant-approval.ts";
import type { SQLiteBlob } from "./durable-host-security-utils.ts";
import { HostSecurityInvariantError } from "./durable-host-security-utils.ts";
import { requireDate } from "./durable-host-security-utils.ts";
import { securityApprovalRevisionSha256 } from "./durable-host-security-utils.ts";
import { canonicalSecuritySql } from "./durable-host-security-utils.ts";
import { cloneApprovalReceipt } from "./durable-host-security-utils.ts";
import { cloneGrantApprovalReceipt } from "./durable-host-security-utils.ts";
import { parseMessage } from "./durable-host-security-utils.ts";
import { bytesEqual } from "./durable-host-security-utils.ts";
import { normalizeSecurityError } from "./durable-host-security-utils.ts";
import { DurableHostClientStore } from "./durable-host-security-clients.ts";

export class DurableHostApprovalStore extends DurableHostClientStore {
  verifyAutonomyApproval(
    request: AutonomyApprovalVerificationRequest,
  ): VerifiedAutonomyApprovalReceipt {
    this._requireOpen();
    const trustedClient = this.client(request.clientUid);
    if (
      trustedClient === undefined ||
      trustedClient.revoked ||
      trustedClient.principalUid !== request.principalUid ||
      trustedClient.approvalKey === undefined
    ) {
      throw new HostSecurityInvariantError(
        "current Client approval authority is unavailable",
      );
    }
    const principalRow = this._database.query(
      "SELECT message, disabled_at_ms FROM principals WHERE principal_uid = ?",
    ).get(request.principalUid) as {
      message: SQLiteBlob;
      disabled_at_ms: number | null;
    } | null;
    const clientRow = this._database.query(
      "SELECT message FROM clients WHERE client_uid = ?",
    ).get(request.clientUid) as { message: SQLiteBlob } | null;
    if (
      principalRow === null ||
      principalRow.disabled_at_ms !== null ||
      clientRow === null
    ) {
      throw new HostSecurityInvariantError(
        "current Principal approval authority is unavailable",
      );
    }
    let prepared: PreparedAutonomyApprovalProof;
    try {
      prepared = prepareAutonomyApprovalProof({
        ...request,
        approvalKey: trustedClient.approvalKey,
      });
    } catch (error) {
      throw new HostSecurityInvariantError(
        error instanceof Error ? error.message : "autonomy approval proof is invalid",
      );
    }
    const securityRevisionSha256 = securityApprovalRevisionSha256(
      "autonomy",
      canonicalProtoBytes(
        ClientSchema,
        parseMessage(ClientSchema, clientRow.message),
      ),
      canonicalProtoBytes(
        PrincipalSchema,
        parseMessage(PrincipalSchema, principalRow.message),
      ),
      prepared,
    );
    const exact = {
      approvalDigestSha256: prepared.approvalDigestSha256,
      subjectDigestSha256: prepared.subjectDigestSha256,
      challengeNonceSha256: prepared.challengeNonceSha256,
      securityRevisionSha256,
      authorizationMethodRef: prepared.authorizationMethodRef,
      hostUid: request.hostUid,
      clientUid: request.clientUid,
      principalUid: request.principalUid,
      askUid: request.askUid,
      selectedOptionKey: request.selectedOptionKey,
    } satisfies VerifiedAutonomyApprovalReceipt;
    const replay = this._database.query(
      `SELECT approval_digest_sha256, subject_digest_sha256,
              security_revision_sha256, authorization_method_ref,
              client_uid, principal_uid, ask_uid, selected_option_key,
              purpose, status
       FROM user_presence_approval_verifications
       WHERE challenge_nonce_sha256 = ?`,
    ).get(prepared.challengeNonceSha256) as {
      approval_digest_sha256: SQLiteBlob;
      subject_digest_sha256: SQLiteBlob;
      security_revision_sha256: SQLiteBlob;
      authorization_method_ref: string;
      client_uid: string;
      principal_uid: string;
      ask_uid: string;
      selected_option_key: string;
      purpose: number;
      status: number;
    } | null;
    if (replay !== null) {
      if (
        replay.status === 1 &&
        replay.purpose === 2 &&
        bytesEqual(replay.approval_digest_sha256, exact.approvalDigestSha256) &&
        bytesEqual(replay.subject_digest_sha256, exact.subjectDigestSha256) &&
        bytesEqual(replay.security_revision_sha256, exact.securityRevisionSha256) &&
        replay.authorization_method_ref === exact.authorizationMethodRef &&
        replay.client_uid === exact.clientUid &&
        replay.principal_uid === exact.principalUid &&
        replay.ask_uid === exact.askUid &&
        replay.selected_option_key === exact.selectedOptionKey
      ) {
        return cloneApprovalReceipt(exact);
      }
      throw new HostSecurityInvariantError("autonomy approval challenge was already consumed");
    }
    const attemptedAt = request.now.getTime();
    requireDate(request.now, "approval verification clock");
    try {
      this._database.transaction(() => {
        this._database.query(
          `INSERT INTO user_presence_approval_verifications(
             challenge_nonce_sha256, approval_digest_sha256,
             subject_digest_sha256, security_revision_sha256,
             authorization_method_ref, client_uid, principal_uid,
             ask_uid, selected_option_key, attempted_at_ms, purpose, status
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2, 0)`,
        ).run(
          exact.challengeNonceSha256,
          exact.approvalDigestSha256,
          exact.subjectDigestSha256,
          exact.securityRevisionSha256,
          exact.authorizationMethodRef,
          exact.clientUid,
          exact.principalUid,
          exact.askUid,
          exact.selectedOptionKey,
          attemptedAt,
        );
      }).immediate();
    } catch (error) {
      throw normalizeSecurityError(error);
    }
    try {
      verifyPreparedAutonomyApprovalProof(
        request.assertion,
        trustedClient.approvalKey,
        prepared,
      );
    } catch (error) {
      this._finishApprovalVerification(
        prepared.challengeNonceSha256,
        2,
        2,
        attemptedAt,
      );
      throw new HostSecurityInvariantError(
        error instanceof Error ? error.message : "approval signature is invalid",
      );
    }
    this._finishApprovalVerification(
      prepared.challengeNonceSha256,
      2,
      1,
      attemptedAt,
    );
    return cloneApprovalReceipt(exact);
  }

  verifyGrantApproval(
    request: GrantApprovalVerificationRequest,
  ): VerifiedGrantApprovalReceipt {
    this._requireOpen();
    const challengeNonceSha256 = new Uint8Array(
      createHash("sha256")
        .update(request.assertion.challengeNonce)
        .digest(),
    );
    const replay = this._database.query(
      `SELECT approval_digest_sha256, subject_digest_sha256,
              security_revision_sha256, authorization_method_ref,
              client_uid, principal_uid, ask_uid, selected_option_key,
              purpose, status
       FROM user_presence_approval_verifications
       WHERE challenge_nonce_sha256 = ?`,
    ).get(challengeNonceSha256) as {
      approval_digest_sha256: SQLiteBlob;
      subject_digest_sha256: SQLiteBlob;
      security_revision_sha256: SQLiteBlob;
      authorization_method_ref: string;
      client_uid: string;
      principal_uid: string;
      ask_uid: string;
      selected_option_key: string;
      purpose: number;
      status: number;
    } | null;
    if (replay !== null) {
      let preparedReplay: PreparedGrantApprovalProof | undefined;
      try {
        preparedReplay = prepareGrantApprovalReplayProof(request);
      } catch {
        // A consumed challenge never exposes which immutable binding differed.
      }
      if (
        preparedReplay !== undefined &&
        replay.status === 1 &&
        replay.purpose === 1 &&
        bytesEqual(
          replay.approval_digest_sha256,
          preparedReplay.approvalDigestSha256,
        ) &&
        bytesEqual(
          replay.subject_digest_sha256,
          preparedReplay.subjectDigestSha256,
        ) &&
        replay.authorization_method_ref ===
          preparedReplay.authorizationMethodRef &&
        replay.client_uid === request.clientUid &&
        replay.principal_uid === request.principalUid &&
        replay.ask_uid === request.askUid &&
        replay.selected_option_key === request.selectedOptionKey
      ) {
        return cloneGrantApprovalReceipt({
          approvalDigestSha256: replay.approval_digest_sha256,
          subjectDigestSha256: replay.subject_digest_sha256,
          challengeNonceSha256,
          securityRevisionSha256: replay.security_revision_sha256,
          authorizationMethodRef: replay.authorization_method_ref,
          hostUid: request.hostUid,
          clientUid: request.clientUid,
          principalUid: request.principalUid,
          askUid: request.askUid,
          selectedOptionKey: request.selectedOptionKey,
          ...(request.effectiveValidForMs === undefined
            ? {}
            : { effectiveValidForMs: request.effectiveValidForMs }),
        });
      }
      throw new HostSecurityInvariantError(
        "Grant approval challenge was already consumed",
      );
    }
    const trustedClient = this.client(request.clientUid);
    if (
      trustedClient === undefined ||
      trustedClient.revoked ||
      trustedClient.principalUid !== request.principalUid ||
      trustedClient.approvalKey === undefined
    ) {
      throw new HostSecurityInvariantError(
        "current Client approval authority is unavailable",
      );
    }
    const principalRow = this._database.query(
      "SELECT message, disabled_at_ms FROM principals WHERE principal_uid = ?",
    ).get(request.principalUid) as {
      message: SQLiteBlob;
      disabled_at_ms: number | null;
    } | null;
    const clientRow = this._database.query(
      "SELECT message FROM clients WHERE client_uid = ?",
    ).get(request.clientUid) as { message: SQLiteBlob } | null;
    if (
      principalRow === null ||
      principalRow.disabled_at_ms !== null ||
      clientRow === null
    ) {
      throw new HostSecurityInvariantError(
        "current Principal approval authority is unavailable",
      );
    }
    let prepared: PreparedGrantApprovalProof;
    try {
      prepared = prepareGrantApprovalProof({
        ...request,
        approvalKey: trustedClient.approvalKey,
      });
    } catch (error) {
      throw new HostSecurityInvariantError(
        error instanceof Error ? error.message : "Grant approval proof is invalid",
      );
    }
    const securityRevisionSha256 = securityApprovalRevisionSha256(
      "grant",
      canonicalProtoBytes(
        ClientSchema,
        parseMessage(ClientSchema, clientRow.message),
      ),
      canonicalProtoBytes(
        PrincipalSchema,
        parseMessage(PrincipalSchema, principalRow.message),
      ),
      prepared,
    );
    const exact = {
      approvalDigestSha256: prepared.approvalDigestSha256,
      subjectDigestSha256: prepared.subjectDigestSha256,
      challengeNonceSha256: prepared.challengeNonceSha256,
      securityRevisionSha256,
      authorizationMethodRef: prepared.authorizationMethodRef,
      hostUid: request.hostUid,
      clientUid: request.clientUid,
      principalUid: request.principalUid,
      askUid: request.askUid,
      selectedOptionKey: request.selectedOptionKey,
      ...(request.effectiveValidForMs === undefined
        ? {}
        : { effectiveValidForMs: request.effectiveValidForMs }),
    } satisfies VerifiedGrantApprovalReceipt;
    const attemptedAt = request.now.getTime();
    requireDate(request.now, "approval verification clock");
    try {
      this._database.transaction(() => {
        this._database.query(
          `INSERT INTO user_presence_approval_verifications(
             challenge_nonce_sha256, approval_digest_sha256,
             subject_digest_sha256, security_revision_sha256,
             authorization_method_ref, client_uid, principal_uid,
             ask_uid, selected_option_key, attempted_at_ms, purpose, status
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0)`,
        ).run(
          exact.challengeNonceSha256,
          exact.approvalDigestSha256,
          exact.subjectDigestSha256,
          exact.securityRevisionSha256,
          exact.authorizationMethodRef,
          exact.clientUid,
          exact.principalUid,
          exact.askUid,
          exact.selectedOptionKey,
          attemptedAt,
        );
      }).immediate();
    } catch (error) {
      throw normalizeSecurityError(error);
    }
    try {
      verifyPreparedGrantApprovalProof(
        request.assertion,
        trustedClient.approvalKey,
        prepared,
      );
    } catch (error) {
      this._finishApprovalVerification(
        prepared.challengeNonceSha256,
        1,
        2,
        attemptedAt,
      );
      throw new HostSecurityInvariantError(
        error instanceof Error ? error.message : "approval signature is invalid",
      );
    }
    this._finishApprovalVerification(
      prepared.challengeNonceSha256,
      1,
      1,
      attemptedAt,
    );
    return cloneGrantApprovalReceipt(exact);
  }

  protected _finishApprovalVerification(
    challengeNonceSha256: Uint8Array,
    purpose: 1 | 2,
    status: 1 | 2,
    verifiedAtMs: number,
  ): void {
    const result = this._database.query(
      `UPDATE user_presence_approval_verifications
       SET status = ?, verified_at_ms = ?
       WHERE challenge_nonce_sha256 = ? AND purpose = ? AND status = 0`,
    ).run(status, verifiedAtMs, challengeNonceSha256, purpose);
    if (result.changes !== 1) {
      throw new HostSecurityInvariantError(
        "approval verification state changed unexpectedly",
      );
    }
  }


  protected _validateApprovalVerificationJournal(): void {
    for (const [name, expected] of [
      [
        "user_presence_approval_verifications_delete",
        `CREATE TRIGGER user_presence_approval_verifications_delete
         BEFORE DELETE ON user_presence_approval_verifications
         BEGIN
           SELECT RAISE(
             ABORT,
             'User-presence approval verification is append-only'
           );
         END`,
      ],
      [
        "user_presence_approval_verifications_update",
        `CREATE TRIGGER user_presence_approval_verifications_update
         BEFORE UPDATE ON user_presence_approval_verifications
         WHEN OLD.status != 0 OR
              NEW.status NOT IN (1, 2) OR
              NEW.challenge_nonce_sha256 != OLD.challenge_nonce_sha256 OR
              NEW.approval_digest_sha256 != OLD.approval_digest_sha256 OR
              NEW.subject_digest_sha256 != OLD.subject_digest_sha256 OR
              NEW.security_revision_sha256 != OLD.security_revision_sha256 OR
              NEW.authorization_method_ref != OLD.authorization_method_ref OR
              NEW.client_uid != OLD.client_uid OR
              NEW.principal_uid != OLD.principal_uid OR
              NEW.ask_uid != OLD.ask_uid OR
              NEW.selected_option_key != OLD.selected_option_key OR
              NEW.attempted_at_ms != OLD.attempted_at_ms OR
              NEW.purpose != OLD.purpose
         BEGIN
           SELECT RAISE(
             ABORT,
             'User-presence approval verification is immutable'
           );
         END`,
      ],
    ] as const) {
      const trigger = this._database.query(
        "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?",
      ).get(name) as { sql: string | null } | null;
      if (
        canonicalSecuritySql(trigger?.sql) !==
          canonicalSecuritySql(expected)
      ) {
        throw new HostSecurityInvariantError(
          `user-presence approval trigger is invalid: ${name}`,
        );
      }
    }
  }

}
