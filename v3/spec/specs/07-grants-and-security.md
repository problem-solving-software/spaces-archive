<!-- planning_classification: reference -->
<!-- planning_last_reviewed: 2026-07-10 -->

> **REVIEWED DRAFT — spec 07 of the Spaceskit protocol rewrite (P1, coordination core).
> Generated wire contracts and the portable conformance oracle are implemented; black-box runtime
> acceptance remains open. Binding status follows CHARTER.md §9.3. Normative keywords
> (MUST/SHOULD/MAY) per RFC 2119.**

# Spec 07 — Grants & Security

## September 6, 2026 — Model choice does not grant execution

Catalogue admission of a model is independent of permission to execute. Model selection retains
ordinary dispatch authorization and all lease, ContextManifest, account-source and provider
constraints. The Host MUST bind an explicit requested model to the issued AgentSession and reject
reuse of a durable session with a different model, including retry/recovery. A catalogue entry
or available local CLI account never grants provider, shell, tool or network authority.

## September 5, 2026 — MVP scope amendment

Single-owner MVP scope does not waive authentication, device identity/revocation, default-deny
permissions, protected state, exact approvals or signed Host/Worker/Intelligence boundaries.
Sharing/multi-user and autonomy implementations remain future modules; their release deferral is
not permission to remove enforcement needed by enabled operations. Preserve persisted grants and
migration/recovery invariants. External observation requires scoped read authority; it does not
convey permission to answer, approve, cancel, read credentials or seize process custody.

Tailscale/service accounts are transport/rendezvous identities, never substitutes for paired Spaces
client authority. Shared owner-seed diagnostic onboarding is not release-grade independent pairing.
Voice, Siri/App Intents and FM use ordinary Host authorization, never a bypass. An inferred need is
not consent. The September 4 provider network-enforcement divergence remains open; this amendment
neither fixes it nor weakens the promised enforcement. Any narrowed supported permission profile
requires an explicit exact contract change; no partial core.grants offer or seeded grant shortcut.

This amendment governs the release scope described here; unchanged wire/security behavior below
remains binding. See [APP-PLAN](../APP-PLAN.md) and the dated REVIEW-LOG entry.

Grants are the protocol's security core (charter invariant 7): a default-deny authorization
model that is **self-describing on the wire** — a second implementation must be able to
build the real security model (levels, decisions, principals, scopes, expiry, audit) from
this document alone, and two conforming hosts holding identical grant tables MUST return
identical decisions for identical requests (§4.2). Implements invariant **#7** plus
decisions **D2** (principal-scoped from day one) and **D5** (external-agent principals
reserved); owns the full **Principal lifecycle** atop spec 02 §5.3. Companions: spec 01
(session capabilities, `PERMISSION_DENIED`, mapping duty), spec 03
(`STREAM_KIND_GRANT_AUDIT`), spec 06 (the Ask channel), spec 10 (budgets, charter §1b).

## 1. Motivation: the fiction and the reality

v2 shipped **two security models**: a proto one that was never implemented, and a TypeScript
one that was enforced but invisible on the wire. All findings verified 2026-07-08.

**The fiction.** `proto/proto/spaceskit/v2/capability_service.proto:8–14` defines a
`CapabilityService` (propose/approve/reject/list/get) over a `CapabilityManifest`/
`CapabilityRecord` model (`capability_types.proto:18–36`); its generated code is imported
by **zero** runtime files and no handler routes any of these RPCs. Likewise
`security_types.proto` defines `SecurityVerdict` (`:17–23`), `TrustLevel` (`:25–31`),
`AgentSecurityScope` (`:36–58`) and `SecurityPolicy` (`:61–88`) — of which only a
**hand-written mirror** (`gateway/packages/core/src/security/types.ts`) is touched, by a
middleware (`core/src/middleware/builtin/security-middleware.ts:44–56`) whose "enforcement"
is stashing the scope in request metadata and regex-scanning output for secrets.

**The reality.** The enforced engine lives in TypeScript, proto-invisible:

- `gateway-core/src/types.ts:3,5,1,20,35` — levels `none|read|write|execute`, decisions
  `allow|prompt|deny`, profiles `embedded|external` with `hardBlockedCapabilities`,
  `defaultAction: "deny"`. `gateway-core/src/core.ts:57–86` — hard-block check first
  (unconditional deny); allow iff an effective grant's level rank ≥ requested (`:13–18`);
  otherwise `prompt` ("Ask the user for consent"); `:88–91` — granting a hard-blocked
  capability **throws**; `:142–199` — expiry evaluated at evaluation time.
- `bootstrap/src/services/gateway-capability-access-evaluator.ts:72–90` — hard block first,
  then an **owner bypass** (owner-origin invocations short-circuit to allow); `:118–145` —
  grant-table evaluation with prompt/deny reason codes.
- `persistence/src/repositories/gateway-capability-grants.ts:53,75,171–232` — grants
  persisted per `(principal_id, device_id, capability_id)` with wildcard scope `"*"`,
  upserted on conflict; revocation is a tombstone (`revoked_at`), never a delete.
- `bootstrap/src/services/feedback-approval-grant-bridge.ts:39–54,73–84` — the prompt flow:
  an approval answered `once` persists **nothing**; `time_window` creates a grant expiring
  `now + ttl` (default 900 s); durable answers create an unexpiring grant.
- `gateway-core/src/invocation.ts:49–61` — the level is **encoded in the capability name**
  (`files.write`), inferred from operation-name heuristics (`:3–38`) — stringly, and
  specified nowhere a second implementation could find it.
- The wire surface: three hand-typed WS strings (`server/src/protocol/message-types.ts:128–130`)
  plus parallel stores (`tool-approval-grants.ts` PK `(principal, device, space, tool)`,
  modes `time_window|durable`; per-space `access_grants`) — three stores, no common shape,
  no audit stream (the only trace: untyped `TRACE_EVENT_TYPE_CAPABILITY_CHECK_FAILED`
  Structs, `event_stream.proto:28`).

v3 keeps the *behavior* the real engine proved out — default deny, hard blocks, prompt-to-
grant, expiry, tombstoned revocation — and makes it the protocol: one Grant entity, one
normative evaluation algorithm, one typed audit stream, one prompt seam (spec 06).

## 2. Concepts

### 2.1 The two-layer model (capabilities vs grants)

Authorization has exactly two layers, answering different questions:

1. **Session capabilities** (spec 01 §5.2) gate what a session may **attempt**: which
   methods, stream kinds, and binary content types are *reachable* at all. Negotiated once
   at the handshake; violations fail `CAPABILITY_UNAVAILABLE`. Static, per session.
2. **Grants** (this spec) gate what **succeeds**: whether *this principal*, acting through
   *this participant*, may perform *this action at this level on this resource, right now*.
   Evaluated per action; violations fail `PERMISSION_DENIED` carrying a `GrantDenial`
   detail (§3.3). Dynamic, per principal and resource.

Both layers key on the **same capability name registry**: spec 01's mapping duty declares,
per method/stream, the capability gating reachability; this spec extends that duty (§4.1)
so the same declarations also state the grant check performed before acting. One registry,
two enforcement points — the registry is what makes the model self-describing.

### 2.2 Nouns

- **Grant** (`grt_…`, spec 02 §4) — one persisted authorization decision: capability,
  level, decision, grantee principal, optional participant scope, resource scope,
  expiry, attribution, revocation tombstone.
- **Principal** (`pri_…`) — the authenticated identity a session acts as (spec 01 §4.4,
  spec 02 §5.3). Every grant names a grantee principal from day one (D2). This spec owns the
  principal's full lifecycle: keys, disable, bootstrap, reserved multi-user/external arms.
- **Security profile** — a host-level, statically declared posture: a named set of
  capabilities that are **hard-blocked** — denied by construction, never grantable
  (v2: `embedded`/`external`, `gateway-core/src/profiles.ts:130–156`).
- **Level** — `read < write < execute`, totally ordered; a higher-level grant satisfies
  lower-level requests (`core.ts:13–18,69`); `none` is the default state's name, not
  grantable. **Decision** — `allow` (act), `prompt` (hold, raise an Ask), `deny` (refuse).
- **Ask** (`ask_…`, spec 06) — the single human-interaction channel. A `prompt` decision
  produces an Ask whose answer resolves the pending action and may create/update a Grant
  (§4.5). **Seam:** spec 06 owns the Ask lifecycle and delivery; this spec owns the
  grant-request payload and answer shape riding it. There is no fourth channel.
- **Grant audit stream** — `STREAM_KIND_GRANT_AUDIT` (spec 03 §3), **lossless**, scope
  `host_uid`: the durable record of every deny/prompt evaluation and lifecycle transition (§4.8).

### 2.3 Seam: budgets (spec 10, charter P3)

Grants answer *whether*; budgets answer *how much*. Space budgets/cost guards are spec 10,
hooked into dispatch by spec 04; a budget hit surfaces as an Ask, exactly like a `prompt`
decision. The two compose at the enforcement point — an action proceeds only if the grant
evaluation allows **and** applicable budgets are not exhausted. This spec defines no budget
fields on the Grant; nothing here duplicates spec 10.

### 2.4 Concierge delegation and scoped autonomy

The Concierge is not a privileged daemon and this spec does not create a second authorization
engine. Immediate user-driven navigation/private queries may run as the authenticated human client.
Ongoing delegated work runs as a dedicated hosted-agent principal/participant—never as the local
owner—and references an `AutonomySession` approved by a human.

An `AutonomySession` is a durable, expiring mission envelope plus references to ordinary Grants.
Effective delegated authority is always:

`handshake reachability ∩ security profile ∩ live grants ∩ active mission envelope`.

The session therefore only **narrows** authority. It cannot make a denied capability allowable,
override a hard block or OS consent, grant itself more scope, or turn owner bypass into delegated
root. Mission approval may mint short-lived, session-attributed ordinary Grants; ending the session
expires/revokes those Grants and invalidates outstanding execution leases. Grant evaluation (§4.2)
remains pure and unchanged; the mission-envelope intersection occurs at enforcement (§4.3/§4.9).

## 3. Wire messages (proto sketch, package `spaces.v1`)

Illustrative proto; normative schemas live in the spec repo's `proto/` tree. Naming per
spec 02's law (N2 uids, N6 timestamps, N10 enums, N15 registry-coded capability names).

### 3.1 Core enums, Grants, autonomy sessions, and the security profile

```proto
// package spaces.v1

// Total order: READ < WRITE < EXECUTE; a higher level satisfies lower requests.
enum GrantLevel {
  GRANT_LEVEL_UNSPECIFIED = 0;
  GRANT_LEVEL_READ = 1;  GRANT_LEVEL_WRITE = 2;  GRANT_LEVEL_EXECUTE = 3;
}

// PROMPT = hold the action, raise an Ask (spec 06).
enum GrantDecision {
  GRANT_DECISION_UNSPECIFIED = 0;
  GRANT_DECISION_ALLOW = 1;  GRANT_DECISION_PROMPT = 2;  GRANT_DECISION_DENY = 3;
}

// Resource scope, exactly one arm. Each grantable capability declares its accepted
// scope kinds (§4.1); an undeclared scope kind is INVALID_ARGUMENT at creation.
message GrantScope {
  oneof scope {
    bool host_wide = 1;         // always true when set; matches every context
    string space_uid = 2;       // one space
    string terminal_uid = 3;    // one PTY session (profile.terminal, spec 05)
    string path_prefix = 4;     // canonical absolute path (§4.2 canonicalization);
                                //   segment-boundary prefix match
  }
}

message Grant {
  string grant_uid = 1;                       // grt_…, host-minted (spec 02)
  string capability = 2;                      // registry-coded name (§4.1); NO level suffix
  GrantLevel level = 3;
  GrantDecision decision = 4;                 // ALLOW, DENY, or PROMPT (sticky "ask again")
  string principal_uid = 5;                   // grantee (D2 — required, day one)
  optional string participant_uid = 6;        // narrower scope: one participant/agent only
  GrantScope scope = 7;
  optional google.protobuf.Timestamp expires_at = 8;
  google.protobuf.Timestamp created_at = 9;
  string created_by_principal_uid = 10;       // attribution
  string reason = 11;                         // human-readable provenance
  optional google.protobuf.Timestamp revoked_at = 12;   // tombstone, never deleted
  optional string revoked_by_principal_uid = 13;
}

enum AutonomyMode {
  AUTONOMY_MODE_UNSPECIFIED = 0;
  AUTONOMY_MODE_BALANCED = 1; // default policy preset; reversible work + named effects
  AUTONOMY_MODE_FULL = 2;     // broader exact envelope; never global/unbounded
}
enum AutonomyState {
  AUTONOMY_STATE_UNSPECIFIED = 0;
  AUTONOMY_STATE_ACTIVE = 1;    AUTONOMY_STATE_COMPLETED = 2;
  AUTONOMY_STATE_EXPIRED = 3;   AUTONOMY_STATE_REVOKED = 4;
  AUTONOMY_STATE_SUPERSEDED = 5;
}
message CapabilityAllowance {
  string capability = 1;
  GrantLevel maximum_level = 2;
  repeated GrantScope scopes = 3; // non-empty; every use must match at least one
}
message MissionEffect {
  string effect_ref = 1;          // registry-coded, e.g. "message.send", "git.push"
  string target_ref = 2;          // opaque external target; never a credential
  bool irreversible = 3;
}
message AutonomyEnvelope {
  repeated CapabilityAllowance capability_allowances = 1;
  repeated string recipient_refs = 2;
  repeated string service_refs = 3;
  repeated string network_domain_refs = 4;
  repeated MissionEffect authorized_effects = 5;
  optional ExecutionProfile execution_profile = 6; // typed enum owned by spec 05
  optional string budget_uid = 7;             // cap owned by spec 10
  optional uint32 maximum_dispatch_count = 8;
  optional uint64 idle_timeout_ms = 9;
}
message AutonomySession {
  string autonomy_session_uid = 1;            // aut_…, Host-minted
  string authorizing_principal_uid = 2;       // human who approved
  string delegate_principal_uid = 3;          // never the local-owner principal
  string delegate_participant_uid = 4;        // Concierge/agent attribution
  string space_uid = 5;
  optional string thread_uid = 6;              // absent = named Space scope
  AutonomyMode mode = 7;
  bytes mission_digest_sha256 = 8;            // exact canonical plan/goal revision
  string mission_summary = 9;                 // bounded, human-visible
  AutonomyEnvelope envelope = 10;
  repeated string grant_uids = 11;            // live ordinary grants; no parallel ACL
  AutonomyState state = 12;
  google.protobuf.Timestamp created_at = 13;
  google.protobuf.Timestamp expires_at = 14;  // mandatory; "forever" is forbidden
  google.protobuf.Timestamp last_activity_at = 15;
  optional google.protobuf.Timestamp ended_at = 16;
  optional string ended_by_principal_uid = 17;
  optional string answering_client_uid = 18;
  string authorization_method_ref = 19;        // Host-stamped registry value
  optional bytes authorization_assertion_sha256 = 20; // never raw proof/biometrics
  optional string predecessor_autonomy_session_uid = 21;
  optional ApprovedBudgetBinding approved_budget_binding = 22; // required iff envelope has budget
}

message SecurityProfile {
  string profile_ref = 1;                     // registry-coded: "sandboxed" | "unrestricted"
                                              // (v2: embedded | external); extensions reverse-DNS
  string display_name = 2;
  repeated string hard_blocked_capabilities = 3;  // registry names; NEVER grantable (§4.6)
  bool sandbox_required = 4;
  bool allows_dynamic_executable_code = 5;
  repeated string platform_security_refs = 6; // registry-coded implementation claims;
                                              // "spaces.apple-security/1" defined in §4.6.1
}
```

