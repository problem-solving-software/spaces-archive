<!-- planning_classification: reference -->
<!-- planning_last_reviewed: 2026-07-14 -->

> **DRAFT — spec 08 of the Spaceskit protocol rewrite (P1, optional work profile). Not yet
> reviewed. Binding once it passes its review cycle per CHARTER.md §9.3. Normative keywords
> (MUST/SHOULD/MAY) per RFC 2119. Package: `spaces.v1`.**

# Spec 08 — Work Items, Automations & Bridges

## September 5, 2026 — MVP scope amendment

Advanced WorkItem scheduling, boards, verification automation and outbound bridges are retained
optional release scope under APP-PLAN §2. Their implementations/tests are preserved; they must not
be required merely to show or notify about a supported provider session. Minimal execution seams
already used by hosted work retain their grants, leases, verification and recovery guarantees.
No existing mandatory capability is silently disabled. External observation is not a fabricated
WorkItem and must not recreate the personal harness filesystem queue. Disable optional routes and
jobs only after proving dependencies and existing-data behavior; this document changes no runtime
wiring. When enabled, the remaining service semantics and conformance obligations still apply.

This amendment governs the release scope described here; unchanged wire/security behavior below
remains binding. See [APP-PLAN](../APP-PLAN.md) and the dated REVIEW-LOG entry.

This spec defines the smallest durable work profile above the coordination core: one
Host-owned `WorkItem`, its schedule and attempts, and outbound bridges that consume the
same streams as every other subscriber. It implements charter §8b and feature P5 without
recreating a task manager, workflow engine, personal queue, or second event system.

Companions: spec 03 owns stream identity, cursors, and delivery classes; spec 04 owns
`Dispatch`; spec 05 owns Workers and effect leases; spec 06 projects active work counts;
spec 07 owns Grants and `AutonomySession`; spec 10 owns budgets and usage.

---

## 1. Scope and non-goals

### 1.1 What this profile adds

- A **WorkItem** (`wrk_…`) is a durable request to perform one ordinary Dispatch, with
  typed preconditions, verification, provenance, and lifecycle.
- A **Schedule** (`job_…`) is an optional five-field cron trigger owned by one WorkItem.
- A **WorkAttempt** (`run_…`) records one manual or scheduled evaluation of a WorkItem.
- A **Bridge** (`brg_…`) is a durable cursor subscriber that delivers selected lossless
  stream events to an HTTPS endpoint or an approved Worker command.
- `WorkService` is the only service introduced by this spec. Schedules and bridges do not
  create parallel scheduler, webhook, board, or queue services.

The Host owns all four durable records, schedule evaluation, eligibility, cursors, state
transitions, and ledger commits. A Worker alone performs shell, filesystem, network,
harness, and verification effects under short-lived single-use authority from the Host.
The Host MUST NOT execute a precheck, verification command, or bridge destination itself.

### 1.2 What this profile does not add

- no dependency graph, priority queue, project entity, swimlane entity, assignment engine,
  coordinator daemon, retry policy, dead-letter queue, or concurrency governor;
- no second execution path: eligible work becomes a spec 04 `Dispatch`;
- no second streaming path: boards and bridges consume spec 03 streams;
- no opaque expression language, JavaScript filters, template renderer, or arbitrary
  client-supplied environment variables;
- no filesystem inbox, markdown task, `bin/task`, concierge ping bridge, enrichment
  pipeline, or other concept from the retired personal work harness.

A board is a client query over WorkItems and WorkAttempts. It has no uid and no durable
entity. For compatibility with spec 03's registry, work events use the existing
`STREAM_KIND_BOARD_EVENTS` name, but its scope is `space_uid`, not `board_uid`.

---

## 2. Concepts and invariants

1. **One request, one Dispatch.** Each WorkAttempt may create at most one Dispatch. A
   failed or skipped attempt is terminal. A later start of a still-active WorkItem or a
   later cron occurrence creates a new attempt; it is not a retry of the old attempt.
2. **Typed provenance.** A WorkItem records its creating principal, participant, and client,
   plus optional origin Turn and immutable `autonomy_session_uid`. Free text MUST NOT stand
   in for an identity, lifecycle state, trigger, skip reason, or verification result.
3. **Host truth, Worker effects.** Workers report bounded results; only the Host validates
   and commits state. A Worker cannot make itself eligible or advance a bridge cursor.
4. **Ordinary authority.** Work and bridge actions are subject to session capability,
   security profile, live Grants, scope, and—when present—the active AutonomySession.
5. **No hard delete.** WorkItems, WorkAttempts, and Schedules are retained as provenance.
   Cancellation is a terminal transition. A Bridge may be tombstoned only after all active
   delivery authority is revoked; its last cursor and audit events remain durable.
6. **One missed-run policy.** The only missed-run rule is the grace rule in §5. There is no
   catch-up-all, catch-up-N, or configurable alternative.
7. **Cursor truth.** Bridge progress is a spec 03 cursor. In-memory delivery queues are
   caches and may be discarded without changing correctness.

---

## 3. Wire sketch

The following proto is illustrative but fixes the public nouns, state machines, and field
semantics. Normative schemas belong in the repository `proto/` tree.

### 3.1 Work definitions

```proto
// package spaces.v1

enum WorkMode {
  WORK_MODE_UNSPECIFIED = 0;
  WORK_MODE_MANUAL = 1;       // a caller explicitly starts each attempt
  WORK_MODE_SUPERVISED = 2;   // schedule may start; prompt decisions become Asks
  WORK_MODE_AUTONOMOUS = 3;   // requires a live autonomy_session_uid
}

enum WorkItemState {
  WORK_ITEM_STATE_UNSPECIFIED = 0;
  WORK_ITEM_STATE_ACTIVE = 1;
  WORK_ITEM_STATE_PAUSED = 2;
  WORK_ITEM_STATE_RUNNING = 3;
  WORK_ITEM_STATE_BLOCKED = 4;
  WORK_ITEM_STATE_COMPLETED = 5;
  WORK_ITEM_STATE_CANCELLED = 6;
}

enum WorkCancelReason {
  WORK_CANCEL_REASON_UNSPECIFIED = 0;
  WORK_CANCEL_REASON_USER_REQUESTED = 1;
  WORK_CANCEL_REASON_AUTONOMY_STOPPED = 2;
  WORK_CANCEL_REASON_WORK_ITEM_CANCELLED = 3;
  WORK_CANCEL_REASON_DISPATCH_CANCELLED = 4;
}

message CommandSpec {
  string command = 1;                    // exact policy-visible shell source
  optional string working_directory_path = 2; // canonical path, never implicit
  uint64 timeout_ms = 3;
}

message VerificationContract {
  repeated CommandSpec commands = 1;     // all commands must exit zero, in order
}

message CronScheduleSpec {
  string expression = 1;                 // five fields, grammar in §5.1
  string time_zone_ref = 2;              // canonical IANA time-zone identifier
  uint64 missed_run_grace_ms = 3;
}

enum ScheduleState {
  SCHEDULE_STATE_UNSPECIFIED = 0;
  SCHEDULE_STATE_ACTIVE = 1;
  SCHEDULE_STATE_PAUSED = 2;
  SCHEDULE_STATE_STOPPED = 3;
}

message Schedule {
  string schedule_uid = 1;               // job_…
  string work_item_uid = 2;
  CronScheduleSpec spec = 3;
  ScheduleState state = 4;
  optional google.protobuf.Timestamp next_run_at = 5;
  optional google.protobuf.Timestamp last_evaluated_at = 6;
  google.protobuf.Timestamp created_at = 7;
  google.protobuf.Timestamp updated_at = 8;
}

message WorkItem {
  string work_item_uid = 1;               // wrk_…
  string space_uid = 2;
  string thread_uid = 3;
  string title = 4;
  repeated ContentPart prompt_parts = 5;  // same typed content model as spec 04
  repeated string target_participant_uids = 6;
  WorkMode mode = 7;
  WorkItemState state = 8;
  optional CommandSpec precheck = 9;
  optional VerificationContract verification = 10;
  optional Schedule schedule = 11;
  optional string autonomy_session_uid = 12;
  optional string budget_uid = 13;        // semantics owned by spec 10
  string created_by_principal_uid = 14;
  string created_by_participant_uid = 15;
  optional string created_by_client_uid = 16;
  optional string origin_turn_uid = 17;
  optional string origin_dispatch_uid = 18;
  optional string last_attempt_uid = 19;
  google.protobuf.Timestamp created_at = 20;
  google.protobuf.Timestamp updated_at = 21;
  optional google.protobuf.Timestamp terminal_at = 22;
  uint64 revision_count = 23;
  optional WorkCancelReason cancel_reason = 24;
  string execution_principal_uid = 25;
  string execution_participant_uid = 26;
  repeated string prior_autonomy_session_uids = 27;
}
```

