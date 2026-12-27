<!-- planning_classification: reference -->
<!-- planning_last_reviewed: 2026-07-10 -->

> **DRAFT — spec 06 of the Spaceskit protocol rewrite (P1, coordination core). Not yet
> reviewed. Binding once it passes its review cycle per CHARTER.md §9.3. Normative keywords
> (MUST/SHOULD/MAY) per RFC 2119. Package: `spaces.v1` (charter D1).**

# Spec 06 — Presence & Human Interaction

## September 5, 2026 — MVP scope amendment

Reference-product release acceptance includes the external-provider observation source in spec 05.
Explicit provider waiting/approval events drive deterministic attention; model-inferred possible
needs are advisory, labelled with source/freshness, and cannot suppress, resolve or authorize Asks.
No output for a time interval is not proof of failure or a human request. Unknown/disconnected and
stale evidence must remain distinguishable from completed/idle work.

An observation-only session MUST NOT fabricate an answerable Ask: retain this spec's read-only
presence rule and offer an originating-app handoff. The spec-05 matrix must resolve the exact typed
representation of advisory/observation-only attention and identity in spec 04 before adding fields.
Supported answers retain current-target, idempotency and delivery/commit-mode semantics. A sent
notification or opened screen does not mean the provider consumed an answer. Pending needs survive
missed pushes and reconnect. Deduplicate/escalate from Host-owned state and user preferences; OS
notification receipt/haptics cannot be guaranteed. Mac, phone, Watch and Siri expose the same truth.

## September 6, 2026 — Provider approval requests as Asks

Under spec 05's September 6 Codex-first amendment, provider server requests received on a
Worker-owned app-server or stream-json connection are deterministic Asks, not observation-only
evidence: command, file-change and permission approvals raise `ASK_KIND_APPROVAL`; tool user-input
and MCP elicitation raise `ASK_KIND_QUESTION` or `ASK_KIND_INPUT`. The current target is the
AgentSession and Turn that issued the request. Answering follows §4.3 with exactly one delivery to
the provider; §4.6 lock-screen answers apply. The Ask expires under §4.4 when the provider turn
completes, is interrupted or the lease is revoked, and a request settled by the provider's own UI
or another client resolves the Ask as answered elsewhere. Observation-only sessions keep the
September 5 rule: no fabricated Ask, originating-app handoff instead.

This amendment governs the release scope described here; unchanged wire/security behavior below
remains binding. See [APP-PLAN](../APP-PLAN.md) and the dated REVIEW-LOG entry.

The manifesto's "a human who is actually present", made wire-visible. Two coordination-core
surfaces: **the Ask** (`ask_` uid, reserved in spec 02 §4) — the ONE primitive for everything
an agent needs from a human (question with typed options, free-text request, approval,
confirmation, budget-exceeded decision), replacing v2's **three parallel ask channels** with
one durable, attributed, answer-anywhere entity — and **Attention** — the host-wide, derived
snapshot that combines who is active with unread Threads, pending Asks, failures, and current
work across Spaces. It is the single source for the app's unified “Now” view, widgets, and badges
(`STREAM_KIND_ATTENTION`, scope `host_uid`); durable truth remains in the owning domain services.

Capabilities declared here (spec 01 §5.2 duty): **`core.asks/1`** and **`core.attention/1`**,
both coordination-core, therefore mandatory for every conforming host.

---

## 1. Motivation: the three-channel mess (verified 2026-07-08)

v2 grew three unrelated ways for an agent to wait on a human, none of which can see the
others, none of which can drive a lock-screen answer:

**Channel 1 — `AgentPresenceService`** (`proto/spaceskit/v2/agent_presence_service.proto`):
the wait-detector's view. `AgentPresenceRow` is keyed `"<provider>:<session_id>"` (a stringly
composite id, spec 02 N1–N3 violations) and its only context is `cwd` — the row is
**disconnected from spaces, turns, and the ledger entirely**; the app heuristically matches
`cwd` against workspace paths to guess which space a waiting agent belongs to.
`AnswerAgentRequest.option_index` documents `-1 = none chosen` — the exact
proto3-default-colliding sentinel invariant 12 bans. Staleness needs a `hash` +
`expected_hash` echo because rows mutate in place; timestamps are `double` fractional epoch
millis. What v2 got *right* here — carried below — is `AnswerDeliveryMode`'s honesty: an
answer reaches the live session **in place** or **fork-resumes** a new run, and the UI must
not pretend otherwise.

**Channel 2 — `FeedbackRequest`/`FeedbackResponse`** (`feedback_types.proto`): the designed
human-in-the-loop model. It has what channel 1 lacks — `space_id`/`agent_id`/`turn_id`
linkage, categories, timeout with default action — and its own copy of the same bugs:
`selected_option = -1` sentinel, `timeout_seconds` with `0 = forever`, bare-string options,
untyped `Struct` context.

**Channel 3 — `approval.requested` / `approval.resolved`** turn events
(`gateway/packages/server/src/protocol/events.ts:59–60`): the channel the executor actually
uses, existing **only in TypeScript** — never in any proto. `requestId` is a bare string,
`options: string[]`, `context: Record<string, unknown>`; the answer path is a hand-written
WS message, invisible to the Swift SDK's generated layer.

Three shapes, three keys (`key`, `feedback_id`, `requestId`), three answer routes, zero
shared state: a question answered via channel 1 still counts as pending in channel 2's
`SpaceStatePayload.pendingFeedback`; nothing tracks whether the human has *seen* an ask, so
every device re-notifies; no channel serializes into notification actions — the human
unlocks, finds the space, finds the chip: the latency feature A5 exists to kill. Charter
driver 1b.2 names this unification load-bearing for the clean timeline.

---

## 2. Concepts

- **Ask** — a durable, immutable-once-raised request from one participant (in v1 practice
  always an agent) for a decision by a human. Every ask lives in exactly one space and is
  linked to the turn and dispatch that raised it (killing channel 1's cwd heuristic). Asks
  are host-owned entities (`ask_…`, spec 02 §4) with lifecycle
  `PENDING → ANSWERED | EXPIRED | CANCELLED`. A changed question is a **new ask**
  superseding a cancelled one — nothing mutates in place, which retires v2's
  `hash`/`expected_hash` machinery: `ask_uid` is all a stale-answer check needs.
- **Resolution** — the terminal outcome: an attributed answer (which participant, from which
  client, choosing which option and/or text), an expiry (± applied default), or a cancellation.
- **Answer commit mode** — carried from v2's one good idea: `IN_PLACE` (the live provider
  session consumes the answer and continues) or `FORK_RESUME` (the answer spawns a new run).
  Declared at raise time so clients render honestly *before* the human answers. v2's
  `READ_ONLY` is dropped: an unanswerable ask is a contradiction — sessions that cannot
  receive answers never raise asks (they still appear in presence).
- **Agent presence row** — derived, ephemeral aggregate per agent participant. One participant may
  own concurrent spec-05 AgentSessions in different Threads, so the row contains one
  `AgentSessionActivity` per live/recent session rather than collapsing activity into one location.
  Its aggregate state is the highest-attention state across those activities
  (`WAITING_ASK > WORKING > IDLE > DISCONNECTED`). Presence rows are not entities and have no uid;
  they are keyed by `participant_uid`, while activities are keyed by `agent_session_uid`.
