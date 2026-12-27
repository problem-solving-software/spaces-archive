<!-- planning_classification: reference -->
<!-- planning_last_reviewed: 2026-07-14 -->

> **DRAFT — spec 03 of the Spaceskit protocol rewrite (P1). Not yet reviewed. Binding
> context: `../CHARTER.md` (invariants 3, 4, 9; decisions D1–D8).**

# Spec 03 — Events & Streaming

This spec defines the **one streaming model** (charter invariant 3) that every subscribable
surface of the protocol uses: Space-ledger events, presence, terminal output, board events, grant
audit, voice. It defines stream identity, sequence numbers, subscription and resume, replay,
gap signaling, delivery classes, the event envelope, ordering guarantees, and the client
cold-start handshake. It does **not** define the domain payloads that ride inside the
envelope — those belong to their domain specs (04 turns, 05 terminals, 06 presence, 07
grants, 08 boards, 12 voice). Transport framing (how these messages ride the WebSocket) is
spec 01; this spec is transport-independent above the requirement that the transport
preserve per-connection message order.

Package: `spaces.v1` (charter D1).

---

## 1. Motivation

spaceskit.v2 grew **five independent streaming conventions**, none of which can resume after
a disconnect on the chat path. All five are verified in the current codebase:

1. **`EventStreamService` / `TraceEventEnvelope`**
   (`proto/proto/spaceskit/v2/event_stream.proto`): server-stream of envelopes with a
   41-value `TraceEventType` enum and an untyped `google.protobuf.Struct` payload. **No
   sequence number at all.** History is count-based (`include_historical` +
   `max_history`) — a reconnecting client cannot say "give me what I missed," only "give
   me the last N and I'll guess."

2. **The real WS turn stream** (`gateway/packages/server/src/protocol/events.ts`,
   `gateway-event-broadcaster.ts`, `subscription-protocol.ts`): `TurnStreamPayload` carries
   a `seq` scoped per `(turn, agent)`, assigned from an **in-memory counter that resets on
   gateway restart**. The subscribe payload is just `{ spaceUids }` — no resume point, no
   replay, no gap signal. A dropped WS during a streaming turn loses deltas silently; the
   client's only recovery is a full ledger refetch and a heuristic splice.

3. **`ConciergeCallService`** (`concierge_call_service.proto`): unary-poll — the client
   appends audio and each response returns `repeated ConciergeCallEvent events`, ordered by
   a per-call `int32 sequence`. A third sequencing scheme, a third integer width, and no
   subscription at all.

4. **`SpeechService`** (`speech_service.proto`): bidirectional stream whose chunks carry
   `int64 sequence_no` — a fourth scheme — with no resume and no drop policy.

