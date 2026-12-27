import { clone, create } from "@bufbuild/protobuf";
import {
  ParticipantKind,
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  PrincipalKind,
  PrincipalSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PrincipalLifecycleState } from "../../sdk/ts/src/gen/spaces/v1/principal_service_pb.ts";
import { validUid } from "./host-router.ts";
import type {
  HostedAgentIdentity,
  HostedAgentUidCandidates,
} from "./durable-host-security-types.ts";
import {
  INTERNAL_CODEX_RUNTIME_BINDING_REF,
  INTERNAL_INTELLIGENCE_RUNTIME_BINDING_REF,
  INTERNAL_CLAUDE_CODE_RUNTIME_BINDING_REF,
  type InternalHostedAgentBindingRef,
} from "./durable-host-security-types.ts";
import type { SQLiteBlob } from "./durable-host-security-utils.ts";
import {
  HostSecurityInvariantError,
  canonicalSecuritySql,
  bytesEqual,
  dateFromTimestamp,
  messageBytes,
  normalizeSecurityError,
  parseMessage,
  requireDate,
  requireDisplayName,
  requireTypedUid,
  timestamp,
} from "./durable-host-security-utils.ts";
import { DurableHostApprovalStore } from "./durable-host-security-approvals.ts";

const HOSTED_AGENT_DISPLAY_NAMES: Record<InternalHostedAgentBindingRef, string> = {
  [INTERNAL_CODEX_RUNTIME_BINDING_REF]: "Codex",
  [INTERNAL_INTELLIGENCE_RUNTIME_BINDING_REF]: "Apple Intelligence",
  [INTERNAL_CLAUDE_CODE_RUNTIME_BINDING_REF]: "Claude Code",
};
const KNOWN_HOSTED_AGENT_BINDING_REFS = new Set<InternalHostedAgentBindingRef>([
  INTERNAL_CODEX_RUNTIME_BINDING_REF,
  INTERNAL_INTELLIGENCE_RUNTIME_BINDING_REF,
  INTERNAL_CLAUDE_CODE_RUNTIME_BINDING_REF,
]);

export const INTERNAL_HOSTED_AGENTS_TABLE_SQL = `CREATE TABLE internal_hosted_agents (
  runtime_binding_ref TEXT PRIMARY KEY,
  agent_uid TEXT NOT NULL UNIQUE,
  principal_uid TEXT NOT NULL UNIQUE REFERENCES principals(principal_uid),
  participant_uid TEXT NOT NULL UNIQUE REFERENCES participants(participant_uid),
  created_at_ms INTEGER NOT NULL
) STRICT`;

export const INTERNAL_HOSTED_AGENTS_UPDATE_TRIGGER_SQL = `CREATE TRIGGER internal_hosted_agents_update
BEFORE UPDATE ON internal_hosted_agents
BEGIN
  SELECT RAISE(ABORT, 'Hosted-agent identity is immutable');
END`;

export const INTERNAL_HOSTED_AGENTS_DELETE_TRIGGER_SQL = `CREATE TRIGGER internal_hosted_agents_delete
BEFORE DELETE ON internal_hosted_agents
BEGIN
  SELECT RAISE(ABORT, 'Hosted-agent identity is immutable');
END`;

interface HostedAgentIdentityRow {
  readonly agent_uid: string;
  readonly principal_uid: string;
  readonly participant_uid: string;
  readonly runtime_binding_ref: string;
  readonly created_at_ms: number;
}

/**
 * Private security-store boundary for the one internally hosted Codex identity.
 *
 * This class deliberately has no public-router counterpart.  The only caller in production is
 * the native activation composition, after operation-19 evidence has been evaluated.  Keeping the
 * transaction here means the Principal authorization feed and all three identity projections can
 * never disagree after a crash.
 */
export class DurableHostSecurityHostedAgentStore extends DurableHostApprovalStore {
  internalHostedAgent(bindingRef: InternalHostedAgentBindingRef = INTERNAL_CODEX_RUNTIME_BINDING_REF): HostedAgentIdentity | undefined {
    this._requireOpen();
    const existing = this._hostedAgentRow(bindingRef);
    return existing === null ? undefined : this._readHostedAgentIdentity(existing);
  }

