<!-- planning_classification: reference -->
<!-- planning_last_reviewed: 2026-07-14 -->

> **DRAFT — spec 12 of the Spaceskit protocol rewrite (P1, optional voice profile). Not yet
> reviewed. Binding once it passes its review cycle per CHARTER.md. Normative keywords
> (MUST/SHOULD/MAY) per RFC 2119. Package: `spaces.v1`.**

# Spec 12 — Voice & Cross-Device Handoff

## September 5, 2026 — MVP scope amendment

PTT capture/reply on Mac and phone, plus Watch capture relayed through iPhone, are in the MVP.
App Intents expose supported status/open/capture actions to Siri and Shortcuts through ordinary
Host APIs and authorization. Verify each action on target SDK and physical devices; Siri exposure
is not a promise of unrestricted conversational control. Preserve explicit capture, route
confirmation, exactly-once durable commit semantics via idempotency, and raw-audio privacy.
Watch offline capture is visibly queued until phone/Host acknowledgement; high-risk answers require
the appropriate authenticated phone/Mac ceremony. Foundation Models may summarize or propose
routing from bounded authorized input, never grant authority. Unavailable models or denied speech
permissions provide honest typed/text fallback; they do not suppress explicit agent attention.
Advanced autonomous Concierge missions, broad system actions and always-listening behavior are not
added to the release. Existing no-ambient-capture and no-direct-Watch-Host rules remain binding.

This amendment governs the release scope described here; unchanged wire/security behavior below
remains binding. See [APP-PLAN](../APP-PLAN.md) and the dated REVIEW-LOG entry.

Defines the optional voice profile: explicit push-to-talk (PTT), capture/transcription privacy,
ordinary Turn/Dispatch commit, cross-Space Concierge routing, adaptive spoken responses, audio
interruption, iPhone/iPad behavior, Watch-through-iPhone delivery, and cross-device handoff.

Voice is an input/output adapter to the room. It creates no parallel transcript, voice ledger, Ask
channel, session-resume scheme, or execution authority. Final input is an ordinary spec-04
Dispatch/input Turn; questions and confirmations are spec-06 Asks; saved audio is a spec-11
Artifact; remote/Watch identity and delivery are spec 09.

Companions: spec 01 (transport/binary frames), spec 02 (`call_` identity), spec 03 (one stream
model), spec 04 (Threads/Turns/Dispatches), spec 06 (routing confirmation), spec 07 (Grants), spec 09
(paired Clients, Watch provenance, reconnect), and spec 11 (voice-memo artifact transfer).

---

## 1. Goals and non-goals

### 1.1 Goals

1. Press visibly starts local capture; release finalizes and submits; cancel discards.
2. Partial transcripts remain local UI state. Exactly one final transcript becomes one ordinary
   input Turn/Dispatch, idempotently.
3. Route across Spaces/Threads without guessing when ambiguity would surprise the human.
4. Speak concise answers/acknowledgements while keeping the complete result visual and durable.
5. Keep raw microphone audio bounded and ephemeral unless the human explicitly saves an Artifact.
6. Let a full iPhone/iPad client perform the same flow; relay a focused Watch through its iPhone.
7. Hand an already committed/waiting interaction between devices without forking conversation
   history or replaying a command.

### 1.2 Non-goals

- Always-listening capture, wake-word surveillance, or an ambient microphone service.
- A durable call transcript distinct from the Space ledger.
- Uploading raw microphone audio to the Host for ordinary v1 transcription.
- Direct Watch-to-Host networking or a Watch background socket.
- Treating speech, transcription, or route-model output as authorization.
- Guaranteed background execution on iOS/watchOS.
- Standardizing Apple Speech/AVAudioSession/Handoff API types on the wire.

---

## 2. Concepts

### 2.1 VoiceCall (`call_`)

A `VoiceCall` is a Host-owned record for one PTT capture and its resulting interaction. It is not a
conversation or transport session. It links capture provenance, selected route, optional routing
Ask, the one committed Dispatch/input Turn, and optional saved voice-memo Artifact.

One capture creates at most one Dispatch. An idempotent replay returns the same VoiceCall and
Dispatch. A new press creates a new call even when it continues the same Thread.

### 2.2 Local capture

The originating device owns microphone capture, the bounded raw-audio ring, local partial
transcripts, earcon/waveform feedback, audio-route observation, and final transcription. Mac,
iPhone, and iPad transcribe locally when supported. A Watch may transcribe locally or transfer its
bounded encrypted capture to its paired iPhone for transcription. The Host receives the final text,
not ordinary raw capture audio.

### 2.3 Route

A route names an existing Space and Thread plus an action:

- `NOTE`: zero-target spec-04 Dispatch; capture only.
- `DISPATCH`: explicit target agent participants.
- `CONCIERGE`: input explicitly targeting the dedicated Concierge participant/controller, which may
  answer locally or propose ordinary Dispatch/WorkItem behavior under specs 04/07.

Route confidence is presentation metadata, never authorization. The Host validates membership,
Thread containment, grants, target participants, and any autonomy envelope at commit.

### 2.4 Spoken response

Speech is a derived rendering of durable text/result state. A `SpeechPlan` identifies the durable
Turn it summarizes and chooses silent, local synthesis, or streamed audio. Spoken output never
contains facts absent from the referenced result and never substitutes for the full visual Turn.

---

## 3. PTT lifecycle

