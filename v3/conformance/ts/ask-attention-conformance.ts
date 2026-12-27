import { createHash } from "node:crypto";

export class AskFault extends Error {
  constructor(readonly code: string, readonly finalAsk?: AskModel) { super(code); }
}
export type CommitMode = "IN_PLACE" | "FORK_RESUME";
export type AskStateModel = "PENDING" | "ANSWERED" | "EXPIRED" | "CANCELLED";
export interface OptionModel { key: string; label: string; description?: string; destructive?: boolean }
export interface RaiseModel {
  spaceUid: string; threadUid: string; askingParticipantUid: string; agentSessionUid: string;
  kind: "QUESTION" | "APPROVAL"; approvalVariant?: "AUTONOMY" | "GRANT";
  prompt: string; body?: string; options: OptionModel[]; allowsFreeText: boolean;
  defaultOptionKey?: string; timeoutMs?: number; expiryBehavior: "FAIL" | "RESOLVE_DEFAULT";
  commitMode: CommitMode; turnUid?: string; dispatchUid?: string; idempotencyKey: string;
}
export interface AskModel extends RaiseModel {
  askUid: string; state: AskStateModel; createdAt: number; expiresAt?: number; raisedSeq: number;
  resolution?: { kind: "ANSWER" | "EXPIRY" | "CANCELLATION"; optionKey?: string; text?: string; participantUid?: string; clientUid?: string; committedMode?: CommitMode; reason?: string; supersededBy?: string };
}
interface Activity { agentSessionUid: string; participantUid: string; spaceUid: string; threadUid: string; state: "WAITING_ASK" | "WORKING" | "IDLE" | "DISCONNECTED"; pendingAskUid?: string; changedAt: number }

export class AskAttentionHost {
  readonly asks = new Map<string, AskModel>(); readonly ledger: Array<{ seq: number; event: string; askUid?: string }> = [];
  readonly activities = new Map<string, Activity>(); readonly humans = new Map<string, { participantUid: string; clientUid: string; spaceUid?: string; active: boolean; reportedAt: number }>();
  private readonly raiseKeys = new Map<string, { digest: string; ask: AskModel }>(); private readonly answerKeys = new Map<string, { digest: string; ask: AskModel }>();
  private nextAsk = 1; private seq = 0;
  constructor(readonly now: () => number, readonly pendingPerSpace = 8, readonly pendingHost = 32) {}