  ensureInternalHostedAgent(
    bindingRefOrCandidates: InternalHostedAgentBindingRef | HostedAgentUidCandidates = INTERNAL_CODEX_RUNTIME_BINDING_REF,
    candidates?: HostedAgentUidCandidates,
  ): HostedAgentIdentity {
    this._requireOpen();
    const bindingRef = typeof bindingRefOrCandidates === "string"
      ? bindingRefOrCandidates
      : INTERNAL_CODEX_RUNTIME_BINDING_REF;
    candidates = typeof bindingRefOrCandidates === "string" ? candidates : bindingRefOrCandidates;
    // Explicit candidates are always syntax/UID checked, even when a durable winner already
    // exists.  Only valid fresh allocator output is ignored on the idempotent existing-binding
    // path.
    if (candidates !== undefined) this._validateHostedAgentCandidates(candidates);
    const existing = this._hostedAgentRow(bindingRef);
    if (existing !== null) {
      // Once the fixed binding exists, allocator output is intentionally ignored.  A retry may
      // have minted fresh candidates before observing the durable winner; accepting those values
      // as a conflict would turn an idempotent ensure into a false failure.
      return this._readHostedAgentIdentity(existing);
    }

    const selected = candidates ?? this._freshHostedAgentUidCandidates();
    this._validateHostedAgentCandidates(selected);
    const createdAt = this._clock();
    requireDate(createdAt, "hosted-agent identity clock");
    const displayName = HOSTED_AGENT_DISPLAY_NAMES[bindingRef];
    requireDisplayName(displayName, "hosted-agent display name");
    const principal = create(PrincipalSchema, {
      principalUid: selected.principalUid,
      kind: PrincipalKind.HOSTED_AGENT,
      displayName,
      localOwner: false,
      // A Host-held runtime binding is the authentication authority.  This Principal must never
      // accidentally become remotely usable by acquiring an authentication key.
      keys: [],
    });
    const participant = create(ParticipantSchema, {
      participantUid: selected.participantUid,
      kind: ParticipantKind.HOSTED_AGENT,
      displayName,
      agentUid: selected.agentUid,
      principalUid: selected.principalUid,
      createdAt: timestamp(createdAt),
    });
    this._requirePrincipalReadFrameCapacity(principal);
    const transaction = this._database.transaction(() => {
      // Re-check inside the immediate transaction.  Another Host instance can win between the
      // preflight read above and lock acquisition; the loser re-reads the immutable winner below.
      if (this._hostedAgentRow(bindingRef) !== null) {
        throw new HostSecurityInvariantError("hosted-agent identity was created concurrently");
      }
      const identity = this._identityRow();
      if (identity === null) {
        throw new HostSecurityInvariantError("Host security is not initialized");
      }
      this._database.query(
        `INSERT INTO principals(
           principal_uid, message, local_owner, disabled_at_ms, kind, lifecycle_state
         ) VALUES (?, ?, 0, NULL, ?, ?)`,
      ).run(
        principal.principalUid,
        messageBytes(PrincipalSchema, principal),
        principal.kind,
        PrincipalLifecycleState.ACTIVE,
      );
      this._database.query(
        "INSERT INTO participants(participant_uid, principal_uid, message) VALUES (?, ?, ?)",
      ).run(
        participant.participantUid,
        selected.principalUid,
        messageBytes(ParticipantSchema, participant),
      );
      this._database.query(
        `INSERT INTO internal_hosted_agents(
           runtime_binding_ref, agent_uid, principal_uid, participant_uid, created_at_ms
         ) VALUES (?, ?, ?, ?, ?)`,
      ).run(
        bindingRef,
        selected.agentUid,
        selected.principalUid,
        selected.participantUid,
        createdAt.getTime(),
      );
      this._appendPrincipalAuthorizationChangeInsideTransaction(
        identity.host_uid,
        principal,
        "created",
        createdAt,
      );
      this._appendPrincipalKeyHistoryInsideTransaction(
        principal,
        "baseline",
        undefined,
        createdAt,
      );
    });
    try {
      transaction.immediate();
    } catch (error) {
      // A concurrent creator may have committed while this transaction was waiting.  Return the
      // durable winner, but never turn a malformed or partially committed row into success.
      const winner = this._hostedAgentRow(bindingRef);
      if (winner !== null) return this._readHostedAgentIdentity(winner);
      throw normalizeSecurityError(error);
    }
    return this._readHostedAgentIdentity(this._hostedAgentRow(bindingRef)!);
  }

