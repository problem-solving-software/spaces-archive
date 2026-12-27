<!-- planning_classification: reference -->
<!-- planning_last_reviewed: 2026-07-14 -->

> **DRAFT — spec 04 of the Spaceskit protocol rewrite (P1). Not yet reviewed. Binding once it
> passes its review cycle per CHARTER.md §9.3. Normative keywords (MUST/SHOULD/MAY) per RFC 2119.**

# Spec 04 — Conversation & Ledger

## September 6, 2026 — Durable model selection

`Dispatch.requested_model_ref` (optional field 13) records the admitted explicit model choice.
It is input intent, distinct from `Turn.model_ref` reporting the actual execution outcome.
CreateDispatch admits model-only ExecutionOverrides against the Host catalogue and every active
hosted target; empty/unknown models, no targets and incompatible mixed-provider targets MUST be
refused before commit. Harness override fields remain refused. Under the spec 05 September 6
Codex-first amendment, `reasoning_effort_ref` is admitted against the selected model's published
effort list and retained as `Dispatch.requested_reasoning_effort_ref` (optional field 14, added
with the implementation) with the same retry/regeneration semantics as the model. Profile
override fields remain refused for every value: `EXECUTION_PROFILE_PROVIDER_GOVERNED` is never a
client choice. The Host derives it at lease minting from the admitted account source (spec 05
September 6 amendment), so no Dispatch field retains it; retry and regeneration re-derive it from
the same source, and a source change invalidates readiness before any new lease.
Omission preserves configured defaults. RegenerateTurn omission inherits its creating Dispatch's
requested model; an explicit model replaces it and is admitted for the regeneration targets.
The exact request remains the idempotency identity; committed replay does not re-admit changed
catalogue state. Dispatch snapshots/events preserve this field, including restart and retry.

## September 5, 2026 — MVP scope amendment

Supported sessions launched outside Spaces are a required reference-product observation source
(spec 05); the Host remains the sole writer of Spaces coordination truth. Observations MUST retain
source provenance, freshness and a stable identity mapping, and MUST NOT fabricate a Host Dispatch,
lease, tool approval, or execution custody. Workspace-path equality alone is not session identity
or authorization to attach content to a Space. Before implementation, the spec-05 source matrix
selects the distinct `ObservedSession` snapshot projection defined by spec 06 §4.7a. It is
outside the turn ledger and never reuses hosted AgentSession custody. Discovery does not grant unrestricted transcript access or retroactive
execution authority. Existing ledger sequence, replay, retention and read-cursor semantics apply;
there is no second transcript ledger or provider-specific public wire model.

This amendment governs the release scope described here; unchanged wire/security behavior below
remains binding. See [APP-PLAN](../APP-PLAN.md) and the dated REVIEW-LOG entry.

The heart of the coordination core: the immutable, attributed **turn ledger**; the **dispatch**
primitive (one input fanned to N agents, first-class); per-agent cancel / regenerate / retry;
typed, streamable **rich content**; the `SpaceLedgerEvent` vocabulary riding
`STREAM_KIND_SPACE_LEDGER`
(spec 03: lossless, scope `space_uid`); **read cursors** (feature P1); **turn annotations** —
pin / react plus first-class Thread resolution (feature P2); and the dispatch-time **budget hook** (feature P3).

Charter invariants implemented: **#4** (typed events), **#5** (one error model), **#8** (one
pagination scheme), **#12** (sentinel hygiene), plus driver **1b.2** (the provably clean
timeline) and decision **D5** (participant attribution). Naming law: spec 02 (N1–N15).
Package: `spaces.v1`.

---

## 1. Motivation: the v2 conversation contract, verified 2026-07-08

Sources: `proto/proto/spaceskit/v2/`, `gateway/.../protocol/events.ts` (frozen v1 stack).

1. **The v2 "turn" is a request/response row, not a ledger entry.** `SpaceTurn`
   (`space_template_messages.proto:102`) carries `input_text = 6` **and** `output_text = 7`
   on one record, attributed only to `agent_id`. No participant — "who said this" is a
   heuristic; multi-agent fan-out is N rows repeating the same input.
2. **Turn status is a string.** `SpaceTurn.status = 5` is `string` — the stringly-enum failure
   invariant #12 bans. Clients pattern-match magic words to draw a spinner.
3. **The ledger cannot rebuild the timeline.** `SpaceTurn` has token counts but **no provider,
   model, cost, error, or started_at/duration**. That enrichment lived only on the ephemeral
   `turn.completed` event (`events.ts` `TurnMetadata`: `modelId`/`providerId`/`durationMs`) —
   and v2's turn stream is unresumable (spec 03 §1.2), so a restarted client permanently loses
   every attribution/cost/failure badge it ever rendered.
4. **Fan-out is unrecorded and blocking.** `SubmitSpaceInput` accepts
   `repeated target_agent_ids` but returns **one** `turn_id` plus an `output_text`
   (`coordinator_service.proto:42`) — a blocking-unary shape that cannot answer "which N turns
   did my input create, and how are they going?" The bolted-on `OrchestratorSummaryArtifact`
   (per-participant `string status`) proves the dispatch entity was needed and missing.
5. **Cancellation is space-shaped, not agent-shaped.** `CancelTurnRequest` takes
   `space_uid + turn_id` (the dual-id failure, spec 02 §1) and returns `bool acknowledged`.
   No way to stop one agent of three; no regenerate/retry surface at all.
6. **`OrchestratorCommand` is an untyped tunnel.** `command_type: string` + `Struct
   payload/result` + `repeated OrchestratorCommandEvent` (Struct again), mirrored by three
   hand-typed WS messages (`orchestrator.command` / `.get_command` / `.event`) — the exact
   anti-pattern invariant #4 exists to kill.
7. **Rich content is half-typed.** `ContentPart` (`artifact_types.proto:27`) discriminates on
   `string type` ("text"/"data"/"file"), carries binary as base64 `string data`, and points at
   files via bare local `uri` — useless from an iPhone (driver 1b.1). Deltas are plain text
   only (`TurnStreamPayload.delta: string`); nothing rich renders mid-turn.
8. **Paging is three schemes in one RPC.** `ListSpaceTurnsRequest` has `limit + offset` **and**
   `last_seen_turn_id`, and returns `total + next_offset` — violating invariant #8 twice.

---

## 2. Concepts

- **Space** (`spc_`) — the durable directory and authorization root for one workspace and its
  conversation. The core lifecycle is active → archived → deleted/tombstoned; creation atomically
  creates the default Main Thread, and archive closes further mutations before ending the ledger.
- **Participant** (`prt_`) — a Host-owned human/agent identity admitted to a Space roster and used
  for durable attribution. The record shape is owned by spec 02; this spec owns the roster query.
- **Thread** (`thr_`) — a durable, human-visible goal or work lane inside one Space. Every Space
  has a default Main Thread; additional Threads may branch from an existing turn without copying
  its transcript. Thread lifecycle is mutable presentation state (`ACTIVE | RESOLVED | ARCHIVED`),
  while its ledger remains immutable. Threads are never hard-deleted in v1.
- **Turn** (`trn_`) — one immutable, attributed ledger entry. A human input is a turn; each
  agent's response is its own turn. Append-only while `RUNNING`, frozen once terminal, never
  deleted (spec 02 §5.2). Every Turn belongs to one Thread. Turns MAY form reply trees via
  `reply_to_turn_uid`; `root_turn_uid` denormalizes the reply-tree root (host-computed, always set,
  self-referential on roots). A reply tree is not a Thread.
- **Dispatch** (`dsp_`) — the first-class record of one input fanned to N agent participants:
  requested target set, per-target turn uids (minted immediately), N-of-M aggregate status.
  Zero-target dispatches are legal (a human note enters the ledger).
- **Content part** — a typed `oneof` unit of renderable content, ordered per turn; text-like
  parts stream by append, tool cards mutate by replacement, binary parts are artifact refs
  (spec 11) with hash and size.
- **Read cursor** (P1) — per `(participant_uid, thread_uid)`: the highest Space-ledger `seq` the
  participant has seen while viewing that Thread. Durable host state; live updates ride the attention snapshot stream
  (spec 06; justification §5.7).
- **Annotation** (P2) — pin / react, attributed, delivered as lossless ledger events. Resolve is
  Thread lifecycle state, avoiding a second mutable truth.
  Deliberately **not** a new entity: composite-keyed state derived from events (no `ann_`
  prefix registered; reversible if a standalone entity proves necessary).
- **Acting participant** — every mutating RPC acts *as* a participant: the host resolves the
  session's principal (spec 01) to its participant; hosted agents act via their runtime
  binding (spec 05). No resolvable participant → `FAILED_PRECONDITION`.

---

## 3. Wire messages (proto sketch)

Notation only, densely formatted; normative schemas live in `proto/spaces/v1/`. `Error`: spec 01 §7.