- **Human presence row** — coarse, advisory state per (human participant, client): which
  space that client is focused on and whether the human is actively there. Exists for exactly
  two consumers: notification suppression (don't push what the user is looking at — feature
  P1's rationale) and ask routing hints. Never load-bearing for correctness (§4.8).
- **Turn-end is not an ask.** v2's dominant wait state (`AGENT_WAIT_STATUS_TURN_END` — "the
  turn finished, your move") does not become an Ask: the completed turn is already a lossless
  ledger event (spec 04) and the read cursor (P1) already tells every device whether the
  human saw it. Reserving Asks for *structured decisions* keeps the pending set meaningful:
  a badge count of asks is a count of blocked agents, not of finished turns.

**Division of labor:** the Space-ledger stream (spec 04, lossless) is the *record* —
`ask.raised`/`ask.resolved` events, replayable, causally ordered with the turn that asked;
the attention stream (snapshot) is the *now* — who is waiting, which Threads are unread or
failing, and the pending-ask summary; `ListAsks`/`GetAsk` are the *query* — cold start
(`as_of_seq` per spec 03 H2), badge counts, notification-extension fetch.

---

## 3. Wire messages (proto sketch)

Notation only; normative schemas live in `proto/spaces/v1/`. Naming per spec 02's law;
error model per spec 01 §7.

```proto
syntax = "proto3";
package spaces.v1;
import "google/protobuf/timestamp.proto";
import "google/protobuf/struct.proto";

// ------------------------------- Ask ---------------------------------------

enum AskKind {
  ASK_KIND_UNSPECIFIED = 0;
  ASK_KIND_QUESTION = 1;       // open decision with options and/or free text
  ASK_KIND_APPROVAL = 2;       // yes/no gate on a described action (spec 07 grant prompts ride this)
  ASK_KIND_CONFIRMATION = 3;   // destructive/irreversible action double-check
  ASK_KIND_INPUT = 4;          // free-text request (credentials excluded — spec 07)
  ASK_KIND_BUDGET = 5;         // budget threshold hit (P3; raised by the spec 04 dispatch hook)
}

enum AskState {
  ASK_STATE_UNSPECIFIED = 0;
  ASK_STATE_PENDING = 1;   ASK_STATE_ANSWERED = 2;
  ASK_STATE_EXPIRED = 3;   ASK_STATE_CANCELLED = 4;
}

message ExtensionDetail {
  string extension_uri = 1;             // namespaced schema URI advertised by a capability
  google.protobuf.Struct payload = 2;   // only permitted untyped Ask extension point
}

// How the answer reaches the asking agent's runtime (v2 AnswerDeliveryMode's
// honesty doctrine kept verbatim: clients MUST surface FORK_RESUME as
// "continues in a new run", never as the live session resuming). Spec 05 owns mechanics.
enum AnswerCommitMode {
  ANSWER_COMMIT_MODE_UNSPECIFIED = 0;
  ANSWER_COMMIT_MODE_IN_PLACE = 1;   ANSWER_COMMIT_MODE_FORK_RESUME = 2;
}

enum AskExpiryBehavior {
  ASK_EXPIRY_BEHAVIOR_UNSPECIFIED = 0;
  ASK_EXPIRY_BEHAVIOR_FAIL = 1;             // expires unresolved; agent unblocks with "no answer"
  ASK_EXPIRY_BEHAVIOR_RESOLVE_DEFAULT = 2;  // default_option_key applied; requires it set
}

message AskOption {
  string option_key = 1;      // opaque, unique within the ask (02-N5); answers reference
                              // THIS, never an index — no sentinels, no off-by-one (02-N9)
  string label = 2;           // <= 48 Unicode scalar values (A5: notification action title)
  string description = 3;     // <= 200 scalars; optional
  bool destructive = 4;       // UI hint (render as destructive action)
}

message Ask {
  string ask_uid = 1;
  string space_uid = 2;                      // REQUIRED — every ask lives in a space
  string asking_participant_uid = 3;         // attribution per charter D5
  optional string turn_uid = 4;   optional string dispatch_uid = 5;  // raising turn/dispatch
  AskKind kind = 6;   AskState state = 7;
  string prompt = 8;                         // <= 200 scalars; the notification-facing line
  string body = 9;                           // optional long form (markdown); <= 16 KiB
  repeated AskOption options = 10;           // <= 12; empty iff free-text-only
  bool allows_free_text = 11;
  optional string default_option_key = 12;   // pre-selected / applied on RESOLVE_DEFAULT expiry
  optional uint64 timeout_ms = 13;           // absent = wait forever (02-N7/N9; kills v2's 0-sentinel)
  AskExpiryBehavior expiry_behavior = 14;    // meaningful only when timeout_ms present
  optional google.protobuf.Timestamp expires_at = 15;  // host-computed: created_at + timeout_ms
  AnswerCommitMode commit_mode = 16;
  // Typed context — invariant 4: Struct only at the documented extension point.
  oneof detail {
    ApprovalDetail approval = 20;            // owned by spec 07 §3.3 (grant or autonomy
                                             //   approval; set iff kind == APPROVAL)
    BudgetDetail budget = 21;                // owned by spec 10; raised by
                                             //   the spec 04 dispatch hook (kind == BUDGET)
    ExtensionDetail extension = 99;          // namespaced, capability-gated (as spec 03 §3)
  }
  google.protobuf.Timestamp created_at = 30;
  optional AskResolution resolution = 31;    // present iff state != PENDING
  uint64 raised_seq = 32;                    // seq of this ask's `ask.raised` envelope on the
                                             // Space-ledger stream — persisted at raise
                                             // time so push services can run the §4.7 seen-state
                                             // check without observing the Space ledger
  string thread_uid = 33;                    // REQUIRED; Space-level Asks use Main
}

message AskResolution {
  oneof outcome {
    AskAnswer answer = 1;   AskExpiry expiry = 2;   AskCancellation cancellation = 3;
  }                                          // = states ANSWERED / EXPIRED / CANCELLED
  google.protobuf.Timestamp resolved_at = 4;
}
message AskAnswer {
  optional string selected_option_key = 1;
  optional string text = 2;                  // <= 32 KiB
  string answering_participant_uid = 3;      // WHO answered
  optional string answering_client_uid = 4;  // FROM WHICH client (absent for loopback
                                             // sessions without client identity, spec 01 §5.4)
  AnswerCommitMode committed_mode = 5;       // how it actually reached the agent (spec 05)
  oneof detail {
    AutonomyResolutionDetail autonomy = 10;  // normalized result only; proof is not ledger data
    BudgetResolutionDetail budget = 11;      // exact one-Dispatch allowance; spec 10
  }
}
// Expiry outcome is deliberately NOT attributed to a human.
message AskExpiry {
  optional string applied_default_option_key = 1;  // set iff RESOLVE_DEFAULT
  string reason = 2;                         // registry-coded (02-N15): "timeout" (the §4.4
                                             // expires_at path), "session_lost" (§4.4.4
                                             // restart-recovery sweep of IN_PLACE asks)
}
message AskCancellation {
  string reason = 1;                         // registry-coded (02-N15): "superseded",
                                             // "turn_cancelled", "dispatch_cancelled",
                                             // "agent_detached", ...
  optional string superseded_by_ask_uid = 2;
}

// Ask events — defined here, mounted in spec 04's SpaceLedgerEvent oneof (see §4.5).
message AskRaisedEvent   { Ask ask = 1; }
message AskResolvedEvent { string ask_uid = 1; AskState state = 2; AskResolution resolution = 3; }

// ----------------------- AskService (core.asks/1) --------------------------

service AskService {
  rpc RaiseAsk(RaiseAskRequest) returns (RaiseAskResponse);
  rpc AnswerAsk(AnswerAskRequest) returns (AnswerAskResponse);
  rpc CancelAsk(CancelAskRequest) returns (CancelAskResponse);
  rpc GetAsk(GetAskRequest) returns (GetAskResponse);
  rpc ListAsks(ListAsksRequest) returns (ListAsksResponse);
}

// RaiseAskRequest carries the raise-time subset of Ask fields (including space_uid/thread_uid),
// plus `idempotency_key`. Raise/Answer/Cancel/Get responses are all
// { Ask ask = 1; } — AnswerAskResponse returns the FINAL resolved ask: single round-trip.

// The generated v1 request is a flat raise-time projection using the same field numbers as Ask;
// idempotency_key is field 100. Host-owned identity/state/time/resolution fields are absent.

message AnswerAskRequest {
  string ask_uid = 1;
  optional string selected_option_key = 2;   // at least one of key/text MUST be set
  optional string text = 3;
  string idempotency_key = 4;                // makes lock-screen retries safe (A5)
  // Typed per-kind answer detail — mirrors Ask.detail: one arm per registered detail
  // shape, each owned by the registering spec. Legal only when it matches the ask's
  // kind (else INVALID_ARGUMENT).
  oneof detail {
    GrantAnswerDetail grant = 10;            // owned by spec 07 §3.3: carries valid_for_ms and,
                                             //   when required, exact user-presence assertion
    AutonomyAnswerDetail autonomy = 11;      // user-presence assertion for selected outer option
  }
}
message CancelAskRequest {
  string ask_uid = 1;   string reason = 2;
  optional string superseded_by_ask_uid = 3;
  string idempotency_key = 4;
}
message ListAsksRequest {
  repeated string space_uids = 1;            // empty = all spaces visible to this session
  repeated AskState states = 2;              // empty = PENDING only (the badge query)
  string cursor = 3;   uint32 limit = 4;     // one pagination scheme (invariant 8)
  optional string snapshot_cursor = 5;       // spec 04 shared H2 boundary; one Space only
}
message ListAsksResponse {
  repeated Ask asks = 1;
  string next_cursor = 2;
  // H2 (spec 03 §4.6): per Space touched, the Space-ledger seq this listing is
  // consistent with — asks materialize a slice of that stream's state.
  map<string, uint64> as_of_seq_by_space_uid = 3;
}

When `snapshot_cursor` is present, `space_uids` MUST contain exactly the one Space bound by the
spec-04 `OpenConversationSnapshot` result. The response's entry for that Space MUST equal the
cursor's `as_of_seq`, and every page materializes Ask state at that same boundary. Cross-Space,
cross-principal, malformed, or tampered reuse is `INVALID_ARGUMENT`; an unavailable retained
boundary is `FAILED_PRECONDITION`. Without it, the existing multi-Space standalone semantics and
per-Space boundaries apply.

Standalone results use one frozen canonical order:
`(space_uid UTF-8 ascending, raised_seq ascending, ask_uid UTF-8 ascending)`. The first page
captures the exact authorized Space set and one `as_of_seq` per Space; every continuation cursor
MUST bind that set, the complete state/Space filter, the per-Space boundaries, the session
principal/revision, and the final order key. Later Ask raises or resolutions cannot change a
continuation. `limit = 0` selects `min(50, max_ask_page_size)`; a larger explicit limit fails
`RESOURCE_EXHAUSTED` rather than being silently clamped.

// -------------------- Attention (core.attention/1) -------------------------
// Rides STREAM_KIND_ATTENTION (snapshot class, scope host_uid — spec 03 §4.7).

enum AgentPresenceState {
  AGENT_PRESENCE_STATE_UNSPECIFIED = 0;
  AGENT_PRESENCE_STATE_WORKING = 1;       // a turn is executing
  AGENT_PRESENCE_STATE_WAITING_ASK = 2;   // blocked on pending_ask_uid
  AGENT_PRESENCE_STATE_IDLE = 3;          // attached, no active turn ("your move" lives here)
  AGENT_PRESENCE_STATE_DISCONNECTED = 4;  // provider session gone (v2 IDLE_DEAD)
}

message AgentPresence {
  string participant_uid = 1;              // THE row key (replaces "<provider>:<session_id>")
  AgentPresenceState state = 2;             // aggregate precedence defined in §2
  optional string space_uid = 3;            // set only when exactly one activity exists
  optional string turn_uid = 4;             // compatibility summary; never picks among many
  optional string dispatch_uid = 5;
  optional string terminal_uid = 6;
  optional string provider_session_ref = 7;
  optional string pending_ask_uid = 8;
  google.protobuf.Timestamp state_changed_at = 9;
  optional string thread_uid = 10;           // same single-activity rule as fields 3–8
  repeated AgentSessionActivity activities = 11;
}
message AgentSessionActivity {
  string agent_session_uid = 1;
  AgentPresenceState state = 2;
  string space_uid = 3;
  string thread_uid = 4;
  optional string turn_uid = 5;
  optional string dispatch_uid = 6;
  optional string terminal_uid = 7;
  optional string provider_session_ref = 8;
  optional string pending_ask_uid = 9;       // set iff state == WAITING_ASK
  google.protobuf.Timestamp state_changed_at = 10;
}

enum HumanAttention {
  HUMAN_ATTENTION_UNSPECIFIED = 0;
  HUMAN_ATTENTION_ACTIVE = 1;              // app foreground + recent input
  HUMAN_ATTENTION_INACTIVE = 2;            // connected, not engaged
}
message HumanPresence {
  string participant_uid = 1;
  string client_uid = 2;                   // one row per (human, connected client)
  optional string focused_space_uid = 3;
  HumanAttention attention = 4;
  google.protobuf.Timestamp reported_at = 5;
  optional string focused_thread_uid = 6;
}

// Lightweight refs so ONE host-scoped subscription powers badges everywhere
// (widgets, Live Activities — A3) without subscribing to every space's turns.
message PendingAskRef {
  string ask_uid = 1;   string space_uid = 2;   AskKind kind = 3;
  string asking_participant_uid = 4;
  optional google.protobuf.Timestamp expires_at = 5;
  uint64 raised_seq = 6;   // == Ask.raised_seq — suppression check (§4.7.1) from the
                           // attention snapshot alone, no Space-ledger subscription needed
  string thread_uid = 7;
}

// Subscriber-personalized, derived projection. It is never a competing source of truth.
message ThreadAttention {
  string thread_uid = 1; string space_uid = 2; string title = 3;
  ThreadStatus status = 4;
  google.protobuf.Timestamp last_activity_at = 5;
  uint32 unread_event_count = 6;
  uint32 active_agent_count = 7;
  uint32 pending_ask_count = 8;
  uint32 failed_dispatch_count = 9;
  uint32 active_work_item_count = 10;       // zero without profile.work/1 (spec 08)
}

message RecentResultRef {
  string dispatch_uid = 1;
  string space_uid = 2;
  string thread_uid = 3;
  DispatchStatus status = 4;
  google.protobuf.Timestamp completed_at = 5;
  uint64 completed_seq = 6;
}

message AttentionProjection {
  bool complete = 1;                         // true iff every omitted count is zero
  uint32 omitted_agent_count = 2;
  uint32 omitted_agent_activity_count = 3;
  uint32 omitted_human_count = 4;
  uint32 omitted_thread_count = 5;
  uint32 omitted_read_cursor_count = 6;
  uint32 omitted_recent_result_count = 7;
}

// Full current bounded projection on every emit (snapshot-class contract, §4.8).
message AttentionSnapshot {
  repeated AgentPresence agents = 1;
  repeated HumanPresence humans = 2;
  repeated PendingAskRef pending_asks = 3;
  // Read-cursor rows, one per (participant_uid, thread_uid) — the seam spec 04 §5.7.3
  // imposes: live cursor movement rides this snapshot. ReadCursor (shape, durable truth,
  // monotonic clamping, multi-device max-wins) is owned by spec 04; carried here verbatim.
  repeated ReadCursor read_cursors = 4;
  repeated ThreadAttention threads = 5;
  AttentionProjection projection = 6;
  repeated RecentResultRef recent_results = 7;
}

service AttentionService {
  // Client → host, advisory, coarse; hosts clamp reporting to >= 5 s granularity.
  // Request: { optional string focused_space_uid = 1; optional string focused_thread_uid = 2;
  //            HumanAttention attention = 3; };
  // empty response.
  rpc ReportPresence(ReportPresenceRequest) returns (ReportPresenceResponse);
}
```

---

## 4. Semantics

### 4.1 Ask lifecycle

1. An ask is created by `RaiseAsk` (external/paired raisers, reserved per D5) or internally
   by the host (spec 05 runtimes, spec 04's budget hook, spec 07's grant engine — the normal
   v1 path). **In v1, asks are raised by host-executed activity (internal).** A client-invoked
   `RaiseAsk` requires a write-level `core.asks/1` grant on the target space (§4.10), and any
   `thread_uid` MUST belong to the named Space; referenced `turn_uid`/`dispatch_uid` MUST be in
   that Thread and
   non-terminal — else
   `FAILED_PRECONDITION` (an ask hung off a finished turn could never deliver its answer,
   §4.1.5). Either way the host MUST persist the ask (including its `raised_seq`, stamped in
   the same durable write as the `ask.raised` event), emit `ask.raised` on the Space-ledger
   stream, and update attention, atomically enough that no observer sees a
   waiting agent without a fetchable ask.
2. `asking_participant_uid` is host-derived: normally the agent participant of the executing turn;
   spec-10 pre-execution budget Asks use the registered Host budget-controller participant and
   spec-12 route Asks use the Concierge controller, because neither has an executing Turn yet. For
   wire raises it is the session principal's participant (no mapping → `FAILED_PRECONDITION`).
3. Once raised, an ask is **immutable** except for its single state transition
   `PENDING → ANSWERED | EXPIRED | CANCELLED`. To change the question, the asker cancels
   (`reason: "superseded"`, `superseded_by_ask_uid` set) and raises anew.
4. Exactly one transition ever occurs. Hosts MUST resolve answer/expiry/cancel races
   atomically: one winner; every loser receives `FAILED_PRECONDITION` with an
   `Error.details` entry of type `spaces.v1.AskAlreadyResolved { Ask ask = 1; }` carrying
   the final state — how a second device renders "already answered by …" from a single
   failed RPC, no extra fetch (feature A5).
5. If the raising turn is cancelled or the agent's session dies while pending, the host
   MUST cancel the ask (`turn_cancelled` / `agent_detached`). Pending asks MUST NOT outlive
   any possibility of delivering their answer. Budget and voice-route Asks are explicit
   `FORK_RESUME` exceptions backed by durable Host controller state: they have no raising runtime
   to lose and end only through answer, expiry, supersession, Dispatch/call cancellation, or policy
   invalidation. Work Grant approval Asks are the corresponding spec-08 controller exception:
   the failed-pending Start action is durably journaled, and a transport retry of that exact
   action is the only runtime allowed to consume an `ALLOW_ONCE` answer. Spec-07 prompt dedup may
   attach other logical actions to the same pending Ask, but does not transfer that one-time
   authority to them; they re-evaluate on their own retry.

### 4.2 Raising — validation and bounds

1. Hosts MUST validate at raise time and reject violations with `INVALID_ARGUMENT`:
   `prompt` ≤ 200 Unicode scalar values, non-empty; `body` ≤ 16 KiB; ≤ 12 options;
   `option.label` ≤ 48 scalars; `option.description` ≤ 200 scalars; `option_key`s unique
   within the ask; `default_option_key`, if set, matches an option; `RESOLVE_DEFAULT`
   requires both `timeout_ms` and `default_option_key`; at least one of
   `options`/`allows_free_text` present. Bounds are protocol/UI safety limits and do not authorize
   copying Ask content into push payloads (§4.6).
2. `expires_at` is host-computed and persisted at raise time. `timeout_ms` absent means
   wait forever (02-N9: absence, not `0`).
3. `commit_mode` MUST reflect the truth of the runtime binding at raise time (spec 05 owns
   the determination). Hosts MUST NOT declare `IN_PLACE` and then fork-resume.

### 4.3 Answering

1. Once the client has fetched the authoritative Ask, `AnswerAsk` MUST be a **single mutation
   round-trip**: request in, final resolved `Ask` out — no second preflight RPC or subscription state
   beyond the handshake. Under spec 09, an opaque push wakes/opens the client, which authenticates
   and fetches the Ask before constructing this request; APNS is never an Ask data carrier.
2. Validation: `selected_option_key`, if set, MUST match one of the ask's options; `text`
   requires `allows_free_text`; at least one MUST be present. Violations:
   `INVALID_ARGUMENT`. No indexes exist anywhere in the answer path (02-N9).
3. **Idempotency:** replaying `AnswerAsk` with the same `idempotency_key` on the same ask
   MUST return the original success response, even after resolution — a lock-screen action
   that times out and retries is safe. A *different* key against a resolved ask takes the
   `AskAlreadyResolved` failure path (§4.1.4).
4. Attribution: the host stamps `answering_participant_uid` from the session principal's
   participant and `answering_client_uid` from the session's client identity (absent for
   loopback sessions without one, spec 01 §5.4). Clients never self-declare attribution.