  /** Alias kept intentionally private in spirit but useful to native composition/tests. */
  ensureHostedAgentIdentity(candidates?: HostedAgentUidCandidates): HostedAgentIdentity {
    return this.ensureInternalHostedAgent(INTERNAL_CODEX_RUNTIME_BINDING_REF, candidates);
  }

  internalHostedAgents(): readonly HostedAgentIdentity[] {
    this._requireOpen();
    return (this._database.query(
      `SELECT agent_uid, principal_uid, participant_uid, runtime_binding_ref, created_at_ms
       FROM internal_hosted_agents ORDER BY runtime_binding_ref`,
    ).all() as HostedAgentIdentityRow[]).map((row) => this._readHostedAgentIdentity(row));
  }

  protected _hostedAgentRow(bindingRef?: InternalHostedAgentBindingRef): HostedAgentIdentityRow | null {
    const row = this._database.query(
      `SELECT agent_uid, principal_uid, participant_uid, runtime_binding_ref, created_at_ms
       FROM internal_hosted_agents${bindingRef === undefined ? "" : " WHERE runtime_binding_ref = ?"}`,
    ).get(...(bindingRef === undefined ? [] : [bindingRef])) as HostedAgentIdentityRow | null;
    return row;
  }

  protected _validateHostedAgentIdentity(): void {
    const table = this._database.query(
      "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'internal_hosted_agents'",
    ).get() as { sql: string | null } | null;
    if (canonicalSecuritySql(table?.sql) !== canonicalSecuritySql(INTERNAL_HOSTED_AGENTS_TABLE_SQL)) {
      throw new HostSecurityInvariantError("Hosted-agent identity table is invalid");
    }
    const triggerDefinitions = [
      [
        "internal_hosted_agents_update",
        INTERNAL_HOSTED_AGENTS_UPDATE_TRIGGER_SQL,
      ],
      [
        "internal_hosted_agents_delete",
        INTERNAL_HOSTED_AGENTS_DELETE_TRIGGER_SQL,
      ],
    ] as const;
    for (const [name, expected] of triggerDefinitions) {
      const trigger = this._database.query(
        "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?",
      ).get(name) as { sql: string | null } | null;
      if (canonicalSecuritySql(trigger?.sql) !== canonicalSecuritySql(expected)) {
        throw new HostSecurityInvariantError(
          `Hosted-agent identity immutability trigger is invalid: ${name}`,
        );
      }
    }
    const rows = this._database.query(
      `SELECT agent_uid, principal_uid, participant_uid, runtime_binding_ref, created_at_ms
       FROM internal_hosted_agents ORDER BY runtime_binding_ref`,
    ).all() as HostedAgentIdentityRow[];
    const hostedPrincipalCount = (this._database.query(
      "SELECT COUNT(*) AS count FROM principals WHERE kind = ?",
    ).get(PrincipalKind.HOSTED_AGENT) as { count: number }).count;
    const hostedParticipantCount = (this._database.query(
      "SELECT message FROM participants",
    ).all() as Array<{ message: SQLiteBlob }>).filter(({ message }) =>
      parseMessage(ParticipantSchema, message).kind === ParticipantKind.HOSTED_AGENT
    ).length;
    if (rows.length !== hostedPrincipalCount || rows.length !== hostedParticipantCount) {
      throw new HostSecurityInvariantError("hosted-agent identity rows and projections disagree");
    }
    for (const row of rows) {
      if (!KNOWN_HOSTED_AGENT_BINDING_REFS.has(row.runtime_binding_ref as InternalHostedAgentBindingRef)) {
        throw new HostSecurityInvariantError("hosted-agent runtime binding is unknown");
      }
      this._readHostedAgentIdentity(row);
    }
  }

