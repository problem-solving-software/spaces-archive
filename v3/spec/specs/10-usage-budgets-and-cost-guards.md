<!-- planning_classification: reference -->
<!-- planning_last_reviewed: 2026-07-14 -->

> **DRAFT — spec 10 of the Spaceskit protocol rewrite (required bounded health surface plus
> optional P3 usage/budget capabilities). Not yet reviewed. Binding once it passes its review cycle per
> CHARTER.md §9.3. Normative keywords (MUST/SHOULD/MAY) per RFC 2119.**

# Spec 10 — Usage, Budgets & Cost Guards

## September 5, 2026 — MVP scope amendment

Advanced budget/accounting product surfaces are retained deferred modules under APP-PLAN §2.
Basic usage visibility may ship through existing truthful projections. Existing configured budget
limits, holds, charges, expiry/rollover and recovery must still be enforced whenever the enabled
execution path depends on them; deferral never authorizes bypassing a cap or dropping historical
charges. Unconfigured optional features must not acquire new mandatory setup/UI dependencies.
Separate modularization from deletion: establish dependency and migration safety before changing
runtime composition. Keep discriminating accounting regressions, consolidating only proven duplicate
coverage under APP-PLAN §10. This amendment makes no pricing or schema changes.

This amendment governs the release scope described here; unchanged wire/security behavior below
remains binding. See [APP-PLAN](../APP-PLAN.md) and the dated REVIEW-LOG entry.

This spec makes charter feature **P3** interoperable: typed usage attribution, durable
`Budget` entities (`bgt_…`), deterministic windows and scopes, race-free admission and
charging, warning thresholds, and the single budget-Ask path promised by specs 04 and 06.
It also closes the usage seams in spec 05 and the budget-cap seam in spec 07.

The Host owns accounting truth and every budget decision. A Worker reports normalized usage
under a live execution lease and enforces the cap copied into that lease; it never creates,
changes, approves, or charges a Budget. Provider price catalogs, exchange-rate selection,
spending-policy recommendations, and billing-provider implementations are deliberately not
protocol surfaces.

## 1. Goals and non-goals

### 1.1 Goals

1. Query current usage by Turn, participant, Space, Dispatch, autonomy session, provider, and
   model without parsing provider payloads.
2. Distinguish provider-reported accounting from Host estimates and preserve later
   reconciliation without mutating a terminal Turn.
3. Apply every matching Budget before execution, reserve capacity atomically, and charge
   billable usage exactly once under retries, crashes, and concurrent dispatches.
4. Surface a blocked Dispatch through spec 06's one Ask channel and record an approved
   one-Dispatch override in the existing Space ledger; there is no budget-specific stream or
   answer RPC.
5. Carry effective token/cost ceilings through Dispatch, `AutonomyEnvelope`, and spec 05's
   Worker-bound `ExecutionLease` without allowing any layer to widen another.

### 1.2 Non-goals

- This protocol does not publish model prices, choose currencies or exchange rates, recommend
  a budget, optimize model selection, or promise that a provider invoice equals an estimate.
- Provider account quota/rate-limit windows are runtime diagnostics, not Spaces Budgets. They
  remain a spec 05 harness/provider-profile concern.
- A Budget is a cost guard, not a payment instrument, invoice, credit balance, or provider
  entitlement.
- Health is a bounded current-state probe, not monitoring history, telemetry export, or a durable
  incident system.

## 2. Concepts and ownership

- **Budget** (`bgt_…`) — a Host-minted, revisioned, tombstoned entity defining one scope, one
  window rule, one or both caps, and optional cost-warning thresholds. The prefix is already
  reserved by spec 02 §4.
- **Usage attribution** — an append-only sequence of accounting revisions keyed by the natural
  key `(turn_uid, usage_revision_count)`. It is a ledger fact, not another identity-bearing
  entity, so it gets no invented uid or prefix. Its latest revision is the current accounted
  value for that Turn.
- **Reservation** — Host-owned admission state keyed by `(budget_uid, turn_uid)` for Budget caps
  and `(dispatch_uid, limit_kind)` for aggregate caller caps, bound to the concrete accounting
  window/revision selected at admission. It is not a client-created entity. It is
  released or converted to charged usage when the Turn becomes terminal.
- **Override** — a one-Dispatch allowance approved by answering a budget Ask. It is keyed by
  `(ask_uid, budget_uid, dispatch_uid)`, never changes the Budget entity, and is spent only by
  the named Dispatch.
- **Preflight** — a dry-run answer. It creates no reservation and is never an authorization;
  the actual Dispatch transaction re-evaluates the same inputs.

The Host persists Budgets, attribution revisions, counters, reservations, threshold markers,
and overrides. The Worker may report usage only for the `turn_uid` bound into a live,
Worker-bound spec 05 `ExecutionLease`. The one exception is the spec 05 §2 Intelligence
provider-adapter lane: the Host commits Intelligence-reported terminal usage exactly once,
atomically with that Turn's `TurnCompleted`, attributed to the exact active Turn and
AgentSession, and records nothing when Intelligence reports no usage; absent usage is never
reported as zero. The Host derives Space, Thread, participant, Dispatch,
autonomy session, provider, and model attribution from authoritative records and the lease;
none is accepted as caller-stamped accounting metadata.

## 3. Wire sketch (package `spaces.v1`)

The sketches reuse spec 04's `TurnUsage` and `MonetaryAmount`. `TurnUsage` is the immutable
conversation-facing final value; `UsageAttributionRevision` is the accounting history that may
be reconciled later.

### 3.1 Usage values and attribution

```proto
enum UsageAccountingSource {
  USAGE_ACCOUNTING_SOURCE_UNSPECIFIED = 0;
  USAGE_ACCOUNTING_SOURCE_PROVIDER_REPORTED = 1;
  USAGE_ACCOUNTING_SOURCE_HOST_ESTIMATED = 2;
  USAGE_ACCOUNTING_SOURCE_PROVIDER_RECONCILED = 3;
}

// Current cumulative value after this revision; never a delta. Token and cost provenance
// are separate because providers commonly report tokens while the Host estimates cost.
message UsageAttributionRevision {
  string turn_uid = 1;
  uint32 usage_revision_count = 2;       // starts at 1, contiguous per Turn
  string space_uid = 3;
  string thread_uid = 4;
  string participant_uid = 5;
  optional string dispatch_uid = 6;
  optional string autonomy_session_uid = 7;
  optional string execution_lease_uid = 8;
  optional string provider_ref = 9;
  optional string model_ref = 10;
  TurnUsage cumulative_usage = 11;
  UsageAccountingSource token_source = 12;
  optional UsageAccountingSource cost_source = 13; // present iff cost is present
  optional bytes source_evidence_sha256 = 14;      // digest only; never an invoice/token
  google.protobuf.Timestamp occurred_at = 15;     // usage time; selects budget window
  google.protobuf.Timestamp accounted_at = 16;    // Host commit time
  bool terminal = 17;                              // Turn was terminal at this revision
}

// Aggregate across current (latest) Turn revisions. estimated_* is the subset of the
// corresponding total whose latest source is HOST_ESTIMATED; provider reported/reconciled
// is therefore total - estimated without double counting.
message UsageTotals {
  uint64 prompt_token_count = 1;
  uint64 completion_token_count = 2;
  uint64 cached_prompt_token_count = 3;
  uint64 estimated_prompt_token_count = 4;
  uint64 estimated_completion_token_count = 5;
  repeated CurrencyUsageTotal costs = 6; // one row per ISO-4217 currency_ref, sorted
  uint64 turn_count = 7;
}
message CurrencyUsageTotal {
  string currency_ref = 1;
  int64 amount_micros = 2;
  int64 estimated_amount_micros = 3; // subset of amount_micros
}

message UsageQueryScope {
  oneof subject {
    bool host_wide = 1;                 // MUST be true when selected
    string space_uid = 2;
    string participant_uid = 3;
    string turn_uid = 4;
    string dispatch_uid = 5;
    string autonomy_session_uid = 6;
  }
  optional string provider_ref = 7;     // additional AND filters
  optional string model_ref = 8;
}
```

`cached_prompt_token_count` is a subset of `prompt_token_count`, never added again when
computing a total. Every cumulative token count and cumulative cost MUST be non-negative.
`MonetaryAmount.amount_micros` remains signed for reconciliation deltas elsewhere, but a
cumulative usage value, cap, reservation, or remaining amount cannot be negative.

### 3.2 Budget scope, window, and caps