The generated v1 closure extends spec 01's existing `Principal` with `repeated PrincipalKey keys =
4`, `optional disabled_at = 5`, and `bool local_owner = 6`. `PrincipalKey` contains the typed public
key, SHA-256 fingerprint, purpose registry value, creation time, and optional removal time; private
key material never enters the contract. Service list wrappers use `cursor`, `limit`, `next_cursor`,
and audit `as_of_seq` exactly as §3.2 requires. `GrantAuditRecord` binds `seq`, `occurred_at`, optional
actor principal, and one typed `GrantAuditEvent`.

### 3.2 Services

Capability gating (spec 01 mapping duty): every method below, and
`STREAM_KIND_GRANT_AUDIT`, is gated by **`core.grants/1`** — mandatory for conforming
hosts; the grant checks these methods themselves perform are declared in §4.1. These
permission-management caller gates are non-prompting: they require a source-backed ALLOW;
raw DENY or PROMPT is returned as `PERMISSION_DENIED` without an Ask or suspension (§4.3).
All list
RPCs use the one pagination scheme (invariant 8); `ListGrants` and `ListGrantAudit` return
`as_of_seq` against the audit stream (spec 03 H2): the returned state is exactly the
result of applying events `1..as_of_seq`.

`core.grants/1` registers the positive `max_grant_page_size` capability limit. It applies to
every list RPC gated by this capability. A nonzero request `limit` above the published value is
rejected with `RESOURCE_EXHAUSTED` and is never clamped; an absent or zero limit means
`min(50, max_grant_page_size)`.

```proto
service GrantService {
  rpc ListGrants(ListGrantsRequest) returns (ListGrantsResponse);          // cursor + as_of_seq
  rpc GetGrant(GetGrantRequest) returns (GetGrantResponse);
  rpc CreateGrant(CreateGrantRequest) returns (CreateGrantResponse);       // idempotency_key
  rpc RevokeGrant(RevokeGrantRequest) returns (RevokeGrantResponse);
  rpc EvaluateGrant(EvaluateGrantRequest) returns (EvaluateGrantResponse); // dry-run, §4.2
  rpc GetSecurityProfile(GetSecurityProfileRequest) returns (GetSecurityProfileResponse);
  rpc ListGrantAudit(ListGrantAuditRequest) returns (ListGrantAuditResponse);
}

service AutonomyService {
  rpc GetAutonomySession(GetAutonomySessionRequest) returns (GetAutonomySessionResponse);
  rpc ListAutonomySessions(ListAutonomySessionsRequest) returns (ListAutonomySessionsResponse);
  rpc RevokeAutonomySession(RevokeAutonomySessionRequest)
      returns (RevokeAutonomySessionResponse); // universal Stop; idempotency_key
}

// There is intentionally no CreateAutonomySession RPC. An approved spec-06 Ask is the sole
// creation path (§4.9); read/list use invariant-8 pagination and return audit `as_of_seq`.

service PrincipalService {
  rpc ListPrincipals(ListPrincipalsRequest) returns (ListPrincipalsResponse);
  rpc GetPrincipal(GetPrincipalRequest) returns (GetPrincipalResponse);
  rpc AddPrincipalKey(AddPrincipalKeyRequest) returns (AddPrincipalKeyResponse);
  rpc RemovePrincipalKey(RemovePrincipalKeyRequest) returns (RemovePrincipalKeyResponse);
  rpc DisablePrincipal(DisablePrincipalRequest) returns (DisablePrincipalResponse);
  // Reserved, declared but not served in v1 (CAPABILITY_UNAVAILABLE until the owning
  // revision ships): CreatePrincipal (multi-user, D2), JoinExternalAgentPrincipal (D5).
}

message EvaluateGrantRequest {          // the evaluation context, §4.2
  string principal_uid = 1;
  optional string participant_uid = 2;
  string capability = 3;
  GrantLevel level = 4;
  optional string space_uid = 5;
  optional string terminal_uid = 6;
  optional string path = 7;             // canonicalized per §4.2 before matching
}

message EvaluateGrantResponse {
  GrantDecision decision = 1;
  DenyCause deny_cause = 2;             // set iff decision == DENY
  optional string matched_grant_uid = 3;
  enum DenyCause {                      // EXPLICIT = a DENY grant matched; DEFAULT = nothing matched
    DENY_CAUSE_UNSPECIFIED = 0;
    DENY_CAUSE_HARD_BLOCKED = 1;  DENY_CAUSE_EXPLICIT = 2;  DENY_CAUSE_DEFAULT = 3;
  }
}
```

`ListPrincipals.kinds = []` means all four concrete Principal kinds and
`ListPrincipals.states = []` means both concrete lifecycle states. Unknown, `UNSPECIFIED`, and
duplicate values are invalid. Values within one dimension OR-compose and the two dimensions
AND-compose. Pages are ordered by `principal_uid` in ascending UTF-8 byte order and the cursor
seek is exclusive. The cursor is confidential and authenticated and binds the authenticated
Principal, negotiated revision, normalized kind/state filters, and last returned
`principal_uid`; every continuation reauthorizes current Host-wide `core.grants/1` READ.

`ListPrincipals` is a current stable-key directory traversal, not an audit snapshot: its response
has no `as_of_seq`. A key or lifecycle change committed after the first page may affect a
not-yet-returned Principal's inclusion or contents on a later page, but retained stable Principal
UIDs are never deleted and a UID already passed by the exclusive seek cannot recur. Filtering,
ordering, and `limit + 1` selection MUST occur in bounded durable storage before canonical
Principal decoding.

`GetPrincipal` authorizes current Host-wide `core.grants/1` READ before target lookup. An
unauthorized request therefore cannot distinguish an existing Principal from a missing one; after
successful authorization, a missing target is `NOT_FOUND`. Both reads return the authoritative
durable security-store Principal, including current key additions/removals, and MUST NOT substitute
the authorization ledger mirror: that mirror intentionally projects only creation/disable
authority and may retain a key-bearing snapshot older than current Principal truth. Router
construction and every future key/lifecycle mutation MUST prove the resulting Principal fits both
its point response and a one-row list response carrying the maximum cursor under the negotiated
frame limit.

`ListGrants.decisions = []` means all three concrete decisions. `UNSPECIFIED` and duplicate
decisions are invalid. `space_uid`, when present, selects only Grants whose scope is exactly that
Space; it does not include Host-wide Grants merely because those Grants would match an evaluation
inside the Space. `include_revoked = false` omits only snapshots with `revoked_at` set. An expired
Grant remains a retained entity and is therefore still listed. Grant pages are ordered by
`(created_audit_seq, grant_uid)` ascending, where `created_audit_seq` is the sequence of the
Grant's `GrantCreated` event; the cursor seek is exclusive.

The first `ListGrants` page captures Grant-audit high-water `S` and selects the unique Grant
version whose validity interval contains `S` in the same read transaction. Every continuation
binds the authenticated Principal, negotiated revision, normalized filters, `S`, and exclusive
last order key. Filters and `limit + 1` selection occur in bounded durable storage before canonical
Grant decoding. Concurrent create, update, revoke, or expiry cannot change a continuation page.

`GetGrant` returns the retained current full Grant, including revoked and expired tombstones. A
Grant whose scope is exactly `space_uid` derives a Space-scoped read check; Host-wide, Terminal,
and path-scoped Grants require Host-wide read because the request carries no narrower trusted
query coordinate. Absence and failed read authorization are both returned as `NOT_FOUND`.
Authorization failure retains the non-prompting management refusal audit specified in §4.3,
without an Ask; only the point-read response is privacy-shaped. The caller gate observes due
Grant expiry under §4.4 and carries its complete cutoff result through the same adoption and
response-before-delivery boundary as other enforcement-driven sweeps.

On a fresh `RevokeGrant`, due expiry is materialized before revocation authority and target
terminality are sampled. Therefore `expires_at <= evaluation_time` wins at equality. An already
revoked or expired Grant returns its retained tombstone, records the fresh idempotency result, and
does not append another lifecycle event. A live Grant becomes one `GrantRevoked` tombstone.
Revocation additionally fences every live execution authority whose immutable
`authorizing_grant_uids` names the Grant, as required by spec 05; a Host MUST NOT expose a
row-only revocation implementation. The Host maintains an indexed, immutable, ordered projection
of that field for every retained ExecutionLease, including initial leases, pre-consume
replacements, and recovery successors. Startup proves a bijection between each canonical signed
token list and its projected `(ordinal, grant_uid)` rows. The projection is independent of
autonomy-only approval snapshots and remains after either the Grant or lease becomes terminal;
public cutoff selection joins it to only current `ISSUED` or `CONSUMED` leases.

One immediate transaction appends the `GrantRevoked` tombstone, terminalizes every selected lease,
and records an immutable ordered cutoff batch binding the Grant event, actor, cutoff time, prior
lease state, Worker generation, and exact interruption or recovery-cancellation evidence.
Consumed Agent-Turn leases retain exact generation-bound interruption bytes for restart delivery.
An `ISSUED` lease with an allocated generation records a pending branded native teardown request;
an `ISSUED` recovery successor requires spec 05's durable combined cleanup proof and reuses its
proof-bound cancellation path. Missing generation or cleanup evidence aborts the complete
Grant/lease transaction. The public response may follow only the durable cutoff; native teardown
and Worker interruption delivery occur after commit and retry from the journal across restart.
Grant expiry has the same authority-loss obligation with system attribution and `EXPIRED` lease
truth. A Host that has not implemented that expiry cascade MUST fail the expiry transaction closed
without terminalizing the Grant or any dependent lease.

A periodic or enforcement-driven sweep captures all due Grants once under the immediate write lock,
ordered by `(expires_at, grant_uid UTF-8)`, and commits them as one system-attributed expiry batch.
It selects the distinct union of current `ISSUED`/`CONSUMED` dependent leases before changing any
lease. Each lease is terminalized exactly once and its cutoff witness links the complete ordered
subset of due Grants named by its immutable token; two due Grants sharing one lease therefore
produce two `GrantExpired` facts but one interruption or native teardown. The Worker-facing
`lease_expired` reason denotes this temporal authority loss, while the batch preserves exact Grant
causality. Any unsupported purpose, missing consumed generation, or missing recovery-successor
cleanup proof aborts the entire due set. Post-commit native failure cannot restore authority: the
exact system cutoff remains pending for retry and restart recovery.

Every fresh mutation that performs this sweep carries the exact expiry result through its durable
outcome; flattening only the Grant-audit envelopes is insufficient. Exact operation replay remains
write-free and does not manufacture a new delivery result, because the independent expiry journals
own response-loss and restart retry. Before exposing a public response for a mutation that returned
consumed-lease cutoffs, the long-lived Worker owner synchronously adopts the stored generation,
interruption digest, deadline, and Ask/deadline cancellation state. Native interruption and issued
generation teardown begin only after response handoff. Independent expiry and explicit-revocation
deliveries start concurrently so one blocked relay cannot starve an unrelated committed cutoff.
Private Work admission and Grant creation preserve the same rich outcome boundary for their future
public controllers.

The hidden incomplete Grant Router exercises that creation boundary without enabling the production
capability. It admits negotiated `core.grants/1` before payload access, then delegates the parsed
idempotent action to the exact source-first Principal authorization coordinator; the repository's
post-expiry evaluator is the sole host-wide WRITE authority decision. A fresh committed
`CreateGrant` synchronously adopts any returned consumed-generation expiry cutoff before its
response is constructed; journal-backed native delivery begins only from the response handoff.
DENY commits the actor-attributed `EvaluationDenied` and canonical typed `GrantDenial` Error in the
same immediate transaction, without allocating or mutating a target Grant. Exact success or denial
replay precedes live Principal-source synchronization, has no new expiry result, and starts no
delivery. Recovered composition proves
the same repository and durable trust source own Grant AnswerAsk and creation, while the recovered
Worker remains the separate expiry owner. This routed adapter does not relax the incomplete
capability fence: PROMPT/Ask construction, path canonicalization, the remaining Grant RPCs, and
joint Ask/Grant construction are still required.

The hidden incomplete Grant Router also serves `GetSecurityProfile` directly from the canonical,
startup-pinned evaluator authority. Negotiated `core.grants/1` admission precedes exact empty
request decoding, but this static Host-posture read performs no Grant authorization, Principal
source synchronization, clock read, expiry materialization, audit, or Ask effect. Router
construction rejects a Grant capability offer if that authority is absent or if the complete
generated response cannot fit the negotiated response-frame ceiling. Each response is a defensive
copy; no mutable process-local profile may diverge from the durable singleton.

The same hidden Router now exposes the complete authenticated `GetAutonomySession` and
`ListAutonomySessions` read pair over the schema-v43 version projection. Capability admission
precedes payload access. Point-read authorization is privacy-shaped from the immutable Space;
lists enforce Space or Host-wide read on every page, use a principal/revision/filter/high-water/
seek-bound confidential cursor, and shape the largest nonempty prefix that fits the negotiated
response frame without drifting the continuation snapshot. Every fresh and recovered session
version is admitted against both its point response and a one-row page carrying the maximum cursor.
Initial ACTIVE admission also reserves the maximum legal activity and terminal rendering in both
query and Grant-audit frames, so Stop/expiry cannot fail merely because authority grew past the
frame ceiling. Retained state therefore cannot become unreadable or close the transport. Reads
perform no clock sampling,
expiry materialization, Grant-audit append, Ask creation, or uid allocation beyond the ordinary
`core.grants/1` READ caller gate itself. The caller gate still samples authorization time and
materializes observed Grant expiry under §4.4, preserving complete cutoff adoption/delivery even
when its decision is ALLOW; the target read adds no separate domain effects. A caller
DENY/PROMPT is a non-prompting `PERMISSION_DENIED` under §4.3 and creates no Ask or suspension.
These reads require no schema change beyond the v71 authority
storage; the shared database advances to v72 below for the independent audit-query projection.

The hidden incomplete Grant Router also exercises authenticated
`RevokeAutonomySession` without advertising universal Stop. Capability admission and exact request
decoding precede target inspection. The repository decides the authorizing-human exception or
current Host-wide WRITE authorization inside the same immediate transaction that commits the
terminal session, created-Grant endings, and Agent-Turn cutoff witnesses; unauthorized existing
and missing targets are indistinguishable. Exact replay reconstructs interruption and
recovery-successor cleanup from immutable ending rows. The recovered Worker coordinator
atomically preflights and adopts every consumed-generation cutoff before response exposure, while
native delivery begins after response handoff and remains journal-backed after an adoption
failure. Deadline expiry uses the same synchronous adoption boundary. Recovered composition binds
the exact repository and Worker owner, and startup/live admission reserves the mutation response
plus every legal future terminal rendering. This partial route does not relax the production
fence: §4.3-complete PROMPT/Ask and typed denial effects, non-agent Work/Bridge cleanup, and the
remaining Grant surface/composition dependencies are still required before universal Stop can be
advertised.

Schema v72 makes the lossless Grant-audit history independently queryable without decoding or
weakening the retained stream. An immutable one-to-one record projection stores kind and exact occurrence time,
while indexed many-to-many sidecars store the normative subject Principals and capabilities,
including Ask-inherited prompt associations and multi-capability autonomy envelopes. Migration
decodes and backfills every retained envelope or fails closed; append writes stream truth and all
query rows in the same transaction. A source digest binds each sequence, canonical envelope, and
actor presence/value; startup recomputes exact coverage, associations, indexes, original/query
immutability triggers, and one-row response admission. Filter-specific SQL drives from the
applicable Principal, capability, occurrence, or kind index and materializes at most `limit + 1`
candidate records before canonical envelope decoding.
The hidden Router's `ListGrantAudit` captures the full audit high-water, performs exclusive
sequence seek, reauthorizes Host-wide read on every page, and uses a fixed-size confidential
Principal/revision/filter/snapshot/seek-bound cursor. Exact response shaping returns the largest
nonempty prefix that fits and seeks from the last record actually returned. Live Grant and
Autonomy admission reserve their largest legal future terminal stream/query rendering so later
authority loss cannot be stranded by framing. This query adds no audit fact beyond the ordinary
`core.grants/1` enforcement result.

The production Host MUST additionally own one continuous temporal-authority deadline loop whenever
its recovered public listener is live. Its durable query returns the earlier of the next ACTIVE
AutonomySession effective deadline (including idle timeout) and the next unterminated Grant
`expires_at`, without filtering overdue rows; AutonomySession wins an exact tie. The loop rounds a
nanosecond deadline up to the first representable wall-clock millisecond, and any committed
Grant-audit mutation wakes it to discard the stale wait and re-query. At a due boundary it samples
one trusted `now` and one cleanup force deadline, materializes all due AutonomySessions first and
then the generic Grant batch, and never overlaps that serialized sweep with another. Committed
cutoffs are adopted before their independent journal-backed native delivery lanes start
concurrently. A failed due transaction uses bounded retry rather than a hot loop. Startup performs
one catch-up pass after recovery and before listener exposure; listener shutdown stops and joins
the owner after accepting work has ceased.

`GetAutonomySession` derives its read scope from the retained session's immutable `space_uid` and
returns the current liveness snapshot, including terminal tombstones; it never substitutes the
immutable ACTIVE start snapshot. Absence and failed read authorization are both `NOT_FOUND`.
`ListAutonomySessions.states = []` means all five concrete states; `UNSPECIFIED`, unknown, and
duplicate states are invalid. A list is ordered by
`(started_audit_seq, autonomy_session_uid)` ascending. Its first page captures the Host Grant-audit
high-water and selects the unique session version whose interval contains that sequence in the
same read transaction. Every continuation cursor is opaque and authenticated, and binds the
principal, authenticated protocol revision, normalized filters, captured `as_of_seq`, and
exclusive last order key. Every continuation reauthorizes current access; the cursor conveys no
authority. Later activity, Stop, expiry, supersession, or session creation MUST NOT change a
continuation page. State filtering and `limit + 1` selection MUST occur in the bounded durable
query, with any denormalized version-state mirror checked against the canonical full snapshot. A
Space-filtered list evaluates `core.grants/1` read at that Space; an unscoped or delegate-only list
requires host-wide read.

### 3.3 Audit event, prompt payload, denial detail

```proto
enum AutonomyActivityKind {
  AUTONOMY_ACTIVITY_KIND_UNSPECIFIED = 0;
  AUTONOMY_ACTIVITY_KIND_LEASE_CONSUMED = 1;
  AUTONOMY_ACTIVITY_KIND_PROGRESS_ACCEPTED = 2;
  AUTONOMY_ACTIVITY_KIND_USAGE_ACCEPTED = 3;
  AUTONOMY_ACTIVITY_KIND_COMPLETION_USAGE_ACCEPTED = 4;
}
message AutonomySessionActivityRecorded {
  AutonomySession session = 1; // full resulting liveness snapshot
  AutonomyActivityKind kind = 2;
  string execution_lease_uid = 3;
  bytes source_sha256 = 4; // canonical accepted source request digest
  optional uint64 source_seq = 5; // progress seq or usage revision; absent for consume
}
message GrantAuditEvent {
  oneof kind {
    EvaluationDenied evaluation_denied = 1;     // DENY evaluations; also management PROMPT refusals
    EvaluationPrompted evaluation_prompted = 2; // ordinary PROMPT evaluations that create an Ask
    PromptResolved prompt_resolved = 3;         // ask answered/expired; outcome + grant_uid?
    GrantCreated grant_created = 4;             // full Grant snapshot
    GrantUpdated grant_updated = 5;             // re-grant upsert (§4.4)
    GrantRevoked grant_revoked = 6;
    GrantExpired grant_expired = 7;             // exactly once per expired grant
    PrincipalCreated principal_created = 8;
    PrincipalKeyAdded principal_key_added = 9;  // fingerprints only, never key material
    PrincipalKeyRemoved principal_key_removed = 10;
    PrincipalDisabled principal_disabled = 11;
    AutonomySessionStarted autonomy_session_started = 12; // full session snapshot
    AutonomySessionEnded autonomy_session_ended = 13;
    AutonomyDeviationPrompted autonomy_deviation_prompted = 14;
    AutonomySessionActivityRecorded autonomy_session_activity_recorded = 15;
  }
}
// Denied/prompted evaluations carry the full evaluation context (§3.2) plus the deny
// cause / ask_uid. ALLOW evaluations are NOT audited by default (volume); opt-in allow
// auditing is host configuration, not a wire flag.
// PromptResolved additionally carries optional registry-coded `authorization_method_ref`,
// host-stamped after a platform gate (for example "apple.local-authentication"). Clients
// cannot claim this evidence in AnswerAsk.
// Initial authorization-method registry: "spaces.authenticated-session" (no step-up),
// "apple.local-authentication" (Host-local gate), and
// "apple.secure-enclave-user-presence-signature" (paired-client signed assertion).
// Extensions use reverse-DNS values (02-N15).

