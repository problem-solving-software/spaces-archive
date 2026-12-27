import { createHash } from "node:crypto";

export type LeaseState = "ISSUED" | "CONSUMED" | "COMPLETED" | "REVOKED" | "EXPIRED";
export interface Session { uid: string; participantUid: string; threadUid: string; providerRef?: string; state: "READY" | "RUNNING" | "DISCONNECTED" | "FAILED"; posture: string; toolDigest: string; workspace: string }
export interface Lease { uid: string; state: LeaseState; worker: string; expiresAt: number; nonce: string; subject: "AGENT" | "WORK" | "BRIDGE"; predecessor?: string; approval?: string; clients: Set<string>; effects: Set<string> }

export class ExecutionHost {
  readonly sessions = new Map<string, Session>(); readonly leases = new Map<string, Lease>(); readonly asks = new Map<string, string>(); readonly children: string[] = []; readonly ledger: string[] = [];
  private sessionSeq = 1; private leaseSeq = 1; private askSeq = 1;
  constructor(readonly now: () => number = () => 1_000) {}
  session(participantUid: string, threadUid: string, posture = "native", toolDigest = "tools-a", workspace = "/work"): Session { const value: Session = { uid: `ags_${this.sessionSeq++}`, participantUid, threadUid, providerRef: `foreign-${this.sessionSeq}`, state: "READY", posture, toolDigest, workspace }; this.sessions.set(value.uid, value); return value; }
  resume(uid: string, posture: string, toolDigest: string, workspace: string): "RESUME" | "FORK" { const value = this.mustSession(uid); return value.posture === posture && value.toolDigest === toolDigest && value.workspace === workspace ? "RESUME" : "FORK"; }
  lease(worker = "worker-a", expiresAt = this.now() + 1_000, effects = ["shell:git status"], clients: string[] = []): Lease { const value: Lease = { uid: `exl_${this.leaseSeq++}`, state: "ISSUED", worker, expiresAt, nonce: digest(`${this.leaseSeq}`), subject: "AGENT", clients: new Set(clients), effects: new Set(effects) }; this.leases.set(value.uid, value); return value; }
  consume(uid: string, worker: string, nonce: string): Lease { const value = this.mustLease(uid); if (value.expiresAt <= this.now()) { value.state = "EXPIRED"; throw new Error("EXECUTION_LEASE_EXPIRED"); } if (value.state !== "ISSUED") throw new Error(value.state === "CONSUMED" ? "EXECUTION_LEASE_REPLAYED" : "EXECUTION_LEASE_STATE_CONFLICT"); if (value.worker !== worker || value.nonce !== nonce) throw new Error("EXECUTION_LEASE_STATE_CONFLICT"); value.state = "CONSUMED"; return value; }
  effect(uid: string, effect: string): "ALLOW" | string { const value = this.mustLease(uid); if (value.state !== "CONSUMED") throw new Error("EXECUTION_LEASE_REVOKED"); if (value.effects.has(effect)) { this.children.push(effect); return "ALLOW"; } const key = `${uid}\0${effect}`; const ask = this.asks.get(key) ?? `ask_${this.askSeq++}`; this.asks.set(key, ask); return ask; }
  approve(uid: string, effect: string, ask: string): Lease { const old = this.mustLease(uid); const successor = this.lease(old.worker, old.expiresAt, [...old.effects, effect], [...old.clients]); successor.predecessor = old.uid; successor.approval = ask; old.state = "REVOKED"; return successor; }
  revoke(uid: string): void { this.mustLease(uid).state = "REVOKED"; }
  revokeClient(client: string): void { for (const lease of this.leases.values()) if (lease.clients.has(client)) lease.state = "REVOKED"; }
  complete(uid: string, fact: string): void { const value = this.mustLease(uid); if (value.state !== "CONSUMED") throw new Error("EXECUTION_LEASE_STATE_CONFLICT"); value.state = "COMPLETED"; this.ledger.push(fact); }
  crash(uid: string, resumable: boolean): void { const session = this.mustSession(uid); session.state = resumable ? "DISCONNECTED" : "FAILED"; }
  private mustLease(uid: string): Lease { const value = this.leases.get(uid); if (!value) throw new Error("NOT_FOUND"); return value; }
  private mustSession(uid: string): Session { const value = this.sessions.get(uid); if (!value) throw new Error("NOT_FOUND"); return value; }
}
function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