`WORK_MODE_AUTONOMOUS` MUST include `autonomy_session_uid`; other modes MAY include it for delegated
authority. It may change only in the atomic spec-07 successor transaction: the exact predecessor is
appended to `prior_autonomy_session_uids`, the new uid becomes current, and no unrelated mutation
joins that transaction. It is never cleared. `prompt_parts`, targets, precheck, verification, and
schedule may be changed only while no attempt is active. `revision_count` is an optimistic
concurrency token and MUST increase on every accepted mutation.

### 3.2 Attempts and typed outcomes

```proto
enum WorkAttemptTrigger {
  WORK_ATTEMPT_TRIGGER_UNSPECIFIED = 0;
  WORK_ATTEMPT_TRIGGER_MANUAL = 1;
  WORK_ATTEMPT_TRIGGER_SCHEDULED = 2;
  WORK_ATTEMPT_TRIGGER_MISSED_WITHIN_GRACE = 3;
}

enum WorkAttemptState {
  WORK_ATTEMPT_STATE_UNSPECIFIED = 0;
  WORK_ATTEMPT_STATE_PENDING = 1;
  WORK_ATTEMPT_STATE_PRECHECKING = 2;
  WORK_ATTEMPT_STATE_DISPATCHED = 3;
  WORK_ATTEMPT_STATE_BLOCKED = 4;
  WORK_ATTEMPT_STATE_VERIFYING = 5;
  WORK_ATTEMPT_STATE_SUCCEEDED = 6;
  WORK_ATTEMPT_STATE_FAILED = 7;
  WORK_ATTEMPT_STATE_SKIPPED = 8;
  WORK_ATTEMPT_STATE_CANCELLED = 9;
}

enum WorkSkipReason {
  WORK_SKIP_REASON_UNSPECIFIED = 0;
  WORK_SKIP_REASON_PRECHECK_NONZERO = 1;
  WORK_SKIP_REASON_PRECHECK_TIMEOUT = 2;
  WORK_SKIP_REASON_MISSED_GRACE = 3;
  WORK_SKIP_REASON_OVERLAP_ACTIVE = 4;
  WORK_SKIP_REASON_AUTONOMY_INACTIVE = 5;
  WORK_SKIP_REASON_POLICY_DENIED = 6;
  WORK_SKIP_REASON_WORKER_UNAVAILABLE = 7;
}

message CommandResult {
  optional int32 exit_code = 1;
  bool timed_out = 2;
  bytes stdout_tail = 3;
  bytes stderr_tail = 4;
  uint64 duration_ms = 5;
  repeated string artifact_uids = 6;
}

message VerificationResult {
  repeated CommandResult command_results = 1;
  bool passed = 2;
}

message WorkAttempt {
  string work_attempt_uid = 1;            // run_…
  string work_item_uid = 2;
  string space_uid = 3;
  WorkAttemptTrigger trigger = 4;
  WorkAttemptState state = 5;
  optional google.protobuf.Timestamp scheduled_at = 6;
  optional string schedule_uid = 7;
  optional string autonomy_session_uid = 8;
  optional string dispatch_uid = 9;
  optional CommandResult precheck_result = 10;
  optional VerificationResult verification_result = 11;
  optional WorkSkipReason skip_reason = 12;
  optional Error terminal_error = 13;
  google.protobuf.Timestamp created_at = 14;
  google.protobuf.Timestamp updated_at = 15;
  optional google.protobuf.Timestamp terminal_at = 16;
  optional WorkCancelReason cancel_reason = 17;
  repeated string prior_autonomy_session_uids = 18;
}
```

`timed_out` is a fact reported by the Worker and validated by the Host, not an instruction.
`stdout_tail` and `stderr_tail` are bounded diagnostic tails; large or durable output is an
Artifact reference. A successful attempt has neither `skip_reason` nor `terminal_error`.
A skipped attempt has exactly one `skip_reason` and is not a failed attempt.
A cancelled WorkItem or attempt has exactly one `cancel_reason`; other states have none.

An admitted `CommandSpec` has nonempty NUL-free source, a present canonical absolute
`working_directory_path`, and a positive `timeout_ms` no greater than
`max_command_timeout_ms`. Verification contains between one and
`max_verification_commands` commands. The Host resolves candidate-path symlinks under spec 07
before persisting the canonical path; the pure definition kernel then rejects non-NFC, relative,
trailing-separator, repeated-separator, `.`/`..`, and root-escaping forms.

A `CommandResult` is bounded by its complete canonical message size, not merely the two inline
tails. Artifact uids are unique typed references and must resolve in the WorkItem's Space before
the result commits. `timed_out=true` requires `exit_code` absent; `timed_out=false` requires it
present. The opposite combinations and duplicate Artifact references are semantically malformed.
Malformed verification fails with a bounded non-retryable `INVALID_ARGUMENT` terminal Error.
Malformed precheck likewise fails the attempt; it is neither an exit-nonzero nor timeout skip.
Verification timeout uses `DEADLINE_EXCEEDED`, and nonzero uses `FAILED_PRECONDITION`. A result
prefix may never continue after its first terminal command.

### 3.3 Bridges

```proto
enum BridgeState {
  BRIDGE_STATE_UNSPECIFIED = 0;
  BRIDGE_STATE_ACTIVE = 1;
  BRIDGE_STATE_PAUSED = 2;
  BRIDGE_STATE_DEGRADED = 3;
  BRIDGE_STATE_TOMBSTONED = 4;
}

message BridgeEventSelector {
  uint32 envelope_arm_number = 1;
  optional uint32 domain_arm_number = 2;  // nested domain oneof; absent selects whole arm
}
message BridgeFilter {
  repeated BridgeEventSelector event_selectors = 1;
  repeated string participant_uids = 2;  // OR within a field, AND across fields
  repeated string thread_uids = 3;
}

message WebhookDestination {
  string https_url = 1;
  optional string signing_secret_ref = 2; // opaque, non-exportable
}

message CommandDestination {
  CommandSpec command = 1;
}

message BridgeDestination {
  oneof destination {
    WebhookDestination webhook = 1;
    CommandDestination command = 2;
  }
}

message Bridge {
  string bridge_uid = 1;                  // brg_…; prefix seam in §12.1
  string space_uid = 2;                   // controlling/audit scope
  string name = 3;
  StreamRef source = 4;
  BridgeFilter filter = 5;
  BridgeDestination destination = 6;
  BridgeState state = 7;
  optional uint64 acknowledged_seq = 8;   // absent means before the first event
  uint32 consecutive_failure_count = 9;
  optional google.protobuf.Timestamp retry_not_before_at = 10;
  string created_by_principal_uid = 11;
  string created_by_participant_uid = 12;
  optional string created_by_client_uid = 13;
  optional string autonomy_session_uid = 14;
  google.protobuf.Timestamp created_at = 15;
  google.protobuf.Timestamp updated_at = 16;
  uint64 revision_count = 17;
  string execution_principal_uid = 18;
  string execution_participant_uid = 19;
  repeated string prior_autonomy_session_uids = 20;
}
```

Filters are deliberately closed and non-Turing-complete. An empty repeated field means
“all” for that dimension. Unknown envelope/domain selector pairs fail creation; they do not silently
match nothing. When a participant or Thread filter is nonempty, an event without that
typed dimension does not match. A Bridge source MUST be a lossless spec 03 stream. Lossy
and snapshot sources fail with `BridgeSourceUnsupported` because they cannot provide
durable delivery.

### 3.4 Service

```proto
service WorkService {
  rpc CreateWorkItem(CreateWorkItemRequest) returns (CreateWorkItemResponse);
  rpc GetWorkItem(GetWorkItemRequest) returns (GetWorkItemResponse);
  rpc ListWorkItems(ListWorkItemsRequest) returns (ListWorkItemsResponse);
  rpc UpdateWorkItem(UpdateWorkItemRequest) returns (UpdateWorkItemResponse);
  rpc StartWorkItem(StartWorkItemRequest) returns (StartWorkItemResponse);
  rpc PauseWorkItem(PauseWorkItemRequest) returns (PauseWorkItemResponse);
  rpc ResumeWorkItem(ResumeWorkItemRequest) returns (ResumeWorkItemResponse);
  rpc CancelWorkItem(CancelWorkItemRequest) returns (CancelWorkItemResponse);
  rpc GetWorkAttempt(GetWorkAttemptRequest) returns (GetWorkAttemptResponse);
  rpc ListWorkAttempts(ListWorkAttemptsRequest) returns (ListWorkAttemptsResponse);

  rpc CreateBridge(CreateBridgeRequest) returns (CreateBridgeResponse);
  rpc GetBridge(GetBridgeRequest) returns (GetBridgeResponse);
  rpc ListBridges(ListBridgesRequest) returns (ListBridgesResponse);
  rpc UpdateBridge(UpdateBridgeRequest) returns (UpdateBridgeResponse);
  rpc PauseBridge(PauseBridgeRequest) returns (PauseBridgeResponse);
  rpc ResumeBridge(ResumeBridgeRequest) returns (ResumeBridgeResponse);
  rpc DeleteBridge(DeleteBridgeRequest) returns (DeleteBridgeResponse);
  rpc ListWorkSnapshot(ListWorkSnapshotRequest) returns (ListWorkSnapshotResponse);

  // Authenticated Host↔Worker component IPC only; never callable by Client sessions.
  rpc ReportWorkEffectResult(ReportWorkEffectResultRequest)
      returns (ReportWorkEffectResultResponse);
  rpc ReportBridgeDeliveryResult(ReportBridgeDeliveryResultRequest)
      returns (ReportBridgeDeliveryResultResponse);
}
```