```proto
message BudgetScope {
  oneof container {
    bool host_wide = 1;                 // MUST be true when selected
    string space_uid = 2;
  }
  optional string participant_uid = 3;  // additional AND selectors
  optional string autonomy_session_uid = 4;
  optional string provider_ref = 5;
  optional string model_ref = 6;        // requires provider_ref
}

enum BudgetWindowKind {
  BUDGET_WINDOW_KIND_UNSPECIFIED = 0;
  BUDGET_WINDOW_KIND_LIFETIME = 1;
  BUDGET_WINDOW_KIND_FIXED = 2;
  BUDGET_WINDOW_KIND_ROLLING = 3;
  BUDGET_WINDOW_KIND_UTC_DAY = 4;
  BUDGET_WINDOW_KIND_UTC_WEEK = 5;       // Monday 00:00:00 UTC
  BUDGET_WINDOW_KIND_UTC_MONTH = 6;
}
message BudgetWindow {
  BudgetWindowKind kind = 1;
  optional google.protobuf.Timestamp starts_at = 2; // FIXED only, inclusive
  optional google.protobuf.Timestamp ends_at = 3;   // FIXED only, exclusive
  optional uint64 rolling_window_ms = 4;             // ROLLING only
}

message UsageCaps {
  optional uint64 maximum_token_count = 1; // prompt + completion; cached is not added twice
  optional MonetaryAmount maximum_cost = 2;
}

enum BudgetState {
  BUDGET_STATE_UNSPECIFIED = 0;
  BUDGET_STATE_ACTIVE = 1;
  BUDGET_STATE_ARCHIVED = 2;
}
message Budget {
  string budget_uid = 1;                 // bgt_…, Host-minted
  string display_name = 2;               // user-supplied, <= 120 Unicode scalars
  BudgetScope scope = 3;
  BudgetWindow window = 4;
  UsageCaps caps = 5;                    // at least one cap present; values > 0
  repeated uint32 warning_threshold_percents = 6; // sorted unique, 1..99; cost caps only
  BudgetState state = 7;
  uint32 revision_count = 8;             // starts at 1; optimistic concurrency token
  google.protobuf.Timestamp created_at = 9;
  google.protobuf.Timestamp updated_at = 10;
  optional google.protobuf.Timestamp archived_at = 11;
  string created_by_principal_uid = 12;
  string updated_by_principal_uid = 13;
}

message BudgetWindowState {
  optional google.protobuf.Timestamp starts_at = 1; // absent for LIFETIME
  optional google.protobuf.Timestamp ends_at = 2;   // absent for LIFETIME
  UsageTotals spent = 3;
  UsageTotals reserved = 4;
  UsageCaps remaining_caps = 5;          // clamped at zero; cap fields mirror Budget.caps
  UsageCaps deficit = 6;                 // amount over cap; absent/zero components omitted
}
message BudgetView {
  Budget budget = 1;
  BudgetWindowState current_window = 2;
}
```

`FIXED` requires `starts_at < ends_at`. `ROLLING` requires a positive
`rolling_window_ms`; all other kinds forbid those three variant fields. UTC calendar windows
are protocol-defined to avoid host timezone and daylight-saving drift. A FIXED Budget is
inactive outside its interval. LIFETIME has no reset.

### 3.3 Dispatch caps, decisions, Ask payload, and Error detail

```proto
message TargetUsageCaps {
  string participant_uid = 1;            // exactly one requested target
  UsageCaps caps = 2;
}
message DispatchUsageCaps {
  optional UsageCaps aggregate_caps = 1; // across all target Turns
  repeated TargetUsageCaps target_caps = 2; // unique participant_uids
}

message ApprovedBudgetBinding {
  string budget_uid = 1;
  uint32 budget_revision_count = 2;
  optional google.protobuf.Timestamp window_starts_at = 3; // absent for LIFETIME
  optional google.protobuf.Timestamp window_ends_at = 4;   // absent for LIFETIME
  UsageCaps approved_effective_caps = 5;
}

enum BudgetLimitKind {
  BUDGET_LIMIT_KIND_UNSPECIFIED = 0;
  BUDGET_LIMIT_KIND_TOKEN_COUNT = 1;
  BUDGET_LIMIT_KIND_COST = 2;
  BUDGET_LIMIT_KIND_UNPRICED_COST = 3;
}
message UsageQuantity {
  oneof quantity {
    uint64 token_count = 1;
    MonetaryAmount cost = 2;
  }
}
message BudgetViolation {
  string budget_uid = 1;
  BudgetLimitKind limit_kind = 2;
  UsageQuantity spent = 3;
  UsageQuantity reserved = 4;
  optional UsageQuantity requested = 5; // absent only when unpriced amount is unknowable
  UsageQuantity limit = 6;
  optional google.protobuf.Timestamp window_ends_at = 7;
}
message BudgetExceeded {                 // spec 01 Error.details type
  optional string dispatch_uid = 1;
  optional string turn_uid = 2;
  optional string ask_uid = 3;
  repeated BudgetViolation violations = 4; // sorted by budget_uid, limit_kind
}

// Typed detail for spec 06 Ask.detail.budget. Every non-deny Ask option MUST have one
// exact matching variant; a label cannot imply broader authority than this payload.
message BudgetDetail {
  string dispatch_uid = 1;
  BudgetExceeded exceeded = 2;
  repeated BudgetOverrideVariant variants = 3;
}
message BudgetOverrideVariant {
  string option_key = 1;                 // exactly one matching AskOption.option_key
  repeated BudgetOverrideAllowance allowances = 2;
}
message BudgetOverrideAllowance {
  string budget_uid = 1;
  UsageCaps additional_caps = 2;         // maximum extra for this Dispatch only
}

// Persisted in AskAnswer.detail and therefore in the existing ask.resolved Space-ledger
// event. This is the override ledger promised by spec 04; no second event channel exists.
message BudgetResolutionDetail {
  string dispatch_uid = 1;
  repeated BudgetOverrideAllowance applied_allowances = 2;
}
```

For every `BudgetViolation`, all present quantities MUST use the same `UsageQuantity` arm;
COST values MUST share one `currency_ref`. `UNPRICED_COST` uses the COST arm and omits an
unknowable `requested` value rather than representing unknown cost as zero.

The Host constructs budget Asks with `allows_free_text = false`, a destructive deny/default
option, and zero or more approval variants. Approval creates only the displayed one-Dispatch
allowance. A persistent Budget increase is an explicit `UpdateBudget`, never a side effect of
an Ask answer.

### 3.4 Services

```proto
service UsageService {
  rpc GetUsageAttribution(GetUsageAttributionRequest)
      returns (GetUsageAttributionResponse);
  rpc ListUsageAttributions(ListUsageAttributionsRequest)
      returns (ListUsageAttributionsResponse);
  rpc GetUsageTotals(GetUsageTotalsRequest) returns (GetUsageTotalsResponse);

  // Worker-facing. Ordinary clients cannot call this merely by negotiating profile.usage/1.
  rpc ReportUsage(ReportUsageRequest) returns (ReportUsageResponse);
}

service BudgetService {
  rpc GetBudget(GetBudgetRequest) returns (GetBudgetResponse);
  rpc ListBudgets(ListBudgetsRequest) returns (ListBudgetsResponse);
  rpc CreateBudget(CreateBudgetRequest) returns (CreateBudgetResponse);
  rpc UpdateBudget(UpdateBudgetRequest) returns (UpdateBudgetResponse);
  rpc ArchiveBudget(ArchiveBudgetRequest) returns (ArchiveBudgetResponse);
  rpc PreflightBudget(PreflightBudgetRequest) returns (PreflightBudgetResponse);
}

enum HealthState {
  HEALTH_STATE_UNSPECIFIED = 0;
  HEALTH_STATE_HEALTHY = 1;
  HEALTH_STATE_DEGRADED = 2;
  HEALTH_STATE_UNAVAILABLE = 3;
}
message SubsystemHealth {
  string subsystem_ref = 1;              // closed Host registry, e.g. "host.store"
  HealthState state = 2;
  optional string diagnostic_ref = 3;    // bounded, non-secret machine-readable class
}
message GetHealthRequest {}
enum HostedProviderConfiguration {
  HOSTED_PROVIDER_CONFIGURATION_UNSPECIFIED = 0;
  HOSTED_PROVIDER_CONFIGURATION_NOT_CONFIGURED = 1;
  HOSTED_PROVIDER_CONFIGURATION_CONFIGURED = 2;
}

enum HostedProviderReadiness {
  HOSTED_PROVIDER_READINESS_UNSPECIFIED = 0;
  HOSTED_PROVIDER_READINESS_UNKNOWN = 1;
  HOSTED_PROVIDER_READINESS_READY = 2;
  HOSTED_PROVIDER_READINESS_UNAVAILABLE = 3;
}

message HostedProviderStatus {
  string harness_ref = 1;
  HostedProviderConfiguration configuration = 2;
  HostedProviderReadiness readiness = 3;
  optional string diagnostic_ref = 4;
}

message HostedProviderInventory {
  repeated HostedProviderStatus providers = 1;
}

message GetHealthResponse {
  HealthState state = 1;
  repeated SubsystemHealth subsystems = 2;
  google.protobuf.Timestamp checked_at = 3;
  optional HostedProviderInventory hosted_provider_inventory = 4;
}

service HealthService {
  rpc GetHealth(GetHealthRequest) returns (GetHealthResponse);
}

message BudgetDraft {
  string display_name = 1;
  BudgetScope scope = 2;
  BudgetWindow window = 3;
  UsageCaps caps = 4;
  repeated uint32 warning_threshold_percents = 5;
}
message CreateBudgetRequest { BudgetDraft budget = 1; string idempotency_key = 2; }
message CreateBudgetResponse { BudgetView budget = 1; }
message UpdateBudgetRequest {
  string budget_uid = 1;
  BudgetDraft budget = 2;                 // full replacement, not a merge patch
  uint32 expected_revision_count = 3;
  string idempotency_key = 4;
}
message UpdateBudgetResponse { BudgetView budget = 1; }
message ArchiveBudgetRequest {
  string budget_uid = 1;
  uint32 expected_revision_count = 2;
  string idempotency_key = 3;
}
message ArchiveBudgetResponse { BudgetView budget = 1; }

message ListBudgetsRequest {
  optional uint32 limit = 1;
  optional string cursor = 2;
  optional string space_uid = 3;
  repeated BudgetState states = 4;
}
message ListBudgetsResponse {
  repeated BudgetView budgets = 1;
  optional string next_cursor = 2;
}

message PreflightBudgetRequest {
  string space_uid = 1;
  string participant_uid = 2;             // proposed target, not acting identity
  optional string autonomy_session_uid = 3;
  optional string provider_ref = 4;
  optional string model_ref = 5;
  UsageCaps requested_caps = 6;
}
message PreflightBudgetResponse {
  bool allowed = 1;
  repeated string applicable_budget_uids = 2;
  optional BudgetExceeded exceeded = 3;    // present iff allowed == false
}

message GetUsageAttributionRequest { string turn_uid = 1; }
message GetUsageAttributionResponse { UsageAttributionRevision attribution = 1; }
message ListUsageAttributionsRequest {
  UsageQueryScope scope = 1;
  optional google.protobuf.Timestamp occurred_from_at = 2;
  optional google.protobuf.Timestamp occurred_before_at = 3;
  bool include_superseded = 4;
  optional uint32 limit = 5;
  optional string cursor = 6;
}
message ListUsageAttributionsResponse {
  repeated UsageAttributionRevision attributions = 1;
  optional string next_cursor = 2;
}
message GetUsageTotalsRequest {
  UsageQueryScope scope = 1;
  optional google.protobuf.Timestamp occurred_from_at = 2;
  optional google.protobuf.Timestamp occurred_before_at = 3;
}
message GetUsageTotalsResponse { UsageTotals totals = 1; }

message ReportUsageRequest {
  string execution_lease_uid = 1;
  TurnUsage lease_cumulative_usage = 2;    // cumulative since this lease began; starts at zero
  optional bytes source_evidence_sha256 = 3;
  reserved 4;                              // Worker-supplied occurred_at is forbidden
  bool settlement_after_revocation = 5;
  string idempotency_key = 6;
}
message DispatchAggregateUsageCapViolation {
  UsageQuantity charged = 1;               // accepted delta from this report
  UsageQuantity allocation_remaining = 2;  // this target's remainder before the charge
  UsageQuantity limit = 3;                 // immutable whole-Dispatch caller cap
}
message DispatchAggregateUsageCapExceeded {
  string dispatch_uid = 1;
  string turn_uid = 2;                     // reporting target; no sibling identity is exposed
  repeated DispatchAggregateUsageCapViolation violations = 3;
}
message ReportUsageResponse {
  UsageAttributionRevision attribution = 1;
  bool stop_required = 2;
  optional BudgetExceeded exceeded = 3;    // only actual Budget entities
  optional DispatchAggregateUsageCapExceeded dispatch_aggregate_usage_cap_exceeded = 4;
}
```