```proto
syntax = "proto3";
package spaces.v1;
import "google/protobuf/timestamp.proto";
import "google/protobuf/struct.proto";
// ----- Thread: one human-visible work lane inside a Space -----------------
enum ThreadStatus {
  THREAD_STATUS_UNSPECIFIED = 0;
  THREAD_STATUS_ACTIVE = 1;  THREAD_STATUS_RESOLVED = 2;  THREAD_STATUS_ARCHIVED = 3;
}
message Thread {
  string thread_uid = 1;     string space_uid = 2;
  string title = 3;          ThreadStatus status = 4;
  string created_by_participant_uid = 5;
  optional string origin_turn_uid = 6;       // provenance for “branch from here”; no copy
  google.protobuf.Timestamp created_at = 7;
  google.protobuf.Timestamp updated_at = 8;
}
// ----- Turn: the immutable ledger record -----------------------------------
enum TurnStatus {
  TURN_STATUS_UNSPECIFIED = 0;
  TURN_STATUS_QUEUED = 1;     TURN_STATUS_RUNNING = 2;   // pre-terminal
  TURN_STATUS_COMPLETED = 3;  TURN_STATUS_FAILED = 4;    // FAILED: `error` set
  TURN_STATUS_CANCELLED = 5;  TURN_STATUS_REJECTED = 6;  // CANCELLED keeps partial parts;
}                                                        // REJECTED never started, `error` set
message Turn {
  string turn_uid = 1;         string space_uid = 2;       string thread_uid = 3;
  string participant_uid = 4;            // attribution, always (D5)
  optional string dispatch_uid = 5;      // input turns + dispatched agent turns
  string root_turn_uid = 6;              // == turn_uid on reply-tree roots
  optional string reply_to_turn_uid = 7; // unset on reply-tree roots
  TurnStatus status = 8;
  repeated ContentPart parts = 9;        // ordered; complete once terminal
  optional string provider_ref = 10;     // } agent turns only (N4)
  optional string model_ref = 11;        // }
  optional TurnUsage usage = 12;
  optional Error error = 13;             // FAILED/REJECTED, or typed consumed-harness interruption
  optional GuardrailNotice guardrail = 14;
  google.protobuf.Timestamp created_at = 15;             // + started_at (QUEUED -> RUNNING),
  optional google.protobuf.Timestamp started_at = 16;    //   completed_at, and host-computed
  optional google.protobuf.Timestamp completed_at = 17;  //   duration_ms
  optional uint64 duration_ms = 18;
}
message TurnUsage { uint64 prompt_token_count = 1;   uint64 completion_token_count = 2;
                    optional uint64 cached_prompt_token_count = 3;
                    optional MonetaryAmount cost = 4; } // spec 10 aggregates this message
message MonetaryAmount { string currency_ref = 1;   // ISO 4217, registry-coded (N4/N15)
                         int64 amount_micros = 2; } // 1_000_000 = one currency unit
// Charter 1b "built-in safety": guardrail surfacing is ledger-durable, not event-only.
message GuardrailNotice {
  GuardrailKind kind = 1;   string provider_ref = 2;   string detail = 3;
  enum GuardrailKind { GUARDRAIL_KIND_UNSPECIFIED = 0;
    GUARDRAIL_KIND_REFUSAL = 1;           // model declined; turn may still COMPLETE
    GUARDRAIL_KIND_CONTENT_FILTER = 2;
    GUARDRAIL_KIND_SAFETY_INTERRUPT = 3; } } // host/runtime stopped the turn
// ----- Content parts: typed, streamable (kills v2 ContentEnvelope) ---------
// Binary is NEVER inline (driver 1b.1): image/file content is an artifact ref (spec 11).
// ExtensionPart is gated like spec 03's ExtensionEvent (handshake-granted uri).
// ContentPart is TURN-AGNOSTIC by design: no field binds it to a turn, and spec 11
// reuses it verbatim in MemoryEntry.parts (the seam spec 11 imposes here).
message ContentPart {
  oneof part {
    TextPart text = 1;           MarkdownPart markdown = 2;
    CodePart code = 3;           ReasoningPart reasoning = 4;
    ToolUsePart tool_use = 5;    ImagePart image = 6;
    FilePart file = 7;           TablePart table = 8;
    ExtensionPart extension = 99;  // the documented Struct point (invariant #4)
  }
}
message TextPart      { string text = 1; }
message MarkdownPart  { string markdown = 1; }
message CodePart      { string code = 1; optional string language_ref = 2;
                        optional string filename = 3; }
message ReasoningPart { string text = 1; bool summarized = 2; }  // streams like text
message ToolUsePart {                    // the "tool-use card"
  string tool_call_ref = 1;              // provider/runtime-minted (N4)
  string tool_name = 2;                  ToolUseStatus status = 3;
  google.protobuf.Struct input = 4;      // documented point: tool schemas are open (spec 05)
  repeated ContentPart result_parts = 5; optional Error error = 6;
  enum ToolUseStatus { TOOL_USE_STATUS_UNSPECIFIED = 0; TOOL_USE_STATUS_RUNNING = 1;
                       TOOL_USE_STATUS_COMPLETED = 2; TOOL_USE_STATUS_FAILED = 3; } }
message ImagePart { string artifact_uid = 1; string media_type = 2;   // IANA (N15)
                    bytes content_sha256 = 3; uint64 size_bytes = 4;
                    optional uint32 width_px = 5; optional uint32 height_px = 6;
                    uint32 artifact_version = 7; }  // (artifact_uid, version) — spec 11 §5.1
message FilePart  { string artifact_uid = 1; string media_type = 2; string filename = 3;
                    bytes content_sha256 = 4; uint64 size_bytes = 5;
                    uint32 artifact_version = 6; }  // (artifact_uid, version) — spec 11 §5.1
message TablePart { repeated string column_names = 1; repeated TableRow rows = 2;
                    message TableRow { repeated string cells = 1; } }
message ExtensionPart { string extension_uri = 1; google.protobuf.Struct payload = 2; }
// ----- Dispatch: one input fanned to N agents -------------------------------
enum DispatchStatus {                    // aggregate semantics: matrix in §5.2.4
  DISPATCH_STATUS_UNSPECIFIED = 0;
  DISPATCH_STATUS_RUNNING = 1;    DISPATCH_STATUS_BLOCKED = 2;    // BLOCKED: budget Ask (§5.6)
  DISPATCH_STATUS_COMPLETED = 3;  DISPATCH_STATUS_PARTIAL = 4;
  DISPATCH_STATUS_FAILED = 5;
}
message Dispatch {
  string dispatch_uid = 1;   string space_uid = 2;    string thread_uid = 3;
  string input_turn_uid = 4;             // the attributed input turn
  DispatchStatus status = 5;
  repeated DispatchTarget targets = 6;   // requested set, recorded forever
  optional string ask_uid = 7;           // set while BLOCKED (spec 06 Ask)
  google.protobuf.Timestamp created_at = 8;
  optional google.protobuf.Timestamp completed_at = 9;
  optional string autonomy_session_uid = 10; // mission provenance; spec 07
  optional DispatchUsageCaps requested_usage_caps = 11; // caller/WorkItem ceilings; spec 10
  optional DispatchUsageCaps effective_usage_caps = 12; // normalized Host intersection; spec 10
  optional string requested_model_ref = 13; // admitted model intent retained for retry
}
message DispatchTarget { string participant_uid = 1;  // an agent participant (spec 02 §5.3)
                         string turn_uid = 2;         // minted at dispatch creation
                         TurnStatus turn_status = 3; } // convenience mirror
// ----- SpaceLedgerEvent: STREAM_KIND_SPACE_LEDGER payload (spec 03 arm 20) --
message SpaceLedgerEvent {
  oneof event {
    ThreadCreated thread_created = 1;    ThreadUpdated thread_updated = 2;
    DispatchCreated dispatch_created = 3;
    DispatchStatusChanged dispatch_status_changed = 4;
    TurnStarted turn_started = 5;      TurnPartAdded part_added = 6;
    TurnPartDelta part_delta = 7;      TurnPartUpdated part_updated = 8;
    TurnCompleted turn_completed = 9;  TurnFailed turn_failed = 10;
    TurnCancelled turn_cancelled = 11; TurnRetrying turn_retrying = 12;
    GuardrailRaised guardrail_raised = 13;
    AnnotationChanged annotation_changed = 14;              // feature P2
    BudgetThresholdReached budget_threshold_reached = 15;   // feature P3 (spec 10)
    AskRaisedEvent ask_raised = 16;      // } payload shapes owned by spec 06 (§3 there);
    AskResolvedEvent ask_resolved = 17;  // } mounted here per spec 06 §4.5 (lossless, causal)
    TurnRejected turn_rejected = 18;
  }
}
message ThreadCreated { Thread thread = 1; }
message ThreadUpdated { Thread thread = 1; }
message DispatchCreated {                // carries FULL records: replay needs no lookups
  Dispatch dispatch = 1;
  Turn input_turn = 2;                   // COMPLETED at creation
  repeated Turn target_turns = 3;        // all QUEUED
}
message DispatchStatusChanged {
  string dispatch_uid = 1;               DispatchStatus status = 2;
  repeated DispatchTarget targets = 3;   // full per-target snapshot at transition
  optional string ask_uid = 4;           // on -> BLOCKED
  optional google.protobuf.Timestamp completed_at = 5; }
message TurnStarted     { Turn turn = 1; }  // at RUNNING: started_at set, parts empty
message TurnPartAdded   { string turn_uid = 1; uint32 part_index = 2;  // index MUST equal
                          ContentPart part = 3; }                      //  current part count
message TurnPartDelta   { string turn_uid = 1; uint32 part_index = 2;  // append-only;
                          string append_text = 3; }                    //  text-like parts only
message TurnPartUpdated { string turn_uid = 1; uint32 part_index = 2;  // full replacement; tool
                          ContentPart part = 3; }                      //  cards + binary finalize
// Terminal events carry closing enrichment only; parts were already streamed.
message TurnCompleted { string turn_uid = 1; optional TurnUsage usage = 2;
                        optional GuardrailNotice guardrail = 3;
                        google.protobuf.Timestamp completed_at = 4;
                        optional uint64 duration_ms = 5;
                        optional DispatchStatusChanged dispatch_status_changed = 6; }
message TurnFailed    { string turn_uid = 1;
                        Error error = 2;              // the one error model — no strings
                        optional TurnUsage usage = 3; // partial usage is still billable
                        google.protobuf.Timestamp completed_at = 4;
                        optional uint64 duration_ms = 5;
                        optional DispatchStatusChanged dispatch_status_changed = 6; }
message TurnCancelled { string turn_uid = 1; optional TurnUsage usage = 2;
                        google.protobuf.Timestamp completed_at = 3;
                        optional uint64 duration_ms = 4;
                        optional DispatchStatusChanged dispatch_status_changed = 5;
                        optional Error error = 6; } // present only for consumed harness interruption
message TurnRejected  { string turn_uid = 1;
                        Error error = 2; // denial before execution began
                        google.protobuf.Timestamp completed_at = 3;
                        DispatchStatusChanged dispatch_status_changed = 4; }
message TurnRetrying  { string turn_uid = 1;      // transient provider retry INSIDE one turn
                        uint32 attempt_count = 2; // (v2 `rate_limited`); no new turn minted;
                        uint32 max_attempt_count = 3;              // cause.retryable = true
                        google.protobuf.Timestamp retry_at = 4;    // by construction
                        Error cause = 5; }
message GuardrailRaised   { string turn_uid = 1; GuardrailNotice guardrail = 2; }
message AnnotationChanged { Annotation annotation = 1;
                            bool active = 2; }  // false = cleared
message BudgetThresholdReached {         // in-timeline surfacing hook; Budget entity,
                                         // `bgt_` prefix, and detail shapes owned by
                                         // spec 10; prefix reserved in spec 02 §4
  string budget_uid = 1; string space_uid = 2; uint32 threshold_percent = 3;
  optional MonetaryAmount spent = 4; optional MonetaryAmount limit = 5;
  bool values_redacted = 6; // true for host-wide Budget projection onto a Space ledger
}
// ----- Annotations (P2) and read cursors (P1) -------------------------------
enum AnnotationKind {
  ANNOTATION_KIND_UNSPECIFIED = 0;
  ANNOTATION_KIND_PIN = 1;       // space-shared, keyed (turn_uid)
  ANNOTATION_KIND_REACTION = 2;  // keyed (turn_uid, participant_uid, reaction)
}
message Annotation {
  string turn_uid = 1;           AnnotationKind kind = 2;
  string participant_uid = 3;    // who set it (attribution survives on shared keys)
  optional string reaction = 4;  // REACTION only: a non-empty exact Unicode-scalar key
  google.protobuf.Timestamp created_at = 5; }
message ReadCursor {
  string participant_uid = 1;    string space_uid = 2;    string thread_uid = 3;
  uint64 seen_seq = 4;           // highest Space-ledger seq applied while viewing this Thread
  google.protobuf.Timestamp updated_at = 5; }
// ----- SpaceService: directory + lifecycle (Space/Participant: spec 02) ----
service SpaceService {
  rpc CreateSpace(CreateSpaceRequest) returns (CreateSpaceResponse);
  rpc GetSpace(GetSpaceRequest) returns (GetSpaceResponse);
  rpc ListSpaces(ListSpacesRequest) returns (ListSpacesResponse);
  rpc UpdateSpace(UpdateSpaceRequest) returns (UpdateSpaceResponse);
  rpc DeleteSpace(DeleteSpaceRequest) returns (DeleteSpaceResponse);
  rpc ListParticipants(ListParticipantsRequest) returns (ListParticipantsResponse);
}
message CreateSpaceRequest {
  string name = 1;
  string idempotency_key = 2;
}
message CreateSpaceResponse { Space space = 1; }
message GetSpaceRequest { string space_uid = 1; }
message GetSpaceResponse { Space space = 1; }
message ListSpacesRequest {
  repeated SpaceStatus statuses = 1;  // empty = ACTIVE only
  uint32 limit = 2;                   // 0 = host default; > max_page_size rejected (§5.9.4)
  optional string cursor = 3;
}
message ListSpacesResponse {
  repeated Space spaces = 1;
  optional string next_cursor = 2;
}
message UpdateSpaceRequest {
  string space_uid = 1;
  optional string name = 2;
  optional SpaceStatus status = 3;    // only ACTIVE -> ARCHIVED is legal (spec 02 §5.2.1)
}
message UpdateSpaceResponse { Space space = 1; }
message DeleteSpaceRequest {
  string space_uid = 1;
  string idempotency_key = 2;
}
message DeleteSpaceResponse {
  string space_uid = 1;
  google.protobuf.Timestamp deleted_at = 2;
}
message ListParticipantsRequest {
  string space_uid = 1;
  uint32 limit = 2;                   // 0 = host default; > max_page_size rejected (§5.9.4)
  optional string cursor = 3;
  repeated ParticipantKind kinds = 4;
  bool include_deactivated = 5;
}
message ListParticipantsResponse {
  repeated Participant participants = 1;
  optional string next_cursor = 2;
}
// ----- ConversationService ---------------------------------------------------
service ConversationService {
  rpc OpenConversationSnapshot(OpenConversationSnapshotRequest) returns (OpenConversationSnapshotResponse);
  rpc CreateThread(CreateThreadRequest) returns (CreateThreadResponse);
  rpc GetThread(GetThreadRequest) returns (GetThreadResponse);
  rpc ListThreads(ListThreadsRequest) returns (ListThreadsResponse);
  rpc UpdateThread(UpdateThreadRequest) returns (UpdateThreadResponse);
  rpc CreateDispatch(CreateDispatchRequest) returns (CreateDispatchResponse);
  rpc RegenerateTurn(RegenerateTurnRequest) returns (RegenerateTurnResponse);
  rpc CancelTurn(CancelTurnRequest) returns (CancelTurnResponse);
  rpc CancelDispatch(CancelDispatchRequest) returns (CancelDispatchResponse);
  rpc GetTurn(GetTurnRequest) returns (GetTurnResponse);
  rpc GetDispatch(GetDispatchRequest) returns (GetDispatchResponse);
  rpc ListTurns(ListTurnsRequest) returns (ListTurnsResponse);
  rpc ListDispatches(ListDispatchesRequest) returns (ListDispatchesResponse);
  rpc SetAnnotation(SetAnnotationRequest) returns (SetAnnotationResponse);
  rpc ListAnnotations(ListAnnotationsRequest) returns (ListAnnotationsResponse);
  rpc SetReadCursor(SetReadCursorRequest) returns (SetReadCursorResponse);
  rpc ListReadCursors(ListReadCursorsRequest) returns (ListReadCursorsResponse);
}
message OpenConversationSnapshotRequest { string space_uid = 1; }
message OpenConversationSnapshotResponse { string snapshot_cursor = 1; uint64 as_of_seq = 2; }
message CreateThreadRequest {
  string space_uid = 1;  string title = 2;
  optional string origin_turn_uid = 3;       // provenance only; no transcript copy
  string idempotency_key = 4;
}
message CreateThreadResponse { Thread thread = 1; }
message GetThreadRequest { string thread_uid = 1; }
message GetThreadResponse { Thread thread = 1; }
message ListThreadsRequest {
  string space_uid = 1; uint32 limit = 2; optional string cursor = 3;
  repeated ThreadStatus statuses = 4;      // empty = all; UNSPECIFIED is invalid
  optional string snapshot_cursor = 5;     // shared H2 boundary; absent starts one
}
message ListThreadsResponse {
  repeated Thread threads = 1; optional string next_cursor = 2; uint64 as_of_seq = 3;
}
message UpdateThreadRequest {
  string thread_uid = 1; optional string title = 2; optional ThreadStatus status = 3;
}
message UpdateThreadResponse { Thread thread = 1; }
message CreateDispatchRequest {
  string space_uid = 1;
  string thread_uid = 2;
  repeated ContentPart parts = 3;              // input content, typed from the start
  repeated string target_participant_uids = 4; // explicit; empty = zero-target note (§5.2)
  optional string reply_to_turn_uid = 5;
  string idempotency_key = 6;                  // N5; same key -> same Dispatch returned
  optional ExecutionOverrides execution_overrides = 7;   // spec 05 (mode, effort, model pin)
  optional string autonomy_session_uid = 8;               // active mission envelope, spec 07
  optional DispatchUsageCaps usage_caps = 9; }             // caller ceilings; spec 10
message CreateDispatchResponse { Dispatch dispatch = 1; }  // returns IMMEDIATELY (§5.2)
message RegenerateTurnRequest {
  string reply_to_turn_uid = 1;                // the input turn being re-answered
  repeated string target_participant_uids = 2; // empty = the original dispatch's targets
  string idempotency_key = 3;
  optional ExecutionOverrides execution_overrides = 4;
  optional string autonomy_session_uid = 5;
  optional DispatchUsageCaps usage_caps = 6; }
message RegenerateTurnResponse { Dispatch dispatch = 1; }  // new Dispatch, same input turn
message CancelTurnRequest { string turn_uid = 1; }          // globally unique; no space key
message CancelTurnResponse { Turn turn = 1; }
message CancelDispatchRequest {
  string dispatch_uid = 1;
  repeated string target_participant_uids = 2;             // empty = all non-terminal
}
message CancelDispatchResponse { Dispatch dispatch = 1; }
message GetTurnRequest { string turn_uid = 1; }
message GetTurnResponse { TurnView turn = 1; }
message GetDispatchRequest { string dispatch_uid = 1; }
message GetDispatchResponse { Dispatch dispatch = 1; }
message TurnView { Turn turn = 1;                       // immutable record + mutable co-state
                   repeated Annotation annotations = 2; } // active annotations on this turn
message ListTurnsRequest {
  string space_uid = 1;
  uint32 limit = 2;                      // 0 = host default; > max_page_size rejected (§5.9.4)
  optional string cursor = 3;            // opaque (invariant #8); omit for first page
  ListOrder order = 4;                   // ledger order; DESC = timeline-backfill path
  optional string participant_uid = 5;   optional string dispatch_uid = 6;   // filters,
  optional string root_turn_uid = 7;     repeated TurnStatus statuses = 8;   // ANDed
  optional AnnotationKind annotated_with = 9;   // e.g. PIN -> pinned turns only
  optional string thread_uid = 10;               // primary timeline query
  optional string snapshot_cursor = 11;          // reuse one cross-list H2 boundary
  enum ListOrder { LIST_ORDER_UNSPECIFIED = 0; LIST_ORDER_ASC = 1; LIST_ORDER_DESC = 2; }
}
message ListTurnsResponse {
  repeated TurnView turns = 1;
  optional string next_cursor = 2;       // absent = no more pages
  uint64 as_of_seq = 3; }                // H2 boundary on the Space-ledger stream
message ListDispatchesRequest {
  string space_uid = 1;
  uint32 limit = 2;                      // 0 = host default; > max_page_size rejected (§5.9.4)
  optional string cursor = 3;            // opaque (invariant #8); omit for first page
  repeated DispatchStatus statuses = 4;  // filter; empty = all
  optional string thread_uid = 5;
  optional string snapshot_cursor = 6;
}
message ListDispatchesResponse {
  repeated Dispatch dispatches = 1;
  optional string next_cursor = 2;
  uint64 as_of_seq = 3; }                // same stream + H2 duty as ListTurns
message SetAnnotationRequest {
  string turn_uid = 1;           AnnotationKind kind = 2;
  bool active = 3;               // true = set, false = clear; idempotent
  optional string reaction = 4;  // REACTION requires it; others reject it
}
message SetAnnotationResponse { repeated Annotation annotations = 1; } // turn's active set
message ListAnnotationsRequest { string space_uid = 1; uint32 limit = 2;
                                 optional string cursor = 3;                // filters, ANDed:
                                 optional AnnotationKind kind = 4;
                                 optional string participant_uid = 5; optional string turn_uid = 6;
                                 optional string snapshot_cursor = 7; }
message ListAnnotationsResponse { repeated Annotation annotations = 1;
                                  optional string next_cursor = 2;
                                  uint64 as_of_seq = 3; } // same H2 duty as ListTurns
message SetReadCursorRequest    { string space_uid = 1; string thread_uid = 2;
                                  uint64 seen_seq = 3; } // actor = session's participant (§2)
message SetReadCursorResponse   { ReadCursor cursor = 1; }  // effective (clamped, §5.7)
message ListReadCursorsRequest  { string space_uid = 1; optional string thread_uid = 2;
                                  uint32 limit = 3; optional string cursor = 4; }
message ListReadCursorsResponse { repeated ReadCursor cursors = 1;
                                  optional string next_cursor = 2; }
```