Every RPC is correlated by the enclosing spec 01 `request_uid`; every mutating request also
carries `idempotency_key`. Update, pause, resume, cancel, and delete requests carry
`expected_revision_count`. Repeating a request with the same principal, target, and idempotency
key returns the original result. Reuse with different canonical input fails
`INVALID_ARGUMENT` with an `IdempotencyConflict` detail.
For create requests the natural key is `(principal_uid, method, idempotency_key)`; for target
mutations it additionally binds the target uid. Keys never collide across methods or principals.

These request sketches fix schedule ownership and initial Bridge cursor semantics:

```proto
message WorkItemDraft {
  string space_uid = 1;
  string thread_uid = 2;
  string title = 3;
  repeated ContentPart prompt_parts = 4;
  repeated string target_participant_uids = 5;
  WorkMode mode = 6;
  optional CommandSpec precheck = 7;
  optional VerificationContract verification = 8;
  optional CronScheduleSpec schedule = 9;
  optional string autonomy_session_uid = 10;
  optional string budget_uid = 11;
  optional string origin_turn_uid = 12;
  optional string origin_dispatch_uid = 13;
  reserved 14, 15; // execution identity is Host-derived, never caller-selected
}
message CreateWorkItemRequest {
  string idempotency_key = 1;
  WorkItemDraft work_item = 2;
}
message StartWorkItemRequest {
  string work_item_uid = 1;
  string idempotency_key = 2;
  uint64 expected_revision_count = 3;
}
message BridgeDraft {
  string space_uid = 1;
  string name = 2;
  StreamRef source = 3;
  BridgeFilter filter = 4;
  BridgeDestination destination = 5;
  optional string autonomy_session_uid = 6;
  reserved 7, 8; // execution identity is Host-derived, never caller-selected
}
message CreateBridgeRequest {
  string idempotency_key = 1;
  BridgeDraft bridge = 2;
  optional uint64 start_after_seq = 3;
}
enum WorkEffectPhase {
  WORK_EFFECT_PHASE_UNSPECIFIED = 0;
  WORK_EFFECT_PHASE_PRECHECK = 1;
  WORK_EFFECT_PHASE_VERIFICATION = 2;
}
message WorkEffectInvocation {
  WorkEffectPhase phase = 1;
  CommandSpec command = 2;
  optional uint32 verification_command_index = 3;
}
message ReportWorkEffectResultRequest {
  string execution_lease_uid = 1;
  string work_attempt_uid = 2;
  WorkEffectPhase phase = 3;
  CommandResult result = 4;
  string idempotency_key = 5;
}
message ReportWorkEffectResultResponse { WorkAttempt attempt = 1; }
message BridgeDeliveryResult {
  bool acknowledged = 1;
  optional uint32 http_status = 2;
  optional int32 command_exit_code = 3;
  optional Error error = 4;
  bytes stdout_tail = 5;
  bytes stderr_tail = 6;
}
message BridgeDeliveryInvocation {
  string bridge_uid = 1;
  StreamRef source = 2;
  uint64 seq = 3;
  BridgeDestination destination = 4;
  bytes canonical_body = 5;
  bytes body_sha256 = 6;
  string idempotency_key = 7;
  map<string, string> headers = 8;
}
message ReportBridgeDeliveryResultRequest {
  string execution_lease_uid = 1;
  string bridge_uid = 2;
  StreamRef source = 3;
  uint64 seq = 4;
  BridgeDeliveryResult result = 5;
  string idempotency_key = 6;
  bytes result_sha256 = 7;
}
message ReportBridgeDeliveryResultResponse { Bridge bridge = 1; }
```

The generated v1 contract fixes the remaining RPC shapes as follows. `UpdateWorkItem` and
`UpdateBridge` carry the target uid, a complete replacement draft, `idempotency_key`, and
`expected_revision_count`, in that field order. Pause, resume, cancel, and delete carry the target
uid, `idempotency_key`, and `expected_revision_count`. Get requests carry only their typed target
uid. Operational list requests carry `space_uid`, optional `limit`, and optional `cursor`.
Responses return the complete post-commit entity; `StartWorkItem` returns the created attempt.
The Host rejects an update draft that changes immutable WorkItem scope or Bridge source; those
fields are repeated only so idempotency binds one complete canonical replacement input. This
closes field-number ambiguity without adding patch semantics or a second mutation model.

Schedules are created or replaced only through their owning WorkItem mutation. A new
Bridge starts after the caller-selected retained sequence; absence selects the retained beginning.
The caller must have source-read authority at that sequence. Updating a source or supplying
a post-gap starting cursor is an auditable Bridge replacement, not an in-place cursor jump.

All list requests are scoped and paginated:

```proto
message ListWorkItemsRequest {
  string space_uid = 1;
  optional uint32 limit = 2;
  optional string cursor = 3;
}
message ListWorkItemsResponse {
  repeated WorkItem work_items = 1;
  optional string next_cursor = 2;
  reserved 3; // operational list; H2 cold start uses ListWorkSnapshot
}
message BridgeConfiguration {
  string bridge_uid = 1;
  string space_uid = 2;
  string name = 3;
  StreamRef source = 4;
  BridgeFilter filter = 5;
  BridgeDestination destination = 6;
  BridgeState state = 7;
  optional string autonomy_session_uid = 8;
  string execution_principal_uid = 9;
  string execution_participant_uid = 10;
  uint64 revision_count = 11;
}
message WorkSnapshotRow {
  oneof row {
    WorkItem work_item = 1;
    WorkAttempt work_attempt = 2;
    BridgeConfiguration bridge = 3;
  }
}
message ListWorkSnapshotRequest {
  string space_uid = 1;
  optional uint32 limit = 2;
  optional string cursor = 3;
}
message ListWorkSnapshotResponse {
  repeated WorkSnapshotRow rows = 1;
  optional string next_cursor = 2;
  uint64 as_of_seq = 3;
}
```

`ListWorkAttempts` and `ListBridges` use the same `space_uid`, `limit`, opaque `cursor`, and
`next_cursor` shape but no `as_of_seq`; they are operational queries. Only `ListWorkSnapshot`
materializes `STREAM_KIND_BOARD_EVENTS` under H2. Its pages share one immutable snapshot token and
include Bridge configuration but exclude delivery cursors/failure counters that intentionally do
not emit on every success. A cursor binds the method, principal, scope, filter,
sort, and snapshot boundary as required by specs 02–03; cross-use fails `INVALID_ARGUMENT`
with an `InvalidCursor` detail.

---

## 4. Capability and Grant registry metadata

The optional profile advertises these registry rows. A Host that does not advertise them
MUST reject the corresponding methods and stream kind with `CAPABILITY_UNAVAILABLE`.

| Capability | Grantable | Levels | Resource scopes | Default | Covers |
|---|---:|---|---|---|---|
| `profile.work/1` | yes | read, write, execute | `host_wide`, `space_uid` | DENY | WorkItem/Schedule/Attempt reads, configuration, and execution |
| `profile.bridges/1` | yes | read, write, execute | `host_wide`, `space_uid` | DENY | Bridge reads, configuration, activation, delivery control |

Method and stream mapping:

| Surface | Required checks |
|---|---|
| get/list WorkItems or attempts | `profile.work/1` read on Space |
| create/update/pause/resume/cancel WorkItem | `profile.work/1` write on Space |
| manual start or scheduled execution | `profile.work/1` execute on Space; target Dispatch checks still apply |
| `STREAM_KIND_BOARD_EVENTS` subscribe | `profile.work/1` read on scoped Space |
| get/list Bridge | `profile.bridges/1` read on controlling Space |
| create/update/pause/resume/delete Bridge | `profile.bridges/1` write on controlling Space |
| activate/deliver Bridge | `profile.bridges/1` execute plus source read and destination-effect checks |

Creating a Bridge requires read authority for its source. The Host re-evaluates source
read authority and all destination authority immediately before every delivery. Revocation
therefore stops future effects even if the Bridge record remains active.

Precheck and verification commands additionally require `host.shell` execute on the exact
command digest and canonical working-directory scope. Webhooks require `host.network`
execute for the canonical destination origin. Command bridges require `host.shell` and any
path/network capabilities implied by the command. The Dispatch created by an attempt is
independently authorized under specs 04, 05, and 07; `profile.work/1` never substitutes for
target execution authority.

The capability descriptor metadata MUST publish these implementation limits:

