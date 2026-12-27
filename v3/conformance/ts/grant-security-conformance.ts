import { createHash, createPublicKey, verify } from "node:crypto";
import { posix } from "node:path";

export class SecurityFault extends Error { constructor(readonly code: string) { super(code); } }
export type Level = "READ" | "WRITE" | "EXECUTE";
export type Decision = "ALLOW" | "PROMPT" | "DENY";
export type Scope = { kind: "HOST" } | { kind: "SPACE"; value: string } | { kind: "TERMINAL"; value: string } | { kind: "PATH"; value: string };
export interface GrantModel { uid: string; capability: string; level: Level; decision: Decision; principalUid: string; participantUid?: string; scope: Scope; expiresAt?: number; revokedAt?: number; expiredAudited?: boolean; reason: string }
export interface Context { principalUid: string; participantUid?: string | undefined; capability: string; level: Level; spaceUid?: string | undefined; terminalUid?: string | undefined; path?: string | undefined }
export interface Result { decision: Decision; cause?: "HARD_BLOCKED" | "EXPLICIT" | "DEFAULT"; matchedGrantUid?: string }
export interface RegistryEntry { defaultDecision: "PROMPT" | "DENY"; levels: Level[]; scopes: Scope["kind"][]; grantable: boolean }
export interface AutonomyModel { uid: string; delegatePrincipalUid: string; state: "ACTIVE" | "REVOKED" | "SUPERSEDED"; expiresAt: number; capabilities: Map<string, Level>; paths: string[]; recipients: string[]; effects: string[]; grantUids: string[]; predecessorUid?: string; leases: Set<string> }