  private _readHostedAgentIdentity(row: HostedAgentIdentityRow): HostedAgentIdentity {
    if (!KNOWN_HOSTED_AGENT_BINDING_REFS.has(row.runtime_binding_ref as InternalHostedAgentBindingRef)) {
      throw new HostSecurityInvariantError("hosted-agent runtime binding is unknown");
    }
    const bindingRef = row.runtime_binding_ref as InternalHostedAgentBindingRef;
    const displayName = HOSTED_AGENT_DISPLAY_NAMES[bindingRef];
    this._validateHostedAgentCandidates({
      agentUid: row.agent_uid,
      principalUid: row.principal_uid,
      participantUid: row.participant_uid,
    });
    if (!Number.isSafeInteger(row.created_at_ms)) {
      throw new HostSecurityInvariantError("hosted-agent creation time is invalid");
    }
    const principalRow = this._database.query(
      "SELECT message, local_owner, disabled_at_ms, kind, lifecycle_state FROM principals WHERE principal_uid = ?",
    ).get(row.principal_uid) as {
      message: SQLiteBlob;
      local_owner: number;
      disabled_at_ms: number | null;
      kind: number;
      lifecycle_state: number;
    } | null;
    const participantRow = this._database.query(
      "SELECT message FROM participants WHERE participant_uid = ? AND principal_uid = ?",
    ).get(row.participant_uid, row.principal_uid) as { message: SQLiteBlob } | null;
    if (principalRow === null || participantRow === null) {
      throw new HostSecurityInvariantError("hosted-agent identity projection is incomplete");
    }
    const principal = parseMessage(PrincipalSchema, principalRow.message);
    const participant = parseMessage(ParticipantSchema, participantRow.message);
    if (
      principal.principalUid !== row.principal_uid ||
      principal.kind !== PrincipalKind.HOSTED_AGENT ||
      principal.localOwner ||
      principal.disabledAt !== undefined ||
      principal.keys.length !== 0 ||
      principal.kind !== principalRow.kind ||
      principalRow.local_owner !== 0 ||
      principalRow.disabled_at_ms !== null ||
      principalRow.lifecycle_state !== PrincipalLifecycleState.ACTIVE ||
      participant.participantUid !== row.participant_uid ||
      participant.kind !== ParticipantKind.HOSTED_AGENT ||
      participant.agentUid !== row.agent_uid ||
      participant.principalUid !== row.principal_uid ||
      participant.deactivatedAt !== undefined ||
      participant.createdAt === undefined ||
      principal.displayName !== displayName ||
      participant.displayName !== displayName ||
      !bytesEqual(messageBytes(PrincipalSchema, principal), principalRow.message) ||
      !bytesEqual(messageBytes(ParticipantSchema, participant), participantRow.message) ||
      dateFromTimestamp(participant.createdAt).getTime() !== row.created_at_ms
    ) {
      throw new HostSecurityInvariantError("hosted-agent identity projection is inconsistent");
    }
    const authenticationKey = this._database.query(
      "SELECT 1 FROM principal_authentication_keys WHERE principal_uid = ? LIMIT 1",
    ).get(row.principal_uid);
    if (authenticationKey !== null) {
      throw new HostSecurityInvariantError("hosted-agent Principal unexpectedly has an authentication key");
    }
    return {
      agentUid: row.agent_uid,
      principalUid: row.principal_uid,
      participantUid: row.participant_uid,
      runtimeBindingRef: bindingRef,
      principal: clone(PrincipalSchema, principal),
      participant: clone(ParticipantSchema, participant),
    };
  }

  private _validateHostedAgentCandidates(candidates: HostedAgentUidCandidates): void {
    requireTypedUid(candidates.agentUid, "agt");
    requireTypedUid(candidates.principalUid, "pri");
    requireTypedUid(candidates.participantUid, "prt");
    if (
      candidates.agentUid === candidates.principalUid ||
      candidates.agentUid === candidates.participantUid ||
      candidates.principalUid === candidates.participantUid
    ) {
      throw new HostSecurityInvariantError("hosted-agent identity UIDs must be distinct");
    }
    if (
      !validUid(candidates.agentUid, "agt") ||
      !validUid(candidates.principalUid, "pri") ||
      !validUid(candidates.participantUid, "prt")
    ) {
      throw new HostSecurityInvariantError("hosted-agent identity UID is invalid");
    }
  }

  private _freshHostedAgentUidCandidates(): HostedAgentUidCandidates {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const selected = {
        agentUid: this._configuration.uid("agt"),
        principalUid: this._configuration.uid("pri"),
        participantUid: this._configuration.uid("prt"),
      };
      const collision = this._database.query(
        "SELECT 1 FROM principals WHERE principal_uid = ? UNION SELECT 1 FROM participants WHERE participant_uid = ?",
      ).get(selected.principalUid, selected.participantUid);
      if (collision === null) return selected;
    }
    throw new HostSecurityInvariantError("hosted-agent identity UID allocation collided");
  }

}
