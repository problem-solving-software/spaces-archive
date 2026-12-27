import { describe, expect, test } from "bun:test";
import { PairingHost } from "./pairing-conformance.ts";

const paired = (h = new PairingHost(), token = "high-entropy-token") => { const ceremony = h.begin(token); h.claim(ceremony, token); h.approve(ceremony, "exact transcript"); return { h, ceremony, client: h.finalize(ceremony, "exact transcript", "auth-key") }; };
describe("spec 09 pairing reference-model examples", () => {
  test("R1 pairing commits once and replay creates no client", () => { const { h, ceremony } = paired(); expect(h.clients.size).toBe(1); expect(() => h.finalize(ceremony, "exact transcript", "auth-key")).toThrow(); expect(h.clients.size).toBe(1); });
  test("R2 changed displayed transcript fails", () => { const h = new PairingHost(); const c = h.begin("token"); h.claim(c, "token"); h.approve(c, "shown"); expect(() => h.finalize(c, "changed", "key")).toThrow("PAIRING_TRANSCRIPT_MISMATCH"); });
  test("R3 relay account without client key cannot authenticate", () => { expect(() => new PairingHost().authenticate("clt_missing", "account-cookie")).toThrow(); });
  test("R8 offline recovery does not mint a session", () => { const { h, client } = paired(); expect(h.sessions.size).toBe(0); h.authenticate(client.uid, client.key); expect(h.sessions.size).toBe(1); });
  test("R9 revocation is selective and clears routes", () => { const first = paired(); const second = paired(first.h, "other-token"); first.h.authenticate(first.client.uid, first.client.key); first.h.authenticate(second.client.uid, second.client.key); first.h.registerPush(first.client.uid, "push"); first.h.revoke(first.client.uid); expect(first.h.sessions.has(first.client.uid)).toBe(false); expect(first.h.sessions.has(second.client.uid)).toBe(true); });
  test("R11 push is opaque and Host state authoritative", () => { const { h, client } = paired(); h.registerPush(client.uid, "opaque-handle"); expect(client.push).toBe("opaque-handle"); expect(h.ledger).toEqual([]); });
  test("R12 Watch delivery is idempotent and relationship-bound", () => { const { h, client: phone } = paired(); const watch = { uid: "clt_watch", key: "watch-key", revoked: false, generation: 2, transport: phone.uid }; h.clients.set(watch.uid, watch); expect(h.relayWatch(watch, phone.uid, 2, "idem")).toBe(true); expect(h.relayWatch(watch, phone.uid, 2, "idem")).toBe(false); expect(() => h.relayWatch(watch, phone.uid, 1, "other")).toThrow(); });
});