```text
LOCAL_ARMED -> LOCAL_CAPTURING -> LOCAL_FINALIZING
     |               |                  |
     +----------> LOCAL_CANCELLED        +-> LOCAL_QUEUED (offline)

CommitPtt (immediate, or after reconnect)
     |
HOST_CAPTURING_REF -> [AWAITING_ROUTE] -> COMMITTING -> COMMITTED -> COMPLETED
        |                    |                |            |
        +----------------> CANCELLED <--------+            +-> FAILED
```

Local states before Host acknowledgement are UI states, not protocol entities. Host states belong to
`VoiceCall`:

1. **Press.** The device checks microphone permission and audio route, acknowledges capture locally,
   starts the bounded ring, then best-effort calls `BeginPtt`. Capture does not wait for Host/network.
2. **Capture.** Partial transcripts may update local UI. They MUST NOT be sent as Turns, ledger
   events, push payloads, presence, or route commands.
3. **Release.** The device finalizes transcription, stops the microphone, and sends `CommitPtt` with
   final text, one stable capture idempotency key, provenance, and route input.
4. **Cancel.** Escape/system cancellation calls `CancelPtt` when a Host call exists and always erases
   the local ring. No Turn/Dispatch is created.
5. **Route.** Explicit valid route commits immediately. An ambiguous route with a valid routing
   anchor creates exactly one canonical spec-06 confirmation Ask and sets `AWAITING_ROUTE`; no
   Turn exists yet. Without an explicit route or valid anchor, the Host returns
   `VOICE_ROUTE_ANCHOR_REQUIRED` and the client presents an explicit Space/Thread picker.
6. **Commit.** The Host uses spec 04 `CreateDispatch` semantics and the capture idempotency key to
   atomically create one Dispatch, one final human input Turn containing the transcript, and target
   Turns. It then records those uids on VoiceCall. There is no voice-specific ledger event.
7. **Complete.** Target results arrive through the Space ledger. Speech planning/playback is derived
   and may end independently; it does not change Dispatch completion.

Crash rule: before the Dispatch transaction, retry may continue routing/commit; after it, lookup by
capture idempotency key returns the committed call/Dispatch. No crash boundary may create a call
with two Dispatches or a Dispatch without a retrievable call provenance record.

---

## 4. Routing and confirmation

### 4.1 Route precedence

The Host evaluates candidates in this order:

1. an explicit Space/Thread/route selected by the human in the current UI or system intent;
2. the originating Client's currently focused Thread when the capture began, if still visible;
3. a single unambiguous Concierge route derived from explicit request words and visible Host
   attention/context;
4. otherwise confirmation.

Recent history, embeddings, model confidence, device focus, or “last Space” MAY rank candidates but
MUST NOT silently cross Spaces when two plausible targets remain, select a new external recipient,
or authorize a high-risk effect.

The Host normalizes every selected route before commit: `NOTE` has no target participants;
`DISPATCH` has at least one explicitly authorized target; `CONCIERGE` carries exactly one target,
which MUST equal the registered Concierge participant/controller. The Host never injects or
retargets that participant. Every `thread_uid` belongs to `space_uid`, every `reply_to_turn_uid`
belongs to that Thread, and duplicate targets are rejected as `VOICE_ROUTE_INVALID`. The Host never
reorders targets before candidate digesting or spec-04 dispatch creation, so its candidate digest
binds the explicit wire order. The executable conformance fake preserves that same order and rejects
duplicate targets before creating new call or Ask truth. Any mismatch is `VOICE_ROUTE_INVALID`,
never retargeting.

### 4.2 Confirmation Ask

Every pre-route call carries a **routing anchor**: an existing visible Space/Thread used only to
place the confirmation Ask and preserve attribution. An app surface uses the Thread focused when
capture began; a global/system surface uses an explicit configured Concierge home Thread. The Host
revalidates the anchor at `CommitPtt`. It MUST NOT infer one from a private/unavailable “last Space.”
The anchor does not constrain the candidates and grants no access to them.

Ambiguity raises `ASK_KIND_CONFIRMATION` through spec 06 in that anchor Thread, with
`asking_participant_uid` set to the dedicated Concierge participant/controller. `turn_uid` and
`dispatch_uid` are absent because the final input has not committed. The Ask's generic
`ExtensionDetail` has `extension_uri = "spaces.voice.route/1"`; its Struct payload is the canonical
proto-JSON mapping of the bounded `VoiceRouteConfirmation` below. Each
`AskOption.option_key` maps exactly to one candidate digest. The extension URI and payload schema
reference MUST be advertised under `profile.voice/1` capability metadata.

The Ask uses `FORK_RESUME`: answering starts a fresh Host-executed Concierge routing continuation
from the persisted VoiceCall and chosen candidate, so it remains answerable across Host restart and
does not depend on a suspended provider session. No agent transcript exists before the final
Dispatch, and no parallel voice confirmation RPC exists.

Answering atomically resolves the Ask, selects the exact candidate, and commits the ordinary
Dispatch. Cancel/expiry cancels the call and creates no Turn. A route changed after display produces
a new Ask; labels never broaden the signed/stored candidate.

### 4.3 Cross-Space Concierge

The Concierge receives only the final transcript plus explicit, grant-checked route context. “All
Spaces” means spec-06 attention plus targeted retrieval, not ambient Space databases. A pure local
navigation/capture reflex normalizes to `NOTE` and commits the human input as an ordinary zero-target
Dispatch in the chosen Thread. A private answer uses `CONCIERGE`, targets the dedicated Concierge
participant/controller, and returns its durable response as the ordinary spec-04 target Turn.
Delegated/effectful work uses the non-owner principal and spec-07 AutonomySession/Ask rules.

---

## 5. Audio privacy, transcription, and artifacts

1. Capture is PTT-only. A visible/accessible state and optional earcon indicate start/stop; capture
   after release/cancel is forbidden.