// The prompt payload rides the spec 06 Ask — the seam, not a new channel. Spec 06
// owns the Ask, its kind registry, lifecycle, targeting, and delivery; grant prompts
// use spec 06's registered kind ASK_KIND_APPROVAL, and this message is the typed
// payload of spec 06's `Ask.detail.approval` arm (spec 06 §3, arm 20 — hence the name).
message ApprovalDetail {
  oneof approval {
    GrantApproval grant = 1;
    AutonomyApproval autonomy = 2;
  }
}
message GrantApproval {
  EvaluateGrantRequest context = 1;     // what was attempted, by whom, on what
  string capability_description = 2;    // from the capability registry entry
  bytes challenge_nonce = 3;            // fresh, single-use, Host-minted
}

// Every selectable Ask option has an exact envelope variant; labels alone never broaden scope.
message AutonomyApproval {
  string delegate_principal_uid = 1;
  string delegate_participant_uid = 2;
  string space_uid = 3;
  optional string thread_uid = 4;
  bytes mission_digest_sha256 = 5;
  string mission_summary = 6;
  repeated AutonomyApprovalVariant variants = 7;
  bytes challenge_nonce = 8;             // fresh, single-use, Host-minted
  optional string supersedes_autonomy_session_uid = 9; // required for material deviation
}
message AutonomyApprovalVariant {
  string option_key = 1;                 // exactly one matching spec-06 AskOption
  AutonomyMode mode = 2;
  AutonomyEnvelope envelope = 3;
  google.protobuf.Timestamp expires_at = 4;
  bytes envelope_digest_sha256 = 5;      // canonical-proto digest displayed/signed by client
  optional ApprovedBudgetBinding approved_budget_binding = 6; // required iff envelope has budget
}

// Host-side interpretation of the answer to a grant Ask. The human answers through
// spec 06's ordinary AnswerAsk path: the ask's AskOptions carry these choices as
// registered option_keys ("allow_once", "allow_time_window", "allow_always",
// "deny_once", "deny_always" — 02-N15); no parallel answer RPC exists.
message GrantAskAnswer {
  Choice choice = 1;
  optional google.protobuf.Duration valid_for = 2;  // TIME_WINDOW only (v2 default: 900 s);
                                                    // populated from GrantAnswerDetail below
  enum Choice {                    // table effects are normative in §4.5
    CHOICE_UNSPECIFIED = 0;
    CHOICE_ALLOW_ONCE = 1;  CHOICE_ALLOW_TIME_WINDOW = 2;  CHOICE_ALLOW_ALWAYS = 3;
    CHOICE_DENY_ONCE = 4;   CHOICE_DENY_ALWAYS = 5;
  }
}

// Wire carriage of the TIME_WINDOW duration — the shape is owned HERE; it rides spec 06's
// ordinary answer path as the `grant` arm of `AnswerAskRequest.detail` (spec 06 §3, §4.3.7),
// so a human choosing "allow_time_window" can supply a custom duration in the same single
// round-trip. Absent (or detail omitted) → the host default (900 s).
message GrantAnswerDetail {
  optional uint64 valid_for_ms = 1;   // meaningful only with option_key "allow_time_window"
  optional UserPresenceAssertion user_presence_assertion = 2; // required by policy for
                                                               // high-risk/persistent ALLOW
}

enum ApprovalPurpose {
  APPROVAL_PURPOSE_UNSPECIFIED = 0;
  APPROVAL_PURPOSE_GRANT = 1;
  APPROVAL_PURPOSE_AUTONOMY = 2;
  APPROVAL_PURPOSE_CLIENT_KEY_ROTATION = 3;
  APPROVAL_PURPOSE_WATCH_REGISTRATION = 4;
}

// Exact statement displayed and approved on a paired remote Client. `subject_digest_sha256`
// is purpose-specific: canonical GrantApproval + choice/duration for GRANT; canonical
// complete AutonomyApproval (including displayed mission_summary) + selected variant for AUTONOMY;
// and the canonical proposed key or Watch
// relationship record for the two Client-management purposes. All uid/ref fields and timestamps
// are included in the deterministic proto encoding; absent option/Ask fields are legal only for
// the Client-management purposes.
message ApprovalStatement {
  ApprovalPurpose purpose = 1;
  string host_uid = 2;
  string client_uid = 3;
  string principal_uid = 4;
  optional string ask_uid = 5;
  optional string selected_option_key = 6;
  bytes subject_digest_sha256 = 7;
  bytes challenge_nonce = 8;
  google.protobuf.Timestamp issued_at = 9;
  google.protobuf.Timestamp expires_at = 10;
}

// Portable proof of a fresh user-presence ceremony on an ALREADY-PAIRED remote Client. Pairing's
// Mac-local approval uses spec 09's distinct LocalHostUserPresenceProof; this type is never valid
// for bootstrapping the Client whose key verifies it.
message UserPresenceAssertion {
  string client_uid = 1;
  bytes challenge_nonce = 2;
  bytes approval_digest_sha256 = 3;
  google.protobuf.Timestamp issued_at = 4;
  google.protobuf.Timestamp expires_at = 5;
  bytes signature = 6;
  ApprovalStatement statement = 7;
  bytes approval_key_fingerprint_sha256 = 8;
}
message AutonomyAnswerDetail {
  optional UserPresenceAssertion user_presence_assertion = 1;
}
message AutonomyResolutionDetail {
  string autonomy_session_uid = 1;
  string authorization_method_ref = 2; // Host-stamped; no raw assertion in the Space ledger
}

// Spec 01 Error.details extension point: attached to every PERMISSION_DENIED
// produced by a grant evaluation.
message GrantDenial {
  string capability = 1;
  GrantLevel requested_level = 2;
  GrantDecision decision = 3;           // raw DENY or PROMPT; management gates do not become pending
  EvaluateGrantResponse.DenyCause deny_cause = 4;
  optional string ask_uid = 5;          // set only when an ordinary PROMPT raised an Ask; absent on management-gate PROMPT
}
```

`ApprovalStatement` has one canonical digest and one signature payload:

```
approval_digest_sha256 =
  SHA-256("spaces.v1/approval-statement" || 0x00 ||
          deterministic_proto(ApprovalStatement))

signature_payload =
  "spaces.v1/user-presence-approval" || 0x00 || approval_digest_sha256