5. On success the host MUST, atomically with the transition: persist the resolution, emit
   `ask.resolved` on the Space-ledger stream (envelope `participant_uid` = the answerer),
   update attention, and hand the answer to the runtime per `commit_mode` (spec 05).
   `committed_mode` records the mode actually used; if delivery degraded from `IN_PLACE`
   to `FORK_RESUME` (session died between raise and answer), the resolution says so.
6. **Authorization (normative).** The answerer MUST be a **human-kind** participant
   resolvable from the session principal, AND a member/viewer of the ask's space — in v1
   the local owner (spec 07 §4.7) satisfies both by construction. Agent participants MUST
   NOT answer asks in v1 (an agent "approving" a human-decision gate would hollow out the
   primitive; revisit with D5 external agents). The asking participant cannot answer its
   own ask. Violations fail `FAILED_PRECONDITION`; the ask stays `PENDING`. The grant
   mapping is declared in §4.10.
7. `AnswerAskRequest.detail`, when present, MUST match both the ask's kind and its typed
   `ApprovalDetail` variant: `grant` only for a grant approval and `autonomy` only for a mission
   approval — else `INVALID_ARGUMENT`. Detail shapes are owned by spec 07
   (`GrantAnswerDetail` carries `valid_for_ms` and, when policy requires step-up, a signed
   user-presence assertion over the exact Grant choice; `AutonomyAnswerDetail` carries the same
   proof type over the outer selected option and exact mission variant).
   The Host
   persists only the normalized `AutonomyResolutionDetail`; biometric assertions/signatures never
   become Space-ledger content.