Trivial Get wrappers are elided. `ListBudgets` orders by `(created_at, budget_uid)`.
An empty `ListBudgets.states` selects `ACTIVE` only. An explicit list MUST contain only specified,
distinct states; the Host normalizes it to ascending enum order before binding a cursor.
`ListUsageAttributions` orders by `(occurred_at, turn_uid, usage_revision_count)`. Cursors are
opaque, bind the complete filters plus a Host snapshot, and return no duplicates or omissions
under concurrent writes. There is no offset or total count. An absent limit selects the Host
default; zero or values above the published maximum fail `INVALID_ARGUMENT`.
An opaque Budget cursor MUST also conceal its global accounting high-water and seek coordinates.
Integrity-only cleartext encoding is insufficient: a Space-scoped reader must not infer hidden
Budget activity by comparing cursor contents.
When `include_superseded=false`, the Host first selects the latest revision for each Turn at the
cursor's snapshot and only then applies the requested occurrence interval and other filters.
`UsageTotals.turn_count` is the number of distinct selected Turns, including a terminal
zero-delta attribution; cumulative revisions contribute only their monotonic delta, never their
full cumulative value again.

The generated v1 contract fixes the elided `GetBudget` wrappers as
`GetBudgetRequest{budget_uid}` and `GetBudgetResponse{BudgetView budget}`. No other elided wrapper
or alternate lookup key exists.

## 4. Capability and grant registry

This spec registers two independently discoverable capabilities:

| Capability | Grantable | Levels | Accepted scopes | Default | Context derivation |
|---|---:|---|---|---|---|
| `profile.usage/1` | yes | read, execute | `host_wide`, `space_uid` | DENY | Read scope comes from the query's resolved entities. Execute is Worker-only and comes from the live lease's Space. |
| `core.budgets/1` | yes | read, write | `host_wide`, `space_uid` | DENY | Budget uid resolves its scope; create/preflight derive Space from the request. |

The required `core.health/1` capability is non-grantable and maps only authenticated
`HealthService.GetHealth`. It returns a bounded current snapshot of registered local subsystems;
an optional component that is not configured is omitted, not marked unhealthy. The aggregate is
`UNAVAILABLE` if a required subsystem is unavailable, otherwise `DEGRADED` if any included
subsystem is degraded or a configured optional subsystem is unavailable, otherwise `HEALTHY`.
Responses expose no paths, credentials, account refs,
provider payloads, exception text, or cross-Space counts, and create no durable event or cursor.
Harness-specific diagnostics remain under spec 05 `ProbeHarness`.
For configured native Apple Intelligence, take a fresh no-generation operation-39 reading (spec
01 §4.7): available maps to HEALTHY, provider unavailable maps to UNAVAILABLE with
`intelligence.provider_unavailable`. Device ineligibility, disabled Apple Intelligence and a model
not yet ready map to UNAVAILABLE with `intelligence.device_not_eligible`,
`intelligence.not_enabled` and `intelligence.model_not_ready`, respectively.
A failed probe remains the fixed INTERNAL response described
below; configured components cannot be omitted on failure. Codex admission is not this reading.
The internal snapshot provider may be asynchronous; public response/authorization semantics remain unchanged.

`GetHealthResponse.hosted_provider_inventory` is an optional, bounded read-only projection of
the Host's supported hosted-provider bindings. Absence means inventory unavailable, not an empty
or unconfigured Host. When present, its `providers` contains every supported hosted adapter in
this Host build, at most 32 entries, ordered by unique `harness_ref` (1–256 UTF-8 bytes, no control
characters). This is a projection of runtime bindings, not a second registration database.
The reference native build includes `anthropic.claude-code`, `apple.foundation-models`, and
`openai.codex-app-server` even when their hosted bindings are absent.

Each `HostedProviderStatus` has explicit `configuration` (NOT_CONFIGURED or CONFIGURED) and
`readiness` (UNKNOWN, READY, or UNAVAILABLE). Unspecified/unknown enum values are invalid.
Configuration means a hosted execution binding exists; it does not prove installation, credentials,
compatibility or permission to execute. NOT_CONFIGURED requires UNKNOWN readiness and no diagnostic.
CONFIGURED may be UNKNOWN when no fresh readiness proof exists; never infer READY from a binding.
The native Codex row reports UNAVAILABLE when its configured binding has no admitted activation.
With an admitted activation, it reports READY only while the existing epoch-bound enrollment
readiness owner permits execution; otherwise UNKNOWN. Read this owner for each health response,
without a second cache or an implicit enrollment attempt. This is current admission evidence,
not a guarantee that a future turn will succeed. Claude remains UNKNOWN until a supported
readiness source is connected.
READY has no diagnostic. UNAVAILABLE may carry an existing closed `host.intelligence` diagnostic
only for `apple.foundation-models`; other provider diagnostics require an owning-spec amendment.
Apple status uses the same fresh Intelligence reading as the subsystem snapshot. Inventory values
do not affect the subsystem aggregate, advertise capabilities, authorize execution, expose account
or path details, or describe external-session observation. Clients retain the enclosing snapshot's
Host identity and freshness; observation registration remains a separate fact. This additive field
does not change existing `core.health/1` authorization or require harness enrollment to read it.

The v3 subsystem registry and wire order are `host.store` (required), `host.transport` (required),
`host.worker` (optional), `host.intelligence` (optional), then `host.pairing` (optional). A response contains each configured
entry exactly once in that order. `state` MUST be specified. `diagnostic_ref`, when present, is a
1–64 UTF-8 byte lowercase ASCII machine class matching
`[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*`; it is not presentation text. The closed v3 classes are:

- `host.store`: `store.busy`, `store.integrity_failed`, `store.unavailable`;
- `host.transport`: `transport.backpressure`, `transport.listener_unavailable`;
- `host.worker`: `worker.starting`, `worker.not_running`, `worker.unavailable`;
- `host.intelligence`: `intelligence.authentication_required`,
  `intelligence.provider_unavailable`, `intelligence.rate_limited`,
  `intelligence.device_not_eligible`, `intelligence.not_enabled`, `intelligence.model_not_ready`;
- `host.pairing`: `pairing.configuration_unavailable`, `pairing.listener_unavailable`.

`host.pairing` describes the optional dedicated HTTPS claim/finalize listener from spec09. Missing
configuration omits this optional subsystem; it does not degrade ordinary Host health. A configured
listener is HEALTHY only while running, without a diagnostic. Invalid configuration is UNAVAILABLE
with `pairing.configuration_unavailable`; a configured listener that cannot bind or has stopped is
UNAVAILABLE with `pairing.listener_unavailable`. Neither state exposes origins, paths, certificates
or keys. This is transport readiness, not successful pairing or full remote application connectivity.
Mac pairing initiation requires an explicitly HEALTHY entry in a current authenticated snapshot
for the selected local Host. Absent, stale, unknown or unavailable entries never enable initiation.
Native Begin independently rechecks the live listener; UI health is never approval authority.

The Host validates a probe
snapshot, derives requiredness from this registry, and recomputes the aggregate instead of trusting
a provider-supplied aggregate. The provider declares its configured registry subset separately;
every configured ref MUST have exactly one reading, so a failed optional probe cannot masquerade as
an unconfigured component. Missing configured entries, unknown or duplicate refs, invalid states or
diagnostics, and probe failure fail closed as a fixed `INTERNAL` response without provider or
exception text.

`core.budgets/1` depends on `profile.usage/1`: a Host MUST NOT offer budget enforcement while
its authoritative usage accounting surface is absent. Both remain optional under spec 04 §5.6;
hosts without `core.budgets/1` never emit budget threshold arms or block a Dispatch on a Budget.
Dispatch `usage_caps` require negotiated `profile.usage/1` even when no Budget profile is offered;
otherwise the Host rejects them as `CAPABILITY_UNAVAILABLE`. Conversation readers may see the caps
persisted on Dispatches they can already read, but Budget names/totals still require budget read.