```

Here `deterministic_proto` is spec 01 §4.1.1 Spaces Canonical Proto Encoding v1, with no fields
cleared because `ApprovalStatement` contains neither its digest nor its signature. Unknown fields
or any alternate serialization are rejected.

The assertion's legacy top-level `client_uid`, `challenge_nonce`, `issued_at`, and `expires_at`
fields MUST byte-for-byte equal the corresponding statement fields, and
`approval_digest_sha256` MUST equal the digest above. The Host verifies `signature` with the
purpose-tagged approval key whose fingerprint is named by the assertion. For an `AnswerAsk`, the
statement's Host, Client, Principal, Ask, option, purpose, subject digest, challenge, and validity
window MUST equal the authenticated session and pending Ask exactly; in particular, a Client cannot
submit another Client's assertion. The Host atomically consumes the challenge on the first
verification attempt, successful or not. Signatures, statements, and biometric results never enter
the Space ledger; only the assertion digest and Host-stamped method enter security audit/provenance.

### 3.4 Harness permission profile (`profile.harness.permissions/1`)

The Apple reference product MAY negotiate the separately versioned
`profile.harness.permissions/1` capability for a small `HarnessPermissionService` with exactly
these methods: `ListExecutionGrants`, `GetExecutionGrant`, `CreateExecutionGrant`, and
`RevokeExecutionGrant`. They use dedicated messages so the narrow API cannot expose or silently
ignore ordinary GrantService filters:

```proto
message ListExecutionGrantsRequest { string cursor = 1; uint32 limit = 2; }
message ListExecutionGrantsResponse {
  repeated Grant grants = 1; string next_cursor = 2; uint64 as_of_seq = 3;
}
message GetExecutionGrantRequest { string grant_uid = 1; }
message GetExecutionGrantResponse { Grant grant = 1; }
message CreateExecutionGrantRequest {
  string idempotency_key = 1; string reason = 2;
  google.protobuf.Timestamp expires_at = 3;
}
message CreateExecutionGrantResponse { Grant grant = 1; }
message RevokeExecutionGrantRequest { string grant_uid = 1; string idempotency_key = 2; }
message RevokeExecutionGrantResponse { Grant grant = 1; }
```

The server derives owner Principal, `profile.harness`, `EXECUTE`, `ALLOW`, host-wide scope, and
absent `participant_uid`; callers cannot supply or filter those fields. This capability is
non-grantable itself, creates no stream, and does not advertise or partially advertise
`core.grants/1` or make the ordinary GrantService routes reachable. It declares a positive
`max_grant_page_size` limit; the default is `min(50, max_grant_page_size)`, and a nonzero request
above that limit fails `RESOURCE_EXHAUSTED` without clamping.
The Host MUST omit this capability until all four methods and their shared authoritative
recovery, frame bounds, expiry delivery and revocation dependencies are available.

This profile is available only to an authenticated local-owner session with an active owner
Principal, a live owner Participant, and a transport-owned loopback origin. The loopback origin
is a transport fact only: it is not proof of physical presence, same OS user, or a signed Mac
application, and it may be hidden by a proxy. Disabled or non-owner sessions and non-loopback
origins are refused even when the session has another management Grant. The profile's route gate
does not change ordinary GrantService authorization semantics. If the profile capability is not
negotiated, these methods fail `CAPABILITY_UNAVAILABLE`; public omission of `core.grants/1` does
not disable this complete narrow profile.

Every resource exposed by these methods is exactly an owner-Principal Grant for
`profile.harness`, level `EXECUTE`, decision `ALLOW`, host-wide scope, and absent
`participant_uid`. Create accepts only that shape, a nonempty idempotency key, reason, and
optional expiry. Those derived fields are not request fields; unknown input fields follow
the ordinary strict decoding rules. List applies the server-owned exact predicates before
pagination, selecting ALLOW resources including revoked records and accepting no caller filters;
expired Grants remain retained and listed. Point reads and revocation of unrelated or non-profile
Grant UIDs return privacy-shaped `NOT_FOUND`.

The service binds its identity and exact predicates into the authenticated canonical
cursor/revision binding. Reply validation must enforce the same predicates after shared helper
queries, so an unrelated Grant cannot escape through a page or point response. A live natural-key
match outside this exact profile is `FAILED_PRECONDITION`; an exact `EXECUTE`/`ALLOW` match follows
ordinary CreateGrant update semantics, including expiry replacement. Because the ordinary live
natural key excludes level, this check and the target check for Get/Revoke occur inside the
authoritative mutation/read transaction; a route pre-read is insufficient. DENY rows are retained
by the ordinary natural key but are never exposed or created by this profile.

Create and revoke use the authoritative Principal coordinator, complete internal `core.grants/1`
management declaration, ordinary management evaluation, idempotency journal, audit, expiry
materialization, and revocation/cutoff owners. The internal declaration is required for the
profile's implementation authority but is not a public `core.grants/1` handshake offer. If that
internal authority is absent, the methods return `CAPABILITY_UNAVAILABLE`; an existing pinned
authority mismatch fails closed and is never overwritten. Service-specific mutation method names
are included in durable replay identity. Expiry and revocation reach the existing harness
cutoff callback before later work is admitted.
List/Get require ordinary `core.grants/1` READ management evaluation; Create/Revoke require
WRITE. Each context uses the authenticated Principal and acting Participant with host-wide
scope. The §4.3 non-prompting caller gate, its denial audit and point-read privacy rules apply.
The additional owner/origin restriction returns `PERMISSION_DENIED` before target access;
it does not invent a Grant decision or a GrantAsk. All four methods retain ordinary
active-Principal checks at the authoritative transaction boundary.

The narrow list is not effective authorization proof: matching DENY Grants may still cause the
ordinary native evaluator to refuse execution or enrollment. Begin continues to perform ordinary
live `profile.harness/1 execute` evaluation and its independent exact native user-presence
ceremony. Direct authenticated owner CreateGrant remains a non-prompting management mutation;
the existing GrantAsk high-risk proof rules are unchanged and are not a waiver for this profile.

## 4. Semantics

### 4.1 The capability registry — grantable declarations (extends spec 01 §5.2)

Every domain spec MUST declare, for each capability name it registers, in addition to the
spec 01 method/stream mapping: (1) whether it is **grantable**; (2) the **levels** meaningful
for it; (3) the **scope kinds** it accepts (closed set per 02-N14 — e.g. `host.files`:
`host_wide`, `path_prefix`; `profile.terminal`: `host_wide`, `space_uid`, `terminal_uid`);
(4) its **`default_decision`** (`PROMPT` or `DENY`, feeding §4.2 step 5); (5) how each
method **derives the evaluation context** from the request.

The union of these declarations is the security surface. A method with no grant declaration
performs no grant check *by declaration* — silence is visible, not implicit. Host-action
capabilities (v2's catalog: files, calendar, shell, mcp, … `profiles.ts:3–128`) are
declared by the hosting-profile specs under `host.*` names (spec 05). **The level is a
field, never a name suffix** — v2's `files.write` encoding (`invocation.ts:58`) and its
operation-name inference heuristics are retired.

This spec declares: **`core.grants/1`**, grantable, levels read (List/Get/Evaluate/audit)
and write (Create/Revoke, principal mutations), scope kinds `host_wide` + `space_uid`,
`default_decision: DENY`.

**Grant mapping for this spec's own surfaces** (the same compact form every domain spec
carries; context derivation: `principal_uid` from the session, scope from request fields):

| Surface | Grant check |
|---|---|
| `ListGrants`, `GetGrant`, `EvaluateGrant`, `ListGrantAudit`, `GetAutonomySession`, `ListAutonomySessions`; subscribing `STREAM_KIND_GRANT_AUDIT`; `ListPrincipals`, `GetPrincipal` | `core.grants/1` **read** (`host_wide`, or `space_uid` where the query is space-scoped) |
| `CreateGrant`, `RevokeGrant`, `RevokeAutonomySession`, `AddPrincipalKey`, `RemovePrincipalKey`, `DisablePrincipal` | `core.grants/1` **write** (`host_wide`; the authorizing human MAY always revoke, idempotently replay Stop, or read the retained terminal tombstone with a fresh key for their own session); key/disable RPCs further bound by §4.7 |
| `GetSecurityProfile` | capability-only: no caller Grant evaluation beyond the `core.grants/1` session capability (static, principal-independent host posture) |

The caller checks in this table are management authorization gates, not additional inputs to
the pure evaluator. Their non-prompting behavior is specified in §4.3; the ordinary §4.2
owner bypass remains subject to hard blocks and Principal liveness;
the ordinary action prompt flow remains governed by the evaluator and §4.3's general rule.

### 4.2 The evaluation algorithm (normative — the conformance-critical section)

The decision is a **pure function** of five inputs: security profile, capability registry,
grant table, evaluation context (§3.2 `EvaluateGrantRequest`), and evaluation time. Given
identical inputs, implementations MUST return identical outputs; no other input (session
state, connection origin, load, prior evaluations) may influence it.

**Definitions.** A grant is **live** at time *t* iff `revoked_at` is unset and
(`expires_at` is unset or `expires_at > t`). A live grant **matches** a context iff:
- capability and `principal_uid` are equal, and `grant.participant_uid` is unset or equals
  `context.participant_uid`; and
- the scope matches: `host_wide` matches everything; `space_uid`/`terminal_uid` match iff
  the context carries an equal uid; `path_prefix` matches iff the context carries a `path`
  it equals or properly prefixes at a path-segment boundary. A scoped grant whose scope
  kind has no counterpart in the context does **not** match (deny-safe); and

  **Path canonicalization (normative).** Path comparison is defined over canonical paths:
  absolute; symlinks in the **candidate** path resolved at evaluation time (so a symlink
  cannot smuggle an out-of-scope target under a granted prefix); Unicode NFC-normalized;
  no trailing separator; `.`/`..` segments eliminated. Matching is at path-segment
  boundaries only: `/a/b` matches `/a/b` and `/a/b/c`, never `/a/bc`. Grants store
  canonical paths at creation — `CreateGrant` canonicalizes `path_prefix` and persists
  the result. Case sensitivity is host-declared in the capability's registry metadata
  (per filesystem); evaluation MUST follow the declaration; and
- for `decision == ALLOW` only: `grant.level >= context.level`. DENY and PROMPT grants
  match at **any** requested level (a deny at read is a deny at execute; level-narrowed
  denials are not expressible in v1).

**The algorithm.** Hosts MUST evaluate in this order; the first step that fires returns:

1. **Hard block.** If `context.capability ∈ profile.hard_blocked_capabilities` →
   **DENY (HARD_BLOCKED)**. Nothing overrides this — not grants, not the owner
   *(v2: evaluator.ts:72–81 — the hard-block check preceded even the owner bypass)*.
2. **Disabled Principal.** If the repository-owned Principal authorization state is disabled →
   **DENY (DEFAULT)**. This precedes owner bypass and ordinary Grant matching; stale session
   identity or a later Grant cannot revive a disabled Principal.
3. **Owner bypass.** If `context.principal_uid` is the host's local-owner principal (§4.7)
   → **ALLOW**. Carried from the real v2 engine (`evaluator.ts:83–90`): the owner is root on
   their own host; deterministic via the principal table. **Flagged for D2:** when
   multi-user ships this bypass MUST NOT extend to non-owner principals.
4. **Explicit deny.** If any live matching grant has `decision == DENY` → **DENY (EXPLICIT)**,
   `matched_grant_uid` = the lexicographically smallest such `grant_uid` (deterministic
   tie-break). Deny beats allow regardless of scope specificity — a host-wide deny defeats
   a space-scoped allow.
5. **Explicit allow.** If any live matching grant has `decision == ALLOW` (level-satisfying)
   → **ALLOW**, `matched_grant_uid` = the smallest such `grant_uid`.
6. **Prompt.** If any live matching grant has `decision == PROMPT`, **or** the capability's
   registry entry declares `default_decision: PROMPT` (static, discoverable — the reference
   host declares PROMPT for user-consentable host actions, matching v2's "not granted yet →
   ask the user", `core.ts:79–86`) → **PROMPT**.
7. **Default deny.** Otherwise → **DENY (DEFAULT)** *(v2: `defaultAction: "deny"`, `types.ts:35`)*.

**Worked example.** Profile hard-blocks `host.shell`. Registry: `host.files` and
`host.calendar` declare `default_decision: PROMPT`; `core.grants` declares DENY. Grant
table (all live, grantee `pri_a`):

| # | capability | level | decision | grantee | scope |
|---|---|---|---|---|---|
| G1 | `host.files` | write | allow | `pri_a` | `path_prefix /Users/example/proj` |
| G2 | `host.files` | execute | deny | `pri_a` | `host_wide` |
| G3 | `host.calendar` | read | allow | `pri_a` | `host_wide` |
| G4 | `host.shell` | execute | allow | `pri_a` | `host_wide` (created before the profile switch) |

| Evaluation (principal `pri_a`) | Steps fired | Result |
|---|---|---|
| `host.shell` execute | 1 | DENY (HARD_BLOCKED) — G4 never consulted |
| `host.files` read, path `/Users/example/proj/a.txt` | 4: G2 matches (deny matches any level) | DENY (EXPLICIT, G2) |
| `host.calendar` write | 4 no, 5 no (G3 is read < write), 6: registry PROMPT | PROMPT |
| `host.calendar` read | 5: G3 | ALLOW (G3) |
| `host.files` write, path `/tmp/z` (imagine G2 revoked) | 5 no (G1 prefix ≠), 6 | PROMPT |
| `core.grants` write (non-owner principal `pri_b`) | 4–6 no matches, registry DENY | DENY (DEFAULT) |

Row 2 is the point: G2's host-wide deny defeats G1's path-scoped allow — order 4 before 5,
by design; removing G2 restores G1 within its path scope (last two rows).

The evaluator's ordering and results are unchanged by management caller authorization. The
caller gate is an explicit §4.3 exception applied only to the declared `core.grants/1`
management surfaces; it does not change how an evaluation context is resolved or how an
ordinary Work, tool, or autonomy action reaches PROMPT.

### 4.3 Enforcement

- Hosts MUST run the evaluation at every declared enforcement point (§4.1) **before** side
  effects, using the session's principal and the acting participant.
- **ALLOW** → proceed. **DENY** → fail `PERMISSION_DENIED` with a `GrantDenial` detail
  (§3.3) and emit `EvaluationDenied`.
- **PROMPT** → the host MUST NOT perform the action. It creates an Ask
  (spec 06 `ASK_KIND_APPROVAL` with `ApprovalDetail.grant`, §3.3), emits `EvaluationPrompted` (carrying
  the `ask_uid`), and either (a) suspends the acting turn/run awaiting the answer, where
  the execution model supports suspension (spec 05), or (b) fails `PERMISSION_DENIED` with
  `GrantDenial{decision: PROMPT, ask_uid}` — retry after the Ask resolves; (a)/(b) is
  declared per enforcement point (§4.1).
  **Crash atomicity:** the ask creation, its `ask.raised` turn event, the
  `EvaluationPrompted` audit event, and — under variant (a) — the suspended-action record
  MUST commit in one durable transaction; both streams write the same host store, so this
  is one local write, not a distributed commit. Post-crash recovery MUST NOT surface an
  ask without its audit event, nor an `EvaluationPrompted` without its fetchable ask.
  **Prompt dedup (MUST):** while an evaluation-prompt Ask is pending, an evaluation with
  an identical context MUST reuse the pending Ask (same `ask_uid` in `GrantDenial`/
  `EvaluationPrompted`), not raise a second. Identity is the natural key
  `(principal_uid, capability, level, scope coordinates, context_hash)`, where the scope
  coordinates are the context's `space_uid`/`terminal_uid`/canonical `path` and
  `context_hash` is the SHA-256 of the deterministic canonical-proto serialization of the
  full `EvaluateGrantRequest` (covering `participant_uid` and any future context fields).
- `EvaluateGrant` (the RPC) is a **dry-run**: it MUST return exactly what enforcement
  would decide, MUST NOT create Asks, MUST NOT emit audit — the UI pre-flight surface.

**Management caller gates (non-prompting).** For the following `core.grants/1` surfaces, the
caller authorization check MUST require a source-backed ALLOW (a live matching Grant or the
ordinary §4.2 owner bypass), not merely a capability offer: READ — `ListGrants`, `GetGrant`,
`EvaluateGrant`, `ListGrantAudit`, `GetAutonomySession`, `ListAutonomySessions`,
`ListPrincipals`, `GetPrincipal`, and `STREAM_KIND_GRANT_AUDIT`; WRITE — `CreateGrant`,
`RevokeGrant`, `RevokeAutonomySession`, `AddPrincipalKey`, `RemovePrincipalKey`, and
`DisablePrincipal`. An authorized non-owner remains fully supported. The local owner may
explicitly create Grants to supply otherwise missing authority; this defines no new owner
bypass. Universal Stop/own-session exceptions and §4.7 key/disable safety rules remain intact.

Except for the existing existence-hiding point-read responses (§3.2–§3.3), if this caller
check's raw evaluation result is DENY, the surface MUST return
`PERMISSION_DENIED` with the same decision and actual `deny_cause`; if it is PROMPT, it MUST
return `PERMISSION_DENIED` with `GrantDenial{decision: PROMPT, deny_cause: UNSPECIFIED}` and
must omit `ask_uid`. The latter `UNSPECIFIED` is reserved for this non-prompting
`core.grants/1` gate and MUST NOT be relabeled DEFAULT or used to invent an Ask. Neither raw
result creates an Ask, suspends work, allocates one-time authority, or performs the requested
target operation. Point reads retain their existing `NOT_FOUND` response shaping; their
internal caller result and required audit still preserve the raw decision and cause. Minimal
metadata reads needed to derive an object's authorization scope retain those same privacy rules.
`EvaluateGrant` MUST NOT look up or evaluate its
target Principal until caller ALLOW. It applies purity to the whole RPC: caller refusal is write-free,
creates no audit, and creates no Ask; after caller ALLOW, its requested evaluation remains the
same pure dry-run described above.

These caller-gate refusals are distinct from ordinary action enforcement. Except for the wholly
pure `EvaluateGrant` RPC, a management raw
DENY emits the ordinary `EvaluationDenied` with its actual cause. A management raw PROMPT also
uses `EvaluationDenied`, with `deny_cause: UNSPECIFIED` only under the narrow reservation above;
it never emits `EvaluationPrompted`. The Ask choices and exact-action retry rules of §4.5 do
not apply to these management caller gates. Existing `EvaluationPrompted` remains mandatory whenever
an ordinary enforcement-point PROMPT creates a real Ask.
- When a request carries `autonomy_session_uid`, ALLOW from §4.2 is necessary but insufficient:
  the Host MUST also apply §4.9's active-session and envelope checks before any effect or lease.
  Owner bypass affects only ordinary grant evaluation; it never bypasses an attached mission
  envelope or authorizes a delegated Concierge to act as the owner.

Reference implementation status (2026-07-20): private manual Work Start now durably enforces DENY
and owns a complete private prompt storage vertical. Schema v60 atomically raises/deduplicates a
Grant Ask, resolves all five choices or equality expiry, applies persistent Grant effects,
replays terminal refusal, appends exact retry evaluations, consumes `ALLOW_ONCE` only with final
Work success, and retires unused one-time authority on a later current denial or prompt refusal.
Startup materializes due prompts before exposing the repository and reconstructs every
Space/Grant audit coordinate, answer/proof digest, Grant/refusal/token transition, version-3
eligibility, and prompt-aware denial. Host-security schema v5 pins the separate cross-purpose
Grant/Autonomy user-presence challenge journal. The private source-first coordinator now performs
write-free winning replay, source/mirror synchronization, deferred preparation, proof-journal
verification, and final ledger arbitration with exact cross-store retry after either commit
boundary. Schema v61 centrally enforces pending-Ask capacity and router construction rejects
incomplete `core.asks/1`/`core.grants/1` offers while reserving Grant-audit stream ownership to the
exact Grant capability. Generic Grant `AnswerAsk` now routes through that exact coordinator only
after Space authorization; recovered production composition proves identical ledger,
durable-security source, and Host mirror before Router exposure. Public Work PROMPT and both
capability offers remain fenced until complete Ask/Grant construction and reachability ship.
The durable Grant-audit stream now has exact restart replay, post-commit contiguous publication,
negotiated frame admission/recovery audit, and a hidden test-only Router subscription proving
Host-wide READ, scope hiding, response-before-replay order, live wakeup, and backpressure.
Schema v67 separately completes ordinary external `FORK_RESUME` wire Raise/Cancel ownership
without admitting Grant-shaped Asks into that controller.

Host-security schema v6 now repairs authoritative Principal restart truth across authentication-key
addition and removal. Startup validates the complete canonical Principal/key-table bijection
independently, while the authorization feed validates only its actual immutable
creation/disable projection rather than incorrectly requiring stale full-message equality.
An independent append-only digest-chained key-transition history binds every accepted add/remove
snapshot and detects projection rewrites inconsistent with that independently retained history.
The same source owns bounded
indexed current Principal pages through filter-leading kind/lifecycle/UID partitions and a bounded
merge, plus defensive point reads. The hidden
incomplete Grant Router synchronizes the source/mirror authorization head, authorizes Host-wide
READ before lookup/query, and serves authenticated current-key truth with confidential normalized
cursors and negotiated response-frame admission. Recovered composition binds this reachability
only to the exact durable source and ledger coordinator. Principal mutations and audit remain
unrouted, and production `core.grants/1` stays fenced on the other dependencies above.
This implementation status does not weaken the normative requirements above.

### 4.4 Grant lifecycle

- **Create.** `CreateGrant` validates: capability registered and grantable; level and scope
  kind ∈ its declarations; grantee principal exists and is not disabled. Creating a grant
  for a hard-blocked capability fails `FAILED_PRECONDITION` — the table can never contain
  what the profile forbids (v2: `core.ts:88–91` throws).
- **Identity & upsert.** The natural key is
  `(principal_uid, participant_uid, capability, scope, decision)`. A `CreateGrant` matching
  a live grant's natural key MUST update it (level/`expires_at`) in place and emit
  `GrantUpdated`, not stack a duplicate (v2: `gateway-capability-grants.ts:75`). There is
  no general `UpdateGrant` RPC in v1.
- **Revoke.** Sets `revoked_at`/`revoked_by_principal_uid`; the row is a tombstone, never
  deleted (audit references it forever). Effective at the next evaluation — no grace period.
- **Expiry.** A grant past `expires_at` is dead at evaluation time (§4.2 "live") regardless
  of any sweep; the host MUST additionally emit `GrantExpired` exactly once per expired
  grant, at the earlier of the first evaluation observing the expiry or a periodic sweep.

Reference implementation status (2026-07-19): schema v54 materializes due Grants at equality
through both an explicit sweep and before fresh manual Work evaluation samples its Grant
high-water. It emits one system-attributed `GrantExpired`, preserves the Grant as a non-revoked
terminal tombstone, and records exact historical version boundaries. Session ending reuses an
already-materialized expiry for an AutonomySession-created Grant rather than duplicating it.
Schema v55 adds private, source-synchronized, idempotent Grant create/upsert with the live natural
key above. Schema v56 reserves the inert durable identity and transition substrate for pending
Work prompt actions, prompt evaluations, resolutions, and exact-action one-time authorization;
schema v57 adds exact prompted replay, terminal refusal, answer/step-up, and future version-3
eligibility evidence, pins a canonical runtime prompt policy, and exposes the validated Grant
upsert mutation as a transaction-local seam for persistent answers. Schema v58 makes the ordered
actor-ALLOW/execution-PROMPT evidence representable and permits Client-less loopback answers;
schema v59 repairs repeatable evaluation epochs and prompt-aware terminal denial coordinates.
Schema v60 activates the complete private answer/expiry/retry/consume writer, replaces the
denial-only retirement coordinate with a typed current-denial or prompt-refusal reference, and
reconstructs terminal resolution, persistent Grant, refusal, one-time authorization, retry,
version-3 eligibility, and prompt-aware denial state during recovery. Host-security schema v5
supplies the shared cross-purpose user-presence proof journal, and the private Principal
coordinator now closes the exact source-first cross-store recovery protocol. Schema v61 adds
central pending-Ask capacity enforcement and fail-closed capability/Grant-audit construction
guards. The dedicated Grant `AnswerAsk` Router adapter and recovered composition now preserve that
source-first protocol with exact repository/security/Host identity and lazy Grant allocation.
Public Work PROMPT and GrantService routing remain subsequent work because complete Ask/Grant
capability construction/reachability and the packaged production root are still fenced. Durable
Grant-audit publication and subscription reachability are now proven behind a hidden test-only
Grant fence; the separate schema-v67 ordinary wire owner does not weaken this boundary.

### 4.5 The prompt flow (Ask → Grant)

Answer semantics (`GrantAskAnswer.choice`), matching the proven v2 bridge
(`feedback-approval-grant-bridge.ts:39–84`):

| Choice | Pending action | Grant table effect |
|---|---|---|
| ALLOW_ONCE | proceeds | **none** (v2 `mode: "once"` persisted nothing) |
| ALLOW_TIME_WINDOW | proceeds | ALLOW grant, `expires_at = now + valid_for` (host default 900 s) |
| ALLOW_ALWAYS | proceeds | ALLOW grant, no expiry |
| DENY_ONCE | refused | none |
| DENY_ALWAYS | refused | **DENY grant** — future evaluations hit step 3, no re-prompt |

- The created grant's scope SHOULD be the narrowest declared scope kind covering the
  context (a files prompt for `/a/b/c` yields a `path_prefix` grant, not host-wide); hosts
  MAY offer the human a broader choice — spec 06 owns that presentation.
  `created_by_principal_uid` on an Ask-created grant is the answering principal.
- `valid_for` arrives on the wire as `GrantAnswerDetail.valid_for_ms`, riding the `grant`
  arm of spec 06's `AnswerAskRequest.detail` (§3.3; spec 06 §4.3.7) — absent, the host
  default applies.
- When the selected Grant option is high-risk or persistent under the active security profile,
  `GrantAnswerDetail.user_presence_assertion` is REQUIRED. Its
  `ApprovalStatement.purpose` is `GRANT`, and its `subject_digest_sha256` covers deterministic
  canonical encoding of the pending `GrantApproval`, selected option key, and effective
  `valid_for_ms` (including the Host default when the field is absent). A missing, stale, replayed,
  wrong-Client, wrong-option, or mismatched-duration assertion fails closed; the Ask stays pending
  and no Grant or one-time authorization is created. When policy does not require step-up, the field
  MUST be absent.
- The exact Grant subject digest is
  `SHA-256("spaces.v1/grant-approval-subject/1" || 0x00 || frame(GrantApproval)
  || frame(selected_option_key UTF-8) || frame(normalized GrantAskAnswer))`, where `frame(x)` is
  the unsigned 64-bit big-endian byte length followed by `x`, messages use Spaces Canonical Proto
  Encoding v1, and the normalized answer carries the effective Host-defaulted/custom duration
  only for `ALLOW_TIME_WINDOW`. `GrantApproval.challenge_nonce` MUST equal the signed statement
  challenge. The durable nonce-consumption namespace is shared across every `ApprovalPurpose`;
  the same challenge can never authorize both a Grant and an Autonomy action.
- Every resolution emits `PromptResolved{ask_uid, outcome, grant_uid?}` — including
  ALLOW_ONCE/DENY_ONCE, whose outcomes are otherwise invisible in the table: the audit
  stream alone reconstructs every decision ever made. Asks are time-boxed by spec 06; an
  expired or dismissed grant Ask resolves the pending action as **DENY (DEFAULT)** and
  emits `PromptResolved{outcome: expired}`. Silence never allows.
- Prompt dedup does not merge logical actions. The failed-pending action whose decisive
  `EvaluationPrompted` created the Ask owns an `ALLOW_ONCE`, `DENY_ONCE`, or expiry outcome.
  Other actions that reused that pending Ask MUST re-evaluate on their own exact retry and may
  raise a later Ask. A retry may therefore contain multiple append-only evaluation epochs: for
  example, an actor-level `ALLOW_ONCE` can authorize that stage while the execution identity
  independently reaches PROMPT. One human `ALLOW_ONCE` is never fanned out across deduplicated
  actions, and its authorization is consumed only by the final successful retry of its owner.
- A one-time authorization overrides only a matching raw `PROMPT` stage (or accompanies a raw
  `ALLOW` stage while the action continues). A freshly evaluated raw `DENY` always wins. Before
  terminal success, any current decisive DENY or terminal prompt refusal/expiry MUST retire every
  still-available one-time authorization owned by that exact action and bind each retirement to
  the immutable denial/refusal row; retirement is not consumption.

### 4.6 Security profiles

- A host runs exactly one profile, fixed at initialization, discoverable via
  `GetSecurityProfile`, identical for every session. Changing profile is a host
  reconfiguration event, not a wire operation.
- `hard_blocked_capabilities` are denied by construction: step 1 of the algorithm, and
  uncreatable in the table (§4.4). Profile registry (02-N15): `sandboxed` (v2 `embedded`,
  App-Store-safe; reference blocklist carries v2's `host.shell`, `host.mcp`,
  `host.model_custom`, `host.plugin_dynamic_load`, `host.multi`, `profiles.ts:138–144`) and
  `unrestricted` (v2 `external`, empty blocklist). Extensions register reverse-DNS refs.
- **Composition:** a session's effective authority = handshake capabilities (reachability)
  ∩ profile (hard ceiling) ∩ grant table for the session's principal (authorization). The
  profile is principal-independent; grants are principal-scoped; the handshake set,
  session-scoped.

#### 4.6.1 Apple security profile (`spaces.apple-security/1`)

This optional profile is a conformance claim by an Apple-platform reference implementation, not
an Apple-specific branch of the portable grant algorithm. A Host advertising it MUST satisfy:

1. **Hardware-backed identity.** Implement spec 01 P-256/SHA-256 credentials and prefer a Secure
   Enclave private key when available; nonhardware fallback is explicit in diagnostics. Private
   keys never enter protocol storage.
2. **Protected secrets.** Spaces-owned provider tokens, pairing material, and high-value secrets
   live in Keychain or `LARightStore`, never SQLite, logs, support bundles, or process environments.
   A vendor-owned harness profile may retain that vendor's credential store only in the dedicated,
   effective-user-owned, mode-`0700`, symlink-free profile selected by spec 05. Spaces may create
   the empty directory topology but must never read, copy, log, sync, migrate, or repair credential
   bytes. This exception grants the vendor child access to its own fixed profile only; it grants no
   Spaces component credential access and no ambient `~/.codex` or `~/.claude` fallback.
   Codex owns its credential store beneath the profile's `.codex` child. Claude Code owns its
   credentials in either of exactly two vendor-chosen locations: a macOS Keychain entry keyed by the
   profile's `CLAUDE_CONFIG_DIR`, or the file `.claude/.credentials.json` at mode `0600` inside the
   same profile. Both are permitted as Claude-owned storage and neither is preferred by Spaces.
   Spaces MUST NOT query, copy, log, sync, migrate, or repair either one; in particular no Spaces
   component performs a Keychain lookup for a Claude Code item, reads or writes
   `.claude/.credentials.json`, or moves credential state between the two forms or between profiles.
3. **Protected local state.** The Host database, audit, artifacts, and IPC rendezvous metadata use
   a protected App Group container shared only by signed Spaces components. Sensitive ledger
   bodies and artifact bytes are additionally AEAD-encrypted under per-Space content keys wrapped
   to a device-bound Keychain key; container protection is not claimed as content encryption.
4. **Authenticated least-privilege components.** Native IPC enforces code-signing peer
   requirements. UI, Host, Worker, Intelligence service, and optional Control broker carry
   launch/responsible/spawn constraints and Hardened Runtime/library constraints appropriate to
   their relationship. The UI and Intelligence service are sandboxed. The reference app MUST try
   a sandboxed Host first; a minimally entitled nonsandboxed fallback requires recorded empirical
   sandbox-violation evidence and a release-manifest entitlement audit. Filesystem permissions
   alone are insufficient identity.
5. **User-presence gates.** High-risk persistent approvals (reference set: unrestricted shell,
   credential access, host-wide writes, dynamic executable code, Accessibility, Apple Events,
   screen capture, and security-profile changes)
   and high-risk autonomy variants require LocalAuthentication/LARight before the Ask can resolve
   ALLOW. The approval UI states the exact action in its localized authentication reason. For a
   paired remote client, a purpose-tagged Secure-Enclave approval key gated by user presence signs
   the exact `ApprovalStatement` above for either a Grant or §4.9 mission assertion; a
   client-supplied Boolean is never evidence. A Host-local approval instead uses a local
   user-presence result obtained over authenticated component IPC; it is not represented as a
   paired `UserPresenceAssertion`. The Host stamps the trusted
   `authorization_method_ref` into `PromptResolved`; failure/cancellation creates no Grant or
   AutonomySession. This gate wraps PROMPT resolution and does not alter §4.2's deterministic
   evaluation function. It never replaces TCC/System Settings consent.

   Beginning interactive harness authentication is also presence-gated even when an ordinary
   `profile.harness/1 execute` Grant exists. Apple v1 uses spec 01's exact two-hop local path:
   authenticated SpacesMac asks the code-signing-restricted HostAgent Mach service to perform
   `LAContext.deviceOwnerAuthentication` for the exact session/Principal/canonical Begin digest,
   and authenticated Host consumes the single-use <=30-second staged result with private operation
   23. The Host-issued session uid is the staging key: at most one result is staged per session,
   replacement invalidates its predecessor, and the session's optional Client identity (including
   absence) is an exact bound attribute that operation 23 must match. A Client mismatch consumes
   nothing and fails closed. The result additionally binds verified UI peer identity, nonce,
   issuance, and method ref. The UI supplies no success Boolean or reusable proof. Remote begin is denied.
   Cancellation is authorized by flow ownership and the ordinary Grant and does not require a
   second ceremony.
6. **Scoped resource consent.** Workspace access originates from user selection and
   security-scoped bookmarks/TCC. Capability-specific frameworks and the system ScreenCaptureKit
   picker are preferred over computer-wide access. The Worker receives only lease-scoped paths/
   capabilities; denial or revocation becomes visible `PROMPT`/`DENY`, never an ambient filesystem
   fallback. Full Disk Access and Accessibility are never default requirements.
7. **Execution/context separation.** The Host does not perform effects. A separately signed Worker
   consumes short-lived, single-use, replay-protected, Worker-bound execution leases and enforces
   path/environment/network/profile constraints again. Each lease binds an explicit
   `ContextManifest` of selected Thread turns, memory entries, immutable artifact versions/hashes,
   security-scoped paths, and allowed tool/MCP/provider surfaces; no hosted or external agent gets
   ambient Space-wide read authority. The Worker cannot read or mutate Host SQLite and revocation
   invalidates affected outstanding leases. Exact wire shapes belong to spec 05.

   The verified installed-Codex launch — the sealed-identity handoff, the suspended-child
   verification, and the single positive-identifier cleanup exception — is specified in spec 05 and
   carried privately by spec 01's operation 17. It is referenced here only so the security model is
   navigable from this document; it grants no capability, widens no ownership, and adds no
   principal. WorkerXPC remains the sole owner of process-group teardown.
   The Host persists the canonical 60-byte installed-image seal and its SHA-256 digest with the
   Worker generation before launch. Private operation 17 carries the digest prefix; private
   operation 15 carries the exact predecessor seal with the public cleanup command. After restart,
   cleanup must use that durable predecessor seal and must not substitute a fresh discovery result;
   the public protobuf surface is unchanged.

   The installed-image admission is the exact fail-closed conjunction owned by spec 05: fixed
   `/Applications/ChatGPT.app/Contents/Resources/codex` with no-follow path resolution; `/` exactly
   uid 0/gid 0, non-group/world-writable and ACL-free; and `/Applications` exactly uid 0/gid 80,
   mode `0755` or `0775`, non-world-writable and ACL-free. It accepts either the retained root
   branch (one observed uid-0 owner chain through `Resources` and a uid-0 leaf) or the sole narrow
   non-root branch (Host euid exactly 502, distinct from one exact uid-501/gid-80 mode-`0755`
   chain through `Resources` and the leaf). Descriptor/fd identity and owner/mode/type/link-count
   revalidation, ACL checks, and independent strict all-architectures notarized Developer-ID /
   Hardened Runtime / sealed-resource checks remain mandatory for outer identifier
   `com.openai.codex` and leaf identifier `codex`, both team `TEAM000000` and Developer-ID
   Application certificate OIDs `1.2.840.113635.100.6.2.6` and `1.2.840.113635.100.6.1.13`.
   Stapled-ticket presence and assessment remain separate facts; inability to distinguish them is
   evidence for rejection, never an implicit pass. This predicate is separate from the
   compatibility tuple and the exact effective-user-owned `0700` provider profile (root,
   `.codex`, `tmp`); ambient HOME/CODEX state is forbidden.

   **(7b) Installed Claude Code image admission.** The installed Claude Code image is a bare
   Developer-ID-signed Mach-O executable, not an application bundle, so item 7's bundle predicate
   has no analogue and a distinct, explicitly weaker predicate is recorded here rather than implied.
   Admission is the fail-closed conjunction of all of the following. The path is the compiled-in
   canonical pin `/opt/homebrew/Caskroom/claude-code/2.1.236/claude`, resolved no-follow;
   the `/opt/homebrew/bin/claude` symlink is never probed, and no alternate, caller-supplied, or
   `PATH`-derived path is admitted. The complete CDHash for the pinned version is compile-time
   pinned and compared for exact equality; a dynamically observed seal is evidence of
   self-consistency, never an admission allowlist. The static code requirement is exactly
   `anchor apple generic and identifier "com.anthropic.claude-code" and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "TEAM000001"`,
   and Hardened Runtime is required. `SecStaticCodeCheckValidity` runs with
   `kSecCSStrictValidate | kSecCSCheckAllArchitectures`, and any architecture other than the exact
   expected set is rejected rather than ignored.

   The reviewed admission tuple is pinned concretely, not left to the implementer: canonical path
   `/opt/homebrew/Caskroom/claude-code/2.1.236/claude`; version `2.1.236`; signing identifier
   `com.anthropic.claude-code`; team identifier `TEAM000001`; architecture set exactly `{arm64}`
   (an `x86_64` or any other slice is rejection, not a warning); CDHash (20 bytes, the
   operation-27 evidence field) `7e196c962fe4fb0cd70b2dff527a64ad614ce005`; full CDHash SHA-256
   `7e196c962fe4fb0cd70b2dff527a64ad614ce005892f9e954b610d76f3ef258d`; hardened-runtime flag
   `0x10000`. Changing any element of this tuple — path, version, identifier, team, architecture
   set, either CDHash form, or the runtime flag — requires a dated review-log decision; an
   implementation MUST NOT substitute an observed value for a pinned one.

   Filesystem custody is the reviewed Homebrew exception, stated as an exact predicate rather than
   as item 7's uid-0 chain, because the installation root is user-owned. Every ancestor directory
   and the leaf are ACL-free and contain no symlink component; every path component is resolved
   no-follow and an `lstat` type other than directory (ancestors) or regular file (leaf) is
   rejection. Each ancestor MUST satisfy all of: (a) its owner is uid 0 or exactly the effective
   uid; (b) the other-write bit is clear — other-write is never admitted on any component under any
   ownership; (c) the group-write bit is clear, **unless** all three of the following hold together,
   in which case group-write is admitted for that component only — the directory is owned by the
   effective uid, its group is exactly `admin` (gid 80), and the effective uid is a verified member
   of gid 80 (through the process group list or `getgrgid_r`, never through a name lookup alone).
   Any group-write directory that is root-owned, that carries a group other than gid 80, or whose
   group the effective user does not belong to is rejection. The leaf is additionally regular,
   executable, link-count exactly one, owned by root or by the effective uid, and carries neither
   the group-write nor the other-write bit; the group-write exception above applies to directories
   only and never to the leaf.

   This predicate admits exactly the reviewed installed layout and nothing looser: `/` uid 0 /
   gid 0 mode `0755`; `/opt` `root:wheel` mode `0755`; `/opt/homebrew` `owner:admin` mode `0755`;
   `/opt/homebrew/Caskroom` `owner:admin` mode **`0775`** — admitted solely by clause (c), being
   effective-uid-owned with group `admin` (gid 80) of which the effective user is a member;
   `/opt/homebrew/Caskroom/claude-code` `owner:admin` mode `0700`;
   `/opt/homebrew/Caskroom/claude-code/2.1.236` `owner:admin` mode `0755`; and the leaf `claude`
   `owner:staff` mode `0755`, link count 1, size 317,044,624 bytes, arm64 only. The effective uid
   is 502 and gid 80 is `admin`. Because ancestor ownership is relaxed from item 7's uid-0 chain,
   the compile-time CDHash pin and the live-identity check below are mandatory rather than
   optional. Every spawn of this image — preflight, login, account status, and execution —
   uses `POSIX_SPAWN_START_SUSPENDED`, validates the live PID's signing identifier, team identifier,
   and CDHash against the admitted seal through `SecCodeCopyGuestWithAttributes` before `SIGCONT`,
   and on any mismatch kills the child and positively reaps it before releasing the generation. The
   validator retains the leaf descriptor and performs the same fd-versus-`lstat` identity re-check
   as item 7, and the canonical 60-byte seal (CDHash, device, inode, size, modification seconds,
   modification nanoseconds) is byte-identical in construction to Codex's.

   Notarization is **not** proven by this predicate. `SecStaticCodeCheckValidity` establishes
   signature validity and the pinned identity, not a Gatekeeper assessment; this document does not
   claim otherwise. A `SecAssessment` attempt on the file MAY be recorded as diagnostic evidence,
   but an unsupported, unavailable, or error result MUST NOT be reported as a pass, and a passing
   assessment is not required for admission. No stapled ticket is required, because a standalone
   binary can be notarized but cannot carry a stapled ticket; ticket absence is therefore not
   evidence of rejection here, unlike item 7's bundle case. This predicate is separate from the
   exact effective-user-owned `0700` Claude Code provider profile (root, `.claude`, `tmp`); ambient
   `HOME`/`CLAUDE_CONFIG_DIR` state is forbidden. Changing any element of the pinned admission
   tuple above — version, either CDHash form, canonical path, identifier, team, architecture set,
   or hardened-runtime flag — requires a dated review-log decision, as does any relaxation of the
   reviewed Homebrew ancestor predicate.
8. **Split Apple services.** A sandboxed Intelligence service exposes Foundation Models and safe
   native inference without shell, workspace, provider-token, Accessibility, or Host-database
   authority. Its inference is the sole execution that is not Worker-lease-bound: the spec 05 §2
   Intelligence provider-adapter lane serves a Turn through the Host and the authenticated,
   signed-peer-constrained Intelligence service without an `ExecutionLease`, and that lane carries
   none of the authorities listed above. The Intelligence entitlement set MUST NOT include the
   App Group container. A separately enabled Control broker exposes only explicitly granted Apple
   Events, Accessibility, or screen operations and cannot run general provider commands.

Spec 05 defines per-execution `restricted`, `native`, and `isolated` profiles. They are independent
from this Host-wide security claim: `isolated` MAY use Apple Containerization, while `restricted`
MUST remain useful without a shell or external runtime. `native` MUST be described as trusted
lease-scoped execution, never as strong containment of arbitrary untrusted code.

`provider_governed` (spec 05, September 6 Codex-first amendment) is the fourth profile: effects are
governed by the provider's own configuration and approval policy. Grants still decide whether the
harness may execute at all, the lease still binds identity, budget, audit and Stop, and audit
records the profile. It is never a Host-wide security claim, cannot be selected by a non-owner
principal, and an AutonomySession envelope that did not name it cannot adopt it.

### 4.7 Principal lifecycle (owned here, per spec 02 §5.3)

- **Entity.** `pri_…`; `kind` per spec 01 §4.4 (`HUMAN`; reference-Host-minted `HOSTED_AGENT`
  for delegated execution; `EXTERNAL_AGENT` and `PAIRED_HOST` reserved); a non-empty set of trusted
  public keys for authenticating principals, except an internal `HOSTED_AGENT` principal MAY use a
  Host-held runtime binding instead of a remotely usable key (the spec 01 trust store
  is keyed by principal); `disabled_at`. Never deleted — the ledger and audit reference
  principals forever (spec 02).
- **Local-owner bootstrap.** Exactly one HUMAN **local-owner** principal exists in a v1
  single-user deployment, minted at host initialization with the sole human participant
  (spec 02 §5.3); its first key enters the trust store only through the spec 01 §5.3 trust
  floor. It is the subject of the §4.2 step-2 bypass and is not disableable
  (`FAILED_PRECONDITION` — a host with zero usable owners is bricked, not secured).
- **Keys.** `AddPrincipalKey` requires an authenticated session **of that principal** or
  the bootstrap flow; `RemovePrincipalKey` immediately invalidates sessions authenticated
  with the removed key (spec 01 close **4004**) and MUST NOT remove the local owner's last
  key. Client-derived authentication keys (spec 09) do not count as independent local-owner
  recovery keys: removing the last active non-Client-derived owner authentication key is also
  forbidden, so every Client remains independently revocable. Explicitly Client-derived keys are
  rotated/revoked through their Client lifecycle, not `RemovePrincipalKey`. Both ordinary key
  operations emit audit events (key fingerprints only, never key material).
- **Disable.** `DisablePrincipal` immediately closes that principal's sessions (4004) and
  excludes it as a grantee (evaluations short-circuit to DENY (DEFAULT) after step 1);
  grant rows are preserved for audit.
- **Reserved arms (reserve shapes, don't build flows).** Multi-user (D2): `CreatePrincipal`
  declared with a request shape (`kind`, `display_name`, initial key), not served in v1.
  A reference Host internally mints a non-owner `HOSTED_AGENT` principal together with any
  Participant that may perform delegated/background work; this is not a public principal-creation
  path and creates no owner-equivalent trust floor.
  External agents (D5): `EXTERNAL_AGENT` principals bind to the reserved spec 01
  `AuthCredential` arm `ExternalAgentJoin` and receive grants through the identical model —
  nothing in the evaluation algorithm is single-user-shaped.

### 4.8 Audit (invariant 7 + spec 03)

- The grant audit stream is **lossless**, scope `host_uid`, seq assigned in the same
  durable write as the underlying state change or evaluation record (spec 03 §4.2.2). The
  reference host retains it in full; its profile forbids RETENTION gaps (spec 03 §4.4.4).
- MUST be emitted: every ordinary enforcement-point evaluation resulting in DENY or PROMPT (with
  full context and cause), every management caller-gate DENY/PROMPT refusal except the
  write-free `EvaluateGrant` caller refusal, as the `EvaluationDenied` form specified in §4.3,
  every `PromptResolved`, every grant create/update/revoke/expiry,
  every autonomy start/end/material-deviation prompt, and every principal lifecycle transition
  (§3.3). Dry-runs and ordinary ALLOW evaluations are exempt; delegated effects remain attributable
  through their Dispatch/WorkItem/session/lease records.
- `ListGrantAudit` serves the same records as a query surface: cursor pagination, filters
  (kind, principal, capability, time range), and `as_of_seq` (spec 03 H2) enabling the
  gap-free snapshot-then-subscribe cold start (spec 03 §4.6). Reading it is gated by
  `core.grants/1` at read and SHOULD be granted narrowly to non-owner principals.

`ListGrantAudit.kinds = []` means all fifteen concrete kinds. `UNSPECIFIED`, unknown, and
duplicate kinds are invalid. Kinds OR-compose; kind, principal, capability, and time dimensions
AND-compose. `principal_uid` is the semantic subject, not `actor_principal_uid`: evaluation
events name `context.principal_uid`; Grant lifecycle events name `grant.principal_uid`;
Principal lifecycle events name their target; autonomy start/end/activity events name the
delegate. `PromptResolved` inherits the originating Grant context principal or autonomy delegate,
and `AutonomyDeviationPrompted` inherits its referenced autonomy Ask's delegate. An actor who is
not also the subject does not match this filter; any future actor query requires a distinct field.

`capability` is an exact, case-sensitive registry-name membership filter. Evaluation and Grant
lifecycle events name their context/Grant capability. Autonomy start/end/activity records name
every distinct capability allowance in the retained session envelope. Grant prompt resolution
inherits the originating Grant Ask capability; autonomy prompt resolution and deviation prompting
inherit the union of allowance capabilities across the originating approval variants. Principal
lifecycle events name none.

`occurred_at` is exactly the retained Grant-audit envelope's `emitted_at`.
`occurred_from_at` is inclusive and `occurred_before_at` is exclusive; both timestamps must be
valid and `from >= before` is invalid. Query order is Grant-audit `seq` ascending, independent of
timestamp, and the cursor seek is exclusive. The first page captures the full unfiltered
Grant-audit high-water `S` in the same read transaction; every page returns that `S` as
`as_of_seq`, including filtered or empty pages, and selects only immutable records with
`seq <= S`. A cursor is confidential and authenticated and binds the authenticated Principal,
negotiated revision, normalized filters, `S`, and the last returned sequence. Every continuation
reauthorizes Host-wide `core.grants/1` read; the cursor conveys no authority. This request has no
Space coordinate. A query implementation MUST use an indexed bounded projection for all filters,
select at most `limit + 1` rows before canonical record decoding, and prove that projection is an
exact derivative of the retained lossless stream.

### 4.9 Autonomy sessions, mission approval, and deviation handling

1. **Proposal, not execution.** The Concierge/reasoner may produce only typed outcomes: answer,
   navigate/summarize, clarify, create a Turn, propose a Dispatch/WorkItem, raise an Ask, or report
   progress. It cannot call the Worker/Control broker, mint grants/leases, answer its own Ask, or
   disable audit/security. The local client may perform an explicit immediate human command as the
   human; unattended follow-up MUST use the dedicated non-owner delegate principal/participant.
2. **One exact mission Ask.** The Host raises one `ASK_KIND_APPROVAL` carrying
   `ApprovalDetail.autonomy`. Every non-deny Ask option MUST map one-to-one to an
   `AutonomyApprovalVariant`; options such as allow once/mission/Space/always-within-policy are
   legal only when each displays and binds a separately bounded envelope. “Always” means the
   displayed policy/expiry, never an unbounded or immortal grant. The human sees goal, delegate,
   Space/Thread, capabilities/scopes, paths, recipients/services, network, execution profile,
   named irreversible effects, budget, its exact revision/window/effective caps, and expiry before
   answering.
3. **Creation is atomic.** A valid initial approval (no `supersedes_autonomy_session_uid`)
   atomically resolves the Ask, mints the
   `AutonomySession`, creates/references the minimum expiring ordinary Grants needed by the
   delegate, and emits `AutonomySessionStarted` plus `PromptResolved`. There is no create RPC or
   alternate approval channel. Expiry is mandatory and MUST NOT outlive any authorizing grant,
   budget, pairing, or policy ceiling.
   Lease admission does not create or repair this state. It reads one serializable, current
   authority view and binds an immutable per-lease snapshot containing canonical session/envelope
   and live Grant digests plus the resolver's complete security/registry evaluation revision.
   `ExecutionLease.autonomy_envelope_sha256` is SHA-256 of deterministic canonical-proto
   `AutonomyEnvelope` bytes. The lease's authorizing Grant list is exact, duplicate-free, covered
   by `AutonomySession.grant_uids`, and each Grant must remain live and covering through lease
   expiry. Missing storage/resolver support means autonomy-tagged issuance is denied; it never
   enables a fixture, create RPC, or alternate approval path.
4. **Mode is policy, not privilege.** `BALANCED` is the default preset: reversible in-envelope work
   proceeds and named external/irreversible effects proceed only if explicitly present.
   `FULL` may select a broader displayed envelope and fewer checkpoints, but obeys the same hard
   blocks, OS consent, grant intersection, time/budget limits, audit, and deviation rules. Neither
   mode permits self-expansion, credential disclosure, silent publication to a new audience, or
   weakening the security profile.
5. **Material deviation.** The Host pauses before a new recipient/service/network domain/path,
   credential class, capability/level, stronger execution/computer-control profile, increased
   budget/duration/dispatch count, a widened/replaced/archived/rolled budget binding,
   reversible→irreversible transition, publication beyond the
   named audience, or changed mission digest. It raises one amended mission Ask; no effect occurs
   until approved. Equivalent concurrent deviations reuse one pending Ask keyed by
   `(autonomy_session_uid, capability, scope, target/effect refs, context_hash)`, where
   `context_hash` is the canonical-proto SHA-256 of the proposed delta. Tool-loop repetition inside
   an unchanged envelope MUST NOT re-prompt. The amended Ask's `AutonomyApproval` MUST name the
   active session in `supersedes_autonomy_session_uid`. Approval atomically mints a successor
   `AutonomySession` with `predecessor_autonomy_session_uid`, marks the predecessor
   `SUPERSEDED`, invalidates its leases, transitions/replaces session-created Grants, resolves the
   Ask, and emits the old ended/new started audit facts. No in-place envelope or mission mutation is
   legal; denial/expiry leaves the predecessor active under its unchanged envelope. The approved
   budget binding is the component-wise minimum of the displayed snapshot and current live Budget;
   later Budget expansion never widens a session. Any widening follows this successor flow.
6. **Stop and expiry.** `RevokeAutonomySession` is idempotent and immediately prevents new work,
   revokes/expires session-created grants, cancels queued work where safe, signals running work to
   stop, and invalidates all outstanding leases. Completed ledger/audit facts remain immutable.
   Idle timeout and `expires_at` take the same path. The approved ACTIVE session snapshot,
   `AutonomySessionStarted`, approval lineage, and per-lease authority snapshots remain immutable
   historical authority. A separate current liveness projection carries `state`,
   `last_activity_at`, the effective deadline, and terminal fields; lease admission, native
   generation allocation, consumption, and point-of-effect validation MUST require both the exact
   immutable start authority and current ACTIVE liveness in one serialized read.

   Explicit Stop authorization is decided inside that same durable write transaction. An active
   HUMAN participant admitted to the session's Space whose Principal equals immutable
   `authorizing_principal_uid` bypasses Grant evaluation for that session; the exception is
   Principal-wide rather than bound to the original answering Participant. It also permits exact
   replay and a fresh idempotent read of that Principal's already-terminal session without a new
   effect. Every other caller, including every replay, is re-evaluated against current Host-wide
   `core.grants/1` WRITE authority. A missing target is disclosed only after that Host-wide
   authorization succeeds; a non-self caller without authority receives the ordinary denial
   result independent of whether the target exists. Capability admission and request-shape
   validation still precede target inspection. The mutation response itself, every retained
   version, and every legal future terminal version MUST be admitted under the negotiated response
   frame limit before authority can become live.

   Stop and expiry share one immediate batch-cutoff transaction. At equality a due absolute or
   idle deadline wins over a concurrent explicit Stop and produces unattributed `EXPIRED` truth.
   Otherwise explicit Stop produces actor-attributed `REVOKED` truth. The transaction fences every
   current `ISSUED` or `CONSUMED` lease for the session before returning, including exact
   generation-bound interruption or teardown truth, and leaves `COMPLETED` and already-terminal
   leases unchanged. It also revokes or expires only Grants whose session link records them as
   session-created; referenced Grants remain byte-identical. Grant terminal events are appended in
   UTF-8 `grant_uid` order, followed by one `AutonomySessionEnded` full terminal snapshot. Native
   teardown and Worker interruption delivery occur only after commit and retry from durable exact
   generation/control bytes after restart.

   For an `ISSUED` lease with an allocated Worker generation, the coordinator MUST publish the
   exact branded generation-teardown attempt as that live generation's physical-cleanup owner
   before the native operation can unwind a blocked start. A generic abort may begin only after
   that branded attempt has fully failed. A valid branded proof permanently suppresses generic
   abort for the generation even if the following durable receipt confirmation fails; that
   confirmation failure leaves the immutable teardown request pending for exact retry and cannot
   be replaced by an abort receipt.

   An `ISSUED` recovery successor is part of this same all-or-nothing batch only after spec 05's
   combined predecessor-cleanup proof is durable. The batch reuses the proof-bound recovery
   cancellation transaction rather than fabricating an `ExecutionLeaseInterruption`: explicit Stop
   records actor-attributed canonical v1 `REVOKED/autonomy_stopped` truth, while expiry records
   participant-free system-attributed canonical v2 `EXPIRED/lease_expired` truth. The ending
   witness binds both the cancellation-request digest and cleanup-proof digest. Any missing proof
   aborts the complete session/Grant/lease transaction. A pre-consume successor generation uses the
   exact stored operation-16 tuple after commit and after restart; no Worker acknowledgement is
   created or required.

   Non-agent execution purposes become members of the universal batch only with spec 08's real
   WorkItem/WorkAttempt/Bridge ownership, issuers, purpose-specific terminal state, and ending
   witnesses. An implementation that has not supplied those records MUST fail such a batch closed;
   it MUST NOT fabricate AgentSession/Dispatch/Turn ownership or advertise universal Stop.

   A successful lease consume and each newly accepted delegated part progress or usage occurrence
   advance `last_activity_at` monotonically; exact replay does not. A heartbeat advances the
   component progress head but, per spec 05, mutates no ledger or autonomy liveness state. Ordinary
   positive-delta `ReportUsage` advances once; post-revocation settlement and provider
   reconciliation do not. When completion freshly accepts previously unreported nonzero usage
   because structured `ReportUsage` was not required, that completion transaction advances once.
   Before idle timeout can be advertised, every such transition MUST append one full-snapshot
   `AutonomySessionActivityRecorded` on the Host Grant-audit sequence, close/open the session
   version at that same sequence, and bind an immutable canonical source witness. An activity
   accepted strictly before its current effective deadline wins serialization; equality or later
   cannot refresh authority. `last_activity_at` is the monotonic maximum of the prior value and the
   trusted post-serialization acceptance time, and the effective idle deadline never exceeds the
   immutable absolute expiry. These rules make `ListAutonomySessions(as_of_seq)` reducible from
   Grant-audit events alone. Creation is not silently treated as perpetual activity.
   `GRANT_AUDIT_KIND_AUTONOMY_SESSION_ACTIVITY_RECORDED = 15` names this
   filterable audit kind. A storage migration that encounters accepted autonomy activity predating
   this sequencing law MUST fail closed rather than fabricate an order, acceptance time, or idle
   extension.

   The version projection is itself audited in both directions: every start, activity, and end
   event has exactly one matching version transition, and every transition has its exact event.
   A terminal version is reconstructed from the immediately preceding ACTIVE version by changing
   only `state`, `ended_at`, and the permitted actor field. Reads do not materialize wall-clock
   expiry; an expiry becomes visible only when its terminal transaction appends the audited
   version.

   The Mac/iPhone/Watch surfaces MUST show active sessions and provide Stop; loss of all eligible
   authorizing devices does not extend a session.
7. **User-presence assertion.** When policy requires step-up, `AutonomyAnswerDetail` MUST carry a
   fresh `UserPresenceAssertion` whose `ApprovalStatement.purpose` is `AUTONOMY` and whose subject
   digest covers the canonical complete pending `AutonomyApproval` (including the exact displayed
   `mission_summary`, mission digest, delegate, Space/Thread, variants, challenge, and optional
   predecessor) plus the selected `AutonomyApprovalVariant` and option. The common statement binds Host, Client,
   Principal, Ask, selected option, challenge, and validity window. The Host verifies the signature
   against the authenticated paired Client's purpose-tagged approval key, freshness, nonce
   uniqueness, and exact digest before creating authority. A replay, stale assertion, wrong Client,
   option/digest, or revoked Client fails closed. The Host stamps `authorization_method_ref` from
   trusted key/policy metadata and stores only the assertion digest; clients cannot claim “Face ID”
   on the wire.
   When the envelope names a Budget, the selected variant MUST carry the exact
   `ApprovedBudgetBinding`; it is displayed, included in the variant/envelope digest and common
   approval subject digest, and copied byte-for-byte to the resulting AutonomySession. A Host MUST
   NOT derive a wider binding after signature verification.
   The cross-language subject digest is frozen as:

   ```
   autonomy_subject_sha256 =
     SHA-256("spaces.v1/autonomy-approval-subject/1" || 0x00 ||
             uint64_be(len(canonical_proto(AutonomyApproval))) ||
             canonical_proto(AutonomyApproval) ||
             uint64_be(len(canonical_proto(AutonomyApprovalVariant))) ||
             canonical_proto(AutonomyApprovalVariant) ||
             uint64_be(len(utf8(selected_option_key))) ||
             utf8(selected_option_key))
   ```

   Lengths are byte lengths. Unknown protobuf fields are rejected by canonical encoding. The
   selected variant MUST be the exact element of the persisted approval whose `option_key` equals
   the outer selected option. For the initial Host profile, the sole non-approving option key is
   `deny`; it has no variant, carries no `AutonomyAnswerDetail`, and cannot create Grants or a
   session. Every other option has exactly one variant.
   Required Grant selection is deterministic: require a duplicate-free canonical set of exact
   `(capability, maximum_level, canonical_scope)` requirements; for each requirement in canonical
   byte order, reuse the lexicographically smallest live covering ALLOW Grant that remains valid
   through session expiry, otherwise create an exact session-owned Grant. Approval never widens an
   unrelated existing Grant. Grant audit order is created/updated Grants in `grant_uid` order,
   `AutonomySessionStarted`, then `PromptResolved`; the Space-ledger and Grant-audit sequences are
   independent but commit atomically.
8. **Apple step-up.** Under `spaces.apple-security/1`, the approval key SHOULD be Secure Enclave
   P-256 with signing use gated by current biometry/user presence. Mac uses Touch ID or device-owner
   authentication; iPhone uses Face ID/Touch ID or device-owner authentication. A local
   `LAContext` Boolean is not transferable proof—the gated key signs the exact assertion. Changing
   the enrolled biometric set invalidates keys protected with the current-biometry policy and
   requires re-registration. Watch may hand off high-risk approval but is not itself treated as
   Face ID/Touch ID proof. LocalAuthentication cannot substitute for TCC, security-scoped file
   selection, ScreenCaptureKit pickers, or System Settings authorization.

## 5. Conformance checklist

Executable against a black-box endpoint (charter invariant 11).

The generated-contract phase supplies a deterministic TypeScript oracle for G1–G15 plus a shared
canonical P-256 approval vector verified by TypeScript and Swift. This proves wire shape,
cross-language signature parity, ordering, and state-machine expectations; it does **not** mark the
black-box checklist complete. In particular G11's signed-component, LocalAuthentication, sandbox,
lease, and process-isolation evidence remains in the physical Apple-profile acceptance gate.

- [ ] G1. **Identical-decision determinism:** two independent host instances with the same
      profile, registry, grant table, and clock return byte-identical `EvaluateGrantResponse`
      over a fuzzed corpus of ≥ 10⁴ contexts covering every §4.2 step, scope kind, level
      boundary, participant narrowing, and tie-break.
- [ ] G2. **Hard-block cannot be granted; owner bounds:** `CreateGrant` for a hard-blocked
      capability fails `FAILED_PRECONDITION`; a pre-seeded table row for it still evaluates
      DENY (HARD_BLOCKED); the local owner is allowed at step 2 for an ungranted capability
      but denied for a hard-blocked one — pinning the step order 1 → 2.
- [ ] G3. **Default deny:** with an empty grant table, every non-owner evaluation returns
      DENY (DEFAULT) or PROMPT — exactly per the registry's `default_decision` — never ALLOW.
- [ ] G4. **Deny beats allow; level order:** with a scoped ALLOW and a broader DENY both
      live, evaluation returns DENY (EXPLICIT); revoking the DENY restores ALLOW within
      scope. ALLOW at write satisfies read/write, not execute; DENY at read denies execute.
- [ ] G5. **Expiry & revocation:** a grant with `expires_at = now + 2 s` allows before and
      is dead after; exactly one `GrantExpired` event is emitted; post-expiry evaluation
      equals the no-grant baseline (G3). Revoking between two evaluations flips the second;
      the row survives as a tombstone, never re-minted.
- [ ] G6. **Prompt flow:** a step-5 evaluation raises exactly one Ask; a duplicate attempt
      reuses it; each `GrantAskAnswer.choice` produces exactly the §4.5 table effect
      (ALLOW_ONCE leaves the table unchanged and authorizes exactly one retry of the already
      pending logical action; after that consumption, a fresh logical action re-prompts;
      DENY_ALWAYS creates a DENY grant, a re-attempt returns DENY (EXPLICIT) with no new Ask);
      Ask expiry
      resolves DENY.
- [ ] G7. **Audit completeness:** for a scripted session (N denies, M prompts + answers,
      one create/update/revoke/expiry each, one key add/remove), the audit stream holds
      exactly one typed event per fact, in seq order, resumable across a host restart
      (spec 03 C3); `ListGrantAudit` returns the same records with a valid `as_of_seq`.
- [ ] G8. **Two-layer separation and non-prompting management gates:** a session without
      `core.grants` gets `CAPABILITY_UNAVAILABLE` on GrantService methods (no evaluation,
      nothing audited); a session with it but without source-backed ALLOW gets
      `PERMISSION_DENIED` with a decodable `GrantDenial` detail and no Ask/suspension. Raw
      DENY preserves its actual cause; raw PROMPT returns `decision: PROMPT`,
      `deny_cause: UNSPECIFIED`, no `ask_uid`, and is recorded as `EvaluationDenied`. The
      owner exception and an authorized non-owner both succeed. `EvaluateGrant` caller refusal
      is write-free and emits no audit; an allowed dry-run remains pure.
- [ ] G9. **Dry-run purity:** `EvaluateGrant` returns the enforcement decision but creates
      no Ask and emits no audit event.
- [ ] G10. **Principal lifecycle:** removing an in-use key closes that session 4004 within
      the ping interval; disabling a principal closes its sessions and flips its
      evaluations to DENY; the local owner's last key and the owner principal itself are
      protected (`FAILED_PRECONDITION`).
- [ ] G11. **Apple profile (when advertised):** inspect signed release components and runtime
      state to prove Secure Enclave P-256 preference, Keychain/LARightStore secret placement,
      protected App Group storage plus encrypted sensitive content, peer/launch/library constraints,
      sandboxed UI/Intelligence, the sandboxed-Host attempt or recorded narrow fallback,
      LocalAuthentication on the high-risk approval corpus, Host/Worker/Intelligence/Control
      separation, lease replay rejection, grant-revocation invalidation, and absent ambient Worker
      database/Space access. A failed or cancelled OS authentication creates no grant and records
      no false authorization evidence.
- [ ] G12. **Scoped autonomy intersection:** approve a balanced mission for a dedicated non-owner
      delegate and prove in-envelope work succeeds only where both live Grants and the envelope
      allow it. Owner bypass does not widen the envelope. Out-of-scope capability/path/recipient/
      service/network/effect/budget/time/profile changes pause before effects and reuse one
      material-deviation Ask; repeated tool calls inside the unchanged envelope do not re-prompt.
- [ ] G13. **Full is bounded and stoppable:** a full-autonomy session still has mandatory expiry,
      exact scope, named effects, budget/profile constraints, and no self-expansion/security-disable
      path. Stop from Mac and paired iPhone is idempotent, visible on Watch, prevents new work,
      revokes session Grants, and invalidates unused leases while preserving completed audit facts.
- [ ] G14. **User-presence assertion:** on the Apple profile, verify Host-local Touch ID through the
      distinct local proof path and paired-iPhone Face ID/Touch ID through a purpose-tagged,
      user-presence-gated approval key. Grant and autonomy statements bind exact
      Host/Client/Principal/Ask/option/subject/challenge/validity data. Wrong-Client, wrong-purpose,
      wrong-option, altered subject, replayed, stale, biometry-set-invalidated, and revoked-Client
      proofs fail closed. No raw signature/biometric data enters the Space ledger; a Boolean-only
      remote claim never passes.
- [ ] G15. **Deviation replacement:** an amended Ask names its active predecessor and signs the
      complete displayed mission summary/approval plus selected variant. Approval atomically marks
      the predecessor `SUPERSEDED`, invalidates predecessor leases, transitions its temporary
      Grants, and starts one linked successor; denial/expiry mutates none of that authority.

## 6. Disposition matrix (charter traceability rule)

### 6.1 The fiction: `capability_service.proto` + `capability_types.proto`

| v2 element | Disposition | Reason / destination |
|---|---|---|
| `CapabilityService` (5 RPCs, `capability_service.proto:8–14`) | **drop** | Never implemented: generated code imported by zero runtime files, no handler routes. `Propose/Approve/Reject` survive *conceptually* as the prompt flow (§4.5) — the "proposal" is a real attempted action, the approval an Ask answer. `List/GetCapability` → spec 01 discovery + `ListGrants`. |
| per-message `api_version` (all 10 messages) | **drop** | invariant 2 (handshake negotiation) |
| `CapabilityManifest` (name/version/tags/`input_schema` Struct) | **drop** | tool/skill manifests are the spec 05 MCP/integration surface, not the security model; untyped Struct schema violates invariant 4 |
| `CapabilityScope{space_template_id, agent_ids}` | **redesign** | → `GrantScope` (space/terminal/path/host-wide) + `Grant.participant_uid` (agents are participants, spec 02) |
| `CapabilityRecord.approval_status` / `approved_by` / `rejection_reason` | **redesign** | → `Grant.decision` + `created_by_principal_uid` + `reason`; the pending state is the Ask, not a record status |

### 6.2 `security_types.proto`

| v2 element | Disposition | Reason / destination |
|---|---|---|
| `SecurityVerdict` (ALLOW/DENY/ASK_HUMAN/LOG_ONLY) | **redesign** | → `GrantDecision` (ALLOW/PROMPT/DENY). LOG_ONLY dropped: deny/prompt auditing is unconditional (§4.8); allow-auditing is host configuration, not a per-rule outcome |
| `TrustLevel` | **drop (v1)** | content-provenance labeling; revisit with spec 11 if cross-space taint tracking ships |
| `AgentSecurityScope.allowed_capabilities` / `.filesystem_scope` | **redesign** | → participant-scoped grants (`Grant.participant_uid`); → `GrantScope.path_prefix` with defined matching (§4.2) — was `""`/`"/"`/path with no semantics |
| `AgentSecurityScope.allow_network/allow_shell/command_allowlist` | **redesign** | → grantable `host.*` capabilities declared by spec 05 (command allowlists are a spec 05 enforcement-point detail) |
| `AgentSecurityScope.max_tokens_per_turn/max_tool_calls_per_turn/require_output_review` | **redesign** | caps → budgets, spec 10 (charter P3, the §2.3 seam); output review → supervised checkpoints as Asks, spec 06/08 |
| `SecurityPolicy.default_permission_mode/out_of_scope_verdict` | **drop** | the algorithm (§4.2) is the only out-of-scope behavior; per-space verdict knobs would break G1 determinism |
| `SecurityPolicy` remaining fields (`audit_capability_invocations`, `redaction_mode`, `max_call_depth`, `cross_space_requires_approval`, `inspect_agent_output`) | **carry (weakened) / redesign** | deny/prompt audit mandatory (§4.8), allow-audit + redaction host config; call depth → spec 04/05 dispatch limits; cross-space access is what space-scoped grants express; output inspection → spec 05 |

### 6.3 The real TS engine → wire names

| v2 (TypeScript, enforced) | v3 |
|---|---|
| `CapabilityLevel` `none\|read\|write\|execute` (`types.ts:3`) | `GrantLevel` enum; `none` = absence, not a value |
| `CapabilityDecision` `allow\|prompt\|deny` (`types.ts:5`) | `GrantDecision` |
| `GatewayCoreProfileId` `embedded\|external` + `hardBlockedCapabilities` (`types.ts:1,20`) | `SecurityProfile.profile_ref` `sandboxed\|unrestricted` + `hard_blocked_capabilities` |
| `defaultAction: "deny"` (`types.ts:35`) | §4.2 step 6 + registry `default_decision` |
| capability id with level suffix (`files.write`, `invocation.ts:58`) | `Grant.capability` + `Grant.level` — level is a field (§4.1) |
| operation→level inference heuristics (`invocation.ts:3–38`) | **drop** — every enforcement point declares its level explicitly |
| grant row `(principal_id, device_id, capability_id)`, `"*"` wildcard, upsert-on-conflict (`gateway-capability-grants.ts:53,75`) | `Grant{principal_uid, capability, scope}` + natural-key upsert/`GrantUpdated` (§4.4); **device dimension dropped** — grants attach to principals, not installations (client identity is session metadata, spec 01/09); wildcard → `GrantScope.host_wide` |
| `grantedBy/grantedAt/expiresAt/revokedAt/reason/source` | `created_by_principal_uid/created_at/expires_at/revoked_at/reason` (N6 Timestamps); `source` dropped — provenance is the audit stream |
| owner bypass (`evaluator.ts:83–90`) | §4.2 step 2, normative, D2-flagged |
| guest presets / space-sharing modes (`evaluator.ts:92–116`) | **redesign** → per-principal space-scoped grants when multi-user ships (D2); presets were a stopgap for the missing principal dimension |
| `access_grants` + `tool_approval_grants` (`time_window\|durable`) — the parallel stores | **redesign** — unified into Grant; tool capabilities are registry names (spec 05); modes → `expires_at` present/absent; `once` → no-persistence (§4.5) |
| WS strings `gateway.list/grant/revoke_capability` (`message-types.ts:128–130`), `tool.list_grants/revoke_grant` (`:98–99`) | `GrantService` generated RPCs |
| `TRACE_EVENT_TYPE_CAPABILITY_CHECK_FAILED/_APPROVAL_CHANGED/SECURITY_*` Structs (`event_stream.proto:28–57`) | typed `GrantAuditEvent` arms on the lossless audit stream (§3.3) |
| hand-mirrored `core/src/security/types.ts` + `security-middleware.ts` | **drop** — hand mirrors banned (invariant 1); secrets scanning is host-internal hygiene, not protocol |

*End of draft. Review cycle: one pass with the user, then versioned (charter §9.3).*