  trigger(event: string): void { this.ledger.push({ seq: ++this.seq, event }); }
  raise(input: RaiseModel): AskModel {
    const digest = stable(input); const prior = this.raiseKeys.get(input.idempotencyKey);
    if (prior) { if (prior.digest !== digest) throw new AskFault("IDEMPOTENCY_CONFLICT"); return prior.ask; }
    this.validateRaise(input);
    const pending = [...this.asks.values()].filter((ask) => ask.state === "PENDING");
    if (pending.length >= this.pendingHost || pending.filter((ask) => ask.spaceUid === input.spaceUid).length >= this.pendingPerSpace) throw new AskFault("RESOURCE_EXHAUSTED");
    const ask: AskModel = { ...input, askUid: `ask_${this.nextAsk++}`, state: "PENDING", createdAt: this.now(), ...(input.timeoutMs === undefined ? {} : { expiresAt: this.now() + input.timeoutMs }), raisedSeq: ++this.seq };
    this.asks.set(ask.askUid, ask); this.raiseKeys.set(input.idempotencyKey, { digest, ask }); this.ledger.push({ seq: ask.raisedSeq, event: "ask.raised", askUid: ask.askUid });
    this.activities.set(input.agentSessionUid, { agentSessionUid: input.agentSessionUid, participantUid: input.askingParticipantUid, spaceUid: input.spaceUid, threadUid: input.threadUid, state: "WAITING_ASK", pendingAskUid: ask.askUid, changedAt: this.now() });
    return ask;
  }
  answer(askUid: string, input: { optionKey?: string; text?: string; idempotencyKey: string; participantUid: string; clientUid?: string; human: boolean; detail?: "AUTONOMY" | "GRANT"; secureSurface?: boolean }): AskModel {
    const ask = this.mustAsk(askUid); const natural = `${askUid}\0${input.idempotencyKey}`; const digest = stable(input); const replay = this.answerKeys.get(natural);
    if (replay) { if (replay.digest !== digest) throw new AskFault("IDEMPOTENCY_CONFLICT"); return replay.ask; }
    if (ask.state !== "PENDING") throw new AskFault("ASK_ALREADY_RESOLVED", ask);
    if (!input.human || input.participantUid === ask.askingParticipantUid) throw new AskFault("FAILED_PRECONDITION");
    if (!input.optionKey && !input.text) throw new AskFault("INVALID_ARGUMENT");
    if (input.optionKey && !ask.options.some((option) => option.key === input.optionKey)) throw new AskFault("INVALID_ARGUMENT");
    if (input.text && !ask.allowsFreeText) throw new AskFault("INVALID_ARGUMENT");
    if ((ask.kind === "APPROVAL" && input.detail !== ask.approvalVariant) || (ask.kind !== "APPROVAL" && input.detail !== undefined)) throw new AskFault("INVALID_ARGUMENT");
    if ((input.detail === "AUTONOMY" || input.detail === "GRANT") && !input.secureSurface) throw new AskFault("STEP_UP_REQUIRED");
    ask.state = "ANSWERED"; ask.resolution = { kind: "ANSWER", ...(input.optionKey ? { optionKey: input.optionKey } : {}), ...(input.text ? { text: input.text } : {}), participantUid: input.participantUid, ...(input.clientUid ? { clientUid: input.clientUid } : {}), committedMode: ask.commitMode };
    this.answerKeys.set(natural, { digest, ask }); this.resolve(ask); return ask;
  }
  expire(askUid: string, reason = "timeout"): AskModel { const ask = this.mustPending(askUid); if (reason === "timeout" && (ask.expiresAt === undefined || this.now() < ask.expiresAt)) throw new AskFault("NOT_EXPIRED"); ask.state = "EXPIRED"; ask.resolution = { kind: "EXPIRY", reason, ...(ask.expiryBehavior === "RESOLVE_DEFAULT" ? { optionKey: ask.defaultOptionKey } : {}) }; this.resolve(ask); return ask; }
  cancel(askUid: string, reason: string, supersededBy?: string): AskModel { const ask = this.mustPending(askUid); ask.state = "CANCELLED"; ask.resolution = { kind: "CANCELLATION", reason, ...(supersededBy ? { supersededBy } : {}) }; this.resolve(ask); return ask; }
  restart(liveSessions: ReadonlySet<string>): void { for (const ask of this.pending()) if (ask.commitMode === "IN_PLACE" && !liveSessions.has(ask.agentSessionUid)) this.expire(ask.askUid, "session_lost"); }
  reportPresence(participantUid: string, clientUid: string, spaceUid: string | undefined, active: boolean): void { this.humans.set(`${participantUid}\0${clientUid}`, { participantUid, clientUid, ...(spaceUid ? { spaceUid } : {}), active, reportedAt: this.now() }); }
  attention(visibleSpaces: ReadonlySet<string>, caps = { agents: 20, activities: 20, humans: 20 }): { pending: AskModel[]; agents: Activity[]; humans: Array<{ participantUid: string; clientUid: string; active: boolean }>; omitted: { agents: number; activities: number; humans: number }; complete: boolean } {
    const pending = this.pending().filter((ask) => visibleSpaces.has(ask.spaceUid));
    const allActivities = [...this.activities.values()].filter((row) => visibleSpaces.has(row.spaceUid)).sort((a, b) => rank(a.state) - rank(b.state) || a.changedAt - b.changedAt || a.agentSessionUid.localeCompare(b.agentSessionUid));
    const uniqueAgents = [...new Set(allActivities.map((row) => row.participantUid))]; const visibleActivities = allActivities.slice(0, caps.activities); const allowedAgents = new Set(uniqueAgents.slice(0, caps.agents));
    const humans = [...this.humans.values()].filter((row) => !row.spaceUid || visibleSpaces.has(row.spaceUid)).sort((a, b) => Number(b.active) - Number(a.active) || a.clientUid.localeCompare(b.clientUid));
    const omitted = { agents: Math.max(0, uniqueAgents.length - caps.agents), activities: Math.max(0, allActivities.length - caps.activities), humans: Math.max(0, humans.length - caps.humans) };
    return { pending, agents: visibleActivities.filter((row) => allowedAgents.has(row.participantUid)), humans: humans.slice(0, caps.humans).map(({ participantUid, clientUid, active }) => ({ participantUid, clientUid, active })), omitted, complete: Object.values(omitted).every((count) => count === 0) };
  }
  stalePresence(granularityMs: number): void { for (const row of this.humans.values()) if (this.now() - row.reportedAt >= granularityMs * 3) row.active = false; }
  disconnect(clientUid: string): void { for (const [key, row] of this.humans) if (row.clientUid === clientUid) this.humans.delete(key); }
  pending(): AskModel[] { return [...this.asks.values()].filter((ask) => ask.state === "PENDING"); }
  opaqueWake(ask: AskModel, seenSeq: number): { category: string; collapse: string } | undefined { return ask.state === "PENDING" && ask.raisedSeq > seenSeq ? { category: "spaces-wake", collapse: "attention" } : undefined; }
  private validateRaise(input: RaiseModel): void { if (![...input.prompt].length || [...input.prompt].length > 200 || Buffer.byteLength(input.body ?? "") > 16_384 || input.options.length > 12 || input.options.some((option) => [...option.label].length > 48 || [...(option.description ?? "")].length > 200) || new Set(input.options.map((option) => option.key)).size !== input.options.length || (input.defaultOptionKey !== undefined && !input.options.some((option) => option.key === input.defaultOptionKey)) || (input.expiryBehavior === "RESOLVE_DEFAULT" && (input.timeoutMs === undefined || input.defaultOptionKey === undefined)) || (!input.options.length && !input.allowsFreeText) || input.timeoutMs === 0 || (input.kind === "APPROVAL") !== (input.approvalVariant !== undefined)) throw new AskFault("INVALID_ARGUMENT"); }
  private mustAsk(uid: string): AskModel { const ask = this.asks.get(uid); if (!ask) throw new AskFault("NOT_FOUND"); return ask; }
  private mustPending(uid: string): AskModel { const ask = this.mustAsk(uid); if (ask.state !== "PENDING") throw new AskFault("ASK_ALREADY_RESOLVED", ask); return ask; }
  private resolve(ask: AskModel): void { this.ledger.push({ seq: ++this.seq, event: "ask.resolved", askUid: ask.askUid }); const activity = this.activities.get(ask.agentSessionUid); if (activity?.pendingAskUid === ask.askUid) { activity.state = "IDLE"; delete activity.pendingAskUid; activity.changedAt = this.now(); } }
}

function rank(state: Activity["state"]): number { return { WAITING_ASK: 0, WORKING: 1, IDLE: 2, DISCONNECTED: 3 }[state]; }
function stable(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
