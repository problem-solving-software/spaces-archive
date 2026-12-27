import { createHash, randomBytes } from "node:crypto";
import { create, toBinary } from "@bufbuild/protobuf";
import { VoiceRouteCandidateSchema, VoiceRouteConfirmationSchema, VoiceRouteKind, VoiceRouteSchema } from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
import { voiceTranscriptIsEmpty } from "../../shared/ts/voice-identity.ts";

export class VoiceFault extends Error { constructor(readonly code: string) { super(code); } }
export type Route = { kind: "NOTE" | "DISPATCH" | "CONCIERGE"; spaceUid: string; threadUid: string; targets: string[]; replyToTurnUid?: string };
export type Candidate = { optionKey: string; route: Route; label: string; reason: string; digest: string };
export type Call = { callUid: string; state: "CAPTURING" | "AWAITING_ROUTE" | "COMMITTED" | "CANCELLED"; key: string; origin: string; transcript?: string; route?: Route; askUid?: string; dispatchUid?: string; turnUid?: string };

export function canonicalRoute(route: Route): string {
  return JSON.stringify({ kind: route.kind, spaceUid: route.spaceUid, threadUid: route.threadUid, targets: [...route.targets], ...(route.replyToTurnUid ? { replyToTurnUid: route.replyToTurnUid } : {}) });
}
export function candidateDigest(route: Route): string {
  const kind = { NOTE: VoiceRouteKind.NOTE, DISPATCH: VoiceRouteKind.DISPATCH, CONCIERGE: VoiceRouteKind.CONCIERGE }[route.kind];
  const message = create(VoiceRouteSchema, { kind, spaceUid: route.spaceUid, threadUid: route.threadUid, targetParticipantUids: [...route.targets], ...(route.replyToTurnUid ? { replyToTurnUid: route.replyToTurnUid } : {}) });
  return createHash("sha256").update("spaces.v1/voice-route-candidate\0").update(toBinary(VoiceRouteSchema, message)).digest("hex");
}

export function candidateSetDigest(callUid: string, candidates: readonly Candidate[]): { binary: Uint8Array; digest: string } {
  const ordered = [...candidates].sort((a, b) => Buffer.compare(Buffer.from(a.optionKey, "utf8"), Buffer.from(b.optionKey, "utf8")));
  for (let index = 1; index < ordered.length; index += 1) {
    if (ordered[index - 1]!.optionKey === ordered[index]!.optionKey) throw new VoiceFault("VOICE_ROUTE_INVALID");
  }
  const values = ordered.map((candidate) => create(VoiceRouteCandidateSchema, {
    optionKey: candidate.optionKey,
    route: fromRoute(candidate.route),
    label: candidate.label,
    reason: candidate.reason,
    candidateSha256: Buffer.from(candidate.digest, "hex"),
  }));
  const binary = toBinary(VoiceRouteConfirmationSchema, create(VoiceRouteConfirmationSchema, { callUid, candidates: values }));
  return { binary, digest: createHash("sha256").update(binary).digest("hex") };
}

function fromRoute(route: Route) {
  const kind = { NOTE: VoiceRouteKind.NOTE, DISPATCH: VoiceRouteKind.DISPATCH, CONCIERGE: VoiceRouteKind.CONCIERGE }[route.kind];
  return create(VoiceRouteSchema, { kind, spaceUid: route.spaceUid, threadUid: route.threadUid, targetParticipantUids: [...route.targets], ...(route.replyToTurnUid ? { replyToTurnUid: route.replyToTurnUid } : {}) });
}

export class AudioRing {
  bytes = 0; highWater = 0; deletions = 0;
  append(count: number, limit: number): void { if (this.bytes + count > limit) { this.erase(); throw new VoiceFault("VOICE_CAPTURE_LIMIT_EXCEEDED"); } this.bytes += count; this.highWater = Math.max(this.highWater, this.bytes); }
  erase(): void { if (this.bytes) this.deletions++; this.bytes = 0; }
}