---

## 4. Capability declaration (spec 01 §5.2 mapping duty)

| Surface | Capability |
|---|---|
| Every `SpaceService` method above | `core.conversation/1` |
| Every `ConversationService` method above | `core.conversation/1` |
| `STREAM_KIND_SPACE_LEDGER` (all `SpaceLedgerEvent` arms except budget) | `core.conversation/1` |
| `budget_threshold_reached` arm, `DISPATCH_STATUS_BLOCKED` + budget Ask flow, `BudgetExceeded` error detail | `core.conversation/1` **and** `core.budgets/1` (spec 10); hosts without it never emit these and never block dispatches on budget |
| `usage_caps` request fields and persisted requested/effective cap projection | `core.conversation/1` **and** `profile.usage/1`; legal without `core.budgets/1`, but no Budget Ask/override is then available |
| `ask_raised` / `ask_resolved` arms | `core.asks/1` (spec 06 §4.10 — payload shapes and lifecycle are spec 06's; this spec only mounts the arms) |
| `ExtensionPart` payloads | the granting extension capability (reverse-DNS), per spec 03's ExtensionEvent gating rules |

`core.conversation/1` is coordination-core: conforming hosts MUST offer it.

**Grant mapping (spec 07 §4.1 registry duty).** `core.conversation/1` is grantable; levels
`read`, `write`; scope kinds `host_wide`, `space_uid`; `default_decision: DENY`. Per surface
(context `space_uid` derived from the request, or from the named turn/dispatch's space):

| Surface | Grant check |
|---|---|
| `GetSpace`, `OpenConversationSnapshot`, `GetThread`, `ListThreads`, `ListParticipants`, `GetTurn`, `GetDispatch`, `ListTurns`, `ListDispatches`, `ListAnnotations`, `ListReadCursors`; subscribing `STREAM_KIND_SPACE_LEDGER` | `core.conversation/1` **read** on the Space |
| `ListSpaces` | Filter each row through `core.conversation/1` **read** on that Space; callers without Host-wide read see only individually granted Spaces and receive no count/existence side channel for omitted rows |
| `CreateSpace` | `core.conversation/1` **write** at `host_wide` scope; the new Space does not exist yet, so no narrower evaluation context is valid |
| `UpdateSpace`, `DeleteSpace`, `CreateThread`, `UpdateThread`, `CreateDispatch`, `RegenerateTurn`, `CancelTurn`, `CancelDispatch`, `SetAnnotation`, `SetReadCursor` | `core.conversation/1` **write** on the Space (`SetAnnotation` further narrowed per §5.8.2; delete resolves and authorizes the live Space before tombstoning it) |

No spec 04 surface performs an execute-level check. The registry entry also publishes the
host's `max_page_size` cap (§5.9.4) as capability metadata (spec 01 §5.2).

---

## 5. Semantics

### 5.0 Space directory, roster, and Threads

#### 5.0.1 Space lifecycle

1. `CreateSpace` validates a non-empty `name` and `idempotency_key`, derives the acting Participant
   from the session, mints the Space and default Thread, and persists both atomically. The returned
   `Space` is `ACTIVE` and its `default_thread_uid` resolves immediately; observers can never see a
   Space without Main or Main without its Space. Replaying the same `idempotency_key` with the same
   request returns the original Space; reusing it with a different request is `INVALID_ARGUMENT`.
   Every spec-04 idempotency key is namespaced by `(principal_uid, full_method_name,
   idempotency_key)`. Request equality is equality of the decoded fields known at the negotiated
   revision, after ordinary protobuf default normalization; retained unknown fields do not create
   a second semantic request. For `CreateDispatch`, the identity excludes retained unknown fields
   and recursively canonicalizes JSON object keys in `ContentPart` extension payloads and
   `ToolUsePart.input` by UTF-8 byte order before encoding the known fields. The Host persists the
   canonical known-field request bytes and exact generated response bytes in the same transaction
   as the mutation. This namespace and storage rule applies equally across restart and concurrent
   connections.
2. `UpdateSpace` accepts only an active Space and requires at least one present field. `name`, when
   present, must be non-empty.
   `status`, when present, must be `ARCHIVED`; `UNSPECIFIED`, redundant `ACTIVE`, and
   `ARCHIVED -> ACTIVE` are invalid as specified by spec 02 §5.2.1. A request that supplies the
   already-current name and no status is an idempotent no-op returning the current record.
3. `DeleteSpace` requires a non-empty `idempotency_key` and accepts only an archived live Space.
   It authorizes against that Space before mutation, atomically retires the live record and
   persists its tombstone, then returns the uid and deletion time. Same-key replay returns the
   original response even though ordinary lookup now returns `NOT_FOUND`; same key with a
   different uid is `INVALID_ARGUMENT`. Deletion never permits uid reuse and does not erase
   immutable security/audit facts required by other specs.
4. Archiving the Space commits `status`, `archived_at`, and the final Space-ledger
   `StreamEnd(reason = "space_archived")` atomically. `space_archived` is the registered N15 value
   for this lifecycle edge. The mutation fails `FAILED_PRECONDITION` while any nonterminal Turn or
   Dispatch, pending Ask, or other registered producer can still append to that ledger. The
   coordination-only Host checks exactly those three current producer classes; every later profile
   that makes another producer reachable MUST extend the same atomic archive barrier first. Once
   archived, every Space-scoped
   mutation other than `DeleteSpace` fails `FAILED_PRECONDITION`; no later ledger event may be
   appended, but retained replay and archived reads continue under spec 03.
5. `GetSpace` returns active or archived records. `ListSpaces` returns active records by default;
   callers request archived records explicitly with `statuses`. Deleted Spaces never appear.
   `SPACE_STATUS_UNSPECIFIED` in a filter is `INVALID_ARGUMENT`. Authorization filtering occurs
   before pagination so page shape and `next_cursor` do not expose omitted Spaces.

#### 5.0.2 Participant directory

1. A Space roster is the durable set of Participants ever admitted to that Space. Space creation
   atomically admits the creator. Hosted-agent configuration (spec 05) admits its Participant
   before it may be targeted; future external-agent join profiles must do the same. The roster
   relationship is Host state, not another protocol entity or uid, and is never removed because
   historical ledger attribution must keep resolving. Participant deactivation prevents new
   targeting but does not remove the row or rewrite prior Turns.
2. `ListParticipants` is the authoritative roster query. Empty `kinds` means all kinds; by default
   it returns active Participants only, while `include_deactivated` includes both. Every returned
   uid MUST belong to the requested Space's roster, and every Participant referenced by a Turn,
   Dispatch target, Ask, annotation, or read cursor in that Space MUST occur in an unfiltered
   `include_deactivated = true` traversal.
3. Participant creation and deactivation are owned by the identity's admitting surface (local Host
   initialization, spec 05 agent configuration, or a future external join profile), not by a
   second roster-mutation RPC. `ListParticipants` is intentionally read-only in the coordination
   core.

#### 5.0.3 Threads

1. Creating a Space atomically creates its default Thread (spec 02 §5.2.2). `CreateThread`
   creates additional lanes and requires a non-empty `title`. When `origin_turn_uid` is present,
   it MUST name a retained Turn in the requested Space; the source may belong to any Thread and may
   have any status. A missing source is `NOT_FOUND`, while a source from another Space is
   `INVALID_ARGUMENT`. The host records the link as provenance only: no turns, hidden prompt
   state, or provider transcript are copied. A client explicitly dispatches the context it wants
   carried.
2. `UpdateThread` requires at least one present field. A present `title` MUST be non-empty; a
   present status MUST be `ACTIVE`, `RESOLVED`, or `ARCHIVED`, never `UNSPECIFIED`. Every transition
   among those three states is legal. An update whose effective title and status already match is
   an idempotent no-op that preserves `updated_at` and emits no event. Every effective update sets
   `updated_at` and emits the full `ThreadUpdated` on the Space ledger. `RESOLVED` means the goal is
   complete but visible; `ARCHIVED` removes it from normal navigation. No transition deletes or
   rewrites ledger records, and no Thread hard-delete operation exists in v1.
3. Threads do not change grants in v1. All reads and mutations are authorized against the owning
   Space. Per-Thread grants require a later capability revision.
4. AgentSession and WorkspaceCheckout links are spec 05 profile data. A Thread remains useful on a
   coordination-only host with neither execution concept.

### 5.1 Turn immutability and the ledger-rebuild guarantee

1. A turn is created `QUEUED` (agent targets) or terminal at creation (input turns:
   `COMPLETED`, zero-cost). An input Turn MUST carry `created_at`, `completed_at`, and its creating
   `dispatch_uid`; it MUST omit `provider_ref`, `model_ref`, `usage`, `error`, `guardrail`,
   `started_at`, and `duration_ms`. While `RUNNING`, the only legal mutations are the §5.4 part
   operations and terminal fields on completion. Once terminal, a turn MUST NOT change;
   corrections are new turns.
2. **The rebuild guarantee (driver 1b.2, normative):** a client with no local state MUST be
   able to reconstruct the full timeline — Threads, reply trees, participant attribution and
   display identity, provider/model badges, tokens and cost, error and guardrail badges, dispatch
   aggregate status and N-of-M outcome, active annotations — from `ListParticipants` +
   `ListThreads` + `ListTurns` + `ListDispatches` + `ListAnnotations` alone, with no event replay.
   Kills the v2 enrichment-on-unresumable-events failure (§1.3).
   Read cursors are deliberately **outside** the strict guarantee: they are advisory,
   monotonic, eventually-convergent UI state (§5.7) — the clamp semantics already guarantee
   no regression, and `ListReadCursors` carries no `as_of_seq` (§5.7.4). Rebuild correctness
   rests on Threads + turns + dispatches + annotations only.
3. **Replay equivalence (H2):** applying `SpaceLedgerEvent`s `1..S` from empty state MUST yield
   exactly the state `ListThreads`/`ListTurns`/`ListDispatches`/`ListAnnotations` report at
   `as_of_seq = S`. Every ledger
   fact has a carrying event (`ThreadCreated`/`ThreadUpdated` and `DispatchCreated` carry full records so replay
   needs no side lookups), and vice versa.
4. All of a Space's `SpaceLedgerEvent`s ride one lossless stream in one total order
   (spec 03 §4.3.3). Clients project by `thread_uid`; Threads never create independent seq spaces.
   Per-agent demultiplexing is by `turn_uid`, never by separate streams.

### 5.2 Dispatch

1. `CreateDispatch` MUST validate atomically before minting anything: space exists, acting
   participant resolvable, every target an active agent participant of the space
   (`HOSTED_AGENT` in v1; `EXTERNAL_AGENT` targets are `FAILED_PRECONDITION` until the D5 join
   flow ships), `thread_uid` belongs to the named Space, and `reply_to_turn_uid` (if present)
   belongs to that same Thread. When `autonomy_session_uid` is present, the referenced spec-07
   session MUST be active, name the acting delegated participant, include the Space/Thread, and
   cover the targets plus requested execution profile/effects. The Host evaluates ordinary grants
   first and then intersects them with the mission envelope; the session can only narrow authority.
   Any failure rejects the whole request — there is
   no partially-minted dispatch.
2. On success the host mints, in one durable write: the `Dispatch`, the input turn
   (`COMPLETED`, parts = request parts), and one `QUEUED` turn per target (attributed to the
   target participant, replying to the input turn), and emits `DispatchCreated`. The response
   returns this record **immediately** — before any agent output; results arrive on the
   stream, no `output_text` anywhere. *(Kills the blocking-unary shape.)*
3. **Targets are explicit.** An empty target list is a zero-target note dispatch (input turn
   only, `COMPLETED` at creation). Hosts MUST NOT infer default targets; clients resolve
   defaults from space configuration. The requested set is recorded forever.
4. **Aggregate status matrix** (host-computed; transitions emit `DispatchStatusChanged`):

   | Target turn states | Dispatch status |
   |---|---|
   | ≥ 1 target `QUEUED`/`RUNNING`, not budget-parked | `RUNNING` |
   | parked pending a budget Ask (§5.6) | `BLOCKED` |
   | all terminal, all `COMPLETED` (or zero targets) | `COMPLETED` |
   | all terminal, ≥ 1 `COMPLETED`, ≥ 1 `FAILED`/`CANCELLED`/`REJECTED` | `PARTIAL` |
   | all terminal, zero `COMPLETED` | `FAILED` |

   Per-target detail (which agent failed and why) lives on the target turns; the aggregate
   never hides it. Terminal aggregates never regress; one agent's failure MUST NOT affect
   siblings — partial failure is a first-class outcome, not an error path. **Atomicity:** a target
   terminal event MUST carry its induced `dispatch_status_changed` snapshot in the same event; a
   terminal event for a non-target Turn omits it. Applying one event therefore freezes the Turn,
   updates its target mirror, and recomputes the aggregate together, so H2 holds at every seq and no
   replay, cursor, or crash boundary can observe a terminal target under a stale aggregate. The
   standalone `DispatchStatusChanged` arm remains for transitions such as budget block/unblock that
   are not induced by one terminal Turn.
5. `idempotency_key` (N5): re-sending an identical `CreateDispatch`/`RegenerateTurn` returns
   the previously created `Dispatch`; the same key with a different payload is `INVALID_ARGUMENT`.
6. `autonomy_session_uid`, when present, is immutable provenance recorded forever. Regeneration
   never inherits it implicitly: a caller must resupply an active session, and the Host revalidates
   the new Dispatch against the current envelope. Stopping or expiring a session prevents new
   Dispatches and invalidates its outstanding spec-05 leases; it does not rewrite completed facts.

### 5.3 Per-agent control: cancel, regenerate, retry

1. **`CancelTurn(turn_uid)`** cancels exactly one agent's turn — the uid is globally unique
   (spec 02): no space key, no ambiguity. Cancellation is a request: the host signals the
   runtime through spec 05's revoke-first two-phase protocol; the turn transitions to `CANCELLED`
   only after graceful cleanup acknowledgement or proven forced process-group termination. Parts
   and usage already acknowledged before revocation are retained immutably; cancellation
   acknowledgement cannot append either. A consumed harness cancellation additionally retains
   spec 05's exact neutral typed interruption Error on `TurnCancelled` and `Turn.error`; this is
   classification only and the Turn status remains `CANCELLED`. A `QUEUED` turn transitions
   directly without that harness detail; cancelling a
   terminal turn is an idempotent no-op. Sibling targets MUST be unaffected.
2. **`CancelDispatch(dispatch_uid, target_participant_uids?)`** cancels all — or the named
   subset of — non-terminal targets ("stop just this agent" without hunting turn uids); on a
   `BLOCKED` dispatch it withdraws the budget Ask and rejects all targets.
   The Host snapshots and validates the selector before the first cutoff: an empty selector means
   every target that is non-terminal at that boundary; named participants MUST be duplicate-free
   targets of the Dispatch, otherwise the request is `INVALID_ARGUMENT`. Named targets that are
   already terminal are idempotent no-ops. Every selected mutable target then follows the exact
   `CancelTurn` race and cleanup rules above. Cutoffs may commit independently and cleanup delivery
   may run concurrently; a completion that wins first remains authoritative. The RPC succeeds only
   after every selected target is terminal and returns the latest durable Dispatch. If any selected
   cleanup is still unavailable, the RPC returns retryable `UNAVAILABLE`; already committed sibling
   cutoffs/finalizations remain authoritative, and an exact retry skips terminal targets and resumes
   the rest. Unselected siblings are never touched.

   For a `BLOCKED` budget Dispatch, cancellation is one SQLite transaction: first resolve its
   pending budget Ask to `CANCELLED` with cancellation reason `dispatch_cancelled`, then reject every
   target in canonical participant-uid byte order with `Error.code = CANCELLED`. Each
   `TurnRejected` carries the progressive induced Dispatch snapshot; while later queued targets
   remain, that snapshot is `RUNNING`, but no execution lease or provider effect may start inside
   this transaction. The final rejection makes the Dispatch `FAILED`. Only after the complete
   transaction commits may the RPC succeed.
3. **`RegenerateTurn`** never rewrites history: it creates a **new dispatch** reusing the
   original input turn (`input_turn_uid` points at it; no duplicate input row) and mints fresh
   `QUEUED` sibling turns in the same Thread. `reply_to_turn_uid` MUST name an **input turn**
   whose immutable `dispatch_uid` names the Dispatch that first created it; an agent turn or
   inconsistent retained Space/Thread/root topology is `INVALID_ARGUMENT`. The destination
   Space, Thread, and root are derived from those retained records; the request cannot redirect
   them. The creating Dispatch MUST be terminal, and regeneration is legal regardless of which
   terminal state it reached (COMPLETED, PARTIAL, or FAILED alike). Any admitted participant with
   the Space write grant may regenerate; the reused input keeps its original participant
   attribution while the new `DispatchCreated` envelope attributes the regenerator. The new
   dispatch is fully independent — its
   own status aggregate, its own budget evaluation, no back-reference beyond the shared input
   turn. An empty requested target list reuses the creating Dispatch's participant targets in
   their original order; every reused or explicit target is revalidated as a currently active,
   admitted hosted agent before anything is minted. A zero-target input regenerates to a fresh
   zero-target `COMPLETED` Dispatch with the reused input and no target Turns. Clients render the newest sibling per
   participant, older attempts collapsed; the ledger keeps all. Retrying a `FAILED` turn is
   `RegenerateTurn` targeting that participant.
4. **In-turn retry** (transient provider errors, rate limits) stays inside one turn: the host
   emits `TurnRetrying`; no new turn is minted. If retries exhaust, the turn fails with the
   underlying `Error`.

### 5.4 Rich content streaming

1. A turn's parts arrive as: `part_added` (index MUST equal the current count — contiguous,
   append-ordered), then for text-like parts (`text`, `markdown`, `code`, `reasoning`) zero or
   more `part_delta` appends. Rich parts render **mid-turn**: a table or image lands complete
   via `part_added` between text parts. *(Kills v2's plain-text-only `delta`.)*
2. `part_updated` (full replacement) is legal ONLY for `tool_use` parts (status transitions,
   `result_parts`, `error`) and for finalizing `image`/`file` parts (version/hash/size once
   the artifact upload completes). Retconning text-bearing parts is forbidden — what streamed
   is what the ledger keeps.
3. **Tool events are part events.** v2's `tool.started`/`tool.completed` map to
   `part_added`/`part_updated` carrying a `ToolUsePart` — one mechanism, no dual truth
   between "the event feed" and "the content"; filtering tool cards out is a client choice.
4. Binary-bearing parts MUST carry `artifact_uid`, `artifact_version`, `content_sha256`, and
   `size_bytes` — the `(artifact_uid, version)` pair is the stable address (spec 11 §5.1.2:
   versions are immutable, so the reference stays valid forever); content
   transfer is spec 11's. Inline binary is banned — the v2 base64-`data`/bare-`uri` failure
   (§1.7). Hosts MUST create the artifact before (or atomically with) the referencing part
   event; the reference may later dangle per spec 02 §5.2.
5. `GuardrailRaised` surfaces provider refusals/filters live; the same `GuardrailNotice` is
   frozen onto the turn record so the badge survives restart. A refusal MAY coexist with
   `COMPLETED` (the model answered with refusal text); hard filter/interrupt outcomes are
   `FAILED` with `error` set alongside `guardrail`.

### 5.5 Reply graph within a Thread

1. Clients supply only `reply_to_turn_uid`; the host computes `root_turn_uid` (the reply-tree
   root; self on roots) and MUST reject cross-Thread or cross-Space replies with `INVALID_ARGUMENT`.
   Depth is unbounded; cycles are impossible (a turn only replies to a minted turn).
2. Agent-initiated dispatches (agent-to-agent conversation) use the same `CreateDispatch`
   surface, attributed to the agent's participant, linked under the turn they respond to in the
   same Thread —
   in-ledger, never a side channel. Invocation mechanics, hop/loop guards, and sub-agent
   rendering conventions are spec 05's.

### 5.6 Budget hook (feature P3; budgets owned by spec 10)

1. Hosts offering the budget capability MUST evaluate the space's budget at dispatch time —
   before any target turn starts. Within budget: proceed. Warning thresholds crossed by
   accruing usage emit `budget_threshold_reached` on the Space ledger (in-timeline, where the
   user is looking).
2. **Exhausted budget — the refusal/ask flow:** the host MUST NOT silently exceed the budget
   and MUST NOT silently drop the input. It creates the dispatch normally (targets `QUEUED`),
   sets it `BLOCKED`, raises a budget Ask (spec 06, `ASK_KIND_BUDGET`) referencing the
   `dispatch_uid`, and emits `DispatchStatusChanged(BLOCKED, ask_uid)` — the user's words are
   never lost to accounting. The Ask's `ask_raised`/`ask_resolved` events ride this same
   Space-ledger stream via the §3 `SpaceLedgerEvent` arms (spec 06 §4.5); its `BudgetDetail` payload
   is owned by spec 10.
3. Ask resolution: **approve** → the host records the override (spec 10's ledger) and targets
   run; **deny or expiry** → all targets transition `REJECTED` with
   `Error(FAILED_PRECONDITION)` carrying a `BudgetExceeded` typed detail (owned by spec 10),
   each transition emits `TurnRejected`, and dispatch → `FAILED`. A rejected Turn was denied while
   still `QUEUED`: it has no `started_at`, parts, provider/model, usage, guardrail, or duration; it
   has the required error and `completed_at`. Either way the outcome is a durable, replayable
   ledger fact.
4. Hosts without the budget capability skip this section entirely (§4).

### 5.7 Read cursors (feature P1)

1. `SetReadCursor` records, per `(participant_uid, thread_uid)`, the highest Space-ledger `seq`
   the participant has seen while viewing that Thread. The owning `space_uid` MUST match. State is
   **durable** (survives restart) and **monotonic**: a
   lower `seen_seq` is clamped (idempotent success returning the effective cursor —
   multi-device max-wins by construction); a `seen_seq` beyond the stream's high-water mark is
   `INVALID_ARGUMENT` (a client cannot have seen the future). `seen_seq = 0` is a valid explicit
   “before the first event” value: the first such call creates and returns a durable row, while
   later calls at or below that row's effective value are ordinary no-ops that preserve
   `updated_at`.
2. Cursors are keyed to the Space-ledger `seq`, not `turn_uid`: unread/catch-up for a Thread
   compares its cursor only with later events carrying that `thread_uid`. Viewing Thread A never
   advances Thread B. This preserves one ordered ledger while giving accurate per-Thread attention.
3. **Distribution — seam accepted by spec 06 (`AttentionSnapshot.read_cursors`
   carries the subscriber's rows for projected Threads):** live cursor updates ride the
   **attention snapshot stream** (`STREAM_KIND_ATTENTION`); the attention snapshot payload MUST
   include those `ReadCursor` rows and exact omission metadata; complete inventory remains the
   paginated `ListReadCursors`. Justification: cursor movements on the lossless turn ledger
   would write an eternal event per scroll tick with zero history value — cursors pass
   spec 03 §4.7's snapshot test ("intermediate states carry no information"). A dedicated
   stream kind is defensible, but presence consumers (unread badges, catch-up chips, Live
   Activities) always read cursors with presence. Durable truth: `ListReadCursors`.
4. `ListReadCursors` paginates by opaque `cursor` + `limit` and returns current state with no
   `as_of_seq`: it materializes snapshot-class
   state, already race-free at cold start via spec 03 §4.5.4's subscribe-time snapshot — H2
   applies only to lossless-stream materializations. Cursors are therefore **advisory,
   monotonic, eventually-convergent UI state**, deliberately outside §5.1.2's strict rebuild
   guarantee: the clamp rule (item 1) already makes convergence one-directional, and no
   correctness property of the ledger rests on them.
5. Agent participants MAY have cursors; only `HUMAN` cursors are required for conformance.

6. **Dispatch result distribution seam.** Spec 06's `AttentionSnapshot.recent_results` is sourced
   only from terminal `DispatchStatusChanged` facts during replay of visible Space ledgers. The
   terminal envelope's `emitted_at` and ledger `seq` are the result's completion time and sequence;
   `Dispatch.completed_at` is not a substitute. The durable Dispatch is joined only for its Space
   and Thread identity. This keeps Dispatch status, ledger order, and subscriber read-cursor
   suppression on one causal source without creating a second result history.

### 5.8 Annotations (feature P2)

1. `SetAnnotation` is attributed to the acting participant and emits `AnnotationChanged` on
   the Space-ledger stream — lossless ledger events, replayable under §5.1.3 equivalence. Keys
   per kind: `PIN` is shared per `turn_uid`; `REACTION` is per
   `(turn_uid, participant_uid, reaction)`. Thread resolution is `UpdateThread(status)` — not a
   second mutable annotation truth.
2. Set/clear is idempotent: re-setting an active annotation or clearing an inactive one
   succeeds without emitting an event. **Grant mapping (normative):** setting or clearing any
   annotation requires a write-level `core.conversation/1` grant on the target's Space (§4).
   Shared `PIN` keys are settable and clearable by **any** write-granted
   participant — including clearing someone else's — with attribution recorded: the set/clear
   rides the event envelope's `participant_uid` (spec 03). A PIN clear event carries the removed
   original `Annotation` unchanged, so its `participant_uid`/`created_at` continue to mean who set
   it; the envelope names who cleared it. `REACTION` is **per-participant**: the reaction key's
   participant is always the acting participant (§2), and the request has no field capable of
   addressing another participant's reaction. Clearing an absent own key is therefore the ordinary
   idempotent no-op, not an attempt to mutate someone else's row.
3. Annotations are mutable state outside immutable Turn records. `TurnView` carries them;
   annotating a `RUNNING` turn is legal.
4. `PIN` requires `reaction` to be absent. `REACTION` requires a non-empty sequence of valid
   Unicode scalar values. V1 treats that sequence as an opaque exact key: hosts perform no Unicode
   normalization and do not depend on a runtime emoji database or grapheme implementation;
   clients SHOULD lint for emoji presentation. `SetAnnotationResponse.annotations` is the complete
   active set for the Turn immediately after the transaction, ordered by the same canonical tuple
   as `ListAnnotations`; string components use lexicographic order over their unmodified UTF-8
   bytes. An idempotent no-op preserves the original annotation and timestamp and
   returns the transaction's current active set without emitting an event.

### 5.9 Listing and pagination

1. `ListSpaces`/`ListParticipants`/`ListThreads`/`ListTurns`/`ListDispatches`/`ListAnnotations`/
   `ListReadCursors` follow invariant #8 exactly: opaque `cursor` + `limit`, `next_cursor` absent on
   the last page. No offsets, no totals (v2's `total` invited
   unbounded count scans; unread arithmetic uses seqs and read cursors instead).
2. Pagination cursors over ledger-backed lists are stable under concurrent appends (the ledger is
   append-only) and SHOULD remain
   valid indefinitely; a host that cannot honor an old cursor MUST fail `FAILED_PRECONDITION`,
   never silently re-anchor. `ListSpaces` and `ListParticipants` use stable uid-key traversals;
   a row admitted after traversal begins may wait for the next fresh traversal, while a record
   update may be observed on a later page, but no row key that existed throughout the traversal
   may be duplicated or omitted. `ListReadCursors` uses a stable key traversal over
   `(participant_uid, thread_uid)`; concurrent value updates may be observed on a later page but
   MUST NOT duplicate or omit a row key that existed throughout the traversal.
3. `as_of_seq` obeys H2: computed atomically with the page against the same ledger, so the
   spec 03 §4.6 cold-start handshake works over `ListTurns`. Filters narrow rows, not the
   stream position — `as_of_seq` semantics are identical on filtered queries.
   `ListSpaces` and `ListParticipants` intentionally have no `as_of_seq`: neither directory is a
   materialization of the Space-ledger stream, and clients MUST NOT splice it against that stream.
   For a multi-page ledger-backed traversal, the first page pins one `as_of_seq = S`; every cursor
   page in that traversal MUST return the same `S` and the records as they existed at `S`.
   Implementations therefore retain a versioned projection or reconstruct from the ledger; serving
   later pages from an unversioned latest-only table is non-conforming. `ListThreads.statuses` empty
   means all statuses, matching the other ledger-backed list filters; `UNSPECIFIED` is invalid.
   A complete timeline cold start first calls `OpenConversationSnapshot(space_uid)`, which returns
   an opaque `snapshot_cursor` and the pinned `as_of_seq = S`. The cursor is authenticated and
   binds the principal, Space, protocol revision, and `S`. Supplying it to `ListThreads`,
   `ListTurns`, `ListDispatches`, or `ListAnnotations` makes every page report and materialize the
   same `S`; each method's ordinary page cursor also binds that snapshot cursor. `ListAsks`
   (spec 06) accepts the same cursor only when the request names exactly that one Space. A missing
   snapshot cursor keeps the existing standalone behavior of atomically choosing a boundary for
   that list traversal. Malformed, tampered, cross-principal, cross-Space, or cross-revision
   cursors are `INVALID_ARGUMENT`; a well-formed cursor whose retained history can no longer be
   honored is `FAILED_PRECONDITION`, never silently re-anchored.
4. **Host-declared caps.** The `core.conversation/1` registry entry publishes the host's
   `max_page_size` as capability metadata (spec 01 §5.2). A `limit` above it fails
   `RESOURCE_EXHAUSTED` — never silently clamped or degraded; `limit = 0` selects the host
   default, which MUST be ≤ the cap.
5. **Canonical list order.** `ListTurns.order = LIST_ORDER_UNSPECIFIED` is invalid; callers MUST
   choose `ASC` or `DESC`. Turns sort by their first appearance in the Space ledger, with the input
   Turn before target Turns and target Turns in `DispatchCreated.target_turns` order; `DESC` is the
   exact reverse. `ListDispatches` sorts by its `DispatchCreated` ledger sequence ascending.
   `ListAnnotations` sorts by `(turn_uid, kind, participant_uid, reaction-or-empty)` ascending.
   These orders, including each within-event ordinal, are part of the authenticated page cursor so
   pagination never falls back to uid creation timing or a runtime's incidental map order.

### 5.10 Space templates — the keep/drop decision (REVIEW-LOG open item)

**Dropped from the protocol, with reasons.** v2's template surface (`SpaceTemplateSummary`,
`Preview/CreateFrom/SaveSpaceTemplate`, six WS messages) bundled: agent presets and prompt
packs (spec 05 agent configuration), `ConversationTopology`/`TurnModelStrategy` (retired —
explicit dispatch targeting subsumes topology), and creation UX (`category`, `icon`,
`featured`, `sort_order`, `complexity_tier` — catalog merchandising, not coordination).
Nothing in a template needs cross-client protocol agreement; a client composes space creation
+ agent configuration RPCs. The real need — sharing a working space shape — is served by
**feature P4: signed portable space bundles (spec 11)**, which carry actual state, not
presets. A host-side preset catalog, if ever wanted, re-enters as a spec 05 hosting-profile
surface, never coordination core — the product direction wants fewer admin surfaces.

---

## 6. Conformance checklist

Executable against a black-box host (charter invariant #11), on top of spec 03's C1–C23:

- [ ] D1. **Rebuild:** drive multiple Threads with multi-agent dispatch, failure, cancel, tool use,
      images, pins/reactions, read cursors); restart host, fresh client; `ListParticipants` +
      `ListThreads` + `ListTurns` + `ListDispatches` + `ListAnnotations` alone reproduce participant
      display identity and attribution, provider/model, token/cost, error, guardrail, dispatch
      status/N-of-M, Thread state, reply trees, annotations.
      Separately: `ListReadCursors` still returns the durable, clamped cursor rows
      (advisory state, outside the strict guarantee — §5.1.2).
- [ ] D2. **Replay equivalence:** applying `SpaceLedgerEvent`s `1..S` to empty state equals the
      `ListThreads`/`ListTurns` materialization at `as_of_seq = S`, fuzzed across interleavings (H2).
- [ ] D3. `CreateDispatch` with N targets returns the `Dispatch` with N minted `QUEUED` turn
      uids **before** any delta is emitted; the response contains no output content.
- [ ] D4. **Partial-failure matrix:** for target outcomes {all ok}, {mixed}, {all failed},
      {with cancelled}, {with rejected}, the aggregate matches §5.2.4; one
      `DispatchStatusChanged` per transition.
- [ ] D5. `CancelTurn` on one of three running targets ends it `CANCELLED` (partial parts +
      usage retained), siblings unaffected, second cancel an idempotent no-op; `RegenerateTurn`
      mints a new dispatch reusing the original `input_turn_uid` (exactly one input row in the
      ledger) with sibling turns replying to it.
- [ ] D6. Terminal turns are immutable: no field differs between any two reads, across
      restart, forever.
- [ ] D7. Part streaming: `part_added` indexes contiguous; `part_delta` only on text-like
      parts; `part_updated` never on a text part; a mid-turn `TablePart`/`ImagePart` arrives
      complete and renderable.
- [ ] D8. Binary parts carry `artifact_uid` + `artifact_version` + `content_sha256` +
      `size_bytes`; the artifact
      resolves via spec 11 from a second client with no shared filesystem; hashes match.
      `turn_failed` carries a spec 01 `Error` — no string error shapes anywhere.
- [ ] D9. Budget flow (hosts with the capability): exhausted budget yields `BLOCKED` + Ask;
      approve → targets run; deny → `REJECTED` with `FAILED_PRECONDITION` + `BudgetExceeded`
      detail; the input turn survives in the ledger in all branches.
- [ ] D10. Annotations: set/clear each kind; `AnnotationChanged` replays to the state
      `ListAnnotations` reports; clearing another's pin is attributed to the clearer; resolving a
      Thread through `UpdateThread` emits `ThreadUpdated` and creates no annotation row.
- [ ] D11. Read cursors: regressions clamp (multi-device max-wins), future seqs reject, state
      survives restart, viewing Thread A never advances Thread B, and updates are observable on the
      attention stream with no Space-ledger event; `ListReadCursors` paginates without duplicate or
      missing stable row keys under concurrent value updates.
- [ ] D12. `ListTurns`: opaque-cursor pages exact and duplicate-free under concurrent appends;
      each filter narrows correctly; `as_of_seq` satisfies spec 03 C11. `idempotency_key`
      replay returns the original `Dispatch`; same key + different payload → `INVALID_ARGUMENT`.
- [ ] D13. Every §3 service method and §4 stream arm is unreachable without `core.conversation/1`
      (`CAPABILITY_UNAVAILABLE`); budget arms never occur without the budget capability.
- [ ] D14. **No attribution spoofing:** every mutating RPC derives the acting
      `participant_uid` from the session principal — host-stamped, never client-supplied
      (schema audit: no writable participant field on any mutating request). A session
      attempting to set/clear another participant's reaction or advance another
      participant's read cursor fails; the resulting annotation/cursor rows are always
      keyed to the caller's participant.
- [ ] D15. **Caps enforced, not degraded:** `ListSpaces`/`ListParticipants`/`ListThreads`/
      `ListTurns`/`ListDispatches`/`ListAnnotations`/`ListReadCursors`
      with `limit` above the published `max_page_size` fail `RESOURCE_EXHAUSTED`; at
      exactly the cap they succeed with a full page.
- [ ] D16. **Thread containment:** Space creation atomically produces Main; branching with
      `origin_turn_uid` copies no turns; every Turn/Dispatch resolves to its Thread; cross-Thread
      replies/regeneration reject atomically; one Space-ledger subscription projects all Threads;
      resolve/archive/reactivate never hard-deletes a Thread or its ledger.
- [ ] D17. **Autonomy provenance:** a Dispatch with an active matching `autonomy_session_uid`
      records it immutably; wrong participant/Space/Thread/target or an expired/revoked session
      fails before minting any Turn; session revocation prevents regeneration and invalidates
      outstanding execution leases without changing completed ledger facts.
- [ ] D18. **Space lifecycle:** `CreateSpace` atomically returns one `ACTIVE` Space whose
      `default_thread_uid` resolves to its one Main Thread; same-key replay returns the same Space
      and default uid, and conflicting replay fails. Rename updates only display data. Archive sets
      status/time and ends the Space ledger atomically after rejecting live producers; reactivation
      and later Space mutations fail. Deleting an active Space fails, deleting an archived Space
      tombstones it, same-key replay returns the original deletion result, and its uid can never be
      recreated or imported.
- [ ] D19. **Directory pagination and authorization:** `ListSpaces` and `ListParticipants` produce
      stable, duplicate-free opaque-cursor pages under concurrent creates/admissions and updates.
      Filters are exact, deleted Spaces never appear, deactivated Participants appear only when
      requested, and unauthorized Space rows affect neither page contents nor pagination metadata.
- [ ] D20. **Roster completeness:** after human creation plus hosted-agent admission, every
      Participant referenced by a Turn, target, Ask, annotation, or read cursor is returned by an
      unfiltered `ListParticipants(include_deactivated = true)` traversal; deactivation blocks new
      targeting while preserving the directory row and all historical attribution.

---

## 7. Disposition matrix (charter §5 traceability)

### 7.1 `SpaceTurn` fields (`space_template_messages.proto:102`)

| v2 field | Disposition | v3 |
|---|---|---|
| `turn_id`, `root_turn_id`, `reply_to_turn_id` | rename (N2/N3) | `turn_uid`, `root_turn_uid`, `reply_to_turn_uid` |
| `agent_id` | redesign | `participant_uid` — attribution unified for humans and agents (D5) |
| `status` (string) | redesign | `TurnStatus` enum (N10) |
| `input_text` + `output_text` on one row | redesign | split: input turn and agent turns are separate attributed `Turn`s; content is `repeated ContentPart` |
| `conversation_topology`, `transcript_visibility` | **drop** | explicit dispatch target sets subsume DIRECT/BROADCAST/SHARED-TEAM routing; visibility is a presentation concern — sub-agent chatter uses the intra-Thread reply graph (§5.5) and is collapsed client-side |
| `summary_turn_id` | **drop** | orchestrator summaries retired (§7.2); a synthesis is an ordinary turn in the Thread |
| `execution_mode`, `reasoning_effort` | move | spec 05 `ExecutionOverrides`, carried per dispatch |
| `prompt_tokens`, `completion_tokens`; `total_tokens` | carry; **drop** | `TurnUsage.prompt_token_count` / `completion_token_count` (N8); `total_tokens` dropped — derivable, carrying it invites drift |
| `created_at`, `completed_at` | carry | same names, plus new `started_at` / `duration_ms` |
| `input_content` / `output_content` (`ContentEnvelope`) | redesign | `Turn.parts` (typed oneof, §3) |
| — (absent in v2) | **new** | `thread_uid`, `dispatch_uid`, `provider_ref`, `model_ref`, `usage.cost`, `error`, `guardrail` — the ledger-rebuild fields (§1.3) |

### 7.2 Coordinator RPCs (`coordinator_service.proto`)

| v2 surface | Disposition | v3 |
|---|---|---|
| `SubmitSpaceInput` (`text`, `source`, `target_agent_ids`, `reply_to_turn_id`, `execution_mode`, `reasoning_effort`, `conversation_topology`) + `SubmitSpaceInputResponse` (`turn_id`, `output_text`) | redesign | `CreateDispatch`: typed parts replace `text`; `target_participant_uids` replace `target_agent_ids`; `source` dropped (attribution = acting participant); mode/effort → spec 05 overrides; topology dropped. Response = async `Dispatch` with all turn uids, **no output in the response** (§5.2.2) |
| `CancelTurn(space_uid, turn_id)` → `bool acknowledged` | redesign | `CancelTurn(turn_uid)` → the resulting `Turn` (globally unique uid, real state, no bool); plus new `CancelDispatch` for scoped/all cancel |
| — (absent in v2) | **new** | `RegenerateTurn` (§5.3.3) |
| `CallAgent` / `GetAgentCallHandle` / `ListAgentCallHandles` (`lineage_id`, `hop_count`, `timeout_ms`, `mode`) | redesign | agent-to-agent = agent-attributed `CreateDispatch` + reply graph (§5.5.2); call handles dissolve into `Dispatch`/`Turn`; loop guards → spec 05 |
| `ListPendingFeedback` / `GetFeedbackRequest` / `ResolveFeedback` | move | spec 06 — the one Ask channel |
| `SubmitOrchestratorCommand` / `GetOrchestratorCommand`, `OrchestratorCommand` (+`Event`, +`Error`), WS `orchestrator.command` / `orchestrator.get_command` / `orchestrator.event` | **drop** | the untyped `Struct` tunnel is retired outright (invariant #4). Uses dissolve: turn-driving commands → `CreateDispatch`/`CancelTurn`; space mutations → space RPCs (spec 02 domain); task-like commands → spec 08 WorkItems. `command_id`/`correlation_id` per spec 02 §7 |
| `OrchestratorSummaryArtifact` / `~Participant` / `~Highlight` | **drop** | its job (per-agent N-of-M outcome) is `Dispatch` + target turns natively; summaries are client-side (app A2) or spec 11 artifacts |

### 7.3 Content (`artifact_types.proto`)

| v2 field | Disposition | v3 |
|---|---|---|
| `ContentPart.type` (string: "text"/"data"/"file") | redesign | typed `oneof part` (N10) |
| `ContentPart.text` | carry | `TextPart` / `MarkdownPart` / `CodePart` (typed per intent, not sniffed via mime) |
| `ContentPart.data` (base64 string) | **drop** | inline binary banned; artifact refs + spec 11 transfer (invariant #4) |
| `ContentPart.uri` (bare local path) | redesign | `artifact_uid` — fetchable from any device (driver 1b.1) |
| `ContentPart.mime_type`, `title`, `preview_text` | carry / drop | `media_type` on binary parts (IANA, N15); `title` → `FilePart.filename`; `preview_text` dropped (clients derive) |
| `ContentPart.metadata`, `ContentEnvelope.metadata` (Struct) | redesign | `ExtensionPart` — the one documented, capability-gated Struct point |
| `ContentEnvelope` (`schema_version`, `kind`, `primary_mime_type`, `preview_text`, `supports_inline`) | **drop** | no envelope needed: `repeated ContentPart` on the turn; versioning is the handshake (invariant #2); rendering hints derivable from typed parts |
| `Artifact`, `ArtifactProvenance` | move | spec 11 (storage, provenance, trust); this spec only references `artifact_uid` |

### 7.4 Events (`events.ts` `TypedTurnEventPayload` / `TurnStreamPayload`)

| v2 event / field | Disposition | v3 |
|---|---|---|
| `turn.started`; `turn.cancelled` | carry | `TurnStarted` (carrying the full initial `Turn`); `TurnCancelled` |
| `turn.completed` (`usage`, `metadata.modelId/providerId/durationMs`, `finalMessage`) | redesign | `TurnCompleted` (usage/duration) — provider/model/cost also frozen onto the **ledger record**, the §1.3 fix; `finalMessage` gone (parts are the content) |
| `turn.failed` (`errorMessage`, `errorCode` strings) | redesign | `TurnFailed` with the spec 01 `Error` (invariant #5) |
| `TurnStreamPayload.delta` / `done` / per-(turn,agent) `seq` | redesign | `part_delta` on typed parts; completion via turn events; seq is the spec 03 envelope's |
| `TurnStreamPayload.streamKind = "provider_client"` | move | raw provider feed is spec 05 (session/terminal streams), not the conversation ledger |
| `reasoning.delta` | carry | `part_delta` on a `ReasoningPart` |
| `tool.started` / `tool.completed` (`result: unknown`, `isError`) | redesign | `part_added`/`part_updated` with `ToolUsePart` (§5.4.3); result typed as `result_parts` + `Error` |
| `rate_limited` (`retryAfterMs`, `attempt`, …) | carry | `TurnRetrying` (N6/N7-clean: `retry_at` Timestamp, `attempt_count`) |
| `state.changed` (`AgentActivityState`); `approval.requested` / `approval.resolved` | move | spec 06 — presence and Ask events respectively |
| `work_item.event` | move | spec 08 board stream (`STREAM_KIND_BOARD_EVENTS`) — off the Space ledger |
| `turn.started.launchSnapshots` (`CliLaunchSnapshot`), `effectiveSafetyProfileId` | move | spec 05 (runtime/session linkage); safety-profile surfacing folds into `GuardrailNotice` + spec 07 |
| — (absent in v2) | **new** | `ThreadCreated`, `ThreadUpdated`, `DispatchCreated`, `DispatchStatusChanged`, `AnnotationChanged`, `BudgetThresholdReached`, `GuardrailRaised` |

### 7.5 Listing, sessions, templates (`space_template_messages.proto`)

| v2 surface | Disposition | v3 |
|---|---|---|
| Space CRUD/config (`space.create/get/list/archive/delete`) with dual ids and unbounded/ad-hoc list shapes | carry, regenerated | `SpaceService.CreateSpace/GetSpace/ListSpaces/UpdateSpace/DeleteSpace`: one `space_uid`, typed lifecycle, opaque-cursor pagination, idempotent create/delete, atomic default Thread (§3, §5.0.1) |
| No authoritative paginated Space roster query | **new** | `SpaceService.ListParticipants`: generated `Participant` rows, kind/activity filters, opaque cursor, grant-filtered Space scope (§3, §5.0.2) |
| `ListSpaceTurns` (`limit` + `offset` + `last_seen_turn_id`; response `total` + `next_offset`) | redesign | `ListTurns`: opaque `cursor` + `limit` + `next_cursor` (invariant #8), `as_of_seq` (H2), typed filters; `total` dropped (§5.9.1) |
| `ResumableSession`, `ListResumableSessions`, `ResumeSession` (`continuity_mode`, `checkpoint_id`, `last_turn_id`) | redesign | split: transport sessions are deliberately non-resumable (spec 01 §8.5); the timeline is always resumable by construction (spec 03 §4.6 + this ledger); provider-context continuity (`checkpoint_id`) → spec 05 runtime session refs |
| `SpaceTemplateSummary`, `TemplateAgentDefinition`, `Preview/CreateFrom/SaveSpaceTemplate` (+ responses), WS `space.*template*` (6), `template_id` / `prompt_pack_id` / `agent_preset_ids` | **drop** | decision §5.10: creation-UX bundle, not coordination; the real need is served by P4 signed space bundles (spec 11); presets may return as a spec 05 profile surface |
| `TurnModelStrategy` (SEQUENTIAL_ALL … ADAPTIVE_AUTO), `CoordinatorRole`; `ConversationTopology`, `TranscriptVisibility` enums (`common.proto`) | **drop** | orchestration strategies were host-internal choreography leaked to the wire — v3 expresses fan-out as explicit dispatch targets, sequencing as threaded agent-initiated dispatches (§5.5.2); topology/visibility per §7.1 |

---

## 8. Open questions & seams imposed on other specs

1. **Spec 06 (seam — updated 2026-07-14):** the bounded attention projection carries the
   subscriber's `ReadCursor` rows for included Threads plus exact omission counts
   (`AttentionSnapshot.read_cursors`, spec 06 §3/§4.8); the Ask model registers `ASK_KIND_BUDGET`
   referencing a `dispatch_uid` with approve/deny resolution (§5.6.3), and this spec mounts
   the `ask_raised`/`ask_resolved` `SpaceLedgerEvent` arms (§3) whose payloads spec 06 owns.
2. **Spec 10 (reconciled 2026-07-14):** owns `Budget` (`bgt` prefix reserved in spec 02 §4),
   `DispatchUsageCaps`, the thresholds behind `budget_threshold_reached`, `BudgetExceeded`, the
   `BudgetDetail`/`BudgetResolutionDetail` Ask payloads, atomic reservations/charges, and the
   one-Dispatch override ledger. It adopts this spec's `TurnUsage`/`MonetaryAmount`.
3. **Spec 11 (seam):** artifact creation before/atomic with part emission (§5.4.4);
   turn↔artifact backlinks; whether `content_sha256` needs algorithm agility.
4. **Spec 05 (seam):** `ExecutionOverrides` is now defined; remaining ownership covers
   cancel-signal delivery, loop guards, the
   `provider_client` raw-feed stream; AgentSession (`ags_`) and WorkspaceCheckout (`wco_`) links to
   `thread_uid`; ACP/Foundation Models/A2A/vendor/PTY adapter precedence; execution leases and
   `restricted | native | isolated` profiles; every lease created under delegated autonomy binds
   `autonomy_session_uid` and the approved mission/plan digest and is invalidated on session stop.
5. **Spec 07 (seam):** owns `AutonomySession`, mission-envelope validation, material-deviation
   prompts, mission-grant expiry/revocation, and the rule that the session only narrows ordinary
   grants. This spec only records immutable Dispatch provenance.
6. Open: `TablePart` minimalism (string cells vs rich cells vs "just use markdown"); whether spec
   06 wants a distinct "note" affordance or blesses `CreateDispatch(targets: [])`.

---

*End of draft. Review cycle: one pass with the user, then versioned; changes via changelog
discipline (charter §9.3).*