export class GrantSecurityHost {
  readonly grants = new Map<string, GrantModel>(); readonly audit: Array<{ seq: number; kind: string; ref?: string }> = [];
  readonly prompts = new Map<string, string>(); readonly principals = new Map<string, { owner: boolean; disabled: boolean; keys: Set<string>; sessions: Set<string> }>(); readonly autonomy = new Map<string, AutonomyModel>();
  private grantSeq = 1; private askSeq = 1; private autonomySeq = 1;
  constructor(readonly now: () => number, readonly profile: { hardBlocked: Set<string> }, readonly registry: Map<string, RegistryEntry>, readonly ownerUid: string) {}
  evaluate(context: Context): Result {
    if (this.profile.hardBlocked.has(context.capability)) return { decision: "DENY", cause: "HARD_BLOCKED" };
    const principal = this.principals.get(context.principalUid); if (principal?.disabled) return { decision: "DENY", cause: "DEFAULT" };
    if (context.principalUid === this.ownerUid) return { decision: "ALLOW" };
    const matches = [...this.grants.values()].filter((grant) => this.live(grant) && this.matches(grant, context));
    const denied = matches.filter((grant) => grant.decision === "DENY").sort(byUid)[0]; if (denied) return { decision: "DENY", cause: "EXPLICIT", matchedGrantUid: denied.uid };
    const allowed = matches.filter((grant) => grant.decision === "ALLOW" && rank(grant.level) >= rank(context.level)).sort(byUid)[0]; if (allowed) return { decision: "ALLOW", matchedGrantUid: allowed.uid };
    if (matches.some((grant) => grant.decision === "PROMPT") || this.registry.get(context.capability)?.defaultDecision === "PROMPT") return { decision: "PROMPT" };
    return { decision: "DENY", cause: "DEFAULT" };
  }
  enforce(context: Context): Result & { askUid?: string } { const result = this.evaluate(context); if (result.decision === "DENY") this.emit("EvaluationDenied", result.matchedGrantUid); if (result.decision === "PROMPT") { const key = digest(context); const askUid = this.prompts.get(key) ?? `ask_${this.askSeq++}`; if (!this.prompts.has(key)) { this.prompts.set(key, askUid); this.emit("EvaluationPrompted", askUid); } return { ...result, askUid }; } return result; }
  create(input: Omit<GrantModel, "uid">): GrantModel { const entry = this.registry.get(input.capability); if (!entry?.grantable || !entry.levels.includes(input.level) || !entry.scopes.includes(input.scope.kind)) throw new SecurityFault("INVALID_ARGUMENT"); if (this.profile.hardBlocked.has(input.capability)) throw new SecurityFault("FAILED_PRECONDITION"); const natural = [...this.grants.values()].find((g) => g.principalUid === input.principalUid && g.participantUid === input.participantUid && g.capability === input.capability && sameScope(g.scope, input.scope) && g.decision === input.decision && this.live(g)); if (natural) { Object.assign(natural, input); this.emit("GrantUpdated", natural.uid); return natural; } const grant = { ...input, uid: `grt_${this.grantSeq++}` }; this.grants.set(grant.uid, grant); this.emit("GrantCreated", grant.uid); return grant; }
  revoke(uid: string): GrantModel { const grant = this.mustGrant(uid); if (grant.revokedAt === undefined) { grant.revokedAt = this.now(); this.emit("GrantRevoked", uid); } return grant; }
  sweepExpiry(): void { for (const grant of this.grants.values()) if (grant.expiresAt !== undefined && grant.expiresAt <= this.now() && !grant.expiredAudited) { grant.expiredAudited = true; this.emit("GrantExpired", grant.uid); } }
  resolvePrompt(context: Context, choice: "ALLOW_ONCE" | "ALLOW_TIME_WINDOW" | "ALLOW_ALWAYS" | "DENY_ONCE" | "DENY_ALWAYS", validForMs = 900_000): GrantModel | undefined { const key = digest(context); const askUid = this.prompts.get(key); if (!askUid) throw new SecurityFault("NOT_FOUND"); this.prompts.delete(key); let grant: GrantModel | undefined; if (choice === "ALLOW_TIME_WINDOW" || choice === "ALLOW_ALWAYS" || choice === "DENY_ALWAYS") grant = this.create({ capability: context.capability, level: context.level, decision: choice === "DENY_ALWAYS" ? "DENY" : "ALLOW", principalUid: context.principalUid, ...(context.participantUid ? { participantUid: context.participantUid } : {}), scope: narrowScope(context), ...(choice === "ALLOW_TIME_WINDOW" ? { expiresAt: this.now() + validForMs } : {}), reason: `ask:${askUid}` }); this.emit("PromptResolved", grant?.uid ?? askUid); return grant; }
  expirePrompt(context: Context): void { const key = digest(context); const askUid = this.prompts.get(key); if (!askUid) throw new SecurityFault("NOT_FOUND"); this.prompts.delete(key); this.emit("PromptResolved", askUid); }
  addPrincipal(uid: string, owner = false, keys = ["key_a"]): void { this.principals.set(uid, { owner, disabled: false, keys: new Set(keys), sessions: new Set() }); this.emit("PrincipalCreated", uid); }
  addKey(uid: string, key: string): void { this.mustPrincipal(uid).keys.add(key); this.emit("PrincipalKeyAdded", key); }
  removeKey(uid: string, key: string): void { const principal = this.mustPrincipal(uid); if (principal.owner && principal.keys.size === 1 && principal.keys.has(key)) throw new SecurityFault("FAILED_PRECONDITION"); principal.keys.delete(key); principal.sessions.delete(key); this.emit("PrincipalKeyRemoved", key); }
  disable(uid: string): void { const principal = this.mustPrincipal(uid); if (principal.owner) throw new SecurityFault("FAILED_PRECONDITION"); principal.disabled = true; principal.sessions.clear(); this.emit("PrincipalDisabled", uid); }
  startAutonomy(delegate: string, expiresAt: number, capabilities: Map<string, Level>, paths: string[], recipients: string[], effects: string[], grantUids: string[], predecessorUid?: string): AutonomyModel { if (delegate === this.ownerUid || expiresAt <= this.now()) throw new SecurityFault("INVALID_AUTONOMY"); const session: AutonomyModel = { uid: `aut_${this.autonomySeq++}`, delegatePrincipalUid: delegate, state: "ACTIVE", expiresAt, capabilities, paths: paths.map(canonicalPath), recipients, effects, grantUids, ...(predecessorUid ? { predecessorUid } : {}), leases: new Set() }; this.autonomy.set(session.uid, session); this.emit("AutonomySessionStarted", session.uid); return session; }
  enforceAutonomy(uid: string, context: Context, recipient?: string, effect?: string): Result { const session = this.autonomy.get(uid); if (!session || session.state !== "ACTIVE" || session.expiresAt <= this.now() || context.principalUid !== session.delegatePrincipalUid) return { decision: "DENY", cause: "DEFAULT" }; const grant = this.evaluate(context); if (grant.decision !== "ALLOW") return grant; const allowedLevel = session.capabilities.get(context.capability); if (!allowedLevel || rank(allowedLevel) < rank(context.level) || (context.path && !session.paths.some((prefix) => pathMatches(prefix, context.path!))) || (recipient && !session.recipients.includes(recipient)) || (effect && !session.effects.includes(effect))) return { decision: "PROMPT" }; return { decision: "ALLOW", ...(grant.matchedGrantUid ? { matchedGrantUid: grant.matchedGrantUid } : {}) }; }
  deviation(uid: string, delta: unknown): string { const session = this.autonomy.get(uid); if (!session || session.state !== "ACTIVE") throw new SecurityFault("NOT_FOUND"); const key = `${uid}\0${digest(delta)}`; const askUid = this.prompts.get(key) ?? `ask_${this.askSeq++}`; if (!this.prompts.has(key)) { this.prompts.set(key, askUid); this.emit("AutonomyDeviationPrompted", askUid); } return askUid; }
  approveSuccessor(predecessorUid: string, next: Omit<AutonomyModel, "uid" | "state" | "predecessorUid" | "leases">): AutonomyModel { const predecessor = this.autonomy.get(predecessorUid); if (!predecessor || predecessor.state !== "ACTIVE") throw new SecurityFault("NOT_FOUND"); const successor = this.startAutonomy(next.delegatePrincipalUid, next.expiresAt, next.capabilities, next.paths, next.recipients, next.effects, next.grantUids, predecessorUid); predecessor.state = "SUPERSEDED"; predecessor.leases.clear(); this.emit("AutonomySessionEnded", predecessor.uid); return successor; }
  stopAutonomy(uid: string): AutonomyModel { const session = this.autonomy.get(uid); if (!session) throw new SecurityFault("NOT_FOUND"); if (session.state === "ACTIVE") { session.state = "REVOKED"; session.leases.clear(); for (const grant of session.grantUids) if (this.grants.has(grant)) this.revoke(grant); this.emit("AutonomySessionEnded", uid); } return session; }
  private live(grant: GrantModel): boolean { return grant.revokedAt === undefined && (grant.expiresAt === undefined || grant.expiresAt > this.now()); }
  private matches(grant: GrantModel, context: Context): boolean { return grant.capability === context.capability && grant.principalUid === context.principalUid && (!grant.participantUid || grant.participantUid === context.participantUid) && scopeMatches(grant.scope, context); }
  private emit(kind: string, ref?: string): void { this.audit.push({ seq: this.audit.length + 1, kind, ...(ref ? { ref } : {}) }); }
  private mustGrant(uid: string): GrantModel { const row = this.grants.get(uid); if (!row) throw new SecurityFault("NOT_FOUND"); return row; }
  private mustPrincipal(uid: string) { const row = this.principals.get(uid); if (!row) throw new SecurityFault("NOT_FOUND"); return row; }
}