### 4.4 Timeout and expiry

1. A pending ask whose `expires_at` passes MUST be resolved by the host: `EXPIRED` with
   `applied_default_option_key` and the default handed to the runtime (`RESOLVE_DEFAULT`),
   or `EXPIRED` bare, unblocking the agent with a "no answer" outcome (`FAIL`).
2. Expiry goes through the same atomic single-transition gate as answers (§4.1.4): an
   answer that arrives first wins; one arriving after gets `AskAlreadyResolved`.
3. An applied default is deliberately **not** attributed to any human — `AskExpiry` carries
   no participant. Rendering a timeout-default as a person's choice would falsify the ledger.
4. **Restart recovery by commit mode.** On host restart, a recovery sweep MUST run
   **before** presence is republished: every pending `IN_PLACE` ask whose runtime session
   did not survive the restart resolves as `EXPIRED` with `AskExpiry.reason =
   "session_lost"` (registry, 02-N15) — a live session is the only thing an `IN_PLACE`
   answer can reach, so the ask has become unanswerable (§4.1.5). `FORK_RESUME` asks
   persist across restart: their answer spawns a new run and needs no surviving session.
   Sweep resolutions emit ordinary `ask.resolved` events and pass the same §4.1.4
   single-transition gate; because the sweep precedes presence republication, no observer
   ever sees a `WAITING_ASK` row for an ask the sweep expired.

### 4.5 Stream placement — why asks ride the Space ledger

Asks are **too important for snapshot-only** and get lossless delivery — but not a new
stream kind. `ask.raised` and `ask.resolved` are event arms **mounted in spec 04's
`SpaceLedgerEvent` oneof** on `STREAM_KIND_SPACE_LEDGER` (lossless, scope `space_uid`; the seam
imposed on spec 04, gated by `core.asks/1` in the capability registry). Reasons:

1. **Causal order.** Spec 03 §4.3.2 guarantees nothing across streams: on a separate
   stream, `ask.raised` could arrive before the client knows the raising turn exists. On
   the same stream, the ledger's total order per space settles it by construction.
2. **The Q&A is history.** Who approved the destructive action, who chose plan B — that is
   conversation record, exactly what the lossless ledger is for. Replay reconstructs it;
   spec 07's grant audit additionally records approval asks that carry grant decisions.
3. **One cold start.** The spec 03 §4.6 handshake the TimelineStore already runs covers
   asks for free; `ListAsks` returns `as_of_seq_by_space_uid` so the same
   subscribe → buffer → list → splice discipline works standalone (H2). Badge-only clients
   (widgets) skip Space-ledger subscriptions entirely and use the attention snapshot's
   `pending_asks`, with `ListAsks` for detail on demand.

### 4.6 Feature A5 readiness — asks as actionable notifications

1. Push-profile hosts follow spec 09's opaque wake/fetch rule. APNS payloads contain no `ask_uid`,
   Space/Thread name, prompt, option, expiry, approval detail, or answer authorization. A wake handle
   may cause the app to authenticate and fetch `AttentionSnapshot`/`ListAsks`/`GetAsk`; Host state is
   the only source of notification content and actions.
2. After fetch, clients may project options into notification or interactive-snippet actions where
   the OS permits. Askers SHOULD prefer ≤ 4 options; clients fall back to “open app” beyond what the
   platform renders. Every answer still uses ordinary authenticated `AnswerAsk` with idempotency.
3. Notification extensions that cannot establish the application-encrypted, authenticated Host
   route MUST open the app; they MUST NOT answer from cached push content or a managed-service
   side channel.
4. On resolution or cancellation, push-profile hosts MAY emit the same opaque wake/attention signal
   (with an OS collapse reference, not an `ask_uid`) so clients fetch current state and retract stale
   UI. A late fetched answer gets `AskAlreadyResolved` (§4.1.4). Ask-state, not push bookkeeping, is
   the source of truth.
5. **Step-up approvals are not notification buttons.** An autonomy Ask or high-risk persistent
   grant requiring user presence MUST open a secure app/interactive-snippet surface that shows the
   exact capability, target/scope, effects, expiry, and recipient/path/budget changes before
   LocalAuthentication. A lock-screen action alone MUST NOT resolve it. Watch may surface and hand
   off such an Ask, but an unlocked Watch is not treated as Face ID/Touch ID proof; the configured
   policy chooses an eligible Mac or iPhone approval device.

### 4.7 Seen-state and notification suppression (feature P1 linkage)

**Recommendation — ask-seen state lives in spec 04's read cursor; this spec adds no
parallel per-ask seen table.** Because `ask.raised` is a Space-ledger envelope with a seq,
"participant has seen this ask" is exactly `read_cursor(participant, thread) ≥ raise_seq` —
one mechanism, already per-participant, already synced cross-device. A second ask-specific
seen bit would drift from it while answering the same question.

Normative consequences for hosts implementing spec 09 push:

1. Hosts MUST NOT send a *new* ask notification for an ask no longer `PENDING`, and MUST
   NOT re-notify one whose raise seq ≤ the participant's read cursor for the Thread — the
   human has demonstrably seen it and not answered; anything further is escalation (§4.9).
   The raise seq is persisted and exposed as `raised_seq` on both `Ask` and
   `PendingAskRef`, so a push service runs this check from the attention snapshot (or a
   `GetAsk`) alone — no Space-ledger subscription required.
2. Hosts SHOULD suppress the initial notification when a human presence row shows
   `ATTENTION_ACTIVE` with `focused_thread_uid` equal to the ask's Thread, falling back to
   normal delivery if the ask is still pending and unseen after a grace window (reference:
   30 s) — presence is advisory (§4.8.4): suppression fails open, never losing an ask.
3. Lock-screen exposure does not advance the read cursor (the app never opened); reminders
   for seen-on-lock-screen-but-unanswered asks are escalation policy (§4.9).

### 4.7a External observation projection (September 5 amendment)

`ObservedSession` is a sibling of hosted `AgentPresence` in `AttentionSnapshot.observed_sessions`
(field 8). It never creates a Participant, AgentSession, Turn, Dispatch or answerable Ask. The
same snapshot stream carries it; there is no public observation receipt sequence or transcript.
The reference observer is initially same-owner and read-only. Unmapped sessions remain visible
in the authorized Host overview: configuration does not require a fabricated Space/Thread.

The generated value types are:

- `ObservationEvidenceKind`: UNSPECIFIED=0, SESSION_STARTED=1, INPUT_SUBMITTED=2,
  PERMISSION_REQUESTED=3, IDLE_PROMPT=4, RESPONSE_STOPPED=5, SESSION_ENDED=6.
  These name reports, not verified current execution states. Unknown/zero input is rejected.
- `ObservationFreshness`: UNSPECIFIED=0, RECENT=1, STALE=2, UNKNOWN=3. RECENT means recent
  authenticated receipt, never process liveness. UNKNOWN applies after Host/observer restart
  until that source is authenticated in the current lifetime; STALE means older receipt from
  an available observer. The first reference profile uses a 120-second receipt-age threshold
  as presentation policy, not a provider guarantee. Negative clock age projects UNKNOWN.
- `ReportedLaunchClassification`: UNSPECIFIED=0, UNKNOWN=1, INTERACTIVE_SURFACE=2,
  AUTOMATION=3, CONFLICTING=4. Ingress accepts only 1–3. UNKNOWN is the identity element;
  differing INTERACTIVE_SURFACE and AUTOMATION reports join to CONFLICTING, which is absorbing.
  CONFLICTING is store-derived and never accepted at ingress. A stored legacy UNSPECIFIED reads as
  UNKNOWN.
- `ObservedHumanNeed`: `kind` (ObservationEvidenceKind, field 1; only PERMISSION_REQUESTED or
  IDLE_PROMPT), `received_at` (Timestamp, field 2). This is an advisory reported need; it does
  not claim the provider is still waiting or permit an answer.
- `ObservedSession`: `observed_session_uid` (string, 1, obs), `observation_source_uid` (string,
  2, obr), `provider_ref` (string, 3), `provider_session_ref` (string, 4), `last_evidence_kind`
  (ObservationEvidenceKind, 5), `last_evidence_received_at` (Timestamp, 6), `freshness`
  (ObservationFreshness, 7), optional `reported_need` (ObservedHumanNeed, 8), optional `space_uid`
  (string, 9), optional `thread_uid` (string, 10), `reported_launch_classification`
  (ReportedLaunchClassification, 11), optional `last_reported_input_received_at` (Timestamp, 12).
  The latter is the latest Host receipt time among accepted INPUT_SUBMITTED reports whose own
  classification was INTERACTIVE_SURFACE; it is absent when none or when the row is CONFLICTING.
  Thread requires Space and exact ownership.
  Provider refs use the existing provider registry; opaque session refs are source-scoped,
  never global identifiers or credentials. No paths, messages, titles or hook payload are exposed.
  The classification is a normalized report from the helper's environment, not provider state;
  nothing on this message establishes human activity.

The Host mints a stable obs UID per (obr UID, provider session ref). An obr UID identifies a
revocable local observer registration scoped to the same owner and one provider. Its private
credential/lifecycle is owned by spec 05; a UID alone is never authentication. Explicit source
configuration may provide a default Space/Thread association; per-session association is explicit
and validated. Workspace-path equality never supplies either identity or authorization.

Persist receipt evidence and reported need separately. Receipt time is minted by the Host on
first authenticated acceptance of an ingress request; transport retries must reuse the private
request idempotency key and must not refresh receipt time. Distinct hook invocations have no
promised deduplication or causal order. Equal normalized reports coalesce to one session row,
not a new Ask. No uncorrelated input/stop/end report clears reported need. Permission evidence
outranks idle evidence for this conservative first projection; repeated evidence may update its
receipt time but cannot claim a new distinct request. A future correlated source resolution or
explicit user dismissal must have its own reviewed semantics; no implicit dismissal is added.
Observation labels must say reported/possible need and show age. Show the latest provider-reported
evidence kind alongside retained need so a later input/stop/end receipt is visible without implying
causal resolution or guaranteed current process state. Seeing it is not resolution.

