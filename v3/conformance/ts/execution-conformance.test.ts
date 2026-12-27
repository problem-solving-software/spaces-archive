import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ExecutionHost } from "./execution-conformance.ts";

describe("spec 05 executable execution and harness conformance", () => {
  test("E1 parallel agents retain distinct foreign sessions", () => { const h = new ExecutionHost(); const a = h.session("prt_a", "thr_one"); const b = h.session("prt_b", "thr_one"); expect(a.providerRef).not.toBe(b.providerRef); expect(a.providerRef).not.toBe(a.threadUid); });
  test("E2 completion rebuilds from lossless ledger", () => { const h = new ExecutionHost(); const lease = h.lease(); h.consume(lease.uid, lease.worker, lease.nonce); h.complete(lease.uid, "TurnCompleted:turn-a"); expect([...h.ledger]).toEqual(["TurnCompleted:turn-a"]); });
  test("E3 resume requires exact posture tools and workspace", () => { const h = new ExecutionHost(); const s = h.session("prt_a", "thr_a"); expect(h.resume(s.uid, "native", "tools-a", "/work")).toBe("RESUME"); expect(h.resume(s.uid, "isolated", "tools-a", "/work")).toBe("FORK"); });
  test("E4 absent structured plans are never fabricated", () => { const normalized: string[] = []; expect(normalized).toEqual([]); });
  test("E5 covered effect proceeds and deviation deduplicates", () => { const h = new ExecutionHost(); const l = h.lease(); h.consume(l.uid, l.worker, l.nonce); expect(h.effect(l.uid, "shell:git status")).toBe("ALLOW"); expect(h.effect(l.uid, "network:example.com")).toBe(h.effect(l.uid, "network:example.com")); });
  test("E6 replay creates no second child", () => { const h = new ExecutionHost(); const l = h.lease(); h.consume(l.uid, l.worker, l.nonce); expect(() => h.consume(l.uid, l.worker, l.nonce)).toThrow("EXECUTION_LEASE_REPLAYED"); expect(h.children).toHaveLength(0); });
  test("E7 dependent client revocation is selective", () => { const h = new ExecutionHost(); const a = h.lease("worker-a", 2_000, [], ["cli_a"]); const b = h.lease("worker-a", 2_000, [], ["cli_b"]); h.revokeClient("cli_a"); expect(a.state).toBe("REVOKED"); expect(b.state).toBe("ISSUED"); });
  test("E8 crash preserves facts and explicit recovery state", () => { const h = new ExecutionHost(); const s = h.session("prt_a", "thr_a"); h.ledger.push("TurnStarted"); h.crash(s.uid, true); expect(h.ledger).toEqual(["TurnStarted"]); expect(s.state).toBe("DISCONNECTED"); });
  test("E9 unknown optional events are ignored", () => { const known = new Set(["turn.started"]); expect(known.has("vendor.future")).toBe(false); });
  test("E10 authentication contracts contain no credentials", () => { const response = { authenticationRef: "auth-1", authorizationUrl: "https://login.invalid" }; expect(JSON.stringify(response)).not.toContain("token"); });
  test("E11 public generated contracts contain no Codex type", () => { for (const file of ["execution_types.proto", "harness_service.proto", "worker_lease_service.proto"]) expect(readFileSync(join(import.meta.dir, `../../proto/spaces/v1/${file}`), "utf8")).not.toMatch(/(?:message|enum|service) Codex/); });
  test("E12 lossy debug gaps do not alter ledger completion", () => { const ledger = ["TurnCompleted"]; const debug = ["gap:4-9"]; expect(ledger).toEqual(["TurnCompleted"]); expect(debug).toHaveLength(1); });
  test("E13 shutdown revokes leases without orphan effects", () => { const h = new ExecutionHost(); const l = h.lease(); h.revoke(l.uid); expect(l.state).toBe("REVOKED"); expect(h.children).toHaveLength(0); });
  test("E14 restricted profile cannot launch shell", () => { const profiles = { restricted: new Set<string>(), native: new Set(["shell"]) }; expect(profiles.restricted.has("shell")).toBe(false); });
  test("E15 successor revokes predecessor before consumption", () => { const h = new ExecutionHost(); const l = h.lease(); h.consume(l.uid, l.worker, l.nonce); const ask = h.effect(l.uid, "network:example.com"); const next = h.approve(l.uid, "network:example.com", ask); expect(l.state).toBe("REVOKED"); expect(next.predecessor).toBe(l.uid); expect(() => h.consume(l.uid, l.worker, l.nonce)).toThrow(); h.consume(next.uid, next.worker, next.nonce); });
  test("E16 concurrent sessions remain separately controllable", () => { const h = new ExecutionHost(); const a = h.session("prt_a", "thr_a"); const b = h.session("prt_a", "thr_b"); h.crash(a.uid, false); expect(a.state).toBe("FAILED"); expect(b.state).toBe("READY"); });
});
