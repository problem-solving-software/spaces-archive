import { createHash } from "node:crypto";

export interface ClientModel { uid: string; key: string; revoked: boolean; push?: string; generation: number; transport?: string }
export class PairingHost {
  readonly clients = new Map<string, ClientModel>(); readonly ceremonies = new Map<string, { state: string; tokenHash: string; transcript?: string }>(); readonly sessions = new Set<string>(); readonly watchRequests = new Set<string>(); readonly ledger: string[] = [];
  private ceremonySeq = 1; private clientSeq = 1;
  readonly hostUid = "hst_test";
  begin(token: string): string { const uid = `prc_${this.ceremonySeq++}`; this.ceremonies.set(uid, { state: "CREATED", tokenHash: digest(token) }); return uid; }
  claim(uid: string, token: string): void { const value = this.must(uid); if (value.state !== "CREATED" || value.tokenHash !== digest(token)) throw new Error("PAIRING_TOKEN_REPLAYED"); value.state = "CLAIMED"; }
  approve(uid: string, transcript: string): void { const value = this.must(uid); if (value.state !== "CLAIMED") throw new Error("PAIRING_TRANSCRIPT_MISMATCH"); value.state = "APPROVED"; value.transcript = digest(transcript); }
  finalize(uid: string, transcript: string, key: string): ClientModel { const value = this.must(uid); if (value.state !== "APPROVED" || value.transcript !== digest(transcript)) throw new Error("PAIRING_TRANSCRIPT_MISMATCH"); const client = { uid: `clt_${this.clientSeq++}`, key, revoked: false, generation: 1 }; this.clients.set(client.uid, client); value.state = "CONSUMED"; return client; }
  authenticate(uid: string, key: string): void { const client = this.clients.get(uid); if (!client || client.revoked || client.key !== key) throw new Error("CLIENT_REVOKED"); this.sessions.add(uid); }
  revoke(uid: string): void { const client = this.clients.get(uid); if (!client) throw new Error("NOT_FOUND"); client.revoked = true; delete client.push; this.sessions.delete(uid); }
  registerPush(uid: string, handle: string): void { const client = this.clients.get(uid); if (!client || client.revoked) throw new Error("CLIENT_REVOKED"); client.push = handle; }
  relayWatch(watch: ClientModel, phoneUid: string, generation: number, idempotencyKey: string): boolean { if (watch.revoked || watch.transport !== phoneUid || watch.generation !== generation || this.clients.get(phoneUid)?.revoked) throw new Error("WATCH_RELATIONSHIP_STALE"); if (this.watchRequests.has(idempotencyKey)) return false; this.watchRequests.add(idempotencyKey); this.ledger.push(`watch:${watch.uid}:phone:${phoneUid}`); return true; }
  private must(uid: string) { const value = this.ceremonies.get(uid); if (!value) throw new Error("PAIRING_TOKEN_INVALID"); return value; }
}
function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