The reported launch classification joins commutatively, associatively and idempotently:
UNKNOWN joined with a value yields that value; equal values remain equal; INTERACTIVE_SURFACE
joined with AUTOMATION yields CONFLICTING; CONFLICTING is absorbing. The reported-input timestamp
is qualified by each receipt's own classification, not the joined row. A qualifying accepted
non-replay receipt takes the maximum of its Host receipt time and the stored value. Other receipts
leave it unchanged. The transition to CONFLICTING clears it, and it remains absent thereafter.
This convergence guarantee does not change the arrival-order-sensitive latest-evidence fields or
minted receipt times, and imposes no ordering relationship between the two timestamps. Both values
remain untrusted; agent activity can produce a qualifying report.

Filter before counting or bounding: require authenticated local-owner identity plus ordinary
`core.attention/1` READ at host-wide scope; additionally require existing conversation READ for
mapped Space rows. Unauthorized rows are absent, including from omission counts. Never turn a
hidden mapped row into an unmapped row. `max_attention_observed_sessions` is an optional positive
uint32 limit (1–64 in this profile) on `core.attention/1`, advertised when an observation reader is configured. When
absent its projection default is 64; the Host enforces the advertised bound when present. Retain
reported needs first, then receipt time descending, then obs UID UTF-8 ascending. Add
`AttentionProjection.omitted_observed_session_count` (uint32, field 8); `complete` is false if
any authorized observed rows are omitted. Malformed rows within an authorized scope are withheld
and counted as omissions, so corruption cannot masquerade as a complete empty overview; hidden
rows remain uncounted. Hosted counts/Asks/read cursors remain unchanged.
Ingress must bound total retained rows; snapshot truncation is not a storage bound. Source
changes and freshness transitions invalidate the existing durable attention snapshot sequence;
they MUST NOT create a second sequence. Notify only after durable receipt/revocation commit;
identical receipt replay alone does not invalidate. The native runtime observes source changes
and checks receipt freshness at a bounded interval (one second while running), including clock
rollback. It detaches observers/timers before closing its repository. An invalidation failure
surfaces as runtime failure rather than silently leaving clients on an old snapshot.
Source revocation removes read authority immediately. Restart must not revive RECENT evidence. A
snapshot refresh must age rows even without new hooks, using the existing snapshot delivery model.

Implementation acceptance: generated TS/Swift round-trip; no observation creates an Ask or hosted
identity; source-scoped IDs; mapped/unmapped authorization and no count leak; out-of-order stop
cannot clear a need; restart/clock reversal/age are honest; bounded deterministic projection.
Signed ingress, durable source registration and actual Mac rendering remain separate required
parts of the first full observation loop, not satisfied by a schema or fixture alone.

### 4.8 Attention snapshot and presence rows

1. **Stream contract.** `AttentionSnapshot` rides `STREAM_KIND_ATTENTION` exactly as spec 03 specifies:
   snapshot class, scope `host_uid`, full current bounded projection per emit, conflation under
   backpressure, initial delivery at `last_seq` on subscribe (§4.5.4 there). One
   subscription answers "what needs me now" across the whole Host.
2. **Agent rows** are derived state, maintained by the host from its own execution profile
   (spec 05) — no agent-side report RPC in v1. `activities` contains exactly one row per live or
   retained AgentSession for that participant, keyed by `agent_session_uid`; concurrent sessions in
   different Threads remain distinct. The aggregate `state` uses §2's precedence. Compatibility
   summary fields 3–8/10 MUST equal the sole activity when exactly one exists and MUST be absent
   when zero or multiple activities exist; a Host never picks a “current” session. Every
   `WAITING_ASK` activity MUST reference a `pending_ask_uid` that `GetAsk` resolves as `PENDING`;
   resolution removes that activity's wait state in the same update. `DISCONNECTED` activities
   SHOULD drop after host-policy retention (reference: 10 min); an aggregate row drops when none
   remain.
3. **Human rows — justification.** Kept, minimally, because two shipped features need them
   and nothing else provides the signal: notification suppression (§4.7.2) and agent-side
   routing ("the human is active on iPhone; keep the prompt short"). Scope is deliberately
   coarse: focused space + two-state attention per (participant, client), clamped to ≥ 5 s
   reporting granularity. Non-goals: no per-view tracking, no input telemetry, no history —
   presence is snapshot-class precisely so no record accumulates (spec 03 §4.7: replaying
   old presence is disinformation). `ReportPresence` requires an authenticated `client_uid`;
   a loopback session that legitimately omitted Client identity receives `FAILED_PRECONDITION`
   because no `(participant, client)` row can be keyed. `focused_thread_uid`, when present,
   requires `focused_space_uid` and MUST name a Thread owned by that Space; absence or mismatch is
   `INVALID_ARGUMENT`. A focused Space without a focused Thread is valid. Hosts quantize
   `reported_at` to non-overlapping five-second UTC buckets; multiple reports in one bucket may
   change the coarse focus/attention fields, but an identical effective row emits no new snapshot.
4. **Advisory only.** Human presence MUST NOT gate correctness: asks are durable and reach
   every device regardless of what presence claims. Hosts MUST expire stale rows (no report
   within 3× granularity → `INACTIVE`; connection closed → row removed).
5. `pending_asks` MUST equal the complete subscriber-visible set that
   `ListAsks(states: [PENDING])` would return at that instant, modulo snapshot conflation. Hosts
   enforce both per-Space and Host-wide pending-Ask caps before persistence so this safety-critical
   set always fits one negotiated `max_frame_bytes`; pending Asks are never truncated.
6. **Read cursors and Threads (spec 04 seam).** `threads` is a deterministic bounded projection of
   visible Thread/Dispatch/Ask/WorkItem/read-cursor truth, ordered by: pending Ask, waiting/working
   agent, failed Dispatch, unread count, then `last_activity_at` and `thread_uid`. `read_cursors`
   contains the authenticated subscriber participant's row for each included Thread when one exists;
   other participants' rows and nonprojected Threads are queried through paginated
   `ListReadCursors`. Spec 04 §5.7 owns durability, monotonic clamp, and pagination. `SetReadCursor`
   MUST be reflected in the next snapshot when its Thread is projected, with no Space-ledger event.
   Clients MUST NOT persist this projection as competing state.
7. **Recent results.** `recent_results` is a top-level, subscriber-personalized bounded source for
   APP-PLAN §5.5's recent results; it is not part of `ThreadAttention`. Hosts build it only while
   replaying visible Space ledgers from terminal `DispatchStatusChanged` facts with status
   `COMPLETED`, `PARTIAL`, or `FAILED` (including induced status-change facts carried by terminal
   Turn events). The result's `completed_at` and `completed_seq` are the terminal envelope's
   `emitted_at` and `seq`; the durable `Dispatch` is joined only for `space_uid` and `thread_uid`.
   Hosts MUST NOT infer results from ThreadAttention timestamps/counters or `Dispatch.completed_at`.
   Results older than 10 minutes relative to snapshot emission are omitted. A result is omitted for
   this subscriber when its durable thread `ReadCursor.seen_seq >= completed_seq`. Before applying
   `max_attention_recent_results`, results sort by `completed_at` descending, `completed_seq`
   descending, then dispatch UID by UTF-8 ascending. `omitted_recent_result_count` is exact and
   contributes to `projection.complete`.
8. **Subscriber personalization.** Attention snapshots are **subscriber-personalized**:
   each subscription's `AttentionSnapshot` is filtered to what that subscription's principal
   may see (spaces it can read per spec 07 — agent rows, pending-ask refs, read cursors, and
   recent results from invisible Spaces are omitted). The stream identity stays the one
   `(host_uid, STREAM_KIND_ATTENTION)` pair; content is per-subscription. Attention is
   therefore explicitly **excluded** from any cross-subscriber payload-equality
   conformance — two subscribers' snapshots at the same seq may legitimately differ. `seq`
   still totally orders snapshots *within* one subscription (the spec 03 staleness rule is
   unaffected). Items 5–7 above are filtered to the subscriber's visible Spaces. Spec 03 §2.4
   therefore keys this cursor by `(principal_uid, StreamRef)`.
9. **Bounded projection.** Capability metadata publishes maximum projected agents, activities,
   humans, Threads, read cursors, and recent results. Waiting-Ask activities rank first, then
   working, idle, and disconnected, with `state_changed_at`/uid deterministic tie-breaks; active
   humans rank before inactive. `projection` reports exact omitted counts and `complete` is true
   only when all are zero. An incomplete snapshot is an actionable index, not a claim that omitted
   state does not exist; clients use the owning paginated list RPCs for complete inventory.
   Selection and serialized size MUST stay within `max_frame_bytes`; a Host lowers its advertised
   row caps rather than emitting an oversize frame.

### 4.9 Escalation

What happens between "raised" and "expired" for an unanswered ask is **host policy**,
deliberately unstandardized. The protocol's part is only: (1) the state any sane policy
needs is already on the wire — pending set + `expires_at` (presence), seen-state (read
cursors, spec 04), device inventory (spec 09); hosts MAY re-notify, escalate to other
targets, or bridge outward (P5) on any schedule. (2) Every escalation notification MUST
use the same opaque wake/fetch path (§4.6) and answer through the same `AnswerAsk` path
— no side channels. (3) Escalation MUST cease at resolution; the §4.6.4 withdrawal covers
reminders too. (4) Expiry itself is never policy: it is the ask's declared
`expiry_behavior`, deterministic per §4.4.

### 4.10 Capability declarations (spec 01 §5.2 registry duty)