2. The device advertises/enforces `VoiceLimits`. Reference defaults: 120 s capture, 8 MiB raw ring,
   32 KiB final UTF-8 transcript. Exceeding a limit stops capture visibly and fails closed.
3. Raw audio exists only in bounded memory by default. Unless the human has already initiated the
   explicit save path in item 6, it is zeroed/released immediately after final transcription and
   `CommitPtt` serialization, or immediately on cancellation/failure.
4. Watch fallback MAY keep a protected, encrypted queued capture only until paired-iPhone
   transcription. It has a visible deadline (`max_offline_audio_retention_ms`, reference 15 min),
   byte/duration bounds, and is deleted on transcription, cancellation, relationship revocation, or
   expiry. Expiry produces no guessed transcript.
5. Partial transcripts are device-local and disposable. Only `final_transcript` crosses the
   protocol. The user can edit it before release/commit; the submitted bytes are the exact Turn text.
6. Saving audio is a separate explicit action made while the bounded capture still exists:
   `BeginVoiceMemoSave` creates a spec-11 audio Artifact/upload Transfer. Audio bytes use spec 11
   transfer framing, not the voice stream. Once this action is explicit, a protected local pending
   upload MAY outlive the in-memory ring, but only within the declared Artifact/Transfer byte,
   encryption, and expiry bounds. Commit/cancel/expiry deletes it. A save failure never silently
   retains audio and does not undo an already committed transcript.
7. Transcription adapters are replaceable. Engine name/quality MAY appear in diagnostics and
   VoiceCall provenance, not in Turn identity or routing authority.
8. Microphone/Speech permission denial is explicit and recoverable. No fallback requests broader
   permission, uploads audio, or enables always-on capture.

---

## 6. Adaptive response and interruption

### 6.1 Planning

`PlanSpeech` is deterministic from the durable result, bounded presentation context, user/device
preference, privacy route, and declared limits:

- concise answer/confirmation: MAY speak the answer;
- long result or long-running work: speak a short acknowledgement/progress sentence and show the
  complete visual result;
- headphones/private route: prefer configured speech behavior;
- speaker in silent/private context, VoiceOver conflict, active call/media, or explicit silent
  preference: remain silent;
- Watch: concise playback only; long output hands off or remains visual on iPhone/Mac.

`spoken_text` is bounded (reference 400 Unicode scalars) and linked to `source_turn_uid`. The source
Turn remains authoritative. Clients MAY synthesize locally. When Host-streamed synthesis is used,
audio rides `STREAM_KIND_VOICE_AUDIO` scoped to `call_uid`.

### 6.2 Voice stream and binary frames

`STREAM_KIND_VOICE_AUDIO` is **lossy**, call-scoped, short-lived, and server→client only in v1. Text
frames carry `VoiceEvent`; when `transport.binary/1` is negotiated, audio chunks SHOULD use spec
01's binary-frame layout with `(call_uid, STREAM_KIND_VOICE_AUDIO)`, the same `seq`, and IANA content
type. A binary chunk is semantically the `audio` arm of `VoiceEvent`; text/binary events interleave
in one seq space and obey spec 03 cursor/gap/backpressure rules.

Retention is a bounded playback ring (reference: 30 s or 2 MiB, whichever is smaller). A gap means
the client stops/restarts at a safe boundary or falls back to local synthesis/text; it never guesses
missing compressed bytes. Capture upload does not use this stream.

### 6.3 Interruption

- `InterruptSpeech` is idempotent, stops playback promptly, emits/returns an interrupted end reason,
  and does not cancel the underlying Dispatch.
- Audio route loss/change pauses or stops safely; automatic resume is allowed only on a compatible
  private route and before plan expiry. Otherwise the visual result remains.
- Starting PTT interrupts current Spaces speech before microphone capture.
- System calls, Siri, alarms, media-session revocation, app suspension, and device lock follow local
  platform policy; they surface typed interruption reasons and never fabricate completion.
- `CancelPtt` before commit cancels capture. After commit it returns the existing call and callers
  use spec-04 `CancelTurn`/`CancelDispatch` for work cancellation.

---

## 7. Cross-device delivery and handoff

### 7.1 Full iPhone/iPad client

iPhone/iPad is an ordinary paired full Client: it may choose Spaces/Threads, PTT, commit Dispatches,
fetch artifacts, answer Asks, observe/cancel work, and resume ledger/attention streams through spec
09. Cellular/LAN route changes do not change VoiceCall or Dispatch identity. Offline `CommitPtt` is
visibly queued with the stable capture idempotency key; stale credentials, revoked Client, or invalid
route fail instead of silently retargeting.

### 7.2 Watch through iPhone

Watch capture follows §5 locally. The final transcript and `CommitPtt` request are nested in spec
09 `RelayWatch` with `WatchProvenance`; its `idempotency_key` equals the voice capture idempotency
key. The Host verifies Watch origin, transporting iPhone, relationship generation, freshness, and
signature before normal voice grants/routing. Immediate and queued delivery produce the same call
and Dispatch; altered duplicate payload under the key is rejected.

If Watch cannot transcribe, encrypted bounded audio transfers only to its paired iPhone, which
transcribes and constructs the exact Watch-provenance request. That device-local transfer is not a
Host voice stream. Revoking either device deletes queued capture, invalidates old relationship
generation, and denies replay. High-risk route/effect approval hands off to an eligible Mac/iPhone
spec-07 approval key; Watch provenance is not biometric proof.

### 7.3 Handoff

Handoff moves presentation/control, never authority or transcript truth:

1. `CreateVoiceHandoff` mints a short-lived, single-use, target-Client-bound token for one call.
2. `AcceptVoiceHandoff` requires the same Principal/human Participant and a non-revoked target
   Client, consumes the token atomically, and returns VoiceCall plus authoritative Turn/Ask refs.
3. The target fetches ledger/attention state and resumes observation or speech from current truth.
   It does not replay `CommitPtt` or create a new Dispatch.
4. Active microphone capture cannot move between devices. The source must release/commit or cancel;
   the target may begin a new call. Raw audio is never embedded in Handoff/`NSUserActivity`.
5. Handoff is valid for `AWAITING_ROUTE`, committed/running work, results, and speech control. Ask
   answers and high-risk approvals still follow specs 06/07 on the accepting Client.
6. Expired/replayed/wrong-Client tokens fail closed. Source disconnection does not invalidate an
   already committed Dispatch.

The token is high-entropy, stored hashed, expires after a short Host-declared interval (reference:
60 s), and is the only call-specific value placed in an Apple Handoff/`NSUserActivity` payload.
Transcript, route candidates, raw audio, Ask content, grants, and result text are fetched only after
the target establishes its authenticated Host session and accepts the token.

---

## 8. Wire sketch

Illustrative proto; normative schemas will be emitted in P2.