```text
max_page_size
max_work_items_per_space
max_active_attempts_per_space
max_schedules_per_space
max_command_timeout_ms
max_verification_commands
max_command_result_bytes
max_missed_run_grace_ms
max_bridges_per_space
max_bridge_filter_values
max_bridge_payload_bytes
bridge_backoff_initial_ms
bridge_backoff_max_ms
```

Limits are positive integers. Clients MUST NOT infer an omitted limit. A Host may advertise
a lower runtime availability than its published maximum, but failures MUST be explicit
`RESOURCE_EXHAUSTED`, never silent truncation or silent scheduling loss.

---

## 5. Schedule parser and missed runs

### 5.1 Grammar

The only schedule grammar is a five-field cron expression:

```text
minute hour day-of-month month day-of-week
```

Fields are separated by one or more ASCII spaces or tabs. Each field supports:

- `*` — every value;
- `*/n` — every positive `n`th value from the field minimum;
- `a-b` — an inclusive range;
- `a,b,c` — a comma-separated union of literals and ranges.

Names, seconds, years, `?`, `L`, `W`, `#`, range steps, wraparound ranges, and macros such
as `@daily` are invalid. Ranges are minute 0–59, hour 0–23, day-of-month 1–31, month
1–12, and day-of-week 0–6 with 0 = Sunday. All five fields are ANDed. A date whose
day-of-month does not exist does not match. Duplicate values are normalized.

`time_zone_ref` MUST be a canonical IANA identifier accepted by the Host. Fixed-offset aliases
and platform-private names are invalid. Each UTC minute is projected into that zone and
then matched. Consequently, a repeated local minute during a fall-back transition is two
distinct occurrences, while a nonexistent spring-forward minute has no occurrence.

The Host validates the expression, time-zone reference, grace, and existence of at least one match in
the next 400 days before accepting a schedule. `missed_run_grace_ms` MUST be at least
60,000 and no more than `max_missed_run_grace_ms`.

### 5.2 Evaluation and recovery

The Host durably maintains `last_evaluated_at` and `next_run_at`. For each due instant it
atomically claims the tuple `(schedule_uid, scheduled_for)` before creating an attempt;
that tuple is unique forever, so restarts cannot duplicate an occurrence.

After downtime, the Host examines due instants after its durable schedule cursor and no
later than `now`:

1. If none exist, it advances nothing.
2. If the most recent due instant is within `missed_run_grace_ms`, it creates exactly one
   `MISSED_WITHIN_GRACE` attempt for that instant.
3. Otherwise it creates exactly one terminal `SKIPPED` attempt with
   `WORK_SKIP_REASON_MISSED_GRACE`, anchored to the most recent due instant.
4. All earlier due instants are coalesced into that decision. The Host advances the
   durable schedule cursor through `now` and computes the first future match.

This is the sole missed-run policy. The Host MUST NOT catch up every occurrence, choose a
different policy per WorkItem, or treat a missed run as a retry.

If the WorkItem is paused or terminal, its Schedule is respectively `PAUSED` or `STOPPED`,
has no `next_run_at`, and creates no attempt. Resume sets it `ACTIVE` and computes the first
occurrence strictly after resume time; paused time is not downtime and is never caught up.

---

## 6. Work lifecycle

### 6.1 Creation and eligibility

Creation validates Space/Thread membership, targets, typed content, schedule, command
limits, Grants, optional budget reference, and optional AutonomySession. It atomically
persists the WorkItem, its Schedule if any, and one board-stream event.
`WORK_MODE_MANUAL` rejects a Schedule; the other modes may be scheduled or manually started.

Every WorkItem/Bridge persists a Host-derived execution Principal and Participant independently of
the creating session; drafts cannot name them. An unscheduled manual WorkItem without autonomy is
stamped from the authenticated creating principal/participant and cannot later become scheduled.
Any Schedule or Bridge MUST carry an active AutonomySession, and the Host copies its dedicated
non-owner delegate identity exactly. Thus write access cannot bind another principal or borrow its
Grants. Manual starts still evaluate as the fixed execution Principal, while the caller is
separately authorized to start/control the record. Capability availability comes from Host
discovery; no live Client session is required for approved background execution. Principal
deactivation, session revocation/expiry, or Grant loss stops before the next effect.

An attempt is eligible only when all of the following hold at execution time:

- the WorkItem is active and has no nonterminal attempt;
- the trigger is valid for its mode (`MANUAL` rejects scheduled starts);
- the fixed `execution_principal_uid` remains active and every required Grant evaluates to allow;
- its AutonomySession, if any, is active and contains the requested work/effects;
- any referenced Budget is active and its host-wide/Space scope includes this Space;
- capacity exists under published Host limits.

A second trigger while an attempt is active creates one terminal skipped attempt with
`WORK_SKIP_REASON_OVERLAP_ACTIVE`; it does not queue behind the active attempt. Policy
denial, inactive autonomy, or Worker unavailability likewise produce a typed skipped
attempt when a due occurrence was already claimed. A manual RPC rejected before an
attempt is committed returns the corresponding spec 01 Error instead.

### 6.2 Precheck, Dispatch, and verification

For an eligible attempt the Host performs this sequence:

1. Persist `PENDING` and its trigger provenance.
2. If a precheck exists, mint a single-use, Worker-bound precheck lease over the exact
   WorkItem, WorkAttempt, command digest, working directory, deadline, and authority.
   `ConsumeExecutionLeaseResponse.work_effect_invocation` carries the authenticated
   `WorkEffectInvocation`; its canonical bytes hash to the lease's
   `operation_input_sha256`. `PRECHECK` requires the verification index to be absent.
   `VERIFICATION` requires the zero-based index of the exact next command. Agent-Turn and
   Bridge consumes forbid this field. The Worker never reads the Host database to recover
   command input.
3. Commit the bounded Worker result. Exit zero continues. Nonzero or timeout commits
   `SKIPPED` with the matching typed reason. No Dispatch is created.
4. Create one ordinary spec 04 Dispatch using idempotency key
   `work/<work_attempt_uid>/dispatch`, the WorkItem's Thread, targets, prompt content,
   and optional `autonomy_session_uid`. Record `dispatch_uid` atomically with
   `DISPATCHED`.
5. Project Dispatch `BLOCKED` to attempt `BLOCKED`. A grant/budget Ask resumes the same
   Dispatch and attempt only through the owning spec's answer semantics.
6. Project Dispatch `FAILED` or `PARTIAL` to terminal `FAILED`; do not create another
   Dispatch. Spec 04 has no `CANCELLED` Dispatch aggregate. A durably accepted
   all-target `CancelDispatch` intent instead projects the attempt to
   `CANCELLED/WORK_CANCEL_REASON_DISPATCH_CANCELLED` after its terminal cleanup wins,
   including the budget-blocked path whose targets become `REJECTED` with
   `Error.code=CANCELLED`. Target states alone never prove that intent: separate `CancelTurn`
   calls remain ordinary failed-attempt inputs. A subset cancellation that yields `PARTIAL`,
   or any terminal failure without the all-target intent, remains a failed attempt.
   WorkItem-owned and autonomy-owned cancellation use their dedicated durable cancellation
   intent and reason rather than inferring intent from the aggregate. The all-target intent
   must commit while the Dispatch is nonterminal. A fully `COMPLETED` aggregate remains
   authoritative even when an earlier all-target intent exists; if the resulting aggregate is
   `FAILED` or `PARTIAL`, the accepted intent classifies the attempt as cancelled even when an
   individual target completed before its cancellation cutoff. For these aggregate-only failed
   attempts, `terminal_error` is absent in v1: the exact target errors remain on the ordinary
   spec-04 Turns rather than being collapsed into a synthetic attempt Error.
7. After Dispatch `COMPLETED`, run verification commands sequentially under separate
   single-use Worker authority. All required commands exiting zero commits `SUCCEEDED`.
   Any nonzero, timeout, malformed result, or revoked lease commits `FAILED` with a typed
   spec 01 Error.

Verification checks the result of the Dispatch; it does not retroactively change the
Dispatch ledger. The Host may record Artifact references, but MUST bound inline command
output. Worker loss leaves the attempt failed or safely blocked according to the committed
lease state; it never implies success.

`ReportWorkEffectResult` and `ReportBridgeDeliveryResult` are authenticated component IPC. The
Host verifies the exact consumed lease purpose, subject, canonical result digest, Worker, and
idempotency key, then commits the typed result and `CompleteExecutionLease` state in one
transaction. A digest-only completion, Client RPC, wrong phase/source/seq, or result whose bounded
body differs from the lease contract cannot advance Work or a Bridge cursor.
The private Worker exchange carries `ReportWorkEffectResult` as its field-8 terminal arm.
Cancellation or expiry of a consumed Work shell lease completes only after the Worker echoes the
exact interruption digest with `CHILDREN_REAPED` or trusted
`FORCED_PROCESS_GROUP_TERMINATION`; the acknowledgement response may carry the resulting
`WorkAttempt`. An AgentSession or Turn is neither required nor fabricated for Work cleanup.

### 6.3 State transitions

Allowed WorkItem transitions are:

```text
ACTIVE <-> PAUSED
ACTIVE -> RUNNING
RUNNING|BLOCKED -> ACTIVE         (attempt skipped/failed/independently dispatch-cancelled)
ACTIVE -> RUNNING -> COMPLETED    (attempt succeeded and no active future schedule)
RUNNING -> BLOCKED -> RUNNING     (owning Ask resolved allow)
RUNNING|BLOCKED -> PAUSED         (Autonomy Stop)
ACTIVE|PAUSED|RUNNING|BLOCKED -> CANCELLED
```

A scheduled WorkItem returns to `ACTIVE` after a succeeded attempt because future
occurrences remain eligible. An unscheduled WorkItem becomes `COMPLETED`. `COMPLETED` and
`CANCELLED` are terminal. Cancelling while active atomically disables its schedule,
requests cancellation of its Dispatch, revokes outstanding leases, and terminalizes the
attempt when acknowledgment or lease expiry makes the outcome known.

An independently accepted `CancelDispatch` that cancels every target returns an otherwise
usable owning WorkItem to `ACTIVE`; it cancels that attempt, not the durable WorkItem.
`CancelWorkItem` leaves the owner `CANCELLED`, and Autonomy Stop leaves it `PAUSED` unless
that same transaction is cancelling it. Completion that commits before cancellation remains
authoritative.

There is no WorkAttempt mutation RPC. Its state is a Host projection of committed
precheck, Dispatch, verification, cancellation, and schedule facts.

### 6.4 Autonomy Stop propagation

When spec 07 accepts `RevokeAutonomySession`, the same Host transaction/ordered commit MUST:

- prevent new attempts for every WorkItem carrying that `autonomy_session_uid`;
- move nonterminal matching WorkItems to `PAUSED` unless they are being cancelled;
- cancel pending, prechecking, dispatched, blocked, and verifying attempts with autonomy-
  stopped provenance;
- request cancellation of linked Dispatches and invalidate all matching execution,
  precheck, verification, and bridge leases;
- pause matching Bridges before another destination effect can begin.

This fanout is the point at which spec 07 may truthfully include non-agent execution purposes in
Universal Stop. The implementation must first persist the real WorkItem, WorkAttempt, Bridge,
purpose-specific lease issuer, and terminal witness described by this spec. Until that ownership
exists, encountering such a lease fails the complete Stop transaction closed; placeholder
AgentSession/Dispatch/Turn rows, raw lease insertion, and a partial-success universal claim are
forbidden.

Already committed results, skipped attempts, acknowledged bridge cursors, and provenance
remain immutable. A revoked session cannot resume. If a material-deviation Ask instead creates a
spec-07 successor, the same atomic replacement appends the predecessor to the WorkItem/Attempt/
Bridge lineage, installs the successor as current, and permits only successor-bound leases. An
already-created Dispatch retains its immutable origin session but may continue only when the new
lease proves the exact successor chain. A separately authorized caller must resume paused records
after re-evaluation.

---

## 7. Work event stream and read synchronization

`STREAM_KIND_BOARD_EVENTS` is **lossless** and scoped by `space_uid`. It is the only event
stream introduced for this profile. The registry name is retained; there is no Board
resource. Spec 03 registers its scope as `space_uid` and records that the name is historical.
When one manual start transaction creates an attempt and advances its owner, it appends
`WorkAttemptCreated` before `WorkItemUpdated`, so a reducer observes the referenced attempt
before the owner's `last_attempt_uid` backlink.
When one terminal Dispatch fact advances a linked attempt and its owner, the same transaction
appends `WorkAttemptUpdated` immediately before `WorkItemUpdated`, with one trusted timestamp and
the Host-system actor. A Board snapshot boundary between those adjacent events is invalid: the
pair is one cross-ledger projection of the terminal conversation fact.

Current Host implementation note: the private Board repository may be configured with the same
`max_frame_bytes` that a future Host advertises. It admits each retained fact only when the exact
generated proto-JSON encoding of the complete outer `Frame(stream_event)` fits, using a
worst-width legal delivery uid and timestamp. Manual Work admission additionally reserves every
currently supported later lifecycle snapshot, and startup repeats both the retained-event and
nonterminal-lifecycle checks. The router rejects a `BOARD_EVENTS` offer unless the repository
enforces exactly the advertised ceiling. This is a prerequisite only; `profile.work/1`,
WorkService routing, and Board subscription offers remain disabled.

```proto
message WorkEventActor {
  optional string principal_uid = 1;
  optional string participant_uid = 2;
  optional string client_uid = 3;
  bool host_system = 4;
}
message WorkItemCreated { WorkItem work_item = 1; WorkEventActor actor = 2; }
message WorkItemUpdated { WorkItem work_item = 1; WorkEventActor actor = 2; }
message WorkAttemptCreated { WorkAttempt work_attempt = 1; WorkEventActor actor = 2; }
message WorkAttemptUpdated { WorkAttempt work_attempt = 1; WorkEventActor actor = 2; }
message ScheduleUpdated { Schedule schedule = 1; WorkEventActor actor = 2; }
message BridgeCreated { BridgeConfiguration bridge = 1; WorkEventActor actor = 2; }
message BridgeUpdated { BridgeConfiguration bridge = 1; WorkEventActor actor = 2; }
message BridgeDeliveryStateChanged {
  string bridge_uid = 1;
  StreamRef source = 2;
  uint64 source_seq = 3;
  optional uint64 acknowledged_seq = 4;
  string result_ref = 5;
  uint32 consecutive_failure_count = 6;
  optional google.protobuf.Timestamp retry_not_before_at = 7;
  WorkEventActor actor = 8;
}
message BoardEvent {
  oneof event {
    WorkItemCreated work_item_created = 1;
    WorkItemUpdated work_item_updated = 2;
    WorkAttemptCreated work_attempt_created = 3;
    WorkAttemptUpdated work_attempt_updated = 4;
    ScheduleUpdated schedule_updated = 5;
    BridgeCreated bridge_created = 6;
    BridgeUpdated bridge_updated = 7;
    BridgeDeliveryStateChanged bridge_delivery_state_changed = 8;
  }
}
```

`WorkEventActor.host_system` is true exactly for timer/recovery/Worker-result transitions and then
the three uid fields are absent. Otherwise participant is required, principal/client are present
when the authenticated session has them, and `host_system` is false. This typed payload is the
truth for Host-generated provenance; spec 03's envelope participant is absent for those events.

Entity events carry the complete post-commit entity plus actor attribution; delivery-state
events carry `bridge_uid`, source `StreamRef`, source event `seq`, result class, bounded
diagnostic metadata, and the resulting acknowledged cursor. Secrets, command output beyond
the diagnostic cap, and destination credentials MUST NOT appear.

Cold start follows spec 03's subscribe-first handshake: subscribe `from_now`, buffer events, page
the one `ListWorkSnapshot` at its shared `as_of_seq`, discard buffered events `<= as_of_seq`, apply
the remainder in sequence, then continue live. Snapshot-first ordering is forbidden.
Clients reduce by uid and revision count. A client MUST NOT infer work truth from Space-ledger
chat events, presence projections, or bridge delivery attempts.

---

## 8. Bridge delivery semantics

### 8.1 Cursor subscriber algorithm

For each active Bridge the Host runs at most one in-flight delivery:

1. Read the next source EventEnvelope with `seq > acknowledged_seq` from the lossless
   source, using spec 03 replay.
2. Events excluded by the BridgeFilter are acknowledged locally in order and advance the
   cursor without a destination effect.
3. Re-evaluate `profile.bridges/1` execute, source read, destination effect Grants,
   security profile, and optional AutonomySession.
4. Canonically encode the EventEnvelope and mint a single-use Worker lease for that exact
   body digest and destination. Only a successful consume CAS returns the complete
   `BridgeDeliveryInvocation`; no parallel invocation channel exists.
5. The Worker reports the typed result, its canonical digest, and its completion idempotency key
   on the authenticated lease exchange.
6. Only a valid acknowledgment advances `acknowledged_seq` in the same transaction that completes
   the consumed lease and records the idempotent result replay.

Delivery is **at least once**. Reconnect, ambiguous timeout, or Worker loss may repeat the
same event. The delivery identity is the stable tuple `(bridge_uid, source.scope_uid,
source.stream_kind, seq)`. Retries MUST use the same identity and canonical body.

`Idempotency-Key` is the lowercase hexadecimal SHA-256 digest of these exact bytes:

```text
"spaces.v1/bridge-delivery" || 0x00 || UTF8(bridge_uid) || 0x00 ||
UTF8(source.scope_uid) || 0x00 || uint32_be(source.stream_kind) || uint64_be(seq)
```

This recovery loop is cursor delivery, not WorkAttempt retry infrastructure: it creates no
WorkItem, WorkAttempt, retry job, or dead-letter entity.