export function approvalDigest(statementBytes: Uint8Array): Buffer { return createHash("sha256").update("spaces.v1/approval-statement\0").update(statementBytes).digest(); }
export function approvalPayload(digestBytes: Uint8Array): Buffer { return Buffer.concat([Buffer.from("spaces.v1/user-presence-approval\0"), Buffer.from(digestBytes)]); }
export function verifyApproval(publicKey: string | Buffer, statementBytes: Uint8Array, signature: Uint8Array): boolean { return verify(null, approvalPayload(approvalDigest(statementBytes)), publicKey, signature); }
export function verifyP256Approval(publicKeySec1: Uint8Array, statementBytes: Uint8Array, signature: Uint8Array): boolean { const spkiPrefix = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex"); const key = createPublicKey({ key: Buffer.concat([spkiPrefix, Buffer.from(publicKeySec1)]), format: "der", type: "spki" }); return verify("sha256", approvalPayload(approvalDigest(statementBytes)), { key, dsaEncoding: "ieee-p1363" }, signature); }
export function canonicalPath(value: string): string { if (!value.startsWith("/")) throw new SecurityFault("INVALID_PATH"); const normalized = posix.normalize(value).normalize("NFC"); return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized; }
export function pathMatches(prefix: string, candidate: string): boolean { const root = canonicalPath(prefix); const path = canonicalPath(candidate); return path === root || path.startsWith(`${root}/`); }
function scopeMatches(scope: Scope, context: Context): boolean { if (scope.kind === "HOST") return true; if (scope.kind === "SPACE") return scope.value === context.spaceUid; if (scope.kind === "TERMINAL") return scope.value === context.terminalUid; return context.path !== undefined && pathMatches(scope.value, context.path); }
function narrowScope(context: Context): Scope { if (context.path) return { kind: "PATH", value: canonicalPath(context.path) }; if (context.terminalUid) return { kind: "TERMINAL", value: context.terminalUid }; if (context.spaceUid) return { kind: "SPACE", value: context.spaceUid }; return { kind: "HOST" }; }
function rank(level: Level): number { return { READ: 1, WRITE: 2, EXECUTE: 3 }[level]; }
function byUid(a: GrantModel, b: GrantModel): number { return a.uid.localeCompare(b.uid); }
function sameScope(a: Scope, b: Scope): boolean { return a.kind === b.kind && (a.kind === "HOST" || (b.kind !== "HOST" && a.value === b.value)); }
function digest(value: unknown): string { return createHash("sha256").update(canonicalJSON(value)).digest("hex"); }
function canonicalJSON(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJSON(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