```proto
enum VoiceCallState {
  VOICE_CALL_STATE_UNSPECIFIED = 0;
  VOICE_CALL_STATE_CAPTURING = 1;
  VOICE_CALL_STATE_FINALIZING = 2;
  VOICE_CALL_STATE_AWAITING_ROUTE = 3;
  reserved 4; // offline queueing is Client-local, never a Host VoiceCall state
  VOICE_CALL_STATE_COMMITTING = 5;
  VOICE_CALL_STATE_COMMITTED = 6;
  VOICE_CALL_STATE_COMPLETED = 7;
  VOICE_CALL_STATE_CANCELLED = 8;
  VOICE_CALL_STATE_FAILED = 9;
}
enum VoiceRouteKind {
  VOICE_ROUTE_KIND_UNSPECIFIED = 0;
  VOICE_ROUTE_KIND_NOTE = 1;
  VOICE_ROUTE_KIND_DISPATCH = 2;
  VOICE_ROUTE_KIND_CONCIERGE = 3;
}
enum VoiceSourceSurface {
  VOICE_SOURCE_SURFACE_UNSPECIFIED = 0;
  VOICE_SOURCE_SURFACE_APP = 1;
  VOICE_SOURCE_SURFACE_GLOBAL_SHORTCUT = 2;
  VOICE_SOURCE_SURFACE_APP_SHORTCUT = 3;
  VOICE_SOURCE_SURFACE_ACTION_BUTTON = 4;
  VOICE_SOURCE_SURFACE_SHARE_SHEET = 5;
  VOICE_SOURCE_SURFACE_WATCH = 6;
}
enum VoiceFailureReason {
  VOICE_FAILURE_REASON_UNSPECIFIED = 0;
  VOICE_FAILURE_REASON_PERMISSION_REQUIRED = 1;
  VOICE_FAILURE_REASON_CAPTURE_LIMIT_EXCEEDED = 2;
  VOICE_FAILURE_REASON_AUDIO_ROUTE_UNAVAILABLE = 3;
  VOICE_FAILURE_REASON_TRANSCRIPTION_FAILED = 4;
  VOICE_FAILURE_REASON_EMPTY_TRANSCRIPT = 5;
  VOICE_FAILURE_REASON_ROUTE_CONFIRMATION_REQUIRED = 6;
  VOICE_FAILURE_REASON_ROUTE_ANCHOR_REQUIRED = 7;
  VOICE_FAILURE_REASON_ROUTE_INVALID = 8;
  VOICE_FAILURE_REASON_CALL_ALREADY_COMMITTED = 9;
  VOICE_FAILURE_REASON_RAW_AUDIO_EXPIRED = 10;
  VOICE_FAILURE_REASON_HANDOFF_INVALID = 11;
  VOICE_FAILURE_REASON_PLAYBACK_INTERRUPTED = 12;
}
message VoiceFailure { VoiceFailureReason reason = 1; }
message VoiceRoute {
  VoiceRouteKind kind = 1;
  string space_uid = 2;
  string thread_uid = 3;
  repeated string target_participant_uids = 4;
  optional string reply_to_turn_uid = 5;
}
message VoiceRouteCandidate {
  string option_key = 1;
  VoiceRoute route = 2;
  string label = 3;
  string reason = 4;
  bytes candidate_sha256 = 5;
}
message VoiceRouteConfirmation {
  string call_uid = 1;
  repeated VoiceRouteCandidate candidates = 2;
  bytes candidate_set_sha256 = 3;
}
message VoiceCaptureProvenance {
  string originating_client_uid = 1;
  optional string watch_client_uid = 2;
  VoiceSourceSurface source_surface = 3;
  string transcription_engine_ref = 4;
  bool transcription_fallback_used = 5;
  optional string audio_route_ref = 6;
}
message VoiceCall {
  string call_uid = 1;
  string principal_uid = 2;
  string participant_uid = 3;
  VoiceCallState state = 4;
  VoiceCaptureProvenance provenance = 5;
  optional VoiceRoute route = 6;
  optional string routing_ask_uid = 7;
  optional string dispatch_uid = 8;
  optional string input_turn_uid = 9;
  optional string voice_memo_artifact_uid = 10;
  string capture_idempotency_key = 11;
  google.protobuf.Timestamp created_at = 12;
  google.protobuf.Timestamp updated_at = 13;
  optional Error error = 14;
  optional string routing_anchor_space_uid = 15;
  optional string routing_anchor_thread_uid = 16;
}
message VoiceLimits {
  uint64 max_capture_duration_ms = 1;
  uint64 max_raw_audio_bytes = 2;
  uint64 max_offline_audio_retention_ms = 3;
  uint64 max_final_transcript_bytes = 4;
  uint32 max_route_candidate_count = 5;
  uint32 max_spoken_text_scalar_count = 6;
  uint64 max_streamed_audio_bytes = 7;
  uint64 max_streamed_audio_duration_ms = 8;
}

message BeginPttRequest {
  VoiceCaptureProvenance provenance = 1;
  optional VoiceRoute explicit_route = 2;
  string capture_idempotency_key = 3;
  optional string routing_anchor_space_uid = 4;
  optional string routing_anchor_thread_uid = 5;
}
message BeginPttResponse { VoiceCall call = 1; VoiceLimits limits = 2; }
message CommitPttRequest {
  optional string call_uid = 1; // absent for offline/Watch delivery; Host creates by idempotency key
  string capture_idempotency_key = 2;
  string final_transcript = 3;
  optional VoiceRoute explicit_route = 4;
  repeated VoiceRouteCandidate client_route_candidates = 5; // advisory, Host revalidates
  VoiceCaptureProvenance provenance = 6;
  optional string routing_anchor_space_uid = 7;
  optional string routing_anchor_thread_uid = 8;
}
message CommitPttResponse { VoiceCall call = 1; optional Ask routing_ask = 2; }
message CancelPttRequest { string call_uid = 1; string reason_ref = 2; }
message CancelPttResponse { VoiceCall call = 1; }
message GetVoiceCallRequest { string call_uid = 1; }
message GetVoiceCallResponse { VoiceCall call = 1; }
message ListVoiceCallsRequest {
  optional string space_uid = 1; optional string thread_uid = 2;
  repeated VoiceCallState states = 3; optional uint32 limit = 4; optional string cursor = 5;
}
message ListVoiceCallsResponse {
  repeated VoiceCall calls = 1; optional string next_cursor = 2;
}

message BeginVoiceMemoSaveRequest {
  string call_uid = 1;
  string media_type = 2;
  uint64 size_bytes = 3;
  bytes content_sha256 = 4;
  string idempotency_key = 5;
}
message BeginVoiceMemoSaveResponse {
  string artifact_uid = 1;
  Transfer transfer = 2; // spec 11 upload; commit there finalizes the artifact
}

enum SpeechDelivery {
  SPEECH_DELIVERY_UNSPECIFIED = 0;
  SPEECH_DELIVERY_SILENT = 1;
  SPEECH_DELIVERY_LOCAL_SYNTHESIS = 2;
  SPEECH_DELIVERY_STREAMED_AUDIO = 3;
}
message SpeechContext {
  string output_client_uid = 1;
  bool private_audio_route = 2;
  bool silent_preference = 3;
  bool assistive_audio_active = 4;
  uint32 requested_max_spoken_scalar_count = 5;
  string language_tag = 6;
  optional string local_voice_ref = 7;
}
message SpeechPlan {
  string call_uid = 1;
  string source_turn_uid = 2;
  SpeechDelivery delivery = 3;
  string spoken_text = 4;
  google.protobuf.Timestamp expires_at = 5;
  bool full_result_visual = 6; // always true for nontrivial durable results
  string language_tag = 7;
  optional string voice_ref = 8;
}
message PlanSpeechRequest {
  string call_uid = 1; string source_turn_uid = 2; SpeechContext context = 3;
}
message PlanSpeechResponse { SpeechPlan plan = 1; }
message InterruptSpeechRequest {
  string call_uid = 1; string reason_ref = 2; string idempotency_key = 3;
}
message InterruptSpeechResponse { SpeechPlan plan = 1; SpeechEnded ended = 2; }

message VoiceEvent {
  oneof event {
    SpeechStarted speech_started = 1;
    VoiceAudioChunk audio = 2;
    SpeechEnded speech_ended = 3;
  }
}
message SpeechStarted { SpeechPlan plan = 1; string media_type = 2; }
message VoiceAudioChunk { bytes data = 1; }
message SpeechEnded { string reason_ref = 1; optional Error error = 2; }

message CreateVoiceHandoffRequest {
  string call_uid = 1; string target_client_uid = 2; string idempotency_key = 3;
}
message CreateVoiceHandoffResponse {
  string handoff_token = 1; google.protobuf.Timestamp expires_at = 2;
}
message AcceptVoiceHandoffRequest { string handoff_token = 1; string idempotency_key = 2; }
message AcceptVoiceHandoffResponse {
  VoiceCall call = 1; optional Turn input_turn = 2; optional Ask pending_ask = 3;
}

service VoiceService {
  rpc BeginPtt(BeginPttRequest) returns (BeginPttResponse);
  rpc CommitPtt(CommitPttRequest) returns (CommitPttResponse);
  rpc CancelPtt(CancelPttRequest) returns (CancelPttResponse);
  rpc GetVoiceCall(GetVoiceCallRequest) returns (GetVoiceCallResponse);
  rpc ListVoiceCalls(ListVoiceCallsRequest) returns (ListVoiceCallsResponse);
  rpc BeginVoiceMemoSave(BeginVoiceMemoSaveRequest) returns (BeginVoiceMemoSaveResponse);
  rpc PlanSpeech(PlanSpeechRequest) returns (PlanSpeechResponse);
  rpc InterruptSpeech(InterruptSpeechRequest) returns (InterruptSpeechResponse);
  rpc CreateVoiceHandoff(CreateVoiceHandoffRequest) returns (CreateVoiceHandoffResponse);
  rpc AcceptVoiceHandoff(AcceptVoiceHandoffRequest) returns (AcceptVoiceHandoffResponse);
}
```