export class VoiceHost {
  readonly calls = new Map<string, Call>(); readonly identities = new Map<string, { digest: string; call: Call }>();
  readonly dispatches: string[] = []; readonly turns: string[] = []; readonly asks = new Map<string, Candidate[]>();
  readonly frames: string[] = []; readonly ledger: string[] = []; readonly logs: string[] = []; readonly push: string[] = [];
  readonly handoffs = new Map<string, { callUid: string; target: string; principal: string; expires: number; used: boolean }>();
  readonly watchRelationships = new Map<string, { phone: string; generation: number; active: boolean }>();
  private sequence = 1;
  constructor(readonly now: () => number, readonly visibleThreads = new Set(["spc_a/thr_a", "spc_b/thr_b"])) {}
  begin(origin: string, key: string): Call { const call = { callUid: `call_${this.sequence++}`, state: "CAPTURING" as const, key, origin }; this.calls.set(call.callUid, call); return call; }
  commit(origin: string, key: string, transcript: string, route?: Route, candidates: Candidate[] = [], anchor?: string): Call {
    const identity = `${origin}\0${key}`; const digest = createHash("sha256").update(JSON.stringify({ transcript, route, candidates, anchor })).digest("hex");
    const prior = this.identities.get(identity); if (prior) { if (prior.digest !== digest) throw new VoiceFault("IDEMPOTENCY_CONFLICT"); return prior.call; }
    if (route) this.validateRoute(route);
    if (voiceTranscriptIsEmpty(transcript)) throw new VoiceFault("VOICE_EMPTY_TRANSCRIPT");
    this.validateCandidates(candidates);
    let call = [...this.calls.values()].find((item) => item.origin === origin && item.key === key) ?? this.begin(origin, key);
    if (!route && candidates.length > 1) {
      if (!anchor || !this.visibleThreads.has(anchor)) throw new VoiceFault("VOICE_ROUTE_ANCHOR_REQUIRED");
      call.state = "AWAITING_ROUTE"; call.transcript = transcript; call.askUid = `ask_${this.sequence++}`; this.asks.set(call.askUid, candidates); this.identities.set(identity, { digest, call }); return call;
    }
    if (!route) route = candidates[0]?.route; if (!route) throw new VoiceFault("VOICE_ROUTE_ANCHOR_REQUIRED");
    call = this.finish(call, transcript, route); this.identities.set(identity, { digest, call }); return call;
  }
  answer(callUid: string, optionKey: string): Call { const call = this.calls.get(callUid); const candidates = call?.askUid ? this.asks.get(call.askUid) : undefined; const candidate = candidates?.find((item) => item.optionKey === optionKey); if (!call || !candidate || call.state !== "AWAITING_ROUTE") throw new VoiceFault("VOICE_ROUTE_INVALID"); if (candidate.digest !== candidateDigest(candidate.route)) throw new VoiceFault("VOICE_ROUTE_INVALID"); this.validateRoute(candidate.route); return this.finish(call, call.transcript!, candidate.route); }
  cancel(callUid: string): Call { const call = this.calls.get(callUid); if (!call) throw new VoiceFault("NOT_FOUND"); if (call.state === "COMMITTED") throw new VoiceFault("VOICE_CALL_ALREADY_COMMITTED"); call.state = "CANCELLED"; return call; }
  planSpeech(callUid: string, source: string, text: string, context: { silent?: boolean; private?: boolean; assistive?: boolean }, max = 400) { const silent = context.silent || context.assistive || !context.private; return { callUid, source, delivery: silent ? "SILENT" : "LOCAL_SYNTHESIS", spokenText: silent ? "" : [...text].slice(0, max).join(""), fullResultVisual: text.length > 80 }; }
  interrupt(callUid: string, reason: string) { return { callUid, reason, dispatchCancelled: false }; }
  relayWatch(watch: string, phone: string, generation: number, key: string, transcript: string, route: Route): Call { const relationship = this.watchRelationships.get(watch); if (!relationship?.active || relationship.phone !== phone || relationship.generation !== generation) throw new VoiceFault("WATCH_PROVENANCE_INVALID"); return this.commit(watch, key, transcript, route); }
  createHandoff(callUid: string, target: string, principal: string): string { const token = randomBytes(24).toString("hex"); this.handoffs.set(createHash("sha256").update(token).digest("hex"), { callUid, target, principal, expires: this.now() + 60_000, used: false }); return token; }
  acceptHandoff(token: string, target: string, principal: string): Call { const row = this.handoffs.get(createHash("sha256").update(token).digest("hex")); if (!row || row.used || row.target !== target || row.principal !== principal || row.expires < this.now()) throw new VoiceFault("VOICE_HANDOFF_INVALID"); row.used = true; return this.calls.get(row.callUid)!; }
  private finish(call: Call, transcript: string, route: Route): Call { call.state = "COMMITTED"; call.transcript = transcript; call.route = route; call.dispatchUid = `dsp_${this.sequence++}`; call.turnUid = `trn_${this.sequence++}`; this.dispatches.push(call.dispatchUid); this.turns.push(call.turnUid); this.ledger.push(`Turn:${call.turnUid}`); return call; }
  private validateCandidates(candidates: readonly Candidate[]): void {
    const optionKeys = new Set<string>();
    for (const candidate of candidates) {
      if (optionKeys.has(candidate.optionKey)) throw new VoiceFault("VOICE_ROUTE_INVALID");
      optionKeys.add(candidate.optionKey);
      this.validateRoute(candidate.route);
    }
  }
  private validateRoute(route: Route): void {
    if (!this.visibleThreads.has(`${route.spaceUid}/${route.threadUid}`) ||
        new Set(route.targets).size !== route.targets.length ||
        (route.kind === "NOTE" && route.targets.length) ||
        (route.kind === "DISPATCH" && !route.targets.length) ||
        (route.kind === "CONCIERGE" && route.targets.length !== 1)) {
      throw new VoiceFault("VOICE_ROUTE_INVALID");
    }
  }
}

export function boundedVoiceSequence(seqs: readonly number[], retainedFrom: number): Array<number | "GAP"> { const kept = seqs.filter((seq) => seq >= retainedFrom); return seqs.some((seq) => seq < retainedFrom) ? ["GAP", ...kept] : kept; }