| Surface | Grant check |
|---|---|
| `GetUsageAttribution`, `ListUsageAttributions`, `GetUsageTotals` | `profile.usage/1` **read** on every returned Space; host-wide queries require host-wide read. |
| `ReportUsage` | not callable by an ordinary client; requires authenticated Host↔Worker IPC, `profile.usage/1` **execute** on the lease Space, and exact live lease binding (§5.5). |
| `GetBudget`, `ListBudgets`, `PreflightBudget` | `core.budgets/1` **read** on the resolved Space, or host-wide for host-wide/cross-Space data. |
| `CreateBudget`, `UpdateBudget`, `ArchiveBudget` | `core.budgets/1` **write** on the exact scope; host-wide scope requires host-wide write. A scope-moving Update requires write on both the retained source and proposed destination before replay or mutation. |
| budget Ask answer | spec 06 `core.asks/1` **write** and its human-answerer rule; the Host-created exact variant is the authority, not a caller-supplied budget mutation. |
| `budget_threshold_reached`, budget `ask.raised`/`ask.resolved` | ride the existing Space-ledger subscription and spec 04's Space read check. |

Capability metadata publishes `max_budgets_per_host`, `max_budgets_per_space`,
`max_warning_threshold_count`, `max_budget_page_size`, `max_usage_page_size`, and
`max_usage_report_bytes`. Exceeding a storage/count cap fails `RESOURCE_EXHAUSTED`; exceeding a
page/report-size limit fails `INVALID_ARGUMENT`. Hosts reject rather than truncate or silently
drop records. The Host and Space Budget storage maxima count every retained Budget entity,
including archived tombstones. The Space maximum counts only Budgets whose exact container is
that `space_uid`; a host-wide Budget is counted once by the Host maximum, not once for every Space
where it can apply. `max_warning_threshold_count` is the per-Budget repeated-field maximum.
A Host MUST fail storage initialization if retained Budget state exceeds its configured maxima;
lowering configuration cannot silently grandfather an over-limit store.
The four `max_budgets_*`/`max_warning_threshold_count`/`max_budget_page_size` fields belong to the
`core.budgets/1` offer. The two `max_usage_*` fields belong to `profile.usage/1`; a Host MUST NOT
duplicate or relocate them to make either capability appear independently complete.

## 5. Normative accounting and enforcement

### 5.1 Scope matching and strict intersection

A Budget is applicable to a target Turn iff it is ACTIVE, its time window applies, and every
populated selector matches authoritative target context:

1. `host_wide` matches every local Space; `space_uid` matches exactly one Space.
2. `participant_uid` matches the target Turn's participant, not the requesting human.
3. `autonomy_session_uid`, `provider_ref`, and `model_ref` compare exactly when present.
4. A model selector requires its provider selector. If provider/model selection changes before
   an effect, the Host MUST release/recompute affected reservations before issuing a lease.

All matching Budgets apply. They are a strict intersection: satisfying one never overrides
another. Dispatch, autonomy, Host-policy, and lease caps compose component-wise by the smallest
present cap. Absence means that layer adds no cap; zero is never an unlimited sentinel.
Cost caps can be intersected only when every present `MonetaryAmount.currency_ref` is identical.
The Host performs no implicit conversion. A mismatch or unpriced runtime fails closed as
`BUDGET_LIMIT_KIND_UNPRICED_COST` unless a separately approved future profile supplies an immutable,
digest-bound conversion record.

Budget mutations are idempotent and revision-CAS guarded. Replaying one `idempotency_key` with
the same canonical request returns the original response; different bytes fail `INVALID_ARGUMENT`.
Exactly one of two concurrent updates with the same `expected_revision_count` succeeds; the loser
gets `FAILED_PRECONDITION` and current state is unchanged. Archival is a tombstone, not deletion.
A cap decrease below current spend is legal and blocks new work immediately; increasing a cap or
archiving/removing a constraint is an expansion subject to the autonomy rule in §6.2.
Scope, window kind/bounds, or currency cannot change while live reservations reference the Budget;
the caller must pause/cancel and release them first. A cap decrease commits atomically with
invalidation of affected leases and recomputation of holds; work continues only under narrowed
successor leases. Every reservation stores `budget.revision_count`, currency, concrete window, and
caps, so a mutable Budget can never retroactively rewrite a signed lease or historical charge.
After the first durable charge, the container scope cannot move even when no reservation remains;
otherwise a later reader of the destination could observe spend accrued under a source scope it
was never authorized to read. Selector-only changes within the same container remain revision-CAS
guarded.

Hold replanning is deterministic per exact concrete window. At one trusted update cutoff, the Host
computes each component's available hold as `max(new_cap - spent, 0)` and visits live reservations
in canonical `(admitted_at, dispatch_uid, turn_uid)` order. Each candidate is bounded by its prior
remaining hold and the available component; an implementation MUST NOT increase a hold or rewrite
the original reservation identity/digest. Released hold is recorded as an append-only adjustment
at the Budget revision's accounting sequence. Snapshot reconstruction subtracts only adjustments
visible at its pinned sequence. If the predecessor lease has not been consumed, invalidation leaves
the Turn queued and a separately signed narrowed replacement performs the Turn's first
`TurnStarted`; it is not a crash-recovery resume. If a component reaches zero, the Turn remains
nonterminal but cannot receive executable successor authority. A consumed predecessor requires
the nonterminal interruption/settlement boundary in spec 05 before any narrowed recovery successor
can continue it. A consumed running execution whose replanned reservation has zero remaining
authority in any present cap component is affected and MUST cross that interruption boundary even
when its signed lease has already exhausted that component. Exhausted signed authority is not
evidence that the Worker or provider has stopped.

For a rolling Budget, the update cutoff selects one global interval
`(cutoff - rolling_window_ms, cutoff]`. The Host sums charge deltas in that interval exactly once,
counts every live remaining hold regardless of its admission-time window key, and replans all live
reservations in the same canonical `(admitted_at, dispatch_uid, turn_uid)` order. It updates each
reservation's original projection and identity in place; it MUST NOT group rolling capacity by
admission-time window or rekey a live reservation merely because time moved.

For a consumed predecessor, the Budget revision, deterministic hold adjustments, exact
`CONSUMED -> REVOKED` invalidation, generated interruption cutoff, and immutable
Budget-supersession binding commit in the same immediate transaction. Mixed issued/consumed
affected sets are all-or-nothing: consumption before that transaction requires an exact consumed
control binding, while invalidation first makes later consumption stale. The UpdateBudget
revision is durable at that cutoff; cleanup is asynchronous and does not delay or roll back the
new cap. One cutoff-bound settlement may truthfully consume the replanned remainder or record a
deficit before nonterminal cleanup finalizes. Cleanup does not terminalize or release the Turn's
remaining Budget/Dispatch holds. Restart enumerates the exact pending interruption, settlement,
and cleanup state. After cleanup, a fresh independently signed usage-narrowed recovery successor
may use only the then-current remainder. When the remainder is zero or successor revalidation
fails, the `RUNNING` Turn remains suspended on its revoked predecessor and receives no executable
authority. A post-revision settlement charge retains its immutable reservation, admitted Budget
revision, and concrete-window attribution. If it exceeds the replanned remainder, however, the
returned `BudgetViolation.limit` MUST name the current Budget revision's cap; `spent` and
`reserved` are the current pre-charge window projection. Historical attribution MUST NOT make an
obsolete cap appear to be the active limit.

### 5.2 Windows

- The Host stamps each accepted delta at trusted receipt time; an authenticated provider statement
  may supply an earlier provider occurrence within the signed lease interval. Client/Worker time is
  never accepted. That Host/provider time selects the accounting bucket and window.
- A lease expires no later than the earliest applicable fixed/calendar boundary. Before another
  effect, the Host releases the old hold and atomically re-admits a successor in the new window.
  Rolling-window reservations remain counted until consumed/released and are revalidated before
  every successor/effect; time movement never makes an in-flight hold disappear.
- Rolling spend is the sum of append-only charged **delta buckets** whose trusted occurrence lies
  in `(now - rolling_window_ms, now]`, plus all live reservations. Turn cumulative totals are query
  views only and MUST NOT be summed as rolling charges.
- For threshold evaluation, a positive rolling bucket at trusted occurrence `t` selects the exact
  concrete interval `(t - rolling_window_ms, t]`. Its canonical threshold identity is
  `(ROLLING, t - rolling_window_ms, t)`, independent of the reservation's admission window,
  `accounted_at`, and later read time. Threshold pre-spend sums only previously committed charge
  and reconciliation delta buckets in that interval; live holds never trigger warnings.
- Reconciliation appends positive or negative adjustment delta buckets to the original trusted
  occurrence bucket and replaces the query-facing cumulative value. It may
  reveal that a closed window exceeded its cap, but never rewrites a Turn or pretends the charge
  occurred later. Admission already charged an estimate, so delayed provider reporting cannot
  turn unknown historical work into free work.

The first durable reconciliation profile is deliberately terminal and same-occurrence. Its private
authenticated provider-adapter statement names the current latest terminal attribution by
`(turn_uid, base_usage_revision_count)` and binds the exact durable provider-Turn binding. The
provider occurrence MUST equal that base attribution's occurrence and lie inside its selected
ExecutionLease interval; re-bucketing an earlier occurrence is a later profile. The statement
supplies one complete nonnegative corrected `TurnUsage`; the base and corrected cumulative values
MUST both carry cost in the same currency. Both token and cost provenance then become
`PROVIDER_RECONCILED`.
Partial token-only correction, implicit Host repricing, currency conversion, and request-selected
provider/model identity are invalid.