`ListVoiceCalls` is ordered by `(created_at, call_uid)`. Its opaque cursor binds the authenticated
principal, complete filters, sort, and a Host snapshot boundary; it cannot be reused by another
query or principal. An absent limit selects the declared default; zero or an over-limit request is rejected,
and concurrent calls cannot create duplicates or omissions inside one pagination snapshot.

The generated v1 closure uses the required method-specific
`CancelPttResponse{VoiceCall call}` envelope. Fields owned by schemas that have not entered this
dependency closure retain their exact numbers without substitutes: `CommitPttResponse.routing_ask`
field 2 and `AcceptVoiceHandoffResponse.pending_ask` field 3 await spec 06, while
`BeginVoiceMemoSaveResponse.transfer` field 2 awaits spec 11. Their authoritative uids remain
available on `VoiceCall`; no `Any`, `Struct`, or duplicate placeholder type is introduced.

`VoiceRouteCandidate.candidate_sha256` is SHA-256 of
`"spaces.v1/voice-route-candidate" || 0x00 || deterministic_proto(route)`. Here and below,
`deterministic_proto` means spec 01 §4.1.1 Spaces Canonical Proto Encoding v1. Before computing
`candidate_set_sha256`, candidates are sorted by `option_key`, labels/reasons remain covered, and
the Host canonically encodes the complete `VoiceRouteConfirmation` with
`candidate_set_sha256` cleared. Hosts recompute both digests and reject duplicate keys, changed
candidates, unknown fields/alternate encodings, or more than `VoiceLimits.max_route_candidate_count`.

Capture idempotency is scoped by `(principal_uid, originating_client_uid,
capture_idempotency_key)`. Identical `BeginPtt`/`CommitPtt` replay returns the same call and any
committed Dispatch; changing transcript, provenance, anchor, or selected route under that identity
fails with an idempotency conflict. Relayed Watch input uses the Watch Client as origin and the
transporting iPhone only as authenticated transport, preserving the same identity across queued
delivery.

---

## 9. Capability and Grant registry

| Capability | Grantable | Levels | Scopes | Default | Surface/context |
|---|---:|---|---|---|---|
| `profile.voice/1` | yes | read, write | `host_wide`, `space_uid` | DENY | Read: Get/List, PlanSpeech, voice-audio subscription. Write: Begin/Commit/Cancel, memo initiation, interruption, handoff. Space derives from explicit/selected route or committed call; pre-route Begin is host-wide. |

Additional checks:

- `CommitPtt` evaluates spec-04 conversation write authority on the selected Space and all ordinary
  Dispatch/target/autonomy checks. Voice never bypasses them.
- `BeginVoiceMemoSave` also requires spec-11 artifact write + transfer authority on the call's Space.
- `PlanSpeech`/voice-audio subscribe require read access to `source_turn_uid` and its Space.
- Handoff requires the same Principal/human Participant on source/target Clients and read/write
  authority appropriate to the call; it conveys no new Grant.
- Watch calls first pass spec-09 provenance/relationship validation, then identical voice and route
  checks. A local owner is not inferred from Watch possession.

`STREAM_KIND_VOICE_AUDIO` and `VoiceEvent` are gated by `profile.voice/1`; scope is `call_uid`, class
lossy, binary content types are the Host-declared audio media types. The Host publishes `VoiceLimits`,
audio codecs, supported transcription/synthesis language tags and voice refs, local-synthesis
support hints, and the `spaces.voice.route/1` schema reference in capability metadata.

---

## 10. Errors and interruption registry

| Code | Retryable | Meaning |
|---|---:|---|
| `VOICE_PERMISSION_REQUIRED` | false | microphone/speech permission absent or denied |
| `VOICE_CAPTURE_LIMIT_EXCEEDED` | false | duration/byte/transcript bound exceeded |
| `VOICE_AUDIO_ROUTE_UNAVAILABLE` | true | no compatible capture/playback route |
| `VOICE_TRANSCRIPTION_FAILED` | depends | final transcript could not be produced |
| `VOICE_EMPTY_TRANSCRIPT` | false | release produced no non-whitespace final text |
| `VOICE_ROUTE_CONFIRMATION_REQUIRED` | false | call is awaiting its canonical Ask answer |
| `VOICE_ROUTE_ANCHOR_REQUIRED` | false | ambiguous/pre-route capture has no visible Thread in which to place its Ask |
| `VOICE_ROUTE_INVALID` | false | Space/Thread/target/reply route failed validation |
| `VOICE_CALL_ALREADY_COMMITTED` | false | conflicting mutation after immutable commit |
| `VOICE_RAW_AUDIO_EXPIRED` | false | Watch/memo-save buffer expired and was deleted |
| `VOICE_HANDOFF_INVALID` | false | token expired/replayed/wrong Client/principal |
| `VOICE_PLAYBACK_INTERRUPTED` | true | route/system/user interruption stopped speech |

`SpeechEnded.reason_ref` registry: `completed`, `user_interrupted`, `new_capture`, `route_changed`,
`system_interruption`, `client_suspended`, `stream_gap`, `plan_expired`, `client_revoked`.
`CancelPtt.reason_ref`: `user_cancelled`, `permission_revoked`, `route_lost`, `transcription_failed`,
`routing_expired`, `client_revoked`, `raw_audio_expired`, `call_cancelled`, `client_suspended`.