Cursor-only success and filtered-event advancement do not emit BoardEvents. Otherwise a
Bridge sourcing its own Space's board stream would create an infinite event loop. A
`BridgeDeliveryStateChanged` event is emitted only for a failure-class/state transition;
such an event about the same Bridge is structurally filtered and cursor-advanced without a
destination effect or another event.

### 8.2 HTTPS webhooks

The Worker sends an HTTPS POST with a canonical proto-JSON EventEnvelope body. The body is the
normative protobuf JSON mapping of `EventEnvelope`, including decimal-string representation for
64-bit integers, serialized with RFC 8785 JSON Canonicalization Scheme (JCS). No insignificant
whitespace is present. The request carries:

```text
Content-Type: application/json
Spaces-Bridge-Uid: <bridge_uid>
Spaces-Stream-Scope: <scope_uid>
Spaces-Stream-Kind: <numeric stream kind>
Spaces-Event-Seq: <decimal seq>
Idempotency-Key: <stable delivery identity digest>
Spaces-Delivery-Timestamp: <RFC 3339 UTC timestamp>
```

Any 2xx response acknowledges the event. All other responses and transport failures leave
the cursor unchanged. If `signing_secret_ref` is present, the Worker resolves it from
an approved non-exportable secret store and adds `Spaces-Signature: v1=<hex>` where the
MAC is HMAC-SHA-256 over:

```text
"spaces.v1/bridge-webhook" || 0x00 || timestamp || 0x00 ||
idempotency_key || 0x00 || SHA256(body)
```

The secret value is never accepted inline, returned by RPC, written to an event, or made
available to a harness.

HTTPS certificate validation is mandatory. Redirects are disabled. The Worker resolves
and pins destination addresses for a delivery and rejects loopback, link-local, multicast,
unspecified, private, and cloud-metadata ranges unless the exact origin and address class
are covered by explicit Host policy. It revalidates on every new connection to prevent DNS
rebinding. URL userinfo is forbidden; response bodies are discarded after a bounded
diagnostic prefix.

### 8.3 Command destinations

A command bridge runs only on a Worker under an exact `host.shell` grant and lease. The
canonical EventEnvelope is provided on stdin; it is never interpolated into the command
string or environment. Exit zero acknowledges the event. Nonzero exit, timeout, malformed
lease use, or Worker loss leaves the cursor unchanged. Inline stdout/stderr are bounded and
redacted; durable output uses Artifacts.

Command destinations are unavailable under security profiles that hard-block `host.shell`.
The Host MUST NOT fall back to executing them in its own process.

### 8.4 Backpressure, failure, and gaps

One in-flight delivery per Bridge is the complete concurrency rule. A Host may keep a
bounded memory queue, but overflow only discards cached copies; replay continues from the
durable cursor and never backpressures or mutates the source stream.

After a failed delivery, the Host increments `consecutive_failure_count`, leaves the cursor
unchanged, and sets `retry_not_before_at` using exponential backoff capped by the published
initial and maximum values. Success clears both fields. There is no maximum attempt count
and no dead-letter queue. An operator may pause, update, or tombstone the Bridge; resume
continues from the same cursor.

If the source reports a `StreamGap` because required lossless history is no longer retained,
the Host moves the Bridge to `DEGRADED`, emits a delivery-state event, and performs no more
effects. It MUST NOT jump the cursor. Recovery requires an authorized Bridge replacement
with a new explicit starting cursor, leaving an auditable discontinuity.

---

## 9. Security and validation rules

1. The Host validates every uid relationship; a caller cannot smuggle a Thread, target,
   budget, AutonomySession, source, or destination from an unauthorized scope.
2. Prechecks and verification are policy-visible commands, not trusted predicates. Exit
   zero means only “the command succeeded”; it grants no authority.
3. Worker leases bind operation purpose (`PRECHECK`, `VERIFICATION`, `BRIDGE_WEBHOOK`, or
   `BRIDGE_COMMAND`), WorkAttempt/Bridge identity, canonical input digest, authority,
   expiry, nonce, and Worker identity. A lease is single-use and replay-protected.
4. Host signing and Worker verification follow spec 05. An effect result without a valid
   consumed lease is rejected and cannot change state or advance a cursor.
5. Bridge payloads contain only the source EventEnvelope after its owning spec's redaction
   rules. A Bridge cannot elevate visibility by delivering to a destination.
6. Updates that broaden command, path, network origin, filter, target set, mode, or schedule
   require fresh Grant evaluation. A Bridge source is immutable; changing it requires the
   replacement flow. Existing effect leases are revoked before either change commits.
7. Deletes are never authorization erasure. Tombstones and board-stream audit facts remain
   readable under normal retention and Grant rules.

---

## 10. Errors and limits

RPCs use spec 01 `Error`. The registry adds these detail types/codes:

| Detail/code | Base code | When |
|---|---|---|
| `InvalidSchedule` | `INVALID_ARGUMENT` | cron grammar, time-zone ref, grace, or no 400-day match |
| `IdempotencyConflict` | `INVALID_ARGUMENT` | one principal reused a key with different canonical input |
| `InvalidCursor` | `INVALID_ARGUMENT` | pagination cursor does not bind this exact query |
| `WorkTransitionConflict` | `FAILED_PRECONDITION` | state/revision/active-attempt conflict |
| `AutonomyInactive` | `FAILED_PRECONDITION` | referenced mission is absent, stopped, or expired |
| `BridgeSourceUnsupported` | `INVALID_ARGUMENT` | source is lossy, snapshot, unknown, or unaddressable |
| `BridgeDestinationDenied` | `PERMISSION_DENIED` | URL/command/effect policy rejects destination |
| `BridgeGap` | `FAILED_PRECONDITION` | required source history is unavailable |

`InvalidCursor` is a fieldless marker detail. Its `Any` type identifies the failure while
deliberately revealing no principal, method, Space, filter, sort, snapshot, signature, or parsing
component that failed to bind.

Grant failures still use spec 07 `GrantDenial`; capacity uses `RESOURCE_EXHAUSTED`; cursor
errors use spec 03; invalid uids and pagination use specs 01–02. A scheduled occurrence
that reaches durable attempt creation records a typed skip instead of synthesizing an RPC
error. Configuration RPC errors MUST NOT create partial WorkItems, Schedules, or Bridges.

Hosts enforce all advertised limits before commit. Content size follows spec 04. Command
and bridge payload caps apply after canonical encoding. Numeric overflow, a cron step of
zero, an empty command, a non-HTTPS webhook, or an unrecognized enum is invalid input.

---

## 11. v2 and planning disposition

| Prior concept | Disposition | v3 home / rationale |
|---|---|---|
| scheduler job with action/status/cron/timezone | reshape | WorkItem + owned Schedule; action becomes ordinary Dispatch input |
| scheduler run history | reshape | typed WorkAttempt with trigger, skip, verification, and terminal Error |
| overlapping scheduled run | keep behavior | terminal `OVERLAP_ACTIVE` skip; never queued |
| precheck shell command | keep, tighten | Worker-only leased `CommandSpec`; nonzero/timeout is typed skip |
| missed execution after app downtime | keep one rule | exactly-once claim plus sole missed-run grace algorithm (§5.2) |
| retry/backoff/DLQ for work execution | drop | failure is terminal; later explicit start/occurrence is a new attempt |
| concurrency governor and dependency DAG | drop | not required for the minimal profile |
| `work_item.event` on Space ledger | move | lossless `STREAM_KIND_BOARD_EVENTS`, scoped by Space |
| board/project entity or app mode | drop | board is a query; Space already is the project boundary |
| outbound notification/webhook proposal (P5) | adopt | Bridge as a durable lossless-stream cursor subscriber |
| spawn-command bridge proposal | adopt, constrain | Worker-only stdin delivery under `host.shell` and single-use lease |
| templates, self-improvement, evaluation configs | drop from core | may be client content or future profiles; not WorkItem fields |
| retired personal harness queue/filesystem task store | no carry | explicitly outside the product; no adapter or compatibility seam |

---

## 12. Owning seams and reconciled companion edits

### 12.1 Existing specs

- **Spec 02:** reserves `brg_` for Bridge alongside `wrk_`, `job_`, and `run_`.
- **Spec 03:** defines `STREAM_KIND_BOARD_EVENTS` scope as `space_uid`;
  retain its lossless class and existing EventEnvelope arm.
- **Spec 04:** WorkAttempt creates an ordinary Dispatch with the attempt-derived
  idempotency key; WorkItem events remain off the Space ledger.
- **Spec 05:** defines purpose-bound effect leases for precheck, verification, webhook, and
  command delivery. These leases bind WorkAttempt or Bridge without requiring a
  pre-existing Dispatch/Turn, while retaining single-use, signature, expiry, revocation,
  replay, authority-digest, and Worker-binding rules.
- **Spec 06:** `ThreadAttention.active_work_item_count` is derived from nonterminal
  WorkItems in that Thread; this spec creates no competing attention state.
- **Spec 07:** Stop propagation follows §6.4 and bridge delivery re-evaluates Grants and
  the mission envelope before every effect.

### 12.2 Spec 10 reconciliation