5. **`AgentPresenceService`** (`agent_presence_service.proto`): pushes the **full current
   snapshot on every change** (`AgentPresenceSnapshot` carries the whole set "so a late
   subscriber is always consistent"). No sequence at all; correctness rests on last-write-
   wins over an ordered transport, undocumented.

Meanwhile the app-v2 plan's terminal design (Workstream A, now absorbed into spec 05)
independently invented the *right* pattern: `seq` (monotonic resume key),
`SubscribeTerminal(resume_from_seq)`, bounded per-subscriber queues with drop-oldest, and a
`STREAM_GAP { next_seq }` event for overflow recovery. **This spec generalizes that pattern
into the single model everything uses**, so the app's `TimelineStore` reducer, the terminal
view, the presence strip, and the voice session all consume one machinery with three
documented delivery classes instead of five accidental ones.

---

## 2. Concepts

### 2.1 Stream

A **stream** is an ordered sequence of events about one resource. A stream is identified by
the pair:

```
(scope_uid, stream_kind)
```

- `scope_uid` — the uid of the resource the stream is about (`space_uid` for the Space ledger,
  `terminal_uid` for terminal output, `host_uid` for presence and grant audit, `call_uid`
  for voice, `agent_session_uid` for the bounded provider-client diagnostic feed). Uid rules are
  spec 02's naming law.
- `stream_kind` — a closed enum defined in this spec (§4.2). New kinds are added by
  revising this registry; domain specs MUST NOT invent kinds out of band.

There is no separate `stream_uid`. The pair is the identity; it is stable across host
restarts for as long as the scope resource exists. If the scope resource is destroyed and
recreated, that is a **new stream** (the new resource has a new uid).

### 2.2 Stream class

Every stream kind belongs to exactly one **delivery class**, fixed by this spec (charter
invariant 9). The class is repeated as typed capability metadata so clients can validate a Host's
offer, but it is not negotiated and cannot vary by Host, capability grant, session, or subscriber:

| Class | Guarantee | Storage | Overflow behavior | Resume |
|---|---|---|---|---|
| **lossless** | every event delivered exactly once per subscription, in order | durable ledger (survives restart) | never drops; replays from ledger | exact, from any retained seq |
| **lossy** | recent events delivered in order; older events may be dropped | bounded ring buffer (+ optional durable spill) | drop-oldest + explicit `StreamGap` | best-effort within the ring |
| **snapshot** | latest full state delivered; intermediate states may be skipped | none required (state is derivable) | conflation — newer snapshot replaces queued older one | meaningless; subscribe always yields current state |

Lossless is for streams where the events *are* the record (Space ledger, grant audit).
Lossy is for streams where events are a live feed of something inherently unbounded and
partially recoverable elsewhere or not worth recovering (terminal bytes, voice audio,
privacy-redacted provider-client diagnostics).
Snapshot is for streams that describe *current state*, where a missed intermediate state
is not information loss (presence). §5.6 justifies snapshot as a distinct class.

The fixed registry is:

| Stream kind | Class | Permitted retention mode |
|---|---|---|
| `STREAM_KIND_SPACE_LEDGER` | lossless | complete history, or bounded only with the spec-04 H2 snapshot recovery contract; the reference Host retains complete history |
| `STREAM_KIND_GRANT_AUDIT` | lossless | complete history (spec 07 forbids retention gaps) |
| `STREAM_KIND_BOARD_EVENTS` | lossless | complete history, or bounded with the spec-08 H2 snapshot recovery contract |
| `STREAM_KIND_TERMINAL_OUTPUT` | lossy | bounded |
| `STREAM_KIND_VOICE_AUDIO` | lossy | bounded |
| `STREAM_KIND_ATTENTION` | snapshot | current snapshot |
| `STREAM_KIND_MEMORY_EVENTS` | lossless | complete history, or bounded with the spec-11 H2 snapshot recovery contract |
| `STREAM_KIND_TRANSFER` | lossless | complete history while the transfer scope remains addressable |
| `STREAM_KIND_PROVIDER_CLIENT` | lossy | bounded |

A finite-retention lossless declaration is legal only where the owning domain supplies the named
H2 state-recovery RPC; otherwise it MUST declare complete history. No finite-retention choice turns
a lossless kind into lossy: compaction is announced only by the exact initial `RETENTION` gap and
the client reconstructs authoritative state through H2.

### 2.3 Sequence number (`seq`)

Every event on a stream carries a `uint64 seq`:

- `seq` starts at `1` and is **strictly monotonically increasing** within a stream.
- For **lossless** streams, seqs are **contiguous** (no holes ever exist in the ledger).
- For **lossy** streams, seqs are contiguous *as produced*; holes appear only on the
  consumer side and are always announced by a `StreamGap`.
- For **snapshot** streams, seqs order snapshots; skipped seqs mean skipped intermediate
  snapshots, which is the class's documented contract, not an error.
- `seq` values MUST never regress within the lifetime of a `scope_uid` — including across
  host restarts (§5.2). `0` is reserved (proto3 default; means "unset").
- Overflow is specified, if absurd: a host MUST NOT assign `2^64 − 1`; a stream reaching it
  ends permanently with `StreamEnd(reason: "seq_exhausted")`. Wraparound is forbidden.

### 2.4 Cursor

A client's **cursor** for a stream is the highest `seq` it has fully applied. Cursor storage is
keyed by `StreamRef`; for a subscriber-personalized stream, it is keyed by
`(principal_uid, StreamRef)`. Principal scoping does not create a new stream or seq space — it
prevents one principal from treating another principal's differently filtered payload at the same
seq as already applied. A cursor MUST NOT be reused after authenticating as another principal.
The single client-side rule, for every class:

> **cursor = max(seq) over all envelopes received**, including gap frames (§4.4).

The cursor is the only state a client needs to resume.

### 2.5 Resume

Resuming means subscribing with `resume_from_seq = cursor + 1`. The host replays retained
events from that point, then continues live, with no seam visible to the client. Where the
requested point is no longer retained, the host says so explicitly with a `StreamGap` —
it never silently skips.

---

## 3. Wire messages (proto sketch)

Notation only — the normative schemas live in the spec repo's `proto/` tree. Transport
binding (WS frames, proto-JSON mapping) is spec 01.

```proto
syntax = "proto3";
package spaces.v1;

import "google/protobuf/timestamp.proto";
import "google/protobuf/struct.proto";
import "google/protobuf/duration.proto";

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

enum StreamKind {
  STREAM_KIND_UNSPECIFIED = 0;
  STREAM_KIND_SPACE_LEDGER = 1;     // lossless — scope: space_uid   (spec 04)
  STREAM_KIND_GRANT_AUDIT = 2;      // lossless — scope: host_uid    (spec 07)
  STREAM_KIND_BOARD_EVENTS = 3;     // lossless — scope: space_uid   (spec 08, profile;
                                    //   historical name, no Board entity)
  STREAM_KIND_TERMINAL_OUTPUT = 4;  // lossy    — scope: terminal_uid (spec 05, profile)
  STREAM_KIND_VOICE_AUDIO = 5;      // lossy    — scope: call_uid    (spec 12, profile)
  STREAM_KIND_ATTENTION = 6;        // snapshot — scope: host_uid    (spec 06)
  STREAM_KIND_MEMORY_EVENTS = 7;    // lossless — scope: space_uid   (spec 11)
  STREAM_KIND_TRANSFER = 8;         // lossless — scope: transfer_uid (spec 11; chunked
                                    //   content transfer, retention = transfer lifetime)
  STREAM_KIND_PROVIDER_CLIENT = 9;  // lossy — scope: agent_session_uid (spec 05, profile)
}
// Note on TRANSFER: transfer scopes (`trf_`) are deliberately short-lived entities
// (spec 11 §5.3) — the stream ends with the transfer; §2.1's rule that a destroyed
// scope means a dead stream is the normal case here, not an edge case. Stream kinds
// MAY define retention bound to the scope entity's lifecycle: a completed transfer
// stays replayable (§4.1.2) until the transfer entity is garbage-collected
// (host-declared retention, spec 11 §5.3.3).

enum StreamDeliveryClass {
  STREAM_DELIVERY_CLASS_UNSPECIFIED = 0;
  STREAM_DELIVERY_CLASS_LOSSLESS = 1;
  STREAM_DELIVERY_CLASS_LOSSY = 2;
  STREAM_DELIVERY_CLASS_SNAPSHOT = 3;
}

enum StreamRetentionMode {
  STREAM_RETENTION_MODE_UNSPECIFIED = 0;
  STREAM_RETENTION_MODE_COMPLETE_HISTORY = 1;
  STREAM_RETENTION_MODE_BOUNDED = 2;
  STREAM_RETENTION_MODE_CURRENT_SNAPSHOT = 3;
}

// Per-kind minimum retention guarantee published at handshake. For bounded retention,
// every populated minimum is cumulative: an event remains replayable while any published
// minimum still requires it. Zero means that dimension is not claimed; at least one bounded
// minimum MUST be nonzero. Hosts MAY retain more, never less.
message StreamRetentionFloor {
  StreamRetentionMode mode = 1;
  uint64 minimum_events = 2;
  uint64 minimum_bytes = 3;
  google.protobuf.Duration minimum_age = 4;
}

// Appears exactly once under the Capability that gates `kind` (spec 01 §5.2).
// Queue bounds are fixed for the session; overflow occurs before adding an envelope that
// would exceed either nonzero bound. Snapshot max_queue_events MUST equal 1.
message StreamCapability {
  StreamKind kind = 1;
  StreamDeliveryClass delivery_class = 2;
  StreamRetentionFloor retention_floor = 3;
  uint32 max_queue_events = 4;
  uint64 max_queue_bytes = 5;
}

message StreamRef {
  string scope_uid = 1;
  StreamKind kind = 2;
}

// ---------------------------------------------------------------------------
// Subscription
// ---------------------------------------------------------------------------

message StreamSelector {
  StreamRef stream = 1;
  // Where to start. Exactly one; if none set, FROM_NOW is implied.
  oneof start {
    uint64 resume_from_seq = 2;  // deliver events with seq >= this value
    bool from_now = 3;           // live only; ack tells the client the high-water mark
    bool from_earliest = 4;      // replay from the current retention floor
  }
}

message SubscribeRequest {
  // One subscription may multiplex many streams; each envelope self-identifies.
  repeated StreamSelector streams = 1;
}

// Compatibility message retained because Gate 1 published it before the service seam was added.
// New wire calls return SubscribeResponse; this message is not an RPC output.
message SubscribeAck {
  message StreamAck {
    StreamRef stream = 1;
    bool accepted = 2;
    // High-water mark at the instant the subscription became active: the seq of
    // the last event that exists on this stream. Every event with seq > last_seq
    // is guaranteed to be delivered on this subscription (per class semantics).
    // THE load-bearing high-water field for the cold-start handshake (§4.6).
    uint64 last_seq = 3;
    Error error = 4;             // set when accepted = false (spec 01 error model)
    // Lowest seq replayable at this atomic subscription boundary. Zero iff last_seq is
    // zero; last_seq + 1 means no historical envelope is retained. For CURRENT_SNAPSHOT
    // it equals last_seq and denotes the current full snapshot, not delta replay.
    uint64 retention_floor_seq = 5;
  }
  repeated StreamAck streams = 1;
}

message SubscribeResponse {
  repeated SubscribeAck.StreamAck streams = 1;
}

message UnsubscribeRequest {
  repeated StreamRef streams = 1;
}

message UnsubscribeResponse {}

service StreamControlService {
  rpc Subscribe(SubscribeRequest) returns (SubscribeResponse);
  rpc Unsubscribe(UnsubscribeRequest) returns (UnsubscribeResponse);
}

// ---------------------------------------------------------------------------
// The envelope — the ONLY shape events are delivered in
// ---------------------------------------------------------------------------

message EventEnvelope {
  StreamRef stream = 1;
  uint64 seq = 2;
  google.protobuf.Timestamp emitted_at = 3;
  // Attribution (charter D5): present when a Participant caused the event. Host-system/control
  // facts and spec 11's closed transactionally synthesized Bundle-restoration facts omit it.
  optional string participant_uid = 4;

  oneof event {
    // Control frames — defined here, in every stream kind's vocabulary.
    StreamGap gap = 10;
    StreamEnd end = 11;

    // Domain payloads — one arm per stream kind, DEFINED IN THE DOMAIN SPECS.
    SpaceLedgerEvent ledger = 20;    // spec 04: Threads, turns, dispatches, asks, annotations
    AttentionSnapshot attention = 21; // spec 06: presence + cross-Space attention projection
    TerminalEvent terminal = 22;     // spec 05 (bytes data — raw, never base64 strings)
    GrantAuditEvent grant_audit = 23; // spec 07
    BoardEvent board = 24;           // spec 08
    VoiceEvent voice = 25;           // spec 12
    MemoryEvent memory = 26;         // spec 11
    TransferChunk transfer = 27;     // spec 11 (text-frame chunk path; binary frames
                                     //   are the alternative encoding, spec 01 §4.7)
    ProviderClientEvent provider_client = 28; // spec 05; bounded/redacted diagnostic feed

    // The ONE documented Struct extension point (charter invariant 4):
    // namespaced third-party events, gated by capability discovery (spec 01).
    ExtensionEvent extension = 99;
  }
}

message ExtensionEvent {
  string extension_uri = 1;          // reverse-DNS or URL namespace
  google.protobuf.Struct payload = 2;
}
// Extension events are capability-bound: an extension_uri is only legal on a session
// whose handshake granted the matching extension capability (spec 01 §5.2), and that
// capability declaration names the stream kinds the extension may appear on and its
// payload schema reference. Clients MUST drop (not apply) ExtensionEvents whose uri was
// not granted at handshake or that appear on an undeclared stream kind — this closes the
// injection path where a buggy/malicious host smuggles payloads into core streams under
// a plausible namespace. Cursor still advances (the envelope was delivered).

// ---------------------------------------------------------------------------
// Control frames
// ---------------------------------------------------------------------------

// Events [from_seq, to_seq] were produced but will not be delivered on this
// subscription. The envelope carrying a gap has envelope.seq == to_seq, so the
// single cursor rule (cursor = max seq seen) holds without special cases.
message StreamGap {
  uint64 from_seq = 1;   // first missing seq (inclusive)
  uint64 to_seq = 2;     // last missing seq (inclusive)
  GapReason reason = 3;

  enum GapReason {
    GAP_REASON_UNSPECIFIED = 0;
    GAP_REASON_SUBSCRIBER_OVERFLOW = 1;  // this subscriber was too slow (lossy class)
    GAP_REASON_RETENTION = 2;            // requested resume point older than retention floor
    GAP_REASON_PRODUCER_LOSS = 3;        // producer crashed with unflushed events (lossy class)
  }
}

// The stream is complete; no event with a higher seq will ever exist.
// (Terminal exited, call ended, space archived.) Distinct from unsubscribe
// and from transport loss — both of those leave the stream resumable.
message StreamEnd {
  string reason = 1;     // registry-coded string per 02-N15; values registered
                         // in the owning domain spec (e.g. "terminal_exited")
}
```

Notes:

- `SpaceLedgerEvent`, `AttentionSnapshot`, etc. are typed in their own specs (invariant
  4). This spec owns only the envelope, `seq`, control frames, and delivery semantics. The
  v2 41-value flat enum is retired; each family's vocabulary lives with its domain.
- No `api_version` field anywhere (invariant 2 — negotiated once at the handshake, spec 01).
- Binary data (terminal bytes, audio) is `bytes` in the domain payloads, never base64
  strings (invariant 4; v2's `assistant_audio_base64` is the anti-pattern).
- Domain snapshot/list RPCs (e.g. spec 04's `ListTurns`) MUST expose an `as_of_seq` per
  stream they materialize — required by the cold-start handshake (§4.6).

### 3.1 Capability and subscription metadata invariants

`StreamCapability` is policy metadata for one `StreamKind`; `StreamAck.retention_floor_seq` is the
scope-specific fact for one accepted subscription. They have deliberately different lifetimes:

1. `delivery_class` MUST equal the fixed §2.2 registry entry. `UNSPECIFIED` is invalid on the
   wire. `retention_floor.mode` MUST be permitted by the same registry row.
2. `COMPLETE_HISTORY` and `CURRENT_SNAPSHOT` MUST set all three minimum fields to zero.
   `BOUNDED` MUST set at least one of `minimum_events`, `minimum_bytes`, or `minimum_age` to a
   positive value. Every populated minimum is cumulative: an event MUST remain replayable while
   any declared minimum still covers it. Durations MUST be valid and nonnegative. A Host may
   retain more than declared, never less.
3. `max_queue_events` and `max_queue_bytes` MUST be nonzero; `max_queue_bytes` MUST be at least
   the session's `Limits.max_frame_bytes`, so one legal envelope always fits. Snapshot kinds MUST
   declare `max_queue_events == 1`. These values are fixed by the Host for the session and are not
   fields on `StreamSelector`.
4. For an accepted `StreamAck`, `last_seq` and `retention_floor_seq` are captured atomically.
   An empty stream reports both as zero. Otherwise `retention_floor_seq` is in
   `[1, last_seq + 1]`: it is the lowest seq replayable at acceptance, and `last_seq + 1` means
   no historical envelope remains. Complete-history streams report `1`; current-snapshot streams
   report `last_seq`. Rejected entries set both to zero and carry `error`.
5. The actual floor may advance between subscriptions as permitted compaction occurs, but it MUST
   continue to satisfy the capability's published minimum guarantee. The accepted replay range is
   pinned under §4.4.3b, so it cannot advance underneath an active replay.

---

## 4. Semantics

Key words MUST / MUST NOT / SHOULD / MAY per RFC 2119.

### 4.1 Stream identity and lifecycle

1. A host MUST accept a subscription for any `(scope_uid, stream_kind)` whose scope
   resource exists and whose kind it supports, subject to grants (spec 07). Unknown kinds
   and unauthorized scopes MUST be rejected in the `SubscribeResponse` with a registry-coded
   `Error` (invariant 5), not by dropping the subscription silently.
2. A stream ends only with `StreamEnd`. After `StreamEnd`, resume requests for seqs
   ≤ the end seq MUST still work within retention (a client may replay a finished
   terminal's retained scrollback); the host then re-emits `StreamEnd`.
3. One connection MAY hold subscriptions to many streams; one stream MAY have many
   subscribers. Subscriptions are per-connection state and die with the connection —
   resume is how continuity is achieved, not server-side session resurrection.
4. `Unsubscribe` validates the whole structurally malformed request before changing state.
   Otherwise every named current-or-absent subscription is removed idempotently. Success means no
   event for those refs may be emitted after the correlated `UnsubscribeResponse`; frames already
   sent before that response are unaffected.
5. `SubscribeRequest.streams` MUST be non-empty and contain each `StreamRef` at most once; response
   entries are one-for-one in selector order. Selecting `from_now = false` or
   `from_earliest = false` is malformed; an unset start arm alone implies `from_now`. A selector
   for an already-active ref receives per-stream `ALREADY_EXISTS` and leaves the existing
   subscription unchanged. If the distinct new selector count would exceed
   `limits.max_subscriptions`, every otherwise-new selector in that request receives retryable
   `RESOURCE_EXHAUSTED` and no new subscription is installed; unrelated existing subscriptions
   remain intact. `UnsubscribeRequest.streams` is likewise non-empty and duplicate-free, with
   structural failure applying to the whole batch before removal.

### 4.2 Sequence assignment and durability

1. The host MUST assign `seq` values that are strictly increasing per stream and MUST
   never reuse or regress a seq within the lifetime of the `scope_uid` — **including
   across host restarts**.
2. **Lossless streams:** the seq MUST be assigned in the same durable write as the event
   itself (same SQLite transaction, in the reference host). There is no event without a
   durable seq and no seq without a durable event. Restart durability follows from the
   ledger. *(This kills v2's in-memory `streamSeqCounter` in
   `gateway-event-broadcaster.ts`, which resets to 0 on every restart.)*
3. **Lossy streams:** if the producing resource cannot survive a restart (a PTY dies with
   the host), the host MUST emit `StreamEnd` on recovery rather than continue the seq
   space. If the scope *does* survive restart, the host MUST persist a seq high-water
   mark often enough that post-restart assignment can resume strictly above it (e.g.
   persist a rounded-up watermark every N events; on recovery, start from watermark + N).
   Unflushed produced-but-lost events are announced with
   `StreamGap(reason = PRODUCER_LOSS)` whose range is exact and deterministic:
   `from_seq` = last durably-flushed seq + 1, `to_seq` = first post-restart seq − 1.
   Implementations MUST NOT announce differing ranges for the same crash.
4. **Snapshot streams:** same no-regress rule; since only the latest snapshot matters, a
   host MAY derive post-restart seqs from a persisted restart counter in the high bits.
   The mechanism is unspecified; the observable no-regress property is what conformance
   tests. A supported snapshot stream is never observably empty: the Host durably establishes
   its initial full snapshot at `seq = 1` before accepting the first subscription. A restart that
   can change ephemeral snapshot content (for example by discarding human-presence rows) advances
   the durable high-water before subscriptions reopen. Consequently an accepted current-snapshot
   subscription always reports `last_seq >= 1`, `retention_floor_seq == last_seq`, and can satisfy
   §4.5.4 without emitting an illegal sequence-zero envelope.

### 4.3 Ordering

1. **Per-stream total order:** within one stream, every subscriber observes events in
   strictly increasing seq order. The transport (spec 01) MUST be order-preserving per
   connection; the host MUST NOT interleave a stream's events out of order.
2. **Cross-stream: no guarantee.** Events on different streams — even two streams scoped
   to the same space — carry no relative ordering. Clients MUST NOT assume any. Where
   cross-stream causality matters, the domain spec embeds an explicit reference (e.g. a
   spec-04 turn event referencing a `terminal_uid` and a terminal-stream seq watermark).
3. Concurrency inside a space (multiple agents streaming at once) is serialized by the
   single Space-scoped ledger stream: one seq space, one total order. Thread and per-agent
   demultiplexing happens by payload fields (spec 04), not by separate seq spaces.
   *(v2 scoped seq per `(turn, agent)`, which made "what is the space's event order"
   unanswerable and forced the client to invent one.)*

### 4.4 Gaps

1. A host MUST emit `StreamGap` whenever it knows events were produced that this
   subscriber will not receive: subscriber overflow (lossy), resume below the retention
   floor (lossless/lossy retained-replay classes), producer loss (lossy). Snapshot conflation is
   not a gap: every subscription receives current full state under §4.5.4.
2. A gap envelope's `seq` MUST equal `gap.to_seq`, and the next delivered event MUST have
   `seq == gap.to_seq + 1` (or a further gap). This preserves the single cursor rule.
3. Gaps MUST be emitted **before** the first event that follows the hole — a client
   applying envelopes in arrival order therefore always knows, at apply time, whether
   its view is contiguous.
3a. `StreamAck.retention_floor_seq` is authoritative for an accepted complete-history or bounded
   replay boundary. If `resume_from_seq < retention_floor_seq`, the first envelope MUST be
   `StreamGap(RETENTION)` covering exactly
   `[resume_from_seq, retention_floor_seq - 1]`; delivery then starts at the floor when an
   envelope exists. `from_earliest` starts at the same floor without inventing a gap for history
   the client did not request. `from_now` starts live after the ack, except for the current-snapshot
   initial delivery in §4.5.4. `CURRENT_SNAPSHOT` never emits a retention gap; its floor identifies
   the current full snapshot that repairs all skipped intermediate state.
3b. **Replay is race-free against compaction:** the retention decision for a resume is
   made atomically at subscribe time. If `resume_from_seq` is within retention when the
   subscription is accepted, the host MUST pin that range until the replay completes —
   a `RETENTION` gap may only ever be the *first* envelope of a replay, never appear
   mid-replay because the host compacted underneath itself. (Mid-stream gaps remain legal
   only for the lossy-class reasons: `SUBSCRIBER_OVERFLOW`, `PRODUCER_LOSS`.)
4. On a **lossless** stream, `StreamGap` is permitted **only** with
   `reason = RETENTION`, and only if the host has an explicit, documented retention/
   compaction policy for that kind. The turn ledger and grant audit in the reference host
   retain everything; their conformance profile forbids gaps entirely.
5. Clients on a lossless stream that receive a RETENTION gap, and clients on any stream
   that want full state after a gap, recover via the cold-start handshake (§4.6) rather
   than by guessing.

### 4.5 Slow consumers (per class — charter invariant 9)

Every subscription has the fixed per-kind event and encoded-byte queue bounds published in its
granted `StreamCapability` (spec 01 §5.2). The Host applies the class behavior below before adding
an envelope that would exceed either bound. Bounds are not negotiated, subscriber-selected, or
silently enlarged for one class.

1. **Lossless:** the host MUST NOT drop events. On overflow it MUST fall back to
   ledger-driven catch-up: discard the in-memory queue, remember the Host delivery cursor (the
   highest sequence successfully handed to the ordered WebSocket), and when the socket drains,
   resume replay from that sequence plus one. This is distinct from the client cursor in §2.4;
   the protocol has no application-ack frame, so the Host cannot know what the client has durably
   applied. If the host cannot sustain the session at all it sends connection-level
   `Error(SLOW_CONSUMER, retryable = true)` and closes 4009; the client resumes from its own
   persisted cursor. Silent dropping and an invented per-stream Error envelope are forbidden.
   *(v2 ignored `ws.send` backpressure entirely.)*
2. **Lossy:** the host MUST drop oldest queued events first and MUST emit `StreamGap`
   (`SUBSCRIBER_OVERFLOW`) covering exactly the dropped range before the next delivered
   event. One slow subscriber MUST NOT affect other subscribers or the producer.
3. **Snapshot:** the host MUST conflate — the queue holds at most one pending snapshot;
   a newer one replaces it. No gap is ever emitted (skipping intermediate snapshots is
   the class contract). Seq still increases so the client can discard a stale snapshot
   that races a fresher one.
4. **Snapshot subscribe semantics (initial delivery):** on a snapshot stream, every
   subscription — regardless of start mode — is followed immediately by the current
   snapshot, re-emitted **at its existing seq**
   (`L = SubscribeResponse.streams[].last_seq`). This is an
   explicit, class-specific exception to H1's "> last_seq" rule (§4.6): for snapshot
   streams the ack guarantee reads `seq ≥ last_seq`. No ambiguity remains for the client:
   after the ack, the first envelope is always the current state. (Subsumes v2's
   `include_initial_snapshot` flag.)

### 4.6 The gap-free cold start (backfill + splice)

This is the handshake the app's `TimelineStore` reducer is built on. It MUST be possible,
for every lossless stream, to go from nothing to a live, provably complete view with no
missed and no duplicated event. The protocol makes it provable with two obligations:

- **(H1)** each `SubscribeResponse` stream result's `last_seq` and `retention_floor_seq` are the
  stream's atomic high-water and
  replay-floor marks at the instant the subscription became active. Every event with
  `seq > last_seq` will be delivered on this subscription; an accepted replay at or above the
  floor is pinned until it reaches live delivery.
- **(H2)** Every domain snapshot RPC that materializes a stream's state (spec 04
  `ListTurns`, spec 07 `ListGrants`, …) MUST return an `as_of_seq` per stream, and the
  returned state MUST be *exactly* the result of applying events `1..as_of_seq` — the
  host MUST compute the snapshot and its `as_of_seq` atomically against the same ledger.

**The handshake (client side):**

1. `StreamControlService.Subscribe(stream, from_now)` → receive the correlated
   `SubscribeResponse` before any event, with `last_seq = L` for that stream.
2. From now on, buffer every live envelope for the stream (do not apply yet).
3. Call the domain snapshot RPC → receive state + `as_of_seq = S`. By (H2) this state
   equals events `1..S` applied. Because the subscription was active first, `S ≥ L`.
4. Apply the snapshot. Set cursor = `S`.
5. Drain the buffer in order: **discard** envelopes with `seq ≤ S` (already inside the
   snapshot), **apply** envelopes with `seq > S`.
6. Go live: apply subsequent envelopes as they arrive.

**Why there is no race:** every event is either ≤ S (in the snapshot by H2) or > S
(delivered live by H1, since S ≥ L means seq > S ⇒ seq > L). The two sets partition the
stream exactly at S; step 5's discard rule dedupes the overlap `(L, S]`. Subscribing
*before* snapshotting is what makes this airtight — the reverse order leaves the window
between snapshot and subscribe uncovered, which is precisely v2's unfixable race.

**Worked example.** Space `spc_9f2`'s ledger stream has events 1..42.

| Step | Wire | Client state |
|---|---|---|
| 1 | `Subscribe(StreamRef{scope_uid: spc_9f2, kind: STREAM_KIND_SPACE_LEDGER}, from_now)` → ack `last_seq = 42` | buffering |
| 2 | agent keeps streaming: envelopes 43, 44 arrive | buffer = {43, 44} |
| 3 | `ListTurns(spc_9f2)` → turns + `as_of_seq = 43` (the ledger had committed 43 by the time the snapshot transaction ran) | — |
| 4 | apply snapshot | cursor = 43 |
| 5 | drain buffer: **discard 43** (≤ 43, already in snapshot), **apply 44** | cursor = 44 |
| 6 | envelope 45 arrives, applied | cursor = 45 |

Delta 43 is never applied twice; delta 44 is never lost — without heuristics, timestamps,
or content comparison. **Reconnect** is the cheap variant: skip the snapshot, subscribe
with `resume_from_seq = cursor + 1`; `retention_floor_seq` tells the client immediately whether
recovery UI will be needed, and the required first `RETENTION` gap advances the cursor over the
exact unavailable range before the client falls back to the full handshake above.

**Load discipline (reconnect storms):** one `SubscribeRequest` batches many streams
(spec 03 §3), and clients SHOULD subscribe to all needed streams in one request rather
than one connection round-trip each. Hosts under replay/snapshot pressure MAY admission-
control: reject *further* subscriptions or snapshot RPCs with `RESOURCE_EXHAUSTED` +
`retry_after` while honoring accepted ones — never accept-then-degrade. Combined with
spec 01 §8.5's jittered backoff, a mass reconnect turns into a paced replay queue instead
of a stampede.

### 4.7 Snapshot class justification (presence)

Presence gets a third class rather than being forced into lossless or lossy, because both
forcings are wrong:

- **Lossless is wasteful and misleading.** Presence is *derived, ephemeral* state (which
  agents are waiting, on what). Replaying Tuesday's wait-states is not recovery, it is
  disinformation — a resumed client must never render a stale "agent waiting" chip for a
  question answered hours ago. A ledger of presence flaps has no consumer.
- **Lossy is subtly wrong.** Drop-oldest over presence *deltas* breaks full-set
  consistency (drop an "agent left" delta and a ghost row lives forever); a gap frame
  would tell the client its state is broken without giving it the fix.

The snapshot class encodes what v2's `AgentPresenceSnapshot` did informally ("carries the
full current set so a late subscriber is always consistent") and adds what it lacked: a
seq for staleness ordering across reconnects, and a specified conflation policy under
backpressure. Domain specs SHOULD prefer lossless-with-small-state or lossy before
claiming snapshot class; the bar is "intermediate states carry no information" — presence
clears it, Space-ledger events never will.

### 4.8 Client obligations

1. Clients MUST track cursors per stream using the single cursor rule (§2.4), additionally keyed
   by the authenticated `principal_uid` for subscriber-personalized kinds, and MUST
   treat any envelope with `seq ≤ cursor` as a duplicate to discard (at-least-once
   delivery across reconnects is converted to exactly-once by the cursor).
2. Clients MUST apply envelopes in arrival order and MUST NOT reorder across a gap frame.
3. Unknown-event handling is class-aware, and the primary defense is upstream: **a host
   MUST NOT emit event types beyond the revision and capabilities negotiated at the
   handshake** (spec 01), so a conforming pair never produces unknown arms. If a client
   receives one anyway: on a **lossless** stream this is a protocol violation — silently
   skipping would discard a semantically required event forever, so the client MUST treat
   the subscription as failed and surface the error (it can resume after upgrading); on
   **lossy** and **snapshot** streams the client MAY skip the envelope and advance the
   cursor (missed lossy/snapshot events are within those classes' contracts).
4. Before opening streams, clients MUST validate each granted `StreamCapability` against §2.2 and
   §3.1. A missing declaration, class mismatch, invalid retention mode/floor, or zero/inconsistent
   queue bound is a protocol error. A client MUST NOT compensate by treating a lossless kind as
   lossy or accepting a weaker local default.

---

## 5. Conformance checklist

A host claiming spec 03 passes all of the following (the conformance suite, charter
invariant 11, encodes each as an executable test against any endpoint):

**Identity & envelope**
- [ ] C1. Every delivered event is an `EventEnvelope` with `stream`, nonzero `seq`,
      `emitted_at`; the payload is a typed `oneof` arm or a namespaced `ExtensionEvent`.
- [ ] C2. Subscribing to an unknown kind, nonexistent scope, or ungranted scope yields a
      per-stream error in `SubscribeResponse`; other streams in the same request are unaffected.
      The method is routed as `spaces.v1.StreamControlService.Subscribe` with exact generated Any
      input/output types and exactly one correlated response.

**Exact resume (no-dup / no-gap)** — the core property
- [ ] C3. Lossless: publish events 1..N; a client that disconnects after k and subscribes
      with `resume_from_seq = k+1` receives exactly k+1..N, in order, no duplicates, no
      holes, then continues live seamlessly. Verified for k = 0 (from_earliest), k = N,
      and arbitrary midpoints.
- [ ] C4. Lossy: same as C3 when k+1 is within the retained ring; when it is older, the
      accepted ack reports the atomic `retention_floor_seq`, the first envelope is
      `StreamGap(RETENTION)` covering exactly `[k+1, retention_floor_seq-1]`, and contiguous
      delivery begins at the floor. The floor continues to meet every published bounded-retention
      minimum while compaction runs.

**Restart durability**
- [ ] C5. Publish to a lossless stream; kill the host process ungracefully; restart;
      publish more. Seqs continue strictly increasing with no reuse, and a client
      resuming across the restart boundary passes C3. *(The v2 in-memory counter fails
      this by construction.)*
- [ ] C6. Lossy stream whose producer dies with the host (terminal): after restart, a
      resuming subscriber receives retained replay then `StreamEnd`, never a reused seq.

**Overflow → gap**
- [ ] C7. Lossy: separate stalls exceed the advertised event bound and encoded-byte bound by one.
      Each receives on drain `StreamGap(SUBSCRIBER_OVERFLOW)` whose `[from_seq, to_seq]` exactly
      matches the drop-oldest range, then the next event at `to_seq + 1`. A second, fast subscriber
      on the same stream observes no gap and no stall.
- [ ] C8. Lossless: the same stall produces zero drops — after drain the subscriber holds
      the complete contiguous sequence (via ledger catch-up), or the subscription is
      terminated with retryable `SLOW_CONSUMER` and a fresh resume from cursor passes C3.
- [ ] C9. Snapshot: under a stalled subscriber and rapid state changes, the subscriber
      receives on drain a single snapshot equal to current state, with seq greater than
      every previously received seq; no gap frame is ever emitted.

**Snapshot + subscribe race (cold start)**
- [ ] C10. With a writer continuously appending, a client running the §4.6 handshake ends
      with state identical to the ledger's — fuzzed across interleavings (snapshot taken
      before/among/after buffered live events), every event applied exactly once.
      The subscribe `Response` always precedes every newly accepted stream event.
- [ ] C11. Every domain snapshot RPC covered by this spec returns `as_of_seq`, and
      replaying events `as_of_seq+1..` on top of the snapshot equals replaying
      `1..` from scratch (H2 atomicity).

**Ordering & cursor**
- [ ] C12. Per-stream arrival order equals seq order on every subscription, including
      across the replay→live seam and across gap frames (gap seq = to_seq; successor =
      to_seq + 1).
- [ ] C13. Two streams' events are delivered with no cross-stream ordering promise; the
      suite asserts only per-stream properties and a client test vector confirms no
      hidden coupling is required for correctness.
- [ ] C14. `StreamEnd` is the final envelope (highest seq) on a completed stream; a
      post-end resume within retention replays and re-ends.
- [ ] C15. Snapshot initial delivery: subscribing to a snapshot stream (any start mode)
      yields, as the first envelope after the ack, the current snapshot at
      `seq == SubscribeResponse.streams[].last_seq`, with no state change having occurred.
- [ ] C16. Extension gating: an `ExtensionEvent` with an unadvertised `extension_uri`, or
      on a stream kind its capability did not declare, is never emitted by a conforming
      host; the client test vector confirms such events are dropped without failing the
      subscription and the cursor still advances.
- [ ] C17. Replay pinning: with compaction running concurrently, an accepted
      `resume_from_seq` replay is delivered gap-free end to end, or the RETENTION gap is
      the first envelope — a mid-replay RETENTION gap never occurs (fuzzed against
      aggressive compaction).
- [ ] C18. Unknown-arm handling: a lossless subscriber fed an event arm beyond the
      negotiated revision fails the subscription with a surfaced error; a lossy/snapshot
      subscriber skips it and advances its cursor.
- [ ] C19. Personalized cursor isolation: two principals subscribing to the same personalized
      `StreamRef` may receive different payloads at one seq; a client switching principals does
      not reuse the first principal's cursor and applies the second principal's initial snapshot.

**Capability metadata and resource bounds**
- [ ] C20. Every offered/granted kind has exactly one typed `StreamCapability`. Its class matches
      the §2.2 registry, its retention mode is permitted, and invalid/duplicate/missing metadata is
      rejected rather than served. In particular, forcing a lossless fixture to advertise lossy
      fails the handshake/conformance case and never creates a downgraded subscription.
- [ ] C21. Complete-history, bounded, and current-snapshot fixtures report atomic
      `retention_floor_seq` values per §3.1.4. `from_earliest`, in-floor resume, below-floor resume,
      empty streams, and no-history-retained (`floor == last_seq + 1`) each produce the specified
      replay/gap behavior; accepted replay remains pinned against concurrent compaction, while a
      current-snapshot fixture emits current full state and no retention gap for every start mode.
- [ ] C22. Queue bounds are copied unchanged from `ServerHello` to `Welcome` and remain fixed for
      the session. Event-count and encoded-byte saturation independently trigger C7/C8/C9 class
      behavior; snapshot queues hold exactly one event, and no legal envelope exceeds the
      advertised byte queue by construction.
- [ ] C23. Batched `Unsubscribe` is an ordinary generated RPC, is idempotent for already-absent
      refs, rejects a structurally malformed batch without partial removal, and emits no event for
      a removed ref after its correlated `UnsubscribeResponse`.

---

## 6. Disposition matrix (charter traceability rule)

Every v2 streaming convention, explicitly dispositioned:

| v2 convention (verified source) | Disposition | Mapping onto this model |
|---|---|---|
| `EventStreamService.SubscribeSpaceTrace` → `TraceEventEnvelope` (`event_stream.proto`): Struct payload, 41-value `TraceEventType`, no seq, `include_historical`/`max_history` count-based history | **Redesign** | Replaced by `Subscribe` + `EventEnvelope`. The 41 trace types are dissolved into their domains: turn/tool/message/cancel → spec 04 `SpaceLedgerEvent`; feedback/approval → spec 06; capability/security → spec 07 `GrantAuditEvent`; profile/experience/insight → spec 11 or dropped with the orchestrator (each gets a row in its domain spec's matrix). `Struct payload` → typed oneof arms (invariant 4). `include_historical + max_history` → `resume_from_seq` / `from_earliest`: "last N" guessing becomes exact positional replay. `api_version`, dual `space_id`/`space_uid` → dropped (invariants 2, 6). |
| WS turn stream (`protocol/events.ts` `TurnStreamPayload`/`TurnEventPayload`, `gateway-event-broadcaster.ts`, `subscription-protocol.ts`): per-(turn,agent) seq from an in-memory counter reset on restart; subscribe = `{spaceUids}`, no resume | **Redesign** (payload shapes largely **carry** into spec 04) | Becomes `STREAM_KIND_SPACE_LEDGER`, **lossless**, scoped `space_uid`, one durable seq space per Space (§4.3.3). Deltas and lifecycle events keep their typed union shape inside spec 04's broader `SpaceLedgerEvent`; Thread/Dispatch/Ask facts share that order. `{spaceUids}` subscribe → `StreamSelector` with resume; the in-memory counter → ledger-transactional seq (§4.2.2); the client's heuristic refetch-and-splice → the §4.6 handshake. |
| `ConciergeCallService` unary-poll: `AppendAudio` responses carry `repeated ConciergeCallEvent`, per-call `int32 sequence` (`concierge_call_service.proto`) | **Redesign** (spec 12 owns payloads) | Polling is retired; call events ride a real subscription — control/transcript events on a lossless or lossy stream per spec 12's judgment, audio on `STREAM_KIND_VOICE_AUDIO` (**lossy**, scoped `call_uid`: stale audio is worthless; drop-oldest + gap is the honest policy). `int32 sequence` → envelope `uint64 seq`. `assistant_audio_base64` → `bytes` (invariant 4). The 25-field kitchen-sink event → typed oneof arms in spec 12. |
| `SpeechService` bidi: `int64 sequence_no` on chunks/segments, no resume, no drop policy (`speech_service.proto`) | **Redesign** (spec 12 owns payloads) | Host→client direction (TTS audio, transcript segments) rides this model as lossy voice streams with specified conflation-free drop policy. Client→host media upload is not an event stream and stays out of this spec; spec 12 defines upstream framing, reusing the seq conventions (uint64, 1-based, no regress) so both directions speak one dialect. `sequence_no` int64 → `seq` uint64. |
| `AgentPresenceService.SubscribeAgentPresence` full-snapshot-on-change, `include_initial_snapshot`, no seq (`agent_presence_service.proto`) | **Carry, broadened** | Becomes `STREAM_KIND_ATTENTION`, **snapshot** class, scoped `host_uid`. The v2 full-set instinct was correct; the snapshot now combines presence with derived cross-Space Thread/Ask/read-cursor attention so one subscription powers the unified view. It gains seq ordering, conflation under backpressure (§4.5.3), and a defined subscribe-time initial snapshot (`from_now` MUST deliver current state first). Payload ownership moves to spec 06. |
| *(Sixth, planned)* terminal chunks (`app-v2-rewrite-plan.md` Workstream A): `seq`, `resume_from_seq`, `STREAM_GAP { next_seq }`, `last_seq`/`scrollback_start_seq`, bounded queue drop-oldest | **Carry, generalized** | The origin of this model. `STREAM_KIND_TERMINAL_OUTPUT`, **lossy**, scoped `terminal_uid`. `STREAM_GAP{next_seq}` → `StreamGap{from_seq,to_seq,reason}` (range + cause beat a bare pointer). `last_seq` → `SubscribeResponse.streams[].last_seq`, generalized to every stream; `scrollback_start_seq` → the retention floor surfaced by `StreamGap(RETENTION)`. Descriptor/lifecycle details → spec 05. |

---

## 7. Open questions (for review)

1. **Board events class (resolved 2026-07-14)** — lossless and Space-scoped. Spec 08 defines one
   H2 `ListWorkSnapshot`; operational Bridge delivery cursors are deliberately outside it.
2. **Retention floors (resolved 2026-07-14)** — typed per-kind minimum guarantees are published in
   capability discovery, and each accepted stream reports its atomic current `retention_floor_seq`.
   Exact reference sizes remain Host policy but cannot be weaker than the published floor.
3. **Queue bounds (resolved 2026-07-14)** — Host-fixed event and encoded-byte bounds are published
   per kind at handshake, copied unchanged into `Welcome`, and fixed for the session. Clients do
   not negotiate them.
4. **Envelope attribution (amended 2026-07-15)** — `participant_uid` is present for human/agent-
   caused events and absent for Host-system/control transitions. Spec 11 Bundle restoration is the
   sole additional closed exception: the destination Host transaction synthesizes facts from a
   signature-verified portable snapshot whose payloads preserve entity creator/provenance but not
   the original event actor. These events use a trusted internal import path, never the ordinary
   participant-authorized live append path. Empty/sentinel uids remain forbidden.