Errors use spec 01's `Error`; they never contain raw audio, partial transcript, unavailable Space
names, or permission-diagnostic secrets. A Host-produced semantic Voice failure carries exactly one
`spaces.v1.VoiceFailure` in `Error.details`; `Error.retryable` remains the sole retry authority.
Grant evaluation failure carries `GrantDenial`, not `VoiceFailure`. Clients skip foreign details,
collapse duplicate identical known details, and fail closed to the generic error path for malformed,
conflicting, unspecified, unrecognized, or locally unsupported `VoiceFailureReason` values.

This revision emits `VOICE_FAILURE_REASON_EMPTY_TRANSCRIPT` when a `CommitPtt` with otherwise valid
non-transcript structure contains only Voice-whitespace scalars. This classification precedes the
final-transcript byte cap so empty text has one identity at both Client and Host. The exact registry is
`U+0009–U+000D`, `U+0020`, `U+0085`, `U+00A0`, `U+1680`, `U+2000–U+200A`, `U+2028`, `U+2029`,
`U+202F`, `U+205F`, `U+3000`, and BOM compatibility scalar `U+FEFF`; platform-default trim sets
must not define this boundary. This revision also emits
`VOICE_FAILURE_REASON_CAPTURE_LIMIT_EXCEEDED` when an otherwise structurally valid `CommitPtt`
exceeds either the UTF-8 final-transcript byte cap or the route-candidate count cap. Empty-transcript
classification remains first, followed by transcript bytes and then candidate count. Limit rejection
precedes capture-identity lookup and persistence, consumes no idempotency key, and creates no
VoiceCall, Turn, Dispatch, event, or sequence. This revision also emits
`VOICE_FAILURE_REASON_ROUTE_ANCHOR_REQUIRED` for missing/invalid routing anchors and
`VOICE_FAILURE_REASON_ROUTE_INVALID` for route validation failures. A changed, otherwise
structurally valid `CommitPtt` under an existing capture identity emits
`VOICE_FAILURE_REASON_ROUTE_CONFIRMATION_REQUIRED` when the current `VoiceCall` is
`AWAITING_ROUTE`, and `VOICE_FAILURE_REASON_CALL_ALREADY_COMMITTED` when it is `COMMITTED` or
`COMPLETED`; both preserve the existing non-retryable generic idempotency-conflict code and
message. Byte-identical replay returns the stored response without a failure detail, while
`CAPTURING`, `CANCELLED`, and unsupported states retain their existing behavior. Stored-scope
Grant checks precede either state-specific detail, and a denial carries `GrantDenial`, never
`VoiceFailure`. The remaining reason values are reserved until their owning Host paths emit them.
A non-retryable handled Commit detail
terminates the frozen commit. Only a handled route detail may terminate an active capture when
`BeginPtt` has already proven its route invalid. Recovery erases the rejected replay identity or
transient capture data locally, sends no `CancelPtt`, and requires a fresh capture idempotency key.
A retryable typed detail remains queued/active according to the operation; the detail never
overrides `Error.retryable`.

---

## 11. Permissions, privacy, and background behavior

1. Microphone and speech consent are explicit, just-in-time, device-local, revocable, and checked at
   every capture. Denial includes recovery guidance but never opens System Settings automatically.
2. PTT surfaces prevent accidental activation: keyboard press/release ownership, lock-screen/action
   confirmation, debounce, accessible state announcement, and visible cancellation.
3. Raw/partial data is excluded from Host database, Space ledger, attention, push, logs, analytics,
   crash reports, and support bundles. Saved voice Artifacts follow spec 11 encryption/grants.
4. APNS is opaque wake only (spec 09). It carries no transcript, spoken result, route, or audio.
5. iOS/watchOS suspension may pause/end capture and playback. Correctness never depends on a
   background socket or audio entitlement; queued final requests use spec-09 reconnect/idempotency.
6. The client displays `queued`, `offline`, `transcribing`, `awaiting route`, `committed`, and
   `failed` distinctly. It never labels local partial text as sent.
7. Speech respects silent mode/product preference, current audio route, accessibility audio, and
   privacy. Secrets, approval details, and raw reasoning are not spoken by default.
8. Route candidates and final transcript are hostile input: bound size/count, sanitize display, and
   revalidate every uid/prefix/containment relation at Host.

---

## 12. Conformance checklist

Each item below is a mandatory automated black-box case (`voice_v01` … `voice_v18`) against the
in-memory fake Host and deterministic transcription/TTS/audio-route adapters. The harness uses a
fake clock, captures protocol frames and durable rows, exposes the raw-audio allocator high-water/
deletion counters, and injects restart at every durable-write boundary; a UI-only assertion is not
sufficient where Host absence or deletion is claimed.

- [x] V1. Press acknowledges local capture without Host/network; release of a deterministic audio
      fixture yields one final transcript and exactly one spec-04 Dispatch/input Turn.
- [x] V2. Local partials change UI but never appear in captured Host frames, ledger, push, logs,
      support bundle, or restart state.
- [x] V3. Replaying identical `CommitPtt` locally, after timeout, reconnect, Host crash, and Watch
      queued redelivery returns one call/Dispatch; changed payload under the key fails.
- [x] V4. Cancel before commit deletes raw audio and creates no Turn. Cancel after commit cannot
      rewrite history and directs work cancellation through spec 04.
- [x] V5. Explicit route commits to that Thread; invalid/cross-Thread reply fails; two plausible
      Spaces with a valid anchor create exactly one spec-06 confirmation Ask and no Turn before
      answer. Missing/invisible anchor returns the typed `VOICE_ROUTE_ANCHOR_REQUIRED` detail,
      requires explicit UI selection, and creates no Ask/Turn; invalid routes return the typed
      `VOICE_ROUTE_INVALID` detail.