- **`core.asks/1`** gates: `AskService.*` (all five RPCs); the `SpaceLedgerEvent` arms `ask.raised`
  and `ask.resolved`; the `Error.details` type `AskAlreadyResolved`.
- **`core.attention/1`** gates: `AttentionService.ReportPresence`; `STREAM_KIND_ATTENTION` and
  its `AttentionSnapshot` payload.

Both are coordination core: hosts MUST offer them; a session not granted them (spec 07
policy) simply cannot see or answer asks.

**Grant mapping (spec 07 §4.1 registry duty).** `core.asks/1`: grantable; levels `read`,
`write`; scope kinds `host_wide`, `space_uid`; `default_decision: DENY`. `core.attention/1`:
grantable; levels `read`, `write`; scope kind `host_wide`; `default_decision: DENY`.

| Surface | Grant check |
|---|---|
| `GetAsk`, `ListAsks` | `core.asks/1` **read** on the ask's/listed space(s) |
| `ask.raised` / `ask.resolved` arms | ride the Space-ledger subscription — spec 04's read check on the Space governs |
| `RaiseAsk`, `CancelAsk` | `core.asks/1` **write** on the target space (§4.1.1; cancel additionally limited to the asker's participant or the host) |
| `AnswerAsk` | `core.asks/1` **write** on the ask's space, plus the §4.3.6 answerer rule (human-kind, space member, never the asker) |
| `ReportPresence` | `core.attention/1` **write**, host-wide; the row is host-keyed to the session's participant + client — never client-named |
| subscribing `STREAM_KIND_ATTENTION` | `core.attention/1` **read**, host-wide; content personalized per §4.8.7 |

**Host-declared caps (spec 01 §5.2 capability metadata).** The registry entries publish
`max_pending_asks_per_space` and `max_pending_asks_host_wide` (a raise exceeding either fails
`RESOURCE_EXHAUSTED`) and `max_ask_page_size`, plus `max_attention_agents`, `max_attention_agent_activities`,
`max_attention_humans`, `max_attention_threads`, `max_attention_read_cursors`, and
`max_attention_recent_results`. Pending Asks are
complete; other over-cap state is represented by the deterministic projection and exact omitted
counts, never silently dropped. Caps MUST be chosen so worst-case bounded rows fit the negotiated
`max_frame_bytes`.

---

## 5. Conformance checklist

- [x] C1. Raising an ask (internal or RPC) yields, in order on the Space ledger
      stream: the triggering turn event(s), then `ask.raised` with a complete `Ask`
      (`space_uid`, `thread_uid` and `asking_participant_uid`, `turn_uid` when turn-scoped).
- [x] C2. Validation: oversize prompt/label/body, > 12 options, duplicate `option_key`s,
      dangling `default_option_key`, `RESOLVE_DEFAULT` without a default (at raise); unknown
      `selected_option_key`, free text without `allows_free_text`, empty answer (at answer)
      — each yields `INVALID_ARGUMENT`, nothing persisted, the ask stays `PENDING`.
- [x] C3. `AnswerAsk` with a valid option key resolves the ask in one round-trip: response
      `state: ANSWERED`, resolution attributed to the calling session's participant (and
      client, when identified). Under the push profile, the opaque wake causes an authenticated
      Ask fetch first; no additional mutation preflight is required.
- [x] C4. Answer race: two clients answer the same pending ask concurrently; exactly one
      succeeds; the other gets `FAILED_PRECONDITION` with an `AskAlreadyResolved` detail
      whose embedded ask equals the winner's response.
- [x] C5. Idempotent replay: re-sending the winning `AnswerAsk` (same `idempotency_key`)
      after resolution returns the original success, byte-equivalent in `resolution`.
- [x] C6. Expiry: after `expires_at`, `RESOLVE_DEFAULT` reads `EXPIRED` with
      `applied_default_option_key` and no answering participant, agent got the default;
      `FAIL` reads `EXPIRED` bare, agent unblocked. `ask.resolved` emitted either way.
      Fuzzed around `expires_at`, exactly one terminal state ever occurs; losers always
      get `AskAlreadyResolved`.
- [x] C7. Cancel + supersede: `CancelAsk("superseded", superseded_by_ask_uid)` resolves the
      old ask and links the new, still-`PENDING` one. Cancelling the raising turn
      auto-cancels its pending asks (`turn_cancelled`).
- [x] C8. `ListAsks` default filters return exactly the pending set, paginated per
      invariant 8, with `as_of_seq_by_space_uid` satisfying spec 03 H2 (replaying `ask.*`
      events above each seq onto the listing equals replaying from scratch).
- [x] C9. While an ask is pending, the attention snapshot shows the asking agent in
      aggregate `WAITING_ASK`, with the matching AgentSession activity carrying
      `pending_ask_uid`, and the ask in `pending_asks`; within one snapshot emission of
      resolution, that activity leaves the wait state and the Ask is gone. Two concurrent
      AgentSessions for one participant remain two activities and never overwrite each other.
- [x] C10. Attention stream passes spec 03's snapshot-class items (C9, C15 there) with
      `AttentionSnapshot` payloads; every emission carries the full current bounded projection
      visible to that subscription (§4.8.7–8), exact omission counts, and every pending Ask.
      Attention is excluded from cross-subscriber
      payload-equality checks; within one subscription, seq strictly orders snapshots.
- [x] C11. `ReportPresence` is reflected in the next snapshot; a client that stops
      reporting degrades to `INACTIVE` and disappears at connection close. Disabling all
      human-presence reporting changes no ask lifecycle behavior (advisory-only proof).
- [x] C12. No message in this spec's surface carries an option index, `-1`-style sentinel,
      `0`-means-forever duration, or stringly composite key (schema audit; 02-N5/N7/N9).
- [x] C13. *(push profile, with spec 09)* APNS contains only opaque wake/collapse/category data;
      authenticated fetch yields the Ask projection, and resolution may trigger another opaque
      wake for state refresh; no new notification for an ask whose
      raise seq ≤ the participant's read cursor for the Ask's Thread; `raised_seq` on `Ask`/`PendingAskRef`
      equals the `ask.raised` envelope's seq.
- [x] C14. **Caps enforced, not degraded:** raising the Ask that would exceed either published
      pending cap fails `RESOURCE_EXHAUSTED` (nothing persisted, no event); at the cap, raising
      succeeds. Over-cap agents/activities/humans/Threads/read cursors produce the deterministic
      bounded projection with exact nonzero omitted counts and an in-frame payload; at the row caps,
      `projection.complete` is true.
- [x] C15. **Restart sweep (§4.4.4):** kill the host with pending `IN_PLACE` and
      `FORK_RESUME` asks; on restart, before the first attention snapshot, the `IN_PLACE`
      asks whose sessions died read `EXPIRED` with `AskExpiry.reason = "session_lost"`
      (with `ask.resolved` emitted); the `FORK_RESUME` asks remain `PENDING` and
      answerable.
- [x] C16. **Unified attention projection:** create visible and hidden Spaces with active,
      unread, failed, waiting, and resolved Threads. `AttentionSnapshot.threads` counts equal the
      owning ledger/Ask/WorkItem/read-cursor queries for the subscriber; resolving or reading a
      Thread changes the next snapshot; a principal lacking Space read access sees no leaked row.
- [x] C17. **Mission approval:** a spec-07 autonomy Ask accepts only a declared mission option and
      matching `AutonomyAnswerDetail`; a grant detail or wrong option/digest is rejected while the
      Ask stays pending. A valid answer returns the final Ask with a normalized
      `AutonomyResolutionDetail`; the ledger contains no raw signature or biometric data.
- [x] C18. **Step-up surface:** push/notification tests prove a high-risk autonomy or persistent
      grant Ask cannot resolve through a one-tap lock-screen action. Handoff to an eligible
      Mac/iPhone secure surface preserves `ask_uid` and idempotency; failed/cancelled device-owner
      authentication leaves the Ask pending or denies per policy and creates no authority.

The generated-contract phase runs C1–C18 against a deterministic transactional Host, fake clock,
personalized attention projection, and generated TypeScript/Swift messages. Spec-07-owned approval
detail arms retain their exact reserved field numbers until that schema enters the dependency
closure; the oracle exercises their authorization/step-up seam without persisting proof material.

The durable Host implements the Budget-owned `AnswerAsk` subset behind an explicitly optional
`core.asks/1` test offer. It resolves the Ask's Space before authorization, checks write authority
before mutation or idempotent replay, derives the eligible human answerer from the session, and
persists the final resolved Ask with exact same-key replay and typed terminal-loser errors. Timed
Budget Asks resolve their default during startup recovery through the same atomic gate.
`GetAsk` now makes denied and absent Asks indistinguishable. Schema v73 gives `ListAsks` an
immutable versioned Ask projection keyed to the exact Space-ledger raise/resolution sequences.
The pending row is never updated: an optional unique terminal sibling closes its logical interval,
so concurrent sidecar writes cannot hide current truth through a forged close.
Each authorized Space/state partition uses an index-backed exclusive order-key seek and fixed-size
scan batches before a canonical merge, so a page no longer reconstructs non-Ask conversation
events. Every considered base/terminal version is revalidated against its canonical source
envelope before it can be included or excluded. The first page still freezes every selected Space
boundary; the AEAD continuation confidentially binds those boundaries and the canonical
cross-Space order, while a shared one-Space conversation snapshot uses the same projection.
Responses use logarithmic prefix shaping and fail `RESOURCE_EXHAUSTED` when either the boundary map
alone cannot fit or no one-row page plus continuation can make progress. Migration backfills only
from canonical `ask.*` envelopes, and startup recomputes the
full projection and pins its indexes and immutable update/delete triggers. Historical interval
filtering is accelerated by the schema-v75 temporal projection described below.