Acceptance uses one immediate transaction and a latest-revision CAS. It appends revision `N + 1`,
one accounting sequence, signed-magnitude usage/Budget/Dispatch adjustments, exact original
window/allocation projection changes, any newly crossed threshold markers, and an idempotent
canonical response journal. Prior attribution/report/terminal-Turn bytes, reservations, leases,
sessions, and conversation state do not change. The replay key is `(turn_uid, idempotency_key)`:
only the exact normalized statement and authenticated evidence identity replay; a changed request
conflicts and a fresh request naming a stale base revision is write-free failure. Raw evidence is
bounded and validator-visible only; durable state retains validator/schema/evidence digests, never
the raw body.

This terminal profile causes no Worker `stop_required` response and no sibling fanout. A positive
adjustment may leave Budget or Dispatch projections overcommitted, and all later
admission/issuance guards observe that deficit. Live reconciliation, partial statements,
occurrence re-bucketing, and a configured production adapter remain separate work.

### 5.3 Preflight and atomic reservation

`PreflightBudget` resolves the proposed target and returns the decision for one instant. It
performs no write, raises no Ask, and is not safe to cache as authorization.

The real check occurs in `CreateDispatch`/`RegenerateTurn` before any target starts:

1. Resolve each target's provider/model and proposed maximum usage. Requested Dispatch caps are
   ceilings, not guaranteed spend. When they are absent, the Host MUST derive a finite,
   displayable reservation from the selected runtime and Host policy. If a matching cost Budget
   exists and the Host cannot price that reservation in its currency, admission blocks as
   `BUDGET_LIMIT_KIND_UNPRICED_COST`; unknown is never zero.
2. In one transaction, lock matching active Budgets in ascending `budget_uid`, select their
   windows, recompute `spent + reserved`, and create `(budget_uid, turn_uid)` reservations only
   if every cap fits. In the same transaction create one dispatch-level reservation for each
   aggregate cap and allocate target lease slices from its remaining amount under Dispatch CAS.
   Concurrent targets/dispatches therefore cannot both spend the same remainder.
3. If every target fits, persist reservations with the Dispatch/queued target Turns and proceed.
   If any target does not fit, create the Dispatch and queued Turns as spec 04 requires, create
   exactly one deduplicated budget Ask, set the Dispatch `BLOCKED`, and create no executable
   lease. The Ask/Dispatch/ledger facts commit atomically.

Equivalent blocked attempts reuse the pending Ask keyed by
`(dispatch_uid, sorted budget_uid + limit_kind + window coordinates, requested caps)`. An
idempotent replay of the original Dispatch request returns the same Dispatch and Ask.

Caller Dispatch caps are not Budgets: an accepted report that exceeds one sets `stop_required` and
returns `dispatch_aggregate_usage_cap_exceeded`; it never fabricates `BudgetExceeded` or raises a
budget Ask because no `budget_uid` exists. Each violation carries the accepted report delta, that
target allocation's pre-charge remainder, and the immutable aggregate limit using one matching
`UsageQuantity` arm. Token precedes cost, at most one violation exists for each arm, and cost
currencies match. Exact equality is exhaustion, not an exceeded detail; the signed lease cap may
still require stop. Only exhaustion of one or more matching Budget entities enters the override
flow.

### 5.4 Ask resolution and overrides

A budget Ask is Host-controller-raised in the blocked Dispatch's Thread, attributed in its typed
detail to the registered local budget controller rather than to any target agent. It uses
`FORK_RESUME`: no provider session exists yet, Host restart preserves it, and resolution resumes
the persisted Dispatch transaction. `AskAnswer.committed_mode` is `FORK_RESUME`; target-session
loss cannot cancel it. The usual authenticated human-answerer rule still applies.

- An approval option MUST match one `BudgetOverrideVariant` byte-for-byte by `option_key`. The
  Host atomically resolves the Ask, persists the exact allowances, records
  `BudgetResolutionDetail` in `AskAnswer.detail`, creates reservations, and moves the Dispatch
  from BLOCKED to RUNNING. If intervening charges make the displayed allowance insufficient,
  resolution fails `FAILED_PRECONDITION` with a fresh `BudgetExceeded`; the Ask stays pending or
  is superseded under spec 06 rather than silently widening the option.
- Deny or expiry creates no allowance. Every target becomes `REJECTED` with
  `Error(FAILED_PRECONDITION, retryable=false)` carrying `BudgetExceeded`; the Dispatch becomes
  FAILED, exactly as spec 04 §5.6 specifies. Explicit `CancelDispatch` of the blocked Dispatch is
  instead the ordinary caller cancellation outcome from spec 04: targets become `REJECTED` with
  `Error(CANCELLED, retryable=false)`, the Ask is cancelled, and no allowance is created.
- An override is consumed only by its named Dispatch, cannot be transferred or refreshed, and
  disappears for admission once all its target Turns are terminal. Completed ledger facts remain.

At approval, each reservation MUST persist separate base-funded and override-funded components.
Charges consume the base-funded component first and then the allowance. A later Budget cap
decrease replans the unspent base-funded component in the ordinary canonical reservation order.
If spend classified to that Budget's base capacity already exceeds the new cap, that excess then
reduces still-unspent override-funded components in the same order. Neither component may grow,
transfer to another Dispatch, or be reclassified to conceal spend. This preserves the exact
one-Dispatch allowance while making a stricter underlying Budget effective immediately; it may
exhaust an approved allowance and require the same consumed/nonterminal interruption boundary as
an ordinary cap decrease.

### 5.5 Reporting, charging, and races

1. The Worker reports cumulative values **local to one lease**, starting at zero. The Host validates
   the lease, derives all attribution, subtracts that lease's last accepted cumulative value,
   appends the positive delta to the Turn aggregate and trusted-time accounting bucket, and charges
   only that delta. A successor starts its own zero baseline, so provider-session continuity cannot
   double-charge. A lower lease cumulative value without provider reconciliation is
   `FAILED_PRECONDITION`; nothing is charged.
2. `idempotency_key` is unique within the lease. Replaying the same key and payload returns the
   original response; the same key with different bytes is `INVALID_ARGUMENT`. Concurrent reports
   serialize on the lease. If a higher cumulative report wins first, a later lower report fails;
   it never subtracts or double charges.
3. In one Host transaction, an accepted report appends the next contiguous attribution revision,
   increments every applicable Budget counter, consumes reservations, records threshold markers,
   and updates lease accounting. A final report commits in the same durable transaction as the
   spec 04 terminal Turn event and its Dispatch aggregate transition only when carried by spec 05
   `CompleteExecutionLease.agent_turn`; the standalone report RPC cannot claim terminal state.
4. Provider-reported tokens/cost are stamped `PROVIDER_REPORTED`. Missing cost is computed by
   Host policy and stamped `HOST_ESTIMATED`. A later authenticated provider statement appends a
   `PROVIDER_RECONCILED` revision with a new cumulative value; it never mutates an older revision
   or the terminal Turn. Provider evidence is stored/surfaced only as an optional SHA-256 digest.
   The first durable profile uses the terminal same-occurrence rules in §5.2 and is reachable only
   through the authenticated private provider-component service, never through `ReportUsage` or a
   public client route.
5. Already-incurred billable usage is never discarded to make a cap look obeyed. If a provider
   reconciliation or coarse non-streaming call exceeds its reservation, the Host records the
   truth and returns `stop_required = true`. Actual Budget violations populate `BudgetExceeded`;
   caller-owned Dispatch aggregate violations populate
   `DispatchAggregateUsageCapExceeded`; one accepted report may carry both. Signed lease,
   revocation, or settlement stop may carry neither. The Host invalidates successor work and
   blocks new reservations. A conforming Worker also enforces the lease cap locally and stops
   before the next provider/tool effect, bounding such overrun to the provider's indivisible
   operation.
   For an ordinary report, the Host also fences every other current nonterminal target in the same
   Dispatch whose exact aggregate reservation component or exact Budget/window binding was crossed.
   The reporting lease is excluded because its sticky response stop is authoritative. `ISSUED`
   sibling authority is revoked before it can be consumed; when that sibling already has an
   allocated Worker generation, the same transaction also records spec 05's exact generation
   teardown request and native absence remains pending until its authenticated receipt is durable.
   `CONSUMED` siblings receive spec 05's nonterminal `accounting_cap_exceeded` interruption. The
   attribution, charge, report journal, sibling fence set, lease CASes, and any issued-generation
   teardown request commit in one transaction. Delivery begins only after the
   reporter receives the committed response and never delays or rolls back that response; failed
   delivery remains durable for restart/force cleanup. Exact report replay neither selects nor
   interrupts siblings again. This first fanout boundary is same-Dispatch only: a host/Space Budget
   shared by another Dispatch blocks that Dispatch's later admission/issuance but does not yet
   interrupt its already-running work.
6. On Host restart, reservations attached to terminal/nonexistent executable work are released;
   reservations for resumable live work remain. Recovery and the first new admission run in one
   serialized sweep so a crash cannot create free capacity or a permanent phantom hold.
7. Revocation records a Host cutoff and normally atomically accepts the Worker-observed final
   lease cumulative before interrupting. If that handshake is impossible, exactly one
   `settlement_after_revocation` report may be accepted within a short declared settlement window,
   no later than the cutoff, no wider than the signed lease caps, and only from the bound Worker.
   Further reports fail. This preserves incurred failed/cancelled usage without reviving authority.

#### 5.5.1 Trusted Host pricing basis

The first production pricing phase uses a Host-private, immutable catalog. It is configuration,
not a protocol resource: no Worker, client, provider response, environment variable, or public API
may supply or mutate it. Each entry binds one exact
`(harness_ref, provider_ref, model_ref, ISO-4217 currency_ref)` tuple, an inclusive
`valid_from`/exclusive `valid_before` interval, nonnegative integer micro-unit rates per one million
uncached prompt, cached prompt, and completion tokens, and a Host policy revision digest. Wildcards,
fallback precedence, implicit currency conversion, and caller-selected rates are absent.