Spec 10 closes these work-profile questions:

1. The optional `WorkItem.budget_uid` names an active same-Space or host-wide Budget and narrows any
   AutonomySession budget binding.
2. Budget reservation/Ask begins with the ordinary Dispatch target Turns; local precheck,
   verification, and Bridge shell/network effects are not provider usage rows. A future billable
   verifier must run as an ordinary Turn/Dispatch rather than inventing non-Turn accounting.
3. Define how an attempt and WorkItem enter and leave `BLOCKED` on budget exhaustion without
   creating a second attempt or Dispatch.
4. WorkAttempt usage/cost is queried by its linked Dispatch target Turns. Spec 08 stores no
   duplicate usage totals.
5. Specify threshold/exhaustion events and query pagination, and make replay/idempotency
   prevent duplicate charging for one lease, Dispatch, or attempt.
6. Actual Dispatch/Turn usage remains chargeable when an attempt later fails, cancels, or stops;
   terminal classification does not erase cost.

No other spec 10 dependency is implicit in this document.

---

## 13. Executable conformance checklist

Implementation note (2026-07-19): Host schema v45 provides a private, unadvertised storage
foundation for unscheduled manual WorkItems without autonomy, budgets, origin links, prechecks, or
verification commands. Creation and the first manual `PENDING` attempt are exact-idempotent and
atomically append full-snapshot Board events; startup reconstructs the Board stream and rejects
projection/digest/history drift. Archived legacy Spaces receive one deterministic unattributed
Board `StreamEnd`. WorkService routing, `profile.work/1`, Board subscription offers, schedules,
later attempt transitions, Bridges, purpose-specific leases/results/cancellation, and non-agent
Universal Stop remain unavailable until their complete owning laws are executable.
Schema v46 additionally implements private exact-idempotent pause/resume and cancellation for this
manual subset. A running item is immediately cancellable only while its exact last attempt remains
pristine `PENDING`; that transaction appends `WorkAttemptUpdated` before `WorkItemUpdated` with
`WORK_ITEM_CANCELLED` and `USER_REQUESTED` respectively. Any effect-facing attempt state still
fails closed pending the purpose-specific lease/result/cancellation witness contract.
Private current pages and `ListWorkSnapshot` storage projection are also executable for this
subset. Snapshot pages pin one Board high-water, reduce complete entity events, use the frozen
`(row arm, UTF-8 uid)` order, reject boundaries inside an atomic attempt/owner pair, and preserve
archived provenance without materializing `StreamEnd` as a row. This does not advertise or route
the public read surface, opaque cursors, `profile.work/1`, or Board subscriptions.
The same private boundary accepts complete-replacement updates while a manual item is `ACTIVE` or
`PAUSED` and has no active attempt. Only title, typed prompt content, and the ordered target set may
change in this subset; Space/Thread scope and every provenance, execution, lifecycle, autonomy,
budget, origin, schedule, and command field remain fenced. Exact replay precedes state/revision
checks, and each accepted replacement increments the revision and atomically appends one
full-snapshot `WorkItemUpdated`.
The private repository also validates a complete eight-key Work limit policy. Current manual
paths enforce page, per-Space item, and active-attempt capacity transactionally and audit lowered
limits on startup; the schedule/command values are frozen but cannot be advertised until those
engines are executable. Point and mutation responses for admitted current and supported future
manual lifecycle snapshots are sized as complete worst-wrapper proto-JSON `Frame(response)`
values. The private read boundary now authenticates bounded Work-specific cursors, preserves
operational uid traversal and one immutable H2 Board sequence, and adaptively returns the largest
exact-codec prefix with continuation from the last emitted row. Admission and startup reserve
one-row list/snapshot progress with the maximum legal cursor. Public authorization, typed error
mapping, routing, and Board subscription remain absent, and the Host router rejects any
`profile.work/1` offer until that indivisible public runtime is complete.
The production Host schedule-definition kernel now implements the closed §5.1 grammar, canonical
Host-accepted IANA zone validation, UTC-minute DST behavior, the 400-day existence proof,
strict-after next occurrence, and the sole latest-due grace decision as pure functions. This does
not create or persist a Schedule. Durable ownership, occurrence claims, cursor advancement,
pause/resume/terminal coupling, autonomy-derived execution identity, and scheduled attempts remain
unavailable until they can commit and recover atomically.
The Host also shares one canonical Work-to-Dispatch identity helper with public
`CreateDispatch`: the ordinary request is derived from immutable Work content and ordered targets,
uses exact key `work/<work_attempt_uid>/dispatch`, canonicalizes nested JSON identically, and can
bind the attempt and request to a 32-byte authority witness under a distinct digest domain. This
identity now feeds a private schema-v47 transaction for the current unscheduled manual subset.
From a pristine `PENDING` attempt, one immediate transaction evaluates an immutable-revision
prepared authority policy at trusted Host time, appends an ordinary attributed Dispatch, records
`DISPATCHED`, appends its attributed Board snapshot, and stores ordinary idempotency plus immutable
cross-ledger evidence. The evidence freezes the dispatch-time WorkItem/request and authenticates
the policy revision, authority binding, journal sequences, and commit time; startup reconstructs
both historical boundaries. Exact replay neither remints nor republishes.
This remains an unadvertised storage foundation, not the general §4.2 Grant evaluator or the
complete manual Start path. A fresh routed start must evaluate live repository-owned Grant,
profile, registry, and owner facts before committing `PENDING`, and must atomically emit required
DENY/PROMPT audit/Ask facts. Schema v47 therefore rejects usage/Budget admission and has no public
call site.
Schema v48 adds the terminal projection for every ordinary Dispatch bound by schema v47. The first
terminal Dispatch conversation fact atomically appends the adjacent Host-system
`WorkAttemptUpdated`/`WorkItemUpdated` Board pair and immutable evidence binding all three journal
coordinates and snapshots. `COMPLETED` succeeds the attempt and completes its unscheduled owner;
`FAILED`/`PARTIAL` fails the attempt and returns its owner to `ACTIVE`, unless an immutable
all-target `CancelDispatch` intent committed before the aggregate terminal fact, in which case the
attempt is `CANCELLED/DISPATCH_CANCELLED`. Startup reconstructs the historical conversation and
Board facts, verifies exact immutable-trigger definitions and row digests, and permits later
attempts without weakening older terminal provenance. Migration reconstructs any already-terminal
v47 binding and its Board pair before advancing to v48. The private cancellation controller
records all-target intent before target cleanup, and the repository accepts that intent only when
the supplied canonical Turn list exactly covers the immutable Dispatch target order. Direct
CancelTurn retains its earlier recovery replay identity, while Dispatch target facts use
`dispatch_cancelled`; a concurrent transition to `BLOCKED` redirects cleanup through the atomic
Ask-cancellation path. Conversation and Board commit delivery is serialized so reentrant later
work cannot overtake earlier facts.
Schema v49 adds direct `BLOCKED`/resumed projection for those bindings with immutable alternating
transition evidence and adjacent Host-system attempt/item Board pairs. Blocking now requires the
exact pending Budget/FORK_RESUME Ask shape that the resume path can consume; an arbitrary Ask
cannot strand Work. The binding transaction publishes its explicit Board fact in the same
Board-before-conversation FIFO package as later derived Work facts, including under reentrant
cancellation and listener-driven storage close.
The generated private component contract now delivers an exact `WorkEffectInvocation` only with
a consumed Work lease, carries `ReportWorkEffectResult` on Worker exchange arm 8, and permits
purpose-specific cleanup to return a WorkAttempt without fabricating AgentSession/Turn truth.
The production pure Work-effect kernel validates command definitions, invocation purpose/index,
canonical operation-input digests, complete result byte bounds, and ordered precheck/verification
classification. It does not issue, consume, interrupt, or complete a Work lease. Public Work
routing remains disabled; repository-owned live Grant evaluation, purpose-specific durable lease
storage/result/cleanup journals, verification projection, schedule claims, and execution
scheduling remain unavailable.

Schema v50 adds the first repository-owned Work eligibility enforcement seam without rewriting
legacy attempts. The Host pins one canonical SecurityProfile/capability-registry/sole-owner
revision. A private owner-only fresh Start evaluates both caller and fixed execution identity at
trusted time sampled under the immediate write transaction, then atomically binds the successful
request, pre-Start WorkItem, evaluation contexts/results, Grant-audit high-water, PENDING attempt,
RUNNING owner, adjacent Board pair, and success idempotency in an immutable digest witness.
Recovery reconstructs that exact history and rejects authority, trigger, or witness drift.
This is deliberately narrower than the general §4.2/§4.3 path: non-owner Principal disabled truth
is not yet mirrored into the Space/Grant database, and DENY/PROMPT audit/Ask plus ALLOW_ONCE
consumption are absent. Public Work remains fenced until those failed-pending outcomes and
Dispatch-time independent authority are complete.