Schema v74 appends immutable per-Space and Host-wide count/digest witnesses after every Ask
raise/resolution. Each later Ask transition first proves that the bounded capacity set still
matches both witnesses, preventing a live deletion in one Space from laundering either omitted
query truth or the Host-wide cap through a write in another Space. A PENDING-only query whose
boundary equals the canonical Space-ledger tail reads at most
`max_pending_asks_per_space` capacity rows in one WAL snapshot, proves the per-Space witness,
validates every current Ask and canonical raised/terminal version, then applies the same UTF-8
tuple continuation. This bounds the normal fresh badge path by the configured pending cap.

Schema v75 appends an immutable canonical dyadic membership cover when an Ask resolves. The
pending version covers `[raised_seq, resolved_seq)` and the terminal version covers
`[resolved_seq, 2^64)` as disjoint aligned power-of-two blocks. For an arbitrary frozen H2
boundary, each requested state probes the 65 ancestor blocks containing that uint64 sequence,
tuple-seeks at most `limit` membership rows from each block before point-reading any Ask version,
and merges them with unresolved PENDING truth from the schema-v74 witnessed capacity set. Total
candidate work is bounded by
`65 * requested_states * limit + max_pending_asks_per_space`, independent of retained Ask
history. Migration derives memberships only from canonical resolution envelopes. Startup pins
the strict table, foreign key, and immutable triggers and recomputes its exact contents; runtime
validates each selected membership, Ask version, canonical source envelope, and interval block.
Thus shared snapshots, mixed/terminal filters, and continuations whose boundary is no longer the
ledger tail no longer depend on a retained-history scan.

This is not a production `core.asks/1` claim. The private Work Grant repository now also resolves its
fixed five-option approval Ask with exact replay/arbitration and equality/startup expiry, but it
accepts only an already-verified step-up receipt and is not routed through the generic service.
Schema v61 now enforces the negotiated per-Space and host-wide pending-Ask limits centrally for
every ledger producer, rolls an over-cap raise back atomically, backfills retained pending state,
and audits its exact projection and configured bounds at startup. Router construction requires
the advertised Ask limits—including page size—to equal those enforced by the repository. The
production constructor still rejects `core.asks/1`; only a branded test factory reaches the
incomplete advertised surface. The source-first Grant proof coordinator is now the Router's
dedicated Grant-answer owner
behind the production fence; exact committed replay precedes source/security access, and fresh
answers preserve coordinator-owned step-up and lazy Grant allocation. `core.asks/1` remains
unadvertised until complete capability construction and reachability are proven; `core.grants/1`
and Grant-audit delivery remain independently fenced.

The Router now recognizes generated `RaiseAsk` and `CancelAsk` behind that branded incomplete
test boundary and delegates them only through an explicit runtime mutation controller. It performs
Space-scoped write authorization before controller access, derives every actor coordinate from the
authenticated session, allocates Ask identity lazily inside the controller, and maps capacity and
transient runtime failure without exposing storage internals. Schema v67 provides the concrete
wire owner only for ordinary QUESTION/CONFIRMATION/INPUT `FORK_RESUME` Asks. Its immutable journal
binds Space, Thread, raising Principal/Participant, accepting session/Client provenance, canonical
Raise identity/digest, and the raised sequence. Raise, Answer, Cancel, equality expiry, startup
materialization, and live recovered timers use atomic Ask/idempotency/Attention transactions;
owner-based Answer dispatch cannot fall into the Agent-Turn Worker lane. Because a
`FORK_RESUME` answer is consumed by a future run, its lossless Space-ledger terminal event is the
delivery contract rather than a fabricated live-session outbox. `IN_PLACE` and controller-owned
Budget, Grant, and Autonomy shapes remain rejected here.

Spec 05 now owns the generated private Agent-Turn handshake that makes this delivery implementable.
The Worker can propose only bounded question/confirmation/input content; it cannot declare Ask
identity, topology, attribution, timestamps, or commit mode. The Host raises and binds the pending
Ask before moving the exact session to `WAITING_ASK`, withholds the correlated response, and later
returns only an inert prepared resolution. The Ask becomes terminal and the session can return to
`RUNNING` only after the exact generation acknowledges the delivery digest; the Worker resumes
only after the Host's final response. The production coordinator rejects those additive exchange
arms until the durable binding and two-phase journal land, so generated shape is not confused with
runtime completeness.

Schema v62 provides the immutable raise-time binding and one-live-Ask session projection. Schema
v63 adds immutable prepared-delivery and acknowledgement-receipt journals: preparation remains
fully inert, exact acknowledgement alone may publish an ordinary terminal Ask and restore
`RUNNING`, and both phases replay after restart. The ordinary interruption lane can preempt a
prepared result by cancelling the Ask and moving the exact session to `INTERRUPTING`; nonresumable
runtime loss cancels it as `agent_detached` before Turn failure, while resumable provider disconnect
cancels it before preserving the Turn in `DISCONNECTED`. Timeout preparation is accepted only at or
after the Host-derived deadline and must apply exactly the declared default policy. The coordinator
remains fenced until durable answer/default/expiry arbitration and delivery,
Budget/accounting waiting cutoffs, and AgentSession activity projection are complete.

Schema v64 implements the trusted `session_lost` recovery boundary without scanning SQLite as
proof of death. Before constructing the router or its first Attention epoch, the Host coordinator
enumerates exact active `IN_PLACE` Agent-Turn Ask bindings and obtains a positive, privately
branded native absence proof for each exact Worker generation. The winning transaction emits the
ordinary actorless `ask.resolved`, removes pending ownership, advances Attention, and reconciles
the dead runtime to either failed nonresumable execution or disconnected persistent recovery.
`FORK_RESUME` controller Asks are outside this active-session index and remain pending. Missing,
active, mismatched, or unavailable proof leaves durable state unchanged and keeps the pre-presence
gate closed. An immutable session-loss receipt is required for every such terminal Ask and is
reconstructed on restart.

Ordinary QUESTION/CONFIRMATION/INPUT answers now enter an asynchronous runtime-controller seam
instead of falling through the Budget resolver. The Router authorizes the Ask's Space, requires a
different admitted human participant, derives all actor identity from the authenticated session,
and forwards the request cancellation signal. Synchronous dispatch stays unavailable, preserving
the requirement that the one public round trip returns only final post-runtime-acknowledgement Ask
truth. The Agent-Turn preparation primitive also rejects human answers at deadline equality or
later; due work must use the actorless timeout/default outcome. Production remains fenced until the
durable answer/timeout source arbiter and delivery driver are complete.

Schema v65 implements the source arbiter. Every prepared Agent-Turn outcome has exactly one
immutable source: authenticated public answer, actorless timeout/default, or explicit legacy
provenance for a retained v64 preparation; the still-fenced low-level primitive uses a distinct
internal source. Public source identity includes the exact Principal,
method, idempotency key, canonical request, accepting session, Participant, and optional Client;
timeout identity binds the exact expiry schedule. The source and inert preparation are one
transaction. Same-key replay joins it, a different-key answer or timeout observes the same
preparation, and only the source key receives success after exact Worker acknowledgement commits
both final Ask truth and its public replay record. A stronger cancellation or trusted
`session_lost` winner leaves the source auditable but creates no public success.

The test-only Host coordinator now consumes that source as an exact two-round Worker handshake.
The canonical durable Ask UID wins over any fresh replay allocation, an existing preparation is
read before waiting, deadline equality publishes only the actorless timeout/default, and the next
ordinary Worker frame must be its exact acknowledgement. Public abort detaches without cancelling
shared delivery; acknowledgement that commits first still returns success; interruption or runtime
failure settles every waiter from terminal Ask truth. A narrow Router answer controller maps a
missing live delivery lane to retryable unavailability. Production capability construction remains
fenced pending AgentSession Attention activity.

Budget cap decreases and accounting overrun sibling suspensions now compose with an exact live
Agent-Turn Ask. Their cutoff transaction accepts `WAITING_ASK`, cancels that Ask as
`agent_detached`, removes its active owner, restores `RUNNING` for nonterminal settlement, and
stores the exact retired Ask UID on the interruption. A prepared public answer and late Worker
acknowledgement therefore lose to the already committed control rather than reviving the session.
The resulting ordinary `ask.resolved` fact and Attention sequence publish only after commit and
never on update/report replay. Budget response loss also remains recoverable: synchronous
coordinator adoption precedes the response, and replay schedules delivery from pending durable
supersession truth.
Accounting performs the same in-memory adoption for every consumed sibling before advancing the
triggering usage response. The Worker exchange rechecks interruption ownership after a prepared
answer wakes its wait, preventing either cutoff from delivering stale prepared Ask truth.

Schema v66 now implements the durable AgentSession activity projection. The Host preserves one
state-transition timestamp per session separately from general entity updates, maps
`STARTING/READY` to idle, `RUNNING/INTERRUPTING` to working, `WAITING_ASK` to waiting, and
`FAILED/DISCONNECTED` to disconnected; explicit `COMPLETED/ARCHIVED` sessions are absent.
`WAITING_ASK` carries only its exact active pending Ask. Subscriber Space-read visibility is
applied before derivation, active Thread counts use all visible source activities before caps, and
waiting/working/idle/disconnected precedence plus timestamp/uid tie-breaks makes selection stable.
Agent and activity caps report exact omitted counts; compatibility fields are emitted only when
the participant has exactly one source activity, not merely one surviving capped row. Fresh
lifecycle mutations sequence and publish after commit, while exact replay is silent. Production
capability activation remains a separate controller/composition step.

Recovered production composition now binds ordinary QUESTION/CONFIRMATION/INPUT answers to the
exact long-lived Worker coordinator that owns their active generation, timeout, interruption, and
startup recovery. The Worker Ask lane has a production module-branded Host UID allocator; missing
lane, repository mismatch, or a conflicting answer controller prevents Router/listener exposure.
Grant-approval answer routing is composed separately through the exact durable Principal
coordinator after startup recovery, with same-ledger/security/Host proof and no generic Router
proof-verifier shortcut.