Before an initial lease is durably issued, the Host selects exactly one entry that covers the
lease's complete `[issued_at, expires_at)` interval. A cost-capped lease also requires an exact
currency match and a positive cap; exhausted zero allowance is blocked at admission rather than
encoded as executable authority. Missing, ambiguous, stale, malformed, or mismatched pricing fails before issuance
and before any Worker/provider effect. An uncapped lease may remain token-only when no entry
matches; ambiguity is still an error. The Host persists the canonical pricing basis and digest in
the lease-issuance transaction. Reports, completion, bounded revocation settlement, restart, and
replay use only that stored basis, never the current catalog. An exact or spec-05 usage-narrowed
recovery successor copies the predecessor basis and must remain inside its validity interval; it
is not repriced.

For one lease cumulative usage value:

```text
uncached_prompt = prompt - cached_prompt
numerator =
  uncached_prompt * uncached_prompt_rate +
  cached_prompt * cached_prompt_rate +
  completion * completion_rate
amount_micros = ceil(numerator / 1_000_000)
```

All arithmetic uses integers. `cached_prompt <= prompt` is mandatory and the result must fit signed
`int64`. The Host prices the full new and previous lease cumulative values, then charges their
difference. It never rounds report deltas independently, so report partitioning cannot change the
final charge. The Worker continues to report token usage only; a Worker-supplied cost is rejected.
The Host stamps derived cost `HOST_ESTIMATED` independently of the provider-reported token source.
Usage reads expose only the resulting currency totals and provenance, never catalog entries,
rates, policy refs, or pricing digests.

For a noninteractive operation that cannot use spec 04's blocked-Dispatch flow, exhaustion fails
`RESOURCE_EXHAUSTED` with `BudgetExceeded`. `retryable` is true only when the identical operation
can succeed after the supplied window end/retry delay without a policy change.

### 5.6 Thresholds

This revision's `warning_threshold_percents` applies only to `maximum_cost`, matching the
`BudgetThresholdReached{spent, limit}` MonetaryAmount placeholder already mounted by spec 04.
Token-only Budgets still hard-block but do not emit a percentage warning until that ledger arm is
generalized to `UsageQuantity` in a later revision.

After a committed charge crosses a configured percentage from below, the Host emits exactly one
`budget_threshold_reached` per `(budget_uid, concrete window, threshold_percent)`. Warning
percentages and the emitted limit come from the current Budget revision at charge commit; the
charge itself retains its immutable admitted-revision attribution. The charge, dedup marker, and
Space-ledger event commit atomically, with multiple newly crossed percentages emitted in ascending
order. Concurrent charges cannot duplicate a marker.

A marker is immutable and never re-arms. Downward reconciliation does not retract an event or
delete a marker. Positive reconciliation evaluates the original trusted occurrence and may emit
only for an otherwise unmarked identity that crosses from below. Natural rolling eviction may let
a later positive bucket cross in a distinct occurrence-selected interval; that is a new concrete
window, not rearming the old marker. For a host-wide Budget, the event is emitted on the Space whose
charge crossed the threshold and `space_uid` names that Space, but `spent`/`limit` are absent and
`values_redacted = true`; exact host-wide totals require the separate host-wide Budget read grant.
Space-scoped Budget events include both amounts and set false.

## 6. Dispatch, lease, and autonomy seams

### 6.1 Dispatch and ExecutionLease

Spec 04's create/regenerate requests need an optional `DispatchUsageCaps usage_caps` field, and
the immutable Dispatch needs the normalized requested/effective caps needed to explain its
reservations. The field is optional for ordinary UI use; §5.3 still requires the Host to derive a
finite reservation when a matching Budget applies.

For each target, spec 05's `ExecutionLease.resources.maximum_token_count` and
`maximum_cost` MUST be populated with the component-wise minimum of the reservation, Dispatch
cap, applicable current Budgets, approved override, approved autonomy binding, and Host policy.
The Worker treats them as hard ceilings. A successor lease may narrow them; it may widen them only
after the Host has atomically reserved the increase and, for autonomy, completed §6.2 approval.

### 6.2 AutonomyEnvelope

Spec 07's `AutonomyEnvelope.budget_uid` references an ACTIVE Budget whose scope includes the
mission Space, delegate participant, and autonomy session. At mission approval, the Host persists
an **approved budget binding** keyed by `autonomy_session_uid`: `budget_uid`,
`budget.revision_count`, concrete window, and the displayed effective `UsageCaps`. That snapshot
is covered by the mission/envelope approval digest even though the mutable Budget remains a
separate entity.

During the session the effective autonomy cap is the component-wise minimum of:

1. the approved snapshot,
2. the current Budget (a later decrease narrows immediately), and
3. every other applicable Budget/Dispatch/lease cap.

Increasing, replacing, archiving, moving, or rolling over the referenced Budget never widens the
approved snapshot. Widening the binding, selecting a new Budget/window, or adding an override is
a spec 07 §4.9 **material deviation**: the one amended mission Ask MUST atomically supersede the
AutonomySession before any widened successor lease or effect; no in-place binding mutation is
legal. Direct `UpdateBudget`, owner bypass, a budget Ask approval, and `FULL` autonomy cannot
bypass this rule. Stopping/expiry invalidates reservations and leases as specified by specs 05/07 while preserving charged usage.

## 7. Privacy and security

- Usage reads are filtered before aggregation. A principal with Space-scoped read sees only that
  Space; host-wide totals require an explicit host-wide grant. The Host MUST NOT reveal hidden
  Spaces by counts, cursors, Budget names, participant/provider/model filters, or error details.
- The wire stores no prompt/output text, provider account identifier, credential, API token, raw
  invoice, rate-limit cookie, or price-catalog row in usage accounting. Conversation content stays
  in spec 04; provider secrets stay behind spec 05/07 secret handles.
- Dispatch aggregate overrun details expose only the reporting target's charged delta and
  allocation remainder plus the caller's immutable cap. They never expose sibling identities,
  sibling allocations, or whole-Dispatch spent/reserved totals to the Worker.
- `source_evidence_sha256` is optional provenance, not authentication by itself. The Host accepts
  provider reconciliation only from a configured authenticated provider adapter.
- A Worker cannot choose attribution scope, approve an overrun, mutate counters, or forge
  provider-reported provenance. A report for the wrong Worker/Turn, expired lease, revoked lease
  outside the one bounded settlement path, or regressed lease cumulative value fails before write.
- Budget Ask notifications contain only bounded scope/cap/window summaries. Sensitive provider or
  model refs MAY be omitted from notification-facing text and are fetched under the ordinary
  authenticated Ask/Budget read path.

## 8. Executable conformance checklist

Executable against a black-box Host plus a test Worker/clock.

- [x] U1. **Identity and schema law:** Budget uids validate as `bgt_` UUIDv7; no usage entity uid,
      `_id`, raw epoch, float currency, sentinel zero, string enum, offset, or untyped Struct exists.
- [x] U2. **Scope matrix:** fuzz every Budget selector combination against authoritative target
      contexts; all populated selectors are ANDed, model requires provider, and overlapping
      Budgets enforce the strictest component-wise cap in deterministic `budget_uid` order.
- [x] U3. **Window clock:** fixed boundaries, rolling eviction, UTC day/week/month rollover, and a
      Turn crossing rollover match §5.2 exactly under a fake clock; restart changes no binding.
- [x] U4. **Atomic admission race:** with 100 tokens remaining, race two 80-token Dispatches. At
      most one receives reservations/leases; the other is one BLOCKED Dispatch with one budget Ask.
- [x] U5. **Blocked Dispatch truth:** exhausted admission still persists the input and queued target
      Turns, emits `DispatchStatusChanged(BLOCKED, ask_uid)`, and starts no Worker/provider effect.
- [x] U6. **Override/deny:** approve an exact 30-token one-shot variant and prove only the named
      Dispatch spends it, with `BudgetResolutionDetail` replayable from `ask.resolved`; deny and
      expiry reject every target with `FAILED_PRECONDITION + BudgetExceeded` and create no allowance.
- [x] U7. **Report idempotency/races:** duplicate report keys return byte-equivalent responses;
      same-key/different-payload and regressed cumulative reports charge nothing; concurrent 100/120
      cumulative reports charge at most 120 and create contiguous revision counts.
- [x] U8. **Terminal atomicity:** kill the Host at every write boundary around a final report. After
      restart there is either no terminal transition/charge or exactly one of both plus the correct
      Dispatch aggregate; partial failed/cancelled usage remains billable.
- [x] U9. **Provenance/reconciliation:** provider tokens + estimated cost produce independent source
      fields; later provider reconciliation appends a revision, adjusts the original window once,
      leaves the terminal Turn byte-identical, and never exposes raw provider evidence.
- [x] U10. **Unpriced fail-closed:** a cost-capped target with no deterministic price/convertible
      currency blocks as `UNPRICED_COST`; it is never admitted with a zero estimate.
- [x] U11. **Threshold CAS:** concurrent charges crossing 50/80% emit each configured threshold
      exactly once in the charging Space; restart and downward reconciliation do not re-emit.
- [x] U12. **Lease enforcement:** every budgeted target lease carries caps no wider than all
      reservation/Dispatch/Budget/autonomy ceilings; Worker over-cap reports set `stop_required`,
      stop before the next effect, and cannot mint or widen a successor lease. Aggregate-only
      overrun returns its typed non-Budget detail; simultaneous Budget and aggregate overrun
      returns both details, and exact replay preserves them.