Schema v51 supplies the missing durable synchronization substrate without yet changing fresh Work
admission. The security database's hash-chained Principal authorization feed is copied into an
append-only historical ledger mirror; every ledger open starts authorization-unready, and an
explicit source-first coordinator must drain and compare the exact source head before activation.
Activation is invalidated by any durable head advance, including through a second ledger
connection. The remaining admission cutover must version the v50 witness, bind the mirror head and
actor/execution Principal versions, and reconstruct Grants at its recorded audit high-water.

Schema v52 completes that private fresh-Start cutover. Fresh admission requires an exact-ready
Principal mirror and evaluates actor and fixed execution identity independently using their
historical Principal liveness plus the complete Grant set at one Grant-audit high-water under the
same immediate transaction. A version-2 immutable witness binds the source Host/head, both
Principal source versions, and the canonical Grant-set digest; recovery reconstructs those
historical views rather than consulting current authority. Existing v50/v51 owner witnesses
migrate as version 1 with no invented Principal or Grant coordinates. The source-first coordinator
holds its gate across synchronization and Start, later Principal disable or Grant revocation does
not invalidate exact success replay, and the same later authority change denies a fresh attempt
without Work or Board writes. DENY/PROMPT audit/Ask outcomes, one-time approval consumption, and
Dispatch-time independent authority remain required before public Work routing.

Schema v53 implements the DENY half of that failed-pending boundary for the private manual Start
seam. The actor is evaluated first; the fixed execution identity is evaluated only after actor
ALLOW. A decisive DENY commits its exact `EvaluationDenied` Grant-audit fact and an immutable
request/pre-Work/authentication/evaluation/`GrantDenial`/typed-error replay witness in the same
transaction, with no WorkAttempt, eligibility, success-idempotency, or Board mutation. Exact
same-key replay returns the stored denial without current-authorization readiness or another audit
fact, while changed input conflicts. Startup reconstructs the historical Principal and Grant
inputs, decisive response, audit attribution, typed denial/error, and unchanged Board snapshot.
PROMPT is still rejected before commit: it must not be represented as DENY and remains dependent
on atomic Ask raise, prompt deduplication, generic Grant answer handling, and ALLOW_ONCE
consumption. Generic Grant expiry materialization and Dispatch-time independent authority likewise
remain required before public Work routing.

Schema v54 moves generic Grant expiry into the fresh-Start critical path. At the same trusted time
used for evaluation, all due nonterminal Grants are terminalized in deterministic
`(expires_at, grant_uid)` order before the Grant-audit high-water and historical set are sampled.
Each expiry emits exactly one system-attributed `GrantExpired`, opens a terminal historical
version without marking the Grant revoked, and is returned alongside any later Start audit
outcome. Exact Start replay performs no lifecycle work; a fresh request at equality observes the
post-expiry set. AutonomySession teardown binds already-materialized expiry facts for its created
Grants and emits no duplicate expiry while still ending session and lease truth. Explicit PROMPT
authority is not yet production-reachable because generic Grant create/upsert is absent; the
complete prompt raise/answer/ALLOW_ONCE vertical and Dispatch-time independent authority remain
required before public Work routing.

Schemas v55–v59 add private Grant create/upsert, prompt policy and recovery identity, exact
raise/dedup evidence, Host-security proof coordinates, repeatable retry epochs, and typed terminal
denial/retirement coordinates. Schema v60 completes the private manual-Start prompt storage
vertical: all five answers and equality/startup expiry resolve atomically; persistent choices
update Grant truth; refusals replay only to the Ask-creating action; actor/execution retries append
historical evaluations; and one-time authority is consumed only with final Work/Board success or
retired by a later denial/refusal. Startup reconstructs the complete terminal and reciprocal
token evidence. The ordinary Work coordinator and public Work route still reject PROMPT. The
private source-first step-up and cross-store proof-journal integration now performs ledger replay
before authority reads, synchronizes the Principal
source and mirror, prepares without writes, verifies required proof in the Host-security journal,
lazily allocates persistent Grant identity, and re-arbitrates the final ledger transaction. An
exact successful security receipt is replayable after ledger rollback even if the assertion later
expires or the Client is revoked; fresh proof still requires current authority and freshness.
Public Grant AnswerAsk and Work PROMPT remain fenced until the complete Ask/Grant capability and
stream surfaces are reachable. Dispatch-time independent authority and the remaining production
Work runtime also remain required.

Implementation note (2026-08-09): the portable Apple client now has a read-only,
capability-gated `profile.work/1` seam. After an actual Welcome grant it may subscribe and
unsubscribe the scoped lossless Board stream, collect every `ListWorkSnapshot` page behind one
`as_of_seq`, and install that complete seed once into its local Work projection. It rejects a
drifting page boundary, a nonempty boundary-zero page, and a malformed absent snapshot-row arm;
known Bridge rows are deliberately outside this client projection. Its cold-start reducer begins
at the Board acknowledgement, discards buffered facts through the H2 boundary, and keeps only
post-boundary facts. This is a client read surface only: it adds no Work mutation, scheduler,
effect, or Board entity.

The durable Host router does not infer this offer from the client. It can grant `profile.work/1`
only when the runtime supplies the durable Work service coordinated with the repository and the
exact eight limit values plus the one `BOARD_EVENTS` lossless/complete-history descriptor. The
normal production fixture continues to omit that capability. The CLI-parity fixture is an
explicit coordinated test runtime that supplies this metadata and service; its bounded real-socket
acceptance starts a temporary Host, verifies the Welcome grant, selects the parity Space,
subscribes from-now, reads the complete seed, reduces it to a live Space-scoped snapshot, then
unsubscribes and closes. It is deliberately read-only and does not constitute a default production
offer or a claim that the macOS app target has been run.

- [x] W1. Creating a WorkItem and schedule atomically emits one lossless board-stream event;
  a forced crash between writes produces either both records and event or none.
- [x] W2. Reusing a WorkItem mutation idempotency key with identical input returns the
  original result; changed input returns `INVALID_ARGUMENT/IdempotencyConflict`.
- [x] W3. Property tests accept only the §5.1 cron grammar and match a trusted minute-by-
  minute oracle across month ends, leap years, and DST fall-back/spring-forward boundaries.
- [x] W4. Restarting after multiple missed occurrences creates exactly one attempt: run
  once for the most recent occurrence within grace, otherwise one `MISSED_GRACE` skip.
- [x] W5. Two scheduler processes racing one due instant produce one claimed
  `(schedule_uid, scheduled_for)` attempt and at most one Dispatch.
- [x] W6. A precheck exit 1 produces `SKIPPED/PRECHECK_NONZERO`, no Dispatch, and bounded
  diagnostics; timeout produces `SKIPPED/PRECHECK_TIMEOUT`.
- [x] W7. Replaying or widening a precheck/verification lease is rejected before an effect
  or Host state change; the Host process never invokes shell or network itself.
- [x] W8. One WorkAttempt creates at most one Dispatch with stable key
  `work/<work_attempt_uid>/dispatch` across crash/recovery.
- [x] W9. Dispatch completion plus all-zero verification succeeds; nonzero verification
  fails the attempt without rewriting the completed Dispatch.
- [x] W10. A second trigger during an active attempt commits `OVERLAP_ACTIVE` and never
  queues or interrupts the first attempt.
- [x] W11. Stopping an AutonomySession prevents a concurrently due attempt/delivery,
  pauses matching records, cancels active work, and invalidates all matching leases.
- [x] W12. Subscribe-from-now, then `ListWorkSnapshot` at `as_of_seq`, yields every
  WorkItem/Attempt/Bridge state exactly once under the spec 03 cold-start algorithm.
- [x] W13. A Bridge crash after destination acknowledgment but before cursor commit repeats
  the same canonical body and `Idempotency-Key`; it never skips the event.
- [x] W14. A non-2xx webhook, command nonzero, timeout, and Worker loss leave the cursor
  unchanged and apply bounded exponential backoff.
- [x] W15. A filtered event advances the Bridge cursor without a destination effect; an
  unknown filter arm is rejected at creation.
- [x] W16. Bridge creation rejects lossy/snapshot sources, HTTP URLs, redirects, URL
  userinfo, and disallowed private/metadata destinations.
- [x] W17. Revoking source-read, bridge-execute, `host.network`, or `host.shell` authority
  between events stops the next effect without advancing the cursor.
- [x] W18. A lossless source gap moves the Bridge to `DEGRADED` and does not jump its cursor.
- [x] W19. Pagination cursors cannot cross principal, method, Space, filter, sort, or
  snapshot boundary; `ListWorkSnapshot` pages share the matching board `as_of_seq`.
- [x] W20. Schema/API searches find no Board uid/entity, retry/DLQ entity, filesystem task
  store, markdown queue, concierge ping bridge, or untyped automation payload.

Passing this checklist requires process-boundary integration tests with a real Host and
Worker test double, not only pure reducers or generated-proto compilation. The generated-contract
phase uses the deterministic in-memory conformance Host plus a separately spawned Worker test
double; the production Host must rerun the same checklist when its durable stores and component IPC
replace the conformance boundary.