Schema v67 adds the separately owned durable wire lane. Recovered composition requires the exact
repository-owned `DurableWireAskController`, re-arms every pending deadline before Router/listener
exposure, and rejects split ownership. Startup resolves every already-due wire Ask before any read
surface can observe it. This clears concrete wire Raise/Cancel ownership without expanding the
Worker or Grant lanes. The single `core.asks/1` offer remains fenced pending complete capability
construction/reachability proof and the packaged production composition root; the Grant-audit
stream remains an independent `core.grants/1` blocker.

The async Host composition primitive now closes the startup ordering dependency without activating
that capability. It rejects a Worker coordinator bound to any other repository, awaits trusted
lost-Ask recovery, re-arms durable interruptions, and only then creates the Router-owned Attention
epoch and loopback listener. Failure before either recovery phase completes leaves both public
surfaces unexposed. The current packaged native runtime has no public Router composition root; a
future activation must enter through this primitive rather than constructing a Router directly.

---

## 6. Disposition matrix (charter §5 traceability)

### 6.1 `agent_presence_service.proto`

| v2 item | Disposition | v3 |
|---|---|---|
| `AgentProvider` enum (CLAUDE/CODEX/OPENCODE — **GEMINI already missing**: a closed provider enum was stale within one release cycle) | **redesign** | agent identity is `participant_uid` (spec 02 §5.3); the runtime binding is spec 05's, where providers are open `provider_ref` strings (02-N4), not enum law |
| `AgentWaitStatus.QUESTION / PLAN / PERMISSION` | redesign | structured waits become Asks: `QUESTION` (plan review = question with options), `APPROVAL` (spec 07); presence shows `WAITING_ASK` + `pending_ask_uid` |
| `AgentWaitStatus.TURN_END` | **redesign — not an ask** | spec 04 `turn.completed` + read cursor drive "your move"; presence shows `IDLE` (§2) |
| `AgentWaitStatus.WORKING` / `IDLE_DEAD` | carry | `AGENT_PRESENCE_STATE_WORKING` / `_DISCONNECTED` |
| `AgentWaitOption { label, description }` | carry, hardened | `AskOption` + `option_key`, bounds, `destructive` hint |
| `AgentPresenceRow.key` (`"<provider>:<session_id>"`) | **drop** | row keyed `participant_uid`; answers target `ask_uid` — no composite string ids (02-N1) |
| `.provider` / `.session_id` | redesign / rename | provider via participant → agent → spec 05 binding (`provider_ref`); session becomes `provider_session_ref` (02-N4) |
| `.cwd` | **drop** | the cwd-heuristic space match is dead: asks and presence rows carry `space_uid`/`turn_uid`/`dispatch_uid` directly |
| `.status` | redesign | `AgentPresenceState` + `pending_ask_uid` |
| `.summary` / `.options` | redesign | `Ask.prompt` (bounded, notification-facing) / `Ask.options` |
| `.hash` + `AnswerAgentRequest.expected_hash` | **drop** | asks are immutable; supersession = cancel + new `ask_uid` (§4.1.3) — identity does dedup's job |
| `.at` (double fractional epoch ms) / `.live` | redesign | `google.protobuf.Timestamp` fields (02-N6) / `DISCONNECTED` state (liveness is a state, not a bool beside a status) |
| `ListActiveAgentsRequest/Response` (`api_version`, provider filter, `include_inactive`, `limit`, `generated_at`) + `SubscribeAgentPresenceRequest.include_initial_snapshot` | redesign | presence is stream-first; snapshot arrives on subscribe (spec 03 §4.5.4, subsuming `include_initial_snapshot`). `api_version` dropped (invariant 2); provider filter dropped with the enum; `include_inactive` → full set always (filtering is the client's) |
| `AgentPresenceSnapshot` (full set per push, no seq) | **carry, broadened** | `AttentionSnapshot` on `STREAM_KIND_ATTENTION` — v2's full-set instinct becomes a host-wide, subscriber-personalized attention projection (spec 03 §6) |
| `AnswerAgentRequest.key` | redesign | `AnswerAskRequest.ask_uid` |
| `.option_index` (`-1` sentinel) + `.option_label` (dual addressing) | **redesign** | single `selected_option_key` (02-N9; the sentinel bug and the ambiguous dual path both die) |
| `.text` / `.idempotency_key` | carry | `AnswerAskRequest.text` gated by `allows_free_text` / same field, now with specified replay semantics (§4.3.3) |
| `AnswerDeliveryMode` (**docs carried nearly verbatim — the honesty doctrine was right**) | carry, narrowed | `AnswerCommitMode` `IN_PLACE`/`FORK_RESUME`, declared at raise + actual recorded in `AskAnswer.committed_mode`; `READ_ONLY` dropped (unanswerable rows are presence-only, never asks) |
| `AnswerAgentResponse.ok` + `.error` (ErrorInfo) / `.delivered_answer` / `.agent` | redesign | one error model (spec 01 §7); success returns the resolved `Ask` — the resolution *is* the echo, and presence updates independently rather than riding the response |

### 6.2 `feedback_types.proto`

| v2 item | Disposition | v3 |
|---|---|---|
| `FeedbackCategory.PERMISSION` / `SECURITY` | redesign | `ASK_KIND_APPROVAL` with spec 07 `ApprovalDetail` (grant prompts reuse Ask — seam §4.10/spec 07) |
| `.BUDGET` | carry | `ASK_KIND_BUDGET` + `BudgetDetail` (P3; spec 04 dispatch hook raises it; detail message owned by spec 10, pending) |
| `.HIGH_IMPACT` / `.AMBIGUITY` | carry | `ASK_KIND_CONFIRMATION` / `ASK_KIND_QUESTION` |
| `.CONFLICT` | redesign | a question raised by whichever agent (or spec 04 dispatch coordinator) surfaces the disagreement; no dedicated kind — options carry the competing positions |
| `FeedbackStatus` (PENDING/RESOLVED/EXPIRED) | carry | `AskState` (+ `CANCELLED`, which v2 lacked — a dead agent left feedback pending forever) |
| `FeedbackResponseType.APPROVE / REJECT` | redesign | plain options with `option_key`s on an approval ask — no parallel verb enum to drift from the options |
| `.REVISE` | redesign | option + `text` ("approve with changes" is an option; the changes are the free text); `modifications` Struct dropped (invariant 4) |
| `.DEFER` | **drop** | deferral is not a resolution — the ask stays `PENDING`; snoozing a notification is client behavior, escalation is §4.9 |
| `FeedbackRequest.feedback_id` | rename | `ask_uid` (already so dispositioned in spec 02 §7) |
| `.space_id` / `.agent_id` / `.turn_id` | carry (the linkage v2's *other* channel lacked) | `space_uid` / `asking_participant_uid` / `turn_uid` (+ new `dispatch_uid`) |
| `.prompt` | carry | `Ask.prompt` + `Ask.body` split (bounded head for pushes, long form for the app) |
| `.context` (Struct) | redesign | typed `detail` oneof; Struct survives only inside the namespaced, capability-gated `ExtensionDetail` (invariant 4) |
| `.options` (repeated string) | redesign | `AskOption` (key + label + description + destructive) |
| `.has_default_action` + `.timeout_seconds` (`0 = forever`) | redesign | `default_option_key` + optional `timeout_ms` + explicit `AskExpiryBehavior` (02-N7/N9) |
| `.created_at` / `.expires_at` | carry | same, host-computed |
| `FeedbackResponse.selected_option` (`-1` sentinel) | redesign | `selected_option_key` |
| `.message` / `.responded_at` | carry | `AskAnswer.text` / `AskResolution.resolved_at` |
| — (v2 had no answer attribution at all) | **new** | `answering_participant_uid` + `answering_client_uid` |

### 6.3 Approval events (`events.ts:59–60`, TS-only)

| v2 item | Disposition | v3 |
|---|---|---|
| `approval.requested { requestId, agentId, description, options: string[], context? }` | **redesign** | `ask.raised` carrying a full typed `Ask` (`kind: APPROVAL`), in proto, on the lossless Space-ledger stream — the channel that was never in any schema now is |
| `approval.resolved { requestId, response: string, agentId? }` | redesign | `ask.resolved` with a structured, attributed `AskResolution` (v2's bare `response` string couldn't say who, from where, or how it was delivered) |
| `SpaceStatePayload.pendingFeedback` (count, third bookkeeping of the same state) | drop | derivable: presence `pending_asks` filtered by space, or `ListAsks` |
| `AgentActivityState.needs_feedback` | redesign | `AGENT_PRESENCE_STATE_WAITING_ASK` (presence), aligned with spec 04's turn states |

---

## 7. Open questions (for review)

1. **Space-less asks — resolved 2026-07-10.** Asks stay Space-scoped so their history has one
   causal ledger. Pairing is a spec 09 ceremony, not an agent Ask. Pre-import bundle trust is a
   local authenticated confirmation before the import RPC; after a destination Space exists,
   subsequent import decisions may use ordinary Asks. No host-global Ask stream is introduced.
2. **Multi-select.** `AskAnswer` is single-option + text; `repeated selected_option_keys`
   is a wire-compatible later addition. Deferred until a real asker needs it.
3. **`RaiseAsk` exposure in v1.** *Resolved 2026-07-08:* v1 asks are raised by
   host-executed activity; a client-invoked `RaiseAsk` requires a write-level `core.asks/1`
   grant on the target space and in-space, non-terminal turn/dispatch references (§4.1.1,
   §4.10).
4. **Participant directory.** Presence/ask rendering needs display names for
   `participant_uid`s; no spec owns a `ListParticipants` RPC yet (spec 02 owns the entity,
   not the query). Proposed: spec 04, alongside the space roster.

---

*End of draft. Review cycle: one pass with the user, then versioned (charter §9.3).*