- [x] V6. Route Ask answer uses restart-safe `FORK_RESUME` and commits the exact candidate digest
      once; expiry/cancel creates no Turn; a changed candidate requires a new Ask.
- [ ] V7. Cross-Space Concierge sees only attention + explicit grant-checked retrieval and creates
      ordinary Turns/Dispatches; no voice ledger/Ask side channel exists. Partial: Host-side
      explicit-route admission shipped 2026-08-19 — exact-one controller target, no injection;
      candidate/Ask admission, Concierge answering behavior, and controller rotation remain open.
      See `spec/specs/REVIEW-LOG.md`.
- [x] V8. Raw audio is absent after finalization/cancel/restart. With explicit memo save, exact bytes
      commit through spec 11 Artifact/Transfer and then disappear locally; failed save retains none.
- [x] V9. Capture duration/bytes/transcript/candidate limits fail at their boundaries without
      truncating into a different command.
- [x] V10. Short result may speak; long result produces bounded acknowledgement plus complete visual
      Turn. Silent/private/accessibility contexts deterministically override speech.
- [x] V11. Binary and proto-JSON speech-audio fixtures yield the same `VoiceEvent` seq/cursor result;
      overflow emits exact spec-03 gaps and leaves durable Turns unaffected.
- [x] V12. User/new-capture/route/system interruption stops speech promptly without cancelling the
      Dispatch; visual result remains fetchable.
- [x] V13. iPhone PTT over LAN then cellular keeps one call/Dispatch and recovers through ordinary
      ledger cursors; offline commit is visibly queued, not falsely acknowledged.
- [x] V14. Watch reachable and queued flows produce identical Host facts through spec-09 provenance;
      duplicate is harmless, altered/wrong-phone/wrong-generation/revoked replay fails.
- [x] V15. Watch transcription fallback transfers bounded encrypted audio only to the paired iPhone,
      deletes it on success/expiry/revocation, and sends only final text to Host.
- [x] V16. Handoff to same-principal Client consumes one token and resumes the existing call/Turn/
      Ask; replay/wrong Client fails; active capture audio never appears in the token.
- [x] V17. Permission denial/revocation, route loss, empty transcript, engine failure, app suspension,
      Host offline, typed route-anchor repair, and typed invalid-route repair render distinct
      recoverable states and never fabricate a final Turn. Generic or malformed Host errors never
      select a typed recovery state from developer-facing message prose.
- [x] V18. Performance evidence meets APP-PLAN's initial budgets: press-to-visible capture
      acknowledgement ≤100 ms p95; first local partial ≤300 ms p95 where SpeechAnalyzer is
      available; release-to-Host acknowledgement ≤500 ms p95 on loopback/LAN; offline release is
      visibly queued. The fixture also records raw-ring high-water and deletion proof.

This generated-contract phase executes V1–V18 against a deterministic Host, fake clock, bounded
audio allocator, and generated TypeScript/Swift messages. Physical SpeechAnalyzer,
AVAudioSession, WatchConnectivity, and Handoff performance remain the explicitly separate macOS/
iOS/watchOS 27 empirical checklist; those adapter measurements may not alter this oracle.

---

## 13. V1 disposition

| V1 surface | Disposition |
|---|---|
| `ConciergeCallService.Start/AppendAudio/End/Cancel` | redesign as device-local capture + `BeginPtt`/`CommitPtt`/`CancelPtt`; Host receives final text, not ordinary raw audio |
| `ConciergeCallEvent` kitchen-sink sequence | split: durable transcript/result → spec 04 ledger; Ask → spec 06; playback bytes → spec 03 `STREAM_KIND_VOICE_AUDIO`; local capture state remains local |
| `SpeechService` bidi chunks/segments | redesign: local transcription; optional server→client speech audio uses the one stream model; no second upstream stream protocol |
| `assistant_audio_base64` | drop; bytes in proto fallback or spec-01 binary frames |
| per-space voice mode/session | drop; one Concierge surface routes explicitly across Spaces/Threads |
| stored raw call audio | drop by default; explicit user action creates spec-11 voice-memo Artifact |
| voice-specific Q&A/confirmation | drop; canonical spec-06 Ask only |
| Watch direct Host request | drop; spec-09 signed Watch provenance through paired iPhone |
| voice transcript handoff | drop; handoff resumes ordinary call/Turn/Ask refs and fetches Host truth |

---

## 14. Empirical Apple choices

Portable semantics above are fixed. The following remain replaceable adapter/performance choices
pending the macOS/iOS/watchOS 27 hardware checklist:

1. SpeechAnalyzer/SpeechTranscriber availability, language coverage, partial/final latency, and
   DictationTranscriber fallback thresholds.
2. AVAudioSession categories/modes, Bluetooth/headphone route recovery, interruption timing, and
   whether safe automatic playback resume is reliable.
3. Exact in-memory ring size below the protocol maximum for each device class and thermal state.
4. Watch local transcription coverage versus paired-iPhone fallback, WatchConnectivity encrypted
   queue behavior, and achievable offline-audio deletion deadline.
5. Supported local TTS voices/codecs and whether Host-streamed audio is needed beyond deterministic
   conformance fixtures.
6. App Shortcut, Action Button, Control Center/Lock Screen, global-shortcut, and Handoff background
   launch behavior under current OS policy.

Every result records device/OS beta build and keeps the adapter replaceable; none may change the one
Turn/Dispatch commit, Ask routing, ephemeral-audio, Grant, Watch provenance, or handoff semantics.