- [x] U13. **Autonomy non-expansion:** approve a mission at 10 currency units, then raise/archive/
      roll the referenced Budget to 100. The live session remains capped at 10 until an exact
      amended mission Ask is approved; owner bypass, FULL mode, and a dispatch budget Ask do not widen it.
- [x] U14. **Pagination under writes:** page Budget and usage queries while creating/updating/
      reconciling records; opaque cursors preserve filters/snapshot and return each selected row
      exactly once, with no total/offset dependency.
- [x] U15. **Authorization/privacy:** Space-read grants cannot infer another Space through totals,
      errors, list cursors, or Budget names; ordinary clients cannot call `ReportUsage`; wrong-
      Worker/lease reports are write-free failures.
- [x] U16. **Capability absence and limits:** without `core.budgets/1`, spec 04 never blocks/emits
      budget arms; every declared max is rejection-enforced, and no list/report is silently truncated.
- [x] U17. **Crash recovery:** orphan reservations release exactly once, live resumable holds
      survive, and an admission raced with recovery never observes phantom or free capacity.

The generated-contract phase executes this checklist against the deterministic conformance Host
with a fake trusted clock. Its transaction boundaries are the oracle for the production durable
Host; the production store and Host↔Worker IPC must rerun the same cases when they replace this
model.

The first production durable phase is intentionally narrower than the completed conformance
model. Schema v24 stores canonical report request/response journals keyed within one consumed
lease, the last accepted lease-local cumulative value, and contiguous per-Turn attribution
revisions. The repository accepts only its exact Worker binding under a signed `report_usage`
obligation, Host-stamps both times, derives every attribution field from durable lease/session/Turn
truth, rejects component regression and changed-key replay before write, and reports a signed token
cap overrun through `stop_required`. Exact replay is valid after terminal completion and restart.
Completion folds the remaining lease delta and a terminal attribution into the same transaction as
the terminal Turn, Dispatch aggregate, AgentSession, lease, ledger event, and completion journal.

Ordinary clients still cannot call `ReportUsage`. It rides field 7 of the existing authenticated
private Worker exchange: the coordinator fixes the active lease/Worker, and the Worker awaits a
fully derived attribution acknowledgement before continuing. Nonzero fixture reports require a
32-byte digest of a minimal structured provider usage observation. A sticky `stop_required` gate
blocks the next divisible provider/tool effect at token cap equality or overrun while still
allowing exact report replay, cleanup, progress, and terminal completion. The bounded
post-revocation settlement uses the interruption cutoff and exclusive force deadline and remains
private. A settlement above the signed cap is accepted only when it exactly equals the already
durable lease cumulative (a zero-delta confirmation of a lost ordinary acknowledgement); any
widening remains rejected.

The injected restricted Codex fixture now exercises that field-7 path from the pinned
`thread/tokenUsage/updated` notification. For a newly started one-Turn provider thread, strict
normalized `total` prompt/completion/cached tokens form the lease cumulative,
reasoning output is not double-counted, regressions and malformed/correlated observations fail
closed, and exact duplicates share one evidence-derived idempotency key. Completion waits for the
Host acknowledgement and preserves cached-token presence. A fixture cap response blocks the next
provider/tool effect but still permits official terminal observation and completion. Interruption
cleanup waits for an observed in-flight report; if the ordinary report loses the cutoff race, it
retries the same cumulative/evidence under a distinct deterministic settlement key before child
reap. The Host returns that losing ordinary request without a durable attribution acknowledgement
and races the next Worker frame against terminal cleanup, so a missing retry cannot prevent the
force deadline from settling the original execution. If no report was ever acknowledged and the
terminal lease contribution is canonical zero, terminal attribution is still appended but no
nonterminal lease-usage checkpoint is invented; restart validation requires no earlier attribution
from that lease and an unchanged prior Turn cumulative.
For a resumed persistent provider thread, the correlated prior-Turn total is a provider baseline,
not billable usage for the new lease. After the new provider Turn is durably bound, one first
zero-delta report with evidence binding that baseline is the sole exception to the ordinary
new-key/nonzero-delta rule. Its durable acknowledgement must precede processing of later usage
notifications. Later lease cumulatives subtract the baseline component-wise and retain all fresh
ordering, correlation, duplicate, cap, settlement, and regression rules. The exception requires
an earlier-lease persistent session binding plus this-lease Turn binding; it cannot authorize a
fresh, ephemeral, unbound, evidence-free, or later zero-delta report.
This closes fixture accounting and resumed-thread baseline semantics, not live installed-provider
ordering or observed values, and does not enable the shipping Codex runner.

Schema v26 adds the first production client read projection. The Host may advertise
`profile.usage/1` only with positive `max_usage_page_size` and `max_usage_report_bytes`; it exposes
only `GetUsageAttribution`, `ListUsageAttributions`, and `GetUsageTotals`. Canonical attribution
revisions and a monotonic accounting sequence commit atomically. List cursors are HMAC-authenticated
and bind the full query, sequence snapshot, principal/revision, and a non-reversible binding of the
currently visible Space set. Every row is revalidated against its canonical revision and cumulative
delta before return; totals sum those deltas and filter unauthorized Spaces before aggregation.
Exact denied Get reads are indistinguishable from missing attribution. Migration backfills the
projection deterministically, and restart preserves the sequence and snapshot boundary.
The production fixture publishes the same 1 MiB `max_usage_report_bytes` boundary enforced by the
private Worker journal; neither side may advertise a smaller limit and silently accept larger
reports.

Schema v27 adds the first trusted Host-pricing phase described in §5.5.1. Initial leases bind one
private immutable pricing basis before effect; cumulative token reports derive partition-invariant
`HOST_ESTIMATED` cost, and accounting totals sum cost deltas once per currency. Worker-supplied
cost, public catalog management, provider reconciliation, exchange rates, Budget entities and
reservations, threshold events, and shipping Codex cost-cap execution remain fail-closed. This
phase does not infer usage from output or publish provider price catalogs.

Schema v28 adds a deliberately private production Budget-admission checkpoint. It persists
canonical Budget revisions and idempotency journals, concrete lifetime/fixed/UTC-calendar window
projections, per-target reservations, immutable runtime/reservation-set admission plans,
lease-to-reservation bindings, attribution charge rows, and exact-once threshold markers.
Dispatch creation uses one Host-trusted instant and one immediate transaction; provisional holds
from earlier targets in the same Dispatch participate in later checks, caller target caps are
repository-enforced ceilings, and any Budget violation creates one durable blocked Ask with no
reservation set. Initial issuance and consume revalidate the complete reservation/binding set,
Budget-bound leases require structured usage reporting, report replay validates exact charge
coverage, and terminal completion, issued/unleased cancellation, and interruption paths release
remaining holds transactionally. Current private Budget views derive spent, reserved, remaining,
and deficit values from charge/reservation truth and fail closed on projection drift.

Schema v29 adds private caller-owned whole-Dispatch aggregate-cap accounting. One immutable Host
policy allocates each requested token/cost aggregate across the ordered target set before Budget
evaluation; the repository validates the allocation and persists reservation, target-plan,
per-target, and lease bindings atomically. Reports charge full observed deltas, consume only the
remaining hold, preserve truthful over-cap spend, and release residual slices on every terminal
path. Aggregate-only exhaustion does not fabricate a Budget violation detail that the current
response cannot represent. The later additive `DispatchAggregateUsageCapExceeded` response arm
represents that condition for new reports without rewriting legacy exact response journals.

Schema v30 adds the bounded snapshot substrate for the future `ListBudgets` route. Budget entity
revisions have a canonical selector projection, while every reservation creation, attribution
charge, and reservation release advances the same monotonic Budget change sequence. A page selects
the latest entity revision at one high-water, applies state/scope/seek/order and `limit + 1` in
SQLite, and reconstructs `current_window` from only charges and reservation lifecycle transitions
visible at that high-water and at one cursor-bound Host instant. Continuations therefore preserve
both entity fields and spent/reserved/remaining values across concurrent mutation and restart.
Snapshot sources and lifecycle sequences are append-only, startup audits their range/order and
foreign keys, and a v30 schema marker retains a minimum snapshot sequence. The v29 migration
backfills existing accounting transitions at that minimum/current high-water and rejects older
snapshot requests because no pre-v30 Budget-list cursor can name them. Per-Budget accounting rows
are streamed during reconstruction so page memory does not grow with report history.

Schema v31 adds the private cap-decrease transaction. A strict component-wise token and/or
same-currency cost decrease replans every live non-rolling reservation independently in each
concrete window. At one trusted cutoff it subtracts already-spent usage, then preserves as much of
each current hold as fits in canonical `(admitted_at, dispatch_uid, turn_uid)` order. It never
widens a hold; a valid decrease may have no adjustment children when all holds already fit. The
adjacent Budget revision, append-only adjustment child set, reduced current hold/window
projections, and all wider `ISSUED` lease invalidations plus `ISSUED`→`REVOKED` CASes commit in one
immediate transaction. Existing Dispatch aggregate reservations and allocations are neither
replanned nor released by a Budget cap change.

The queued Turns and running Dispatches remain nonterminal and no conversation event is emitted.
If any affected execution was consumed first, the whole update is write-free. Exact replay,
restart, sequential replans, pre-update snapshot reconstruction, semantic child-set/digest
recovery audit, and old-consume rejection are covered. A separate signed pre-consume replacement
may inherit the adjusted Budget reservation, Dispatch aggregate allocation, and pricing
identities, strictly narrow token and/or cost authority, and CAS into the still-pristine queued
execution. Issuance is event-free and exactly replayable across restart; first consumption emits
the Turn's sole `TurnStarted`, while queued cancellation follows the ordinary terminal path.
Startup audits replacement lineage, pricing, and the exact Budget and aggregate binding sets.
Schema v32 closes the allocated-generation case without changing Budget accounting: an append-only
request binds the revoked predecessor, latest durable Worker generation, signed predecessor digest,
and complete invalidation-set digest before native teardown. A separate append-only receipt accepts
only the trusted operation-16 `generation || request_sha256` proof. Replacement issuance requires
that exact receipt, while the eventual successor remains independently signed and revalidated and
may therefore be minted fresh after teardown or restart. The journal emits no conversation event,
does not terminalize the queued Turn, and does not alter adjusted holds or Dispatch aggregate
allocations.

