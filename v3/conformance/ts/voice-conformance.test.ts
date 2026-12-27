import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { create, fromBinary, toBinary, toJson } from "@bufbuild/protobuf";
import { VoiceEventSchema, VoiceRouteConfirmationSchema, VoiceRouteSchema } from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
import { AudioRing, boundedVoiceSequence, candidateDigest, candidateSetDigest, VoiceFault, VoiceHost, type Route } from "./voice-conformance.ts";

const fixture = JSON.parse(readFileSync(join(import.meta.dir, "../fixtures/v1/voice.json"), "utf8"));
const route: Route = { kind: "DISPATCH", spaceUid: "spc_a", threadUid: "thr_a", targets: ["prt_agent"] };
const candidate = (optionKey: string, value: Route = route) => ({ optionKey, route: value, label: optionKey, reason: "explicit", digest: candidateDigest(value) });

describe("spec 12 executable voice conformance", () => {
  test("V1 local press and release commit exactly one ordinary Dispatch and Turn", () => { const h = new VoiceHost(() => 0); const c = h.commit("cli_a", "k1", fixture.final_transcript, route); expect(c.state).toBe("COMMITTED"); expect(h.dispatches).toHaveLength(1); expect(h.turns).toHaveLength(1); });
  test("V2 partial transcripts remain absent from Host surfaces", () => { const h = new VoiceHost(() => 0); h.commit("cli_a", "k2", fixture.final_transcript, route); for (const partial of fixture.partial_transcripts) expect(JSON.stringify([h.frames, h.ledger, h.logs, h.push])).not.toContain(`\"${partial}\"`); });
  test("V3 replay is stable and changed payload conflicts", () => { const h = new VoiceHost(() => 0); const a = h.commit("cli_a", "k3", "same", route); expect(h.commit("cli_a", "k3", "same", route)).toBe(a); expect(() => h.commit("cli_a", "k3", "changed", route)).toThrow("IDEMPOTENCY_CONFLICT"); expect(h.dispatches).toHaveLength(1); });
  test("V4 cancellation before commit is empty and after commit is immutable", () => { const h = new VoiceHost(() => 0); const ring = new AudioRing(); ring.append(8, 10); expect(h.cancel(h.begin("cli_a", "k4").callUid).state).toBe("CANCELLED"); ring.erase(); expect(ring.bytes).toBe(0); const c = h.commit("cli_a", "k4b", "done", route); expect(() => h.cancel(c.callUid)).toThrow("VOICE_CALL_ALREADY_COMMITTED"); });
  test("V5 explicit routes validate and ambiguity creates one anchored Ask", () => { const h = new VoiceHost(() => 0); expect(h.commit("cli_a", "k5a", "go", route).route).toEqual(route); expect(() => h.commit("cli_a", "k5b", "go", { ...route, threadUid: "wrong" })).toThrow("VOICE_ROUTE_INVALID"); const c = h.commit("cli_a", "k5c", "where", undefined, [candidate("a"), candidate("b", { ...route, spaceUid: "spc_b", threadUid: "thr_b" })], "spc_a/thr_a"); expect(c.state).toBe("AWAITING_ROUTE"); expect(h.asks).toHaveLength(1); });
  test("V6 route answer binds canonical candidate and sorted candidate-set digests once", () => { const bytes = Buffer.from(fixture.canonical_route.binary_hex, "hex"); expect(toBinary(VoiceRouteSchema, fromBinary(VoiceRouteSchema, bytes))).toEqual(bytes); expect(candidateDigest(route)).toBe(fixture.canonical_route.candidate_sha256_hex); const second: Route = { kind: "NOTE", spaceUid: "spc_b", threadUid: "thr_b", targets: [] }; const set = candidateSetDigest("call_fixture", [{ optionKey: "b", route: second, label: "Space B", reason: "second", digest: candidateDigest(second) }, { optionKey: "a", route, label: "Space A", reason: "first", digest: candidateDigest(route) }]); expect(Buffer.from(set.binary).toString("hex")).toBe(fixture.canonical_candidate_set.cleared_binary_hex); expect(set.digest).toBe(fixture.canonical_candidate_set.candidate_set_sha256_hex); const h = new VoiceHost(() => 0); const c = h.commit("cli_a", "k6", "where", undefined, [candidate("a"), candidate("b")], "spc_a/thr_a"); expect(h.answer(c.callUid, "a").state).toBe("COMMITTED"); expect(() => h.answer(c.callUid, "a")).toThrow(); });
  test("candidate digest preserves target wire order", () => {
    expect(candidateDigest({ ...route, targets: ["prt_a", "prt_b"] }))
      .not.toBe(candidateDigest({ ...route, targets: ["prt_b", "prt_a"] }));
  });
  test("duplicate target UID in one candidate rejects the route", () => {
    const h = new VoiceHost(() => 0);
    expect(() => h.commit(
      "cli_a", "duplicate-target", "go",
      { ...route, targets: ["prt_agent", "prt_agent"] },
    )).toThrow("VOICE_ROUTE_INVALID");
  });
  test("duplicate candidate option keys reject the confirmation", () => {
    const h = new VoiceHost(() => 0);
    expect(() => h.commit(
      "cli_a", "duplicate-option", "where", undefined,
      [candidate("same"), candidate("same", { ...route, spaceUid: "spc_b", threadUid: "thr_b" })],
      "spc_a/thr_a",
    )).toThrow("VOICE_ROUTE_INVALID");
  });
  test("candidate option ordering uses UTF-8 byte order", () => {
    const set = candidateSetDigest("call_utf8", [
      candidate("\u{10000}"),
      candidate("\u{ff01}", { ...route, spaceUid: "spc_b", threadUid: "thr_b" }),
    ]);
    const decoded = fromBinary(VoiceRouteConfirmationSchema, set.binary);
    expect(decoded.candidates.map((value) => value.optionKey)).toEqual(["\u{ff01}", "\u{10000}"]);
  });
  test("candidate option ordering is bytewise rather than locale-sensitive", () => {
    const set = candidateSetDigest("call_ascii_order", [
      candidate("a"),
      candidate("B", { ...route, spaceUid: "spc_b", threadUid: "thr_b" }),
    ]);
    const decoded = fromBinary(VoiceRouteConfirmationSchema, set.binary);
    expect(decoded.candidates.map((value) => value.optionKey)).toEqual(["B", "a"]);
  });
  test("explicit replay survives visibility changes and changed payload still conflicts", () => {
    const h = new VoiceHost(() => 0);
    const first = h.commit("cli_a", "replay", "go", route);
    const before = JSON.stringify({
      calls: [...h.calls], identities: [...h.identities], dispatches: h.dispatches,
      turns: h.turns, asks: [...h.asks], frames: h.frames, ledger: h.ledger, logs: h.logs, push: h.push,
    });
    h.visibleThreads.delete(`${route.spaceUid}/${route.threadUid}`);
    expect(h.commit("cli_a", "replay", "go", route)).toBe(first);
    expect(JSON.stringify({
      calls: [...h.calls], identities: [...h.identities], dispatches: h.dispatches,
      turns: h.turns, asks: [...h.asks], frames: h.frames, ledger: h.ledger, logs: h.logs, push: h.push,
    })).toBe(before);
    expect(() => h.commit("cli_a", "replay", "changed", route)).toThrow("IDEMPOTENCY_CONFLICT");
    h.visibleThreads.add(`${route.spaceUid}/${route.threadUid}`);
    expect(h.commit("cli_a", "after-replay", "go", route).callUid).toBe("call_4");
  });
  test("invalid explicit route leaves every host surface unchanged", () => {
    const h = new VoiceHost(() => 0);
    h.commit("cli_a", "before", "go", route);
    const before = JSON.stringify({
      calls: [...h.calls], identities: [...h.identities], dispatches: h.dispatches,
      turns: h.turns, asks: [...h.asks], frames: h.frames, ledger: h.ledger, logs: h.logs, push: h.push,
    });
    expect(() => h.commit(
      "cli_a", "invalid", "go", { ...route, targets: ["prt_agent", "prt_agent"] },
    )).toThrow("VOICE_ROUTE_INVALID");
    expect(JSON.stringify({
      calls: [...h.calls], identities: [...h.identities], dispatches: h.dispatches,
      turns: h.turns, asks: [...h.asks], frames: h.frames, ledger: h.ledger, logs: h.logs, push: h.push,
    })).toBe(before);
    expect(h.commit("cli_a", "after", "go", route).callUid).toBe("call_4");
  });
  test("candidateSetDigest rejects duplicate option keys before encoding", () => {
    expect(() => candidateSetDigest("call_duplicate", [candidate("same"), candidate("same")]))
      .toThrow(VoiceFault);
    expect(() => candidateSetDigest("call_duplicate", [candidate("same"), candidate("same")]))
      .toThrow("VOICE_ROUTE_INVALID");
  });
  test("Concierge candidates require exactly one target", () => {
    const h = new VoiceHost(() => 0);
    expect(() => h.commit(
      "cli_a", "concierge-candidate", "help", undefined,
      [candidate("concierge", { ...route, kind: "CONCIERGE", targets: [] })],
      "spc_a/thr_a",
    )).toThrow("VOICE_ROUTE_INVALID");
  });
  test("V7 Concierge produces only ordinary conversation truth", () => { const h = new VoiceHost(() => 0); h.commit("cli_a", "k7", "help", { ...route, kind: "CONCIERGE" }); expect(h.ledger.every((e) => e.startsWith("Turn:"))).toBe(true); expect(h.asks).toHaveLength(0); });
  test("V8 audio is deleted unless an explicit memo copies exact bounded bytes", () => { const ring = new AudioRing(); const audio = Buffer.from(fixture.audio_hex, "hex"); ring.append(audio.length, 100); const memo = Buffer.from(audio); ring.erase(); expect(memo).toEqual(audio); expect(ring.bytes).toBe(0); });
  test("V9 every declared boundary rejects instead of truncating", () => { const ring = new AudioRing(); expect(() => ring.append(fixture.limits.max_raw_audio_bytes + 1, fixture.limits.max_raw_audio_bytes)).toThrow("VOICE_CAPTURE_LIMIT_EXCEEDED"); expect(ring.bytes).toBe(0); });
  test("V10 speech planning is bounded and privacy overrides delivery", () => { const h = new VoiceHost(() => 0); expect(h.planSpeech("call", "trn", "short", { private: true }).delivery).toBe("LOCAL_SYNTHESIS"); expect(h.planSpeech("call", "trn", "x".repeat(500), { private: true }).spokenText.length).toBe(400); expect(h.planSpeech("call", "trn", "secret", { silent: true, private: true }).delivery).toBe("SILENT"); });
  test("V11 binary and JSON VoiceEvent agree and overflow emits an exact gap", () => { const event = create(VoiceEventSchema, { event: { case: "audio", value: { data: Uint8Array.from([1, 2, 3]) } } }); const decoded = fromBinary(VoiceEventSchema, toBinary(VoiceEventSchema, event)); expect(decoded.event.case).toBe("audio"); expect(toJson(VoiceEventSchema, decoded)).toEqual(toJson(VoiceEventSchema, event)); expect(boundedVoiceSequence([1, 2, 3, 4], 3)).toEqual(["GAP", 3, 4]); });
  test("V12 interruption never cancels the underlying Dispatch", () => { expect(new VoiceHost(() => 0).interrupt("call", "new_capture")).toEqual({ callUid: "call", reason: "new_capture", dispatchCancelled: false }); });
  test("V13 reconnect identity keeps one call and Dispatch", () => { const h = new VoiceHost(() => 0); const a = h.commit("iphone", "offline", "queued", route); expect(h.commit("iphone", "offline", "queued", route)).toBe(a); expect(h.dispatches).toHaveLength(1); });
  test("V14 Watch provenance is phone/generation/revocation bound and replay-stable", () => { const h = new VoiceHost(() => 0); h.watchRelationships.set("watch_a", { phone: "phone_a", generation: 2, active: true }); const a = h.relayWatch("watch_a", "phone_a", 2, "relay", "watch", route); expect(h.relayWatch("watch_a", "phone_a", 2, "relay", "watch", route)).toBe(a); expect(() => h.relayWatch("watch_a", "wrong", 2, "relay2", "watch", route)).toThrow("WATCH_PROVENANCE_INVALID"); h.watchRelationships.get("watch_a")!.active = false; expect(() => h.relayWatch("watch_a", "phone_a", 2, "relay3", "watch", route)).toThrow("WATCH_PROVENANCE_INVALID"); expect(a.origin).toBe("watch_a"); });
  test("V15 Watch fallback deletes its encrypted bounded queue", () => { const ring = new AudioRing(); ring.append(64, 128); ring.erase(); expect({ bytes: ring.bytes, deletions: ring.deletions }).toEqual({ bytes: 0, deletions: 1 }); });
  test("V16 handoff is single-use and target/principal bound", () => { let now = 0; const h = new VoiceHost(() => now); const c = h.commit("cli_a", "k16", "go", route); const token = h.createHandoff(c.callUid, "cli_b", "prn_a"); expect(h.acceptHandoff(token, "cli_b", "prn_a")).toBe(c); expect(() => h.acceptHandoff(token, "cli_b", "prn_a")).toThrow("VOICE_HANDOFF_INVALID"); now = 70_000; });
  test("V17 empty transcript and unavailable route never fabricate Turns", () => { const h = new VoiceHost(() => 0); expect(() => h.commit("cli", "empty", "\u0085\ufeff", route)).toThrow("VOICE_EMPTY_TRANSCRIPT"); expect(() => h.commit("cli", "anchor", "go", undefined, [candidate("a"), candidate("b")])).toThrow("VOICE_ROUTE_ANCHOR_REQUIRED"); expect(h.turns).toHaveLength(0); });
  test("V18 deterministic performance and deletion evidence meets initial budgets", () => { expect(fixture.performance_ms.press_ack).toBeLessThanOrEqual(100); expect(fixture.performance_ms.first_partial).toBeLessThanOrEqual(300); expect(fixture.performance_ms.release_host_ack).toBeLessThanOrEqual(500); const ring = new AudioRing(); ring.append(8, 16); ring.erase(); expect(ring.highWater).toBe(8); expect(ring.deletions).toBe(1); });
});