Schema v33 closes the consumed predecessor case. The Budget revision, deterministic hold
adjustments, exact `CONSUMED`→`REVOKED` invalidation, generated interruption, and immutable
generation-bound supersession commit atomically. One cutoff-bound settlement may precede
graceful or forced nonterminal cleanup; only the AgentSession disconnects, while the Turn and
Dispatch remain running. A separately signed usage-narrowed recovery successor can issue after
cleanup only when positive current authority remains. Below-spend token and cost decreases clamp
the hold to zero, record exact deficit, interrupt even an already-exhausted signed lease, report
settlement violations against the revised cap, and leave zero-authority work suspended across
restart.

Schema v34 closes rolling execution and threshold identity. Admission and lease-effect validation
sum charge buckets in the current `(now-W, now]` interval while retaining every live hold,
regardless of its immutable admission-window key. Cap decreases use one cutoff interval and one
global canonical hold order. Threshold markers bind the current policy revision, exact
charge-occurrence window, first charge, internal prior/crossing/limit values, redaction state, and
ledger event; startup verifies marker semantics and post-migration crossing coverage. Schema v35
adds an append-only creation sequence for every Budget lease binding and records its migration
high-water as an audit floor. For each later cap replan, startup independently reconstructs the
lease population active at the cutoff and requires the exact invalidation set rather than trusting
a self-consistent stored child set. Earlier replans retain their signed child-set verification
without claiming historical binding order that was never persisted.

Schema v36 implements the durable Budget Ask decision substrate. Timed Asks have an append-only
expiry schedule tied to their raise and resolution sequences; restart materializes overdue Budget
defaults exactly once. Approval rechecks the current trusted admission view, persists the exact
displayed allowance and answer detail, creates base-first split-funded reservations, and moves the
same blocked Dispatch to RUNNING atomically. Denial and expiry resolve the Ask and reject every
pristine target with canonical `BudgetExceeded` detail in one transaction. Exact same-key answers
replay before terminal-state rejection, while changed payloads and different terminal keys fail
without writes.

The one-Dispatch override ledger and every split component are immutable and digest-bound.
Component-aware cap replans use a frozen v36 policy: charges consume base then allowance, ordinary
canonical replanning narrows only remaining base, and already-incurred base excess narrows
remaining allowance in that same order. Each such replan commits an append-only base/allowance
adjustment beside the existing total adjustment. Startup reconstructs schedules, resolutions,
override/component coverage, sequential split history, current live remainders, and exact replan
classification; missing or reclassified children fail closed.

The six BudgetService methods now have an authenticated production-router substrate behind an
explicitly optional, offer-free boundary. It validates the exact `core.budgets/1` dependency and
limit metadata, resolves grants with the acting Participant, hides denied exact reads as missing,
authorizes scope-moving updates against both the immutable expected-revision source and proposed
destination before replay or mutation, serves confidential randomized snapshot cursors bound to
principal/session/filter, and runs write-free preflight against the trusted runtime policy. This
does not yet authorize a production `core.budgets/1` offer or claim completion of U1–U17.

Public `CreateDispatch` and `RegenerateTurn` now enter this durable admission transaction when a
trusted runtime policy is configured. Usage-only admission persists normalized requested/effective
caps but deliberately ignores retained Budget entities while `core.budgets/1` is not offered.
With the optional test offer enabled, Budget matching, reservations, BLOCKED status, and the
controller-attributed Ask commit atomically; exact Create and Regenerate response journals replay
without re-admission. A Budget controller must be an independent active hosted Participant admitted
to the target Space, and its absence fails before any Dispatch write.

Public `UpdateBudget` now resolves each actually affected consumed lease against the live
Host–Worker coordinator from inside the immediate replan transaction. Unavailable or stale control
fails retryably without a Budget revision or invalidation. Success commits the revision, hold and
component adjustments, lease revocation, interruption cutoff, and immutable supersession before
the response; delivery and cleanup begin only after response handoff. A delivery failure cannot
roll back the stricter cap and remains represented by the durable pending supersession for force or
restart recovery. No terminal Turn/Dispatch fact or conversation event is introduced.

New usage reports now return typed aggregate-cap detail distinct from `BudgetExceeded`, including
the reporting target's accepted charge, pre-charge allocation remainder, and immutable caller cap.
The response deliberately omits sibling identity/allocation and whole-Dispatch spent/reserved
totals; exact replay preserves the originally journaled response, so legacy rows need not be
rewritten to synthesize the additive field.

Schema v37 now fences same-Dispatch siblings in the ordinary overrun-report transaction. Exact
Budget/window and aggregate-reservation bindings select the union once: pristine `ISSUED`
authority is revoked without a native interruption, while `CONSUMED` authority receives the
nonterminal `accounting_cap_exceeded` control. Immutable trigger-set and per-sibling digests make
membership, response lineage, restart recovery, and deletion tampering auditable. The reporter
response handoff begins before Worker delivery; failure leaves the stored cutoff pending, and
cleanup disconnects the sibling session without terminalizing its Turn or Dispatch. New issuance
also rejects a currently overcommitted shared binding. Cross-Dispatch live Budget fanout and
terminal/provider reconciliation remain separate work.

Post-v37 hardening closes the allocated-but-unconsumed sibling seam. If an `ISSUED` sibling already
owns a Worker generation, its accounting fence now atomically creates the existing
generation/request-digest teardown journal entry. Coordinator delivery starts only after reporter
response handoff, persists the trusted native absence receipt, retries from durable truth after
failure or Host restart, and never treats the disconnected session or revoked lease as native
absence. Issued siblings without a generation retain the write-only fence path.

The Host must remain production-offer-free until all five `core.asks/1` methods form one conforming
advertised Ask service, and autonomy bindings, provider reconciliation, and cross-Dispatch Budget
fanout satisfy this spec. The optional Answer/Get/List Ask routes, BudgetService routes, and
Budget capability offer remain test substrates, not a conforming advertised capability.

## 9. v2 disposition matrix and reconciled seams

### 9.1 `usage_service.proto` and the real budget middleware

| v2 surface | Disposition | v3 |
|---|---|---|
| per-message `api_version` | **drop** | spec 01 handshake negotiation only |
| `Get/SetRuntimePolicy`, `SetBehaviorProfile` | **split/drop** | permission policy → spec 07 Grants/security profile; execution behavior → spec 05; neither belongs in usage |
| `UsageWindowSummary` + fixed `last_5h/7d/30d/lifetime` | **redesign** | `UsageQueryScope` + explicit time filter and Budget windows; no hard-coded dashboard windows |
| `input_tokens/output_tokens/total_tokens` | **carry/redesign** | spec 04 names `prompt_token_count`/`completion_token_count`; total is derived; cached is a subset |
| `double spent_usd`, `estimated_cost_usd`, soft/hard caps | **redesign** | integer-micro `MonetaryAmount`, explicit provenance, one or both hard caps; warning percentages are typed thresholds |
| singleton `BudgetSummary` | **redesign** | scoped, windowed, revisioned `Budget` entities with atomic reservations |
| `ProviderUsageSnapshot.status/message` and provider quota windows | **move** | spec 05 provider/harness diagnostics; account quota is not a Spaces Budget |
| voice usage/locks | **move** | spec 12 PTT/voice accounting adopts these common usage/cost primitives where applicable |
| TypeScript `estimateCostUsd` defaults | **drop from protocol** | Host policy/catalog implementation; only the resulting marked estimate is interoperable |
| middleware pre-check + post-write counter | **carry, hardened** | transactional preflight/reservation/report algorithm (§5), typed Ask/Error, crash/race semantics |
| timestamp-derived `budget-${Date.now()}` feedback id | **drop** | one Host-minted `ask_uid`; budget detail rides spec 06 |

### 9.2 `health_service.proto`

| v2 surface | Disposition | v3 |
|---|---|---|
| `GetResourceUsage` budget/spend fields | **redesign here** | `GetUsageTotals` + `BudgetView` |
| space/storage/stuck-work counts | **move** | owning Space/artifact/work specs; not usage-cost accounting |
| `CheckHealth`, subsystem/provider/capability health | **reshape** | bounded required `core.health/1` current snapshot; harness/provider diagnostics remain in spec 05; no monitoring-history protocol |
| `resource_id`, `gateway_uuid`, raw version strings | **drop/redesign** | `host_uid` (spec 02) and handshake revision/capabilities (spec 01) |

### 9.3 Cross-spec reconciliation completed in this batch

1. **Spec 04:** registered `core.budgets/1`, added request/persisted `DispatchUsageCaps`, and retained
   the cost-threshold ledger arm with spec 10 ownership.
2. **Spec 05:** defined `ExecutionOverrides`, bound Worker reporting to `ReportUsage`, and required
   effective lease caps plus reservation-gated successor widening.
3. **Spec 06:** added `BudgetResolutionDetail` to `AskAnswer.detail`, making `ask.resolved` the
   replayable override ledger.
4. **Spec 07:** added the approval-time `ApprovedBudgetBinding`, digest/display requirements, and
   successor-only budget expansion semantics.
5. **Health:** `core.health/1` now owns the charter-required bounded current snapshot; detailed
   harness/provider diagnostics stay with spec 05.

*End of draft. Review cycle: seam reconciliation, adversarial review, then user review per
CHARTER.md §9.3.*
