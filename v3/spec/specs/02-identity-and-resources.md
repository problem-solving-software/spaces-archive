<!-- planning_classification: reference -->
<!-- planning_last_reviewed: 2026-07-14 -->

> **DRAFT — spec 02 of the Spaceskit protocol rewrite. Not yet reviewed. Binding once it passes
> its review cycle per CHARTER.md §9.3. Normative keywords (MUST/SHOULD/MAY) per RFC 2119.**

# Spec 02 — Identity & Resources

Every entity in the protocol gets exactly one globally unique identifier, minted once, named the
same way everywhere. This spec defines the uid format, the naming law that all other specs cite,
the entity catalog with its prefix registry, the core `Space` and `Participant` records, and the
disposition of every identifier-like field in spaceskit.v2.

Charter invariants implemented here: **#6** (one identity scheme) and **#12** (sentinel hygiene),
plus decisions **D2** (principal reserved) and **D5** (participant model).

---

## 1. Motivation: the v2 identity chaos

All findings verified against `proto/proto/spaceskit/v2/` on 2026-07-07.

**The gateway instance has five names.** The single most important entity in the system — the
daemon you are talking to — is called:

| v2 field | Where |
|---|---|
| `resource_id` | `space_types.proto` (SpaceState.resource_id = 3), `health_service.proto` (CheckHealthResponse.resource_id = 3, GetResourceUsageResponse), `experience_service.proto` (ListExperiencesRequest, "Filter by resource (gateway instance)"), `sync_service.proto` (AnnounceRequest/Response), `sync_types.proto` (SyncResourceRef.resource_id, comment: "Which gateway it belongs to") |
| `gateway_id` | `common.proto` (AppNavigateEvent.gateway_id = 2), `scheduler_service.proto` (ListSchedulerJobsRequest.gateway_id = 3), `gateway_admin_messages.proto` |
| `gateway_uuid` | `health_service.proto` (CheckHealthResponse.gateway_uuid = 11, "Immutable gateway UUID"), `gateway_admin_messages.proto` (FactoryResetGatewayResponse carries **both** `gateway_id` and `gateway_uuid`) |
| `target_gateway_id` | `concierge_call_service.proto` (fields 8 and 5 in two messages) |
| `peer_id` | `sync_service.proto` (Announce, QueryResources, PullResources, SyncProvenance) |

**`resource_id` also means something else entirely.** In `space_types.proto`,
`SpaceResource.resource_id = 1` identifies a folder/URL attachment on a space. So the same field
name means "the daemon" in five files and "an attached folder" in a sixth. Worst case:
`sync_types.proto` `SyncResourceRef` has `resource_id` ("which gateway") *next to* a bare `id`
("the skill/action/experience/profile ID") — two anonymous identifiers in one three-field message.

**Spaces have dual ids, used inconsistently.** `SpaceState` carries both `space_id = 2`
("Unique within a single gateway namespace... clients MUST treat (gateway, space_id) as the
stable composite identifier") and `space_uid = 21` ("Immutable UUID used as globally stable
space identity"). The split leaks everywhere: `space_id` appears 94 times across the protos,
`space_uid` 7 times, with no rule for which RPC takes which. `CancelTurn`
(`coordinator_service.proto:99`) takes **only** `space_uid`; nearly every other space RPC takes
**only** `space_id`. A client canceling a turn must hold both keys for the same space and know
which RPC wants which. `space_collaboration_messages.proto` requests carry both
(`existing_space_id` + `existing_space_uid`) because the author couldn't know either.

The cost is not aesthetic. Every hand-written mapping between these names is a place for the
host, the TS SDK, and the Swift SDK to disagree — and v2's SDKs were hand-mirrored (charter
invariant #1's failure evidence). v3 fixes this by construction: one scheme, one name, enforced
by lint.

---

## 2. The uid scheme

### 2.1 Format

Every protocol-minted identifier is a **typed-prefix uid**:

```
<prefix> "_" <uuidv7-hex>

spc_018f4a2b7c3e7d90a1b2c3d4e5f60718
trn_018f4a2c01a37e01890a1b2c3d4e5f60
```

- `<prefix>`: 2–4 lowercase ASCII letters from the prefix registry (§4). Exactly one prefix per
  entity kind, protocol-wide.
- `_`: literal separator.
- `<uuidv7-hex>`: a UUID version 7 (RFC 9562), encoded as 32 lowercase hex digits, no dashes.

Grammar (normative): `^[a-z]{2,4}_[0-9a-f]{32}$`, with the additional constraint that the
underlying 16 bytes form a valid UUIDv7 (version nibble `7`, variant bits `10`).

### 2.2 Why this format

- **UUIDv7** puts a 48-bit millisecond timestamp in the high bits: uids are lexicographically
  time-sortable as plain strings, index-friendly in SQLite (v2's ledger pain: random UUIDv4 keys
  fragment B-trees), and carry a free creation timestamp for debugging. 74 bits of randomness
  make collisions across independent hosts a non-issue — which is what lets us kill host-scoped
  ids entirely (§6).
- **Typed prefixes** make every log line, error message, and grep self-describing. `spc_018f…`
  in a stack trace tells you what it is without a schema. They also make a whole class of v2
  bugs mechanically impossible: passing a turn id where a space id is expected fails prefix
  validation at the boundary instead of returning someone else's data.
- **Lowercase hex, no dashes** rather than TypeID-style base32: considered and rejected. TypeID
  (prefix + Crockford-base32 UUIDv7) is 6 chars shorter, but requires a nonstandard alphabet
  implementation in every SDK; hex encoding of 16 bytes exists in every language's standard
  library, and the hex tail round-trips losslessly to native UUID types for storage. The charter
  demands implementability from the spec alone — zero-dependency wins over shorter.
- **No host component in the uid.** Ownership is a property resolved through the protocol
  (§6), not encoded in the identifier. Encoding the minting host would break export/import
  migration (charter D4) and paired-host handoff.

### 2.3 Minting rules

- Uids are minted exactly once, by the entity's owning host (§4), at creation. **Exception:
  connection-scoped correlation entities** (Frame `frm_…`, Request `req_…`, spec 01) are
  minted by their *sender* — they are ephemeral, never persisted as entities, and their
  uniqueness scope is the session, not the world (the uid format is kept for grep/sort
  uniformity, not for global identity).
- Uids are **immutable and never reused**, including after the entity is deleted.
- Generators MUST implement RFC 9562 monotonicity (counter/sub-millisecond method) per host,
  shared across all generator instances in one host process, and MUST NOT emit uids that sort
  before already-emitted ones under clock rollback — sortability is a promise, not a hope.
- Uniqueness is verified at every persistence boundary: a host-minted collision (astronomically
  unlikely, but specified) is resolved by regenerating before use; a *client-supplied* uid that
  collides with an existing entity on create-style RPCs yields `ALREADY_EXISTS`; sender-minted
  correlation uids (`frm_`/`req_`) that collide within a session yield `INVALID_ARGUMENT`
  (spec 01 §6.1).
- Clients MUST treat the hex tail as opaque. The only client-legal operations are: equality
  comparison, prefix validation, and lexicographic sort. Parsing the embedded timestamp for
  display is tolerated for diagnostics but MUST NOT drive protocol behavior — `created_at`
  fields are the source of truth for time.

---

## 3. The naming law

This table is law. Every other spec cites rules by number (e.g. "field names per 02-N3").
Violations are lint errors in CI, not review comments.

| # | Rule |
|---|---|
| **N1** | **One name per concept; one concept per name.** A concept has exactly one field name across the entire protocol, and a field name maps to exactly one concept. (Kills: five names for the host; `resource_id` meaning two things.) |
| **N2** | **Protocol uids end in `_uid`.** The unqualified reference to entity X is `x_uid` (e.g. `space_uid`). Additional references to the same entity kind in one message are role-prefixed: `<role>_<entity>_uid` (`reply_to_turn_uid`, `source_space_uid`, `target_agent_uid`, `peer_host_uid`). The bare field name `id` or `uid` is banned. |
| **N3** | **The suffix `_id` is banned** in v3 schemas. Anything that was `*_id` is either a `_uid` (protocol-minted), a `_ref` (N4), or gone. This makes v2 leftovers mechanically greppable. |
| **N4** | **Foreign identifiers end in `_ref`.** Identifiers minted outside the protocol (provider names, model names, APNS tokens, calendar ids) are opaque strings with the `_ref` suffix: `provider_ref`, `model_ref`, `push_token_ref`. Never `_uid` — they don't follow §2. |
| **N5** | **Opaque protocol tokens:** `idempotency_key` for dedup keys, `cursor` for pagination cursors (invariant #8), `*_token` for bearer credentials. These are not identities and never end in `_uid`. |
| **N6** | **Timestamps** are `google.protobuf.Timestamp`, named `*_at` (`created_at`, `expires_at`). Raw epoch integers are banned. |
| **N7** | **Durations** are integers with a mandatory unit suffix: `_ms` (default) or `_seconds` (only for human-configured coarse intervals). A field name with a duration value and no unit suffix is a lint error. One unit per field family — never `timeout_ms` in one message and `timeout_seconds` in another for the same concept. |
| **N8** | **Quantities:** counts end in `_count`, byte sizes in `_bytes`. |
| **N9** | **No sentinel values that collide with proto3 defaults.** Absence is expressed with `optional` (field presence), never `-1`, `0`-means-unset, or `""`-means-unset. (Kills v2's `option_index = -1`.) |
| **N10** | **Enums are proto enums** with a `*_UNSPECIFIED = 0` zero value and type-prefixed value names. Stringly-typed enums (`string type = 4; // "folder" or "url"`) are banned. |
| **N11** | **Booleans are positive polarity** (`enabled`, not `disabled`; `muted` is fine — it names a state, not a negation of one). |
| **N12** | **Names never encode representation.** No `_uuid`, `_str`, `_json` suffixes (kills `gateway_uuid`). The type lives in the schema; the name carries meaning. |
| **N13** | **Plural repeated fields** pluralize the full singular name: `skill_uids`, not `skill_uid_list` or `skills`. |
| **N14** | **Polymorphic references** — a field that may hold uids of several entity kinds (e.g. spec 03's `scope_uid`) uses `<role>_uid` and MUST document its closed set of accepted prefixes at the field; receivers validate against that set. Unbounded "any uid" fields are banned. |
| **N15** | **Registry-coded strings** — where a value set is open across profiles/extensions (spec 03's `StreamEnd.reason`, capability names, extension URIs), a string field MAY be used instead of an enum **iff** the owning spec maintains a value registry and the field is documented as registry-coded. Everything else falls under N10. |

---

## 4. Entity catalog & prefix registry

The identity-bearing entities of the coordination core and v1 profiles. **Owner** = the host
that mints the uid and is authoritative for the entity's state. **Lifecycle** = when the uid is
created and whether the entity is mutable/immutable/deletable.

| Entity | Prefix | Owner (minter) | Lifecycle | Definition |
|---|---|---|---|---|
| **Host** | `host` | itself, at first boot | Permanent; uid changes only on factory reset (a reset host is a *new* host); signing keys may rotate without changing the uid | The daemon owning spaces, ledger, agents, grants, plus the core algorithm-agile signing identity defined by spec 01 §5.3.1 — v2's "gateway". |
| **Client** | `clt` | the host, at client registration | Permanent per app installation; revocable | An installed app/CLI instance speaking the protocol to a host (v2's "device"). Sessions (spec 01) are ephemeral; the Client persists across them. |
| **Participant** | `prt` | the host owning the space memberships | Created on first join; never deleted (turns reference it forever), only deactivated | Anyone in the room. `kind` is `human \| hosted_agent \| external_agent` (charter D5). **This spec owns the Participant definition** — see §5.3. |
| **Space** | `spc` | the host that creates it | Created explicitly; archivable; deletable only after archive (tombstoned — the uid is never reused) | A workspace + conversation container. One `space_uid` is the ONLY space key (charter §2). |
| **Thread** | `thr` | the host owning its Space | Default created atomically with a Space; later Threads explicit; resolvable/archivable; never hard-deleted in v1 | A durable human-visible goal/work lane inside one Space. Turns and Dispatches belong to exactly one Thread. |
| **Agent** | `agt` | the hosting host | Created by configuration; deletable (tombstoned) | A dispatchable worker; in v1 host-executed, bound to a provider runtime. |
| **Turn** | `trn` | the host owning the space's ledger | Immutable once final; never deleted | One attributed ledger entry in a Thread; optional reply edge via `reply_to_turn_uid`. |
| **Dispatch** | `dsp` | the host owning the space | Immutable record of one fan-out; never deleted | One Thread input fanned to N agents, with N-of-M status. |
| **Terminal** | `trm` | the executing host (spec 05 profile) | Created at PTY open; closed, then garbage-collectable | A PTY session owned by the host, streamable/drivable by capability-holding clients. |
| **Grant** | `grt` | the host enforcing it | Created by decision; expirable/revocable; audit trail immutable | A capability decision — level, principal, scope, expiry (spec 07). |
| **Artifact** | `art` | the host storing the content | Created by a turn or upload; content-addressable versions; deletable | A typed output/file in the space store, fetchable over the wire (spec 11). |
| **MemoryEntry** | `mem` | the host owning the space | Append-mostly; supersedable; deletable | One entry in the space-scoped memory store readable/writable by participants under grants (spec 11). |

**Reserved prefixes** (entities owned by other specs; registered here so the namespace stays
collision-free): `ses` Session (spec 01), `frm` Frame + `req` Request — sender-minted,
connection-scoped correlation ids (spec 01, §2.3 exception), `ask` Ask — the unified
human-interaction request replacing v2's three ask channels (spec 06), `pri` Principal —
the authenticated identity a session acts as (spec 01 handshake; always minted, even for the
v1 implicit local owner; multi-user semantics reserved per D2, spec 07), `ags` AgentSession +
`wco` WorkspaceCheckout + `exl` ExecutionLease (spec 05 execution profile), `prc`
PairingCeremony (spec 09), `wrk` WorkItem + `job` Schedule + `run`
WorkAttempt + `brg` Bridge (spec 08), `trf` Transfer — chunked content transfer (spec 11), `bgt` Budget —
space cost/budget entity (spec 10, reserved; referenced by spec 04's budget hook and
spec 06's `ASK_KIND_BUDGET`), `call` Voice call session (spec 12).
`obs` ObservedSession and `obr` ObservationSource — Host-minted external observation identities
(spec 06); neither is a Participant or execution lease.
`aut` AutonomySession — an expiring mission envelope that narrows grants for delegated work
(spec 07).

**Registry rules:** new entity kinds MUST register their prefix in this table via a change to
this spec — first come, first served, no duplicates, no semantic reuse of retired prefixes.
Third-party extensions (invariant #10) MUST use a registered `x` + 3-letter prefix (e.g.
`xfoo_…`) and MUST NOT squat 2–4 letter core prefixes.

---

## 5. Semantics

### 5.1 Uniqueness and scope

- Every `*_uid` MUST be globally unique — across hosts, across time, across entity kinds.
  UUIDv7's construction provides this without coordination.
- **Everything client-visible is globally unique. Host-scoped identifiers are banned from the
  wire.** There are no composite keys: `(host, space_id)` addressing is dead. A client that
  holds a uid holds the complete name of the thing.
- Hosts MUST NOT expose internal database keys (rowids, sequence numbers) as identifiers on the
  wire. `seq` on streams (spec 03) is ordering state, not identity.

### 5.2 Addressing and references

- One entity refers to another **by uid only**, in a field named per N2. No embedded paths, no
  URLs-as-identity, no name-based references. Human-readable names (`space.name`) are display
  data and MUST NOT be used as keys.
- Receivers MUST validate the prefix of every incoming uid against the field's expected entity
  kind and reject mismatches with the standard error model (spec 01 registry code
  `INVALID_ARGUMENT`-class) — before any lookup.
- References MAY dangle (a turn referencing a deleted artifact). Hosts MUST preserve the
  reference and answer lookups with a `NOT_FOUND`-class error rather than rewriting history.
  Turns are immutable; their references are too.

#### 5.2.1 Space identity and lifecycle

The following messages are normative and are emitted unchanged into the `spaces.v1` schema.
Service methods that create, read, update, list, and delete these records are owned by spec 04.

```proto
enum SpaceStatus {
  SPACE_STATUS_UNSPECIFIED = 0;
  SPACE_STATUS_ACTIVE = 1;
  SPACE_STATUS_ARCHIVED = 2;
}

message Space {
  string space_uid = 1;
  string name = 2;
  SpaceStatus status = 3;
  string default_thread_uid = 4;
  string created_by_participant_uid = 5;
  google.protobuf.Timestamp created_at = 6;
  google.protobuf.Timestamp updated_at = 7;
  optional google.protobuf.Timestamp archived_at = 8;
}
```

- `space_uid` is the Space's only protocol identity. `name` is mutable display data and MUST NOT
  be used for lookup, deduplication, authorization, or filesystem naming.
- A newly created Space is `ACTIVE`; `archived_at` is absent. Archiving is the only live-record
  terminal transition: `ACTIVE -> ARCHIVED`. The host sets `archived_at` in the same mutation and
  rejects an attempted `ARCHIVED -> ACTIVE` transition with `FAILED_PRECONDITION`. Archived Spaces
  remain readable and bundle-exportable, and all contained Threads, Turns, Dispatches, Asks,
  artifacts, and audit references remain addressable until explicit deletion.
- Deletion is permitted only for an archived Space. It retires the live namespace and makes its
  contained records non-listable through ordinary Space APIs, while retaining the Space tombstone
  and every immutable history/security/audit fact required by the owning specs. The uid MUST never
  be re-minted or accepted by bundle import. `GetSpace` after deletion returns `NOT_FOUND`, without
  revealing whether the uid is tombstoned to an unauthorized caller.
- `created_by_participant_uid` is Host-stamped from the authenticated session's acting Participant;
  no create or update request may supply it. `default_thread_uid` is Host-minted and immutable.
  `created_at` is immutable; every successful rename/archive updates `updated_at`.

#### 5.2.2 Thread identity and containment

- Every Space MUST contain exactly one default Thread created atomically with the Space. Its
  display title defaults to the localized equivalent of “Main”; the wire carries ordinary title
  data and does not standardize a locale-specific literal. The Space record and create response
  MUST expose `default_thread_uid` so simple clients never need a discovery race. Threads MUST NOT
  be hard-deleted in v1; `RESOLVED` and `ARCHIVED` are the only removal-from-active-presentation
  states, and the default Thread remains addressable forever.
- Every Turn and Dispatch MUST carry both `space_uid` and `thread_uid`. The named Thread MUST
  belong to the named Space. A reply edge MUST reference a Turn in that same Thread; cross-Thread
  and cross-Space replies fail `INVALID_ARGUMENT`.
- A Thread is a user-facing coordination entity, not a provider session or git branch. Spec 05's
  AgentSession and WorkspaceCheckout MAY attach to a Thread but MUST NOT substitute their uids for
  `thread_uid` or determine ledger identity.
- Resolving or archiving a Thread affects presentation and default targeting only. Its Turns,
  Dispatches, Asks, artifacts, audit, and references remain addressable and immutable according to
  their owning specs. Grants remain Space-scoped in v1; Thread is not a new security boundary.

### 5.3 Participant (owned by this spec, per D5)

A **Participant** is an identity present in the room. Every turn, presence row, ask, and grant
is attributed to exactly one `participant_uid`.

```proto
enum ParticipantKind {
  PARTICIPANT_KIND_UNSPECIFIED = 0;
  PARTICIPANT_KIND_HUMAN = 1;
  PARTICIPANT_KIND_HOSTED_AGENT = 2;
  PARTICIPANT_KIND_EXTERNAL_AGENT = 3;
}

message Participant {
  string participant_uid = 1;
  ParticipantKind kind = 2;
  string display_name = 3;
  optional string agent_uid = 4;
  optional string principal_uid = 5;
  google.protobuf.Timestamp created_at = 6;
  optional google.protobuf.Timestamp deactivated_at = 7;
}
```

The message above is normative and is emitted unchanged into the `spaces.v1` schema. The
Space-scoped, paginated roster query is owned by spec 04. `deactivated_at` absence means active;
deactivation is terminal in v1 and does not remove the row from historical roster queries.

- `PARTICIPANT_KIND_UNSPECIFIED` is invalid on a stored or returned Participant. `display_name`
  MUST be non-empty display data and is never an identity or authorization key.
- `agent_uid` MUST be present iff `kind == PARTICIPANT_KIND_HOSTED_AGENT`; it MUST be absent for
  human and external-agent Participants. A delegated hosted-agent Participant additionally MUST
  carry `principal_uid` as specified below. The sole v1 human MAY omit `principal_uid`; paired
  deployments populate it per spec 09. Other principal-link requirements are owned by the future
  external-agent join profile rather than guessed here.

- `kind == HUMAN`: a person. In v1 single-user deployments there is exactly one active human
  participant per host, auto-created at host initialization. Multi-user arrives by populating
  `principal_uid` (D2), not by schema change. A Host advertising spec 09 pairing MUST populate the
  local human's `principal_uid` so every paired Client can bind unambiguously to that Principal and
  Participant.
- **Participant vs Principal** (cross-ref spec 01): a *Principal* is the authenticated
  identity a session acts as (authorization; spec 01 always mints one, even the v1 implicit
  local owner). A *Participant* is an identity present in a room (attribution). They are
  distinct entities; `Participant.principal_uid` is the link. V1 MAY leave it unset on the sole
  human participant, but delegated hosted-agent participants MUST populate it.
- **Principal — minimal v1 definition** (full multi-user lifecycle: spec 07): host-minted
  `pri_…`; owns trusted public keys, or for an internal hosted agent a Host-held runtime binding
  (spec 07 §4.7); exactly one **local-owner** principal exists in a v1 single-user deployment,
  minted at host initialization alongside the sole human participant. Adding a key to a
  principal requires an authenticated session of that principal or the bootstrap flow
  (spec 01 §5.3); revoking a key immediately invalidates sessions authenticated with it
  (spec 01 close 4004). Principals are never deleted, only disabled — grants and audit
  reference them forever.
- `kind == HOSTED_AGENT`: an agent executed by this host. `agent_uid` MUST be set. The
  Agent (configuration, runtime binding) and the Participant (identity in the ledger) are
  distinct entities: reconfiguring or rebinding an agent does not rewrite ledger attribution.
  A participant allowed to perform background/delegated work (including the Concierge delegate)
  MUST also carry its dedicated non-owner `principal_uid`; the Host mints that principal with the
  Agent/Participant and grants it only explicit authority (spec 07 §2.4/§4.9).
- `kind == EXTERNAL_AGENT`: an agent *not* executed by this host — a foreign framework process
  or a peer host's agent. v1 defines the kind and its attribution semantics but does not ship a
  join/handshake or Host-sync flow (charter D5: reserve, don't build). The rows remain reserved for
  a future negotiated profile; spec 09 remote-control pairing does not create external agents.
- Participants are never deleted — the ledger references them forever. Departure is
  `deactivated_at`.

### 5.4 Host identity and pairing

- A host mints its own `host_uid` at first initialization and persists it. It MUST survive
  restarts, upgrades, and data migrations. Factory reset mints a new `host_uid` — a reset host
  is a new host, and peers MUST treat it as such (no silent identity takeover).
- The Host also owns spec 01 §5.3.1's algorithm-agile signing identity. The uid names the Host, not
  one key: routine signing-key rotation preserves `host_uid`, while factory reset replaces both.
  A newly presented key never inherits trust from the stable uid without the applicable local or
  carrier-profile trust/continuity ceremony; spec 09 owns remote key carriage and pinning.
- In a paired deployment (spec 09), each host keeps its own `host_uid`; there is no shared or
  cluster identity in v1. Peers refer to each other as `peer_host_uid` (N2 role prefix) — the
  same uid namespace, not a separate "peer id" scheme. v2's `peer_id` / `resource_id` /
  `gateway_uuid` triple-bookkeeping for the same handshake is retired.
- A future negotiated Host-sync profile MUST preserve globally unique, location-free uids verbatim;
  it cannot introduce translation tables or a `(gateway, space_id)` composite. Spec 09 v1 does not
  define replication or Space ownership transfer.
- Every entity has exactly one **owning** host in v1: the minting host. Ownership transfer and
  non-owner mutation routing are reserved for that future Host-sync profile.
- A Watch companion is a transport-dependent spec-09 Client with its own `client_uid`, provenance
  key, relationship generation, and revocation. It is not a second Principal or Participant; Host
  audit records Watch origin separately from the transporting iPhone Client.

### 5.5 Requirements summary

- Hosts MUST mint all uids per §2 and MUST validate the grammar and prefix of every uid field
  on every request.
- Hosts and clients MUST NOT derive meaning from the hex tail beyond §2.3.
- All schemas MUST satisfy naming law N1–N15; conformance is mechanical (§6).
- Clients SHOULD sort by explicit timestamp fields, not uid order, when presenting to users
  (uid order is creation order at millisecond granularity; ties are unordered).

---

## 6. Conformance checklist

Machine-checkable; these become buf lint rules + conformance suite cases (charter invariant #11).

- [ ] Every identifier field name ends in `_uid`, `_ref`, `_key`, `_token`, or is `cursor` (N2–N5).
- [ ] No field named `id`, `uid`, or ending in `_id` or `_uuid` exists in any v3 schema (N2, N3, N12).
- [ ] Every `*_uid` value matches `^[a-z]{2,4}_[0-9a-f]{32}$` with valid UUIDv7 version/variant bits (§2.1).
- [ ] Every uid prefix in use appears in the §4 registry; no prefix maps to two entity kinds.
- [ ] Host rejects a syntactically valid uid with the wrong prefix for the field (e.g. `trn_…` passed as `space_uid`) with an `INVALID_ARGUMENT`-class error, before lookup.
- [ ] Host answers lookups of never-minted and deleted uids with `NOT_FOUND`-class errors; deleted uids are never re-minted (create 1000 entities, delete, create 1000 more, assert disjoint).
- [ ] No RPC or message carries two identifiers for the same entity (the dual-id test: create a space, walk every RPC response mentioning it, assert exactly one space key, `space_uid`).
- [ ] `host_uid` is identical across `/health`, handshake, and sync announce surfaces, and stable across restart; changes after factory reset.
- [ ] The current Host signing key resolves to the same `host_uid` across core surfaces; ordinary
      key rotation preserves the uid and factory reset changes both uid and key, per spec 01 §5.3.1.
- [ ] Every turn, presence row, ask, and grant carries a `participant_uid` resolving to a Participant with a valid `kind` (D5).
- [ ] Every returned `Space` is `ACTIVE` with absent `archived_at`, or `ARCHIVED` with present
      `archived_at`; `default_thread_uid` has prefix `thr_`, resolves inside that Space, and never
      changes. Creator/default-thread fields are absent from all client mutation inputs.
- [ ] Every returned `Participant` has a non-empty display name and non-`UNSPECIFIED` kind;
      `agent_uid` is present exactly for hosted agents, and deactivated Participants remain
      resolvable for historical attribution.
- [ ] Creating a Space atomically creates one default `thr_` Thread; every Turn/Dispatch resolves to
      a Thread in that Space; cross-Thread reply edges reject before any ledger write; no v1
      operation hard-deletes a Thread.
- [ ] No int64/int32 field whose name lacks `_ms`/`_seconds`/`_bytes`/`_count`/`seq` carries a time, size, or count value (N7, N8 — schema review gate).
- [ ] No field uses a default-colliding sentinel; all optionality is proto3 `optional` presence (N9 — lint: comment audit + fuzz zero-values through every RPC).

---

## 7. Disposition matrix — every v2 id-ish field → its single v3 name

Per charter §5 traceability: carry / rename / redesign / drop-with-reason. Role-prefixed and
plural variants follow their base field's disposition (`target_agent_id` → `target_agent_uid`,
`skill_ids` → `skill_uids`) unless listed. "Spec NN" = the owning spec defines the redesigned
shape; the *name* shown is binding either way.

### The host (the five-names cleanup)

| v2 field | v2 location(s) | Disposition | v3 name |
|---|---|---|---|
| `resource_id` (= gateway) | SpaceState, health, experience, sync announce/query, SyncResourceRef | rename | `host_uid` |
| `gateway_id` | AppNavigateEvent, scheduler, gateway_admin | rename | `host_uid` |
| `gateway_uuid` | health, FactoryResetGatewayResponse | rename (merge — v2 carried both `gateway_id` and `gateway_uuid` in one message) | `host_uid` |
| `target_gateway_id` | concierge_call_service | rename | `target_host_uid` |
| `peer_id` | sync_service (announce, query, pull, provenance) | rename | `peer_host_uid` |
| `source_resource_id` | sync | rename | `source_host_uid` |

### Spaces (the dual-id cleanup)

| v2 field | Disposition | v3 name |
|---|---|---|
| `space_uid` | carry — becomes the ONLY space key | `space_uid` |
| `space_id` (94 uses) | drop — host-scoped half of the dual id; composite `(gateway, space_id)` addressing retired | `space_uid` |
| `source_space_id`, `target_space_id`, `primary_space_id`, `related_space_ids`, `default_target_space_id` | rename per N2 | `source_space_uid`, `target_space_uid`, `primary_space_uid`, `related_space_uids`, `default_target_space_uid` |
| `existing_space_id` + `existing_space_uid`, `requested_space_id` + `requested_space_uid` | merge each pair | `existing_space_uid`, `requested_space_uid` |
| `SpaceResource.resource_id` (folder/URL attachment) | redesign — space attachments fold into the spec 11 store / space context binding; the name `resource` is retired protocol-wide to break the collision | spec 11 (`artifact_uid` or context-binding field) |
| — (absent in v2) | **new** | `default_thread_uid`, `created_by_participant_uid`, typed `SpaceStatus`, and presence-aware `archived_at` on the normative Space record (§5.2.1) |

### Ledger, dispatch, agents

| v2 field | Disposition | v3 name |
|---|---|---|
| — (no v2 equivalent — reply trees were overloaded as work lanes) | new | `thread_uid` (`thr_`) |
| `turn_id`, `root_turn_id`, `reply_to_turn_id`, `last_turn_id`, `last_seen_turn_id`, `summary_turn_id`, `active_turn_id` | rename | `turn_uid` (+ role prefixes: `root_turn_uid`, `reply_to_turn_uid`, `last_seen_turn_uid`, …) |
| `agent_id`, `target_agent_id(s)`, `source_agent_id`, `synthesizer_agent_id`, `scoped_agent_ids` | rename | `agent_uid` (+ role prefixes) |
| — (no v2 equivalent — dispatch was implicit) | new | `dispatch_uid` |
| `actor_id` | rename — actors are participants | `participant_uid` |
| `participant_id` (sharing_types SpaceParticipant) | redesign — absorbed into this spec's Participant (§5.3) | `participant_uid` |
| `principal_id`, `requested_by_principal_id`, `issued_by_principal_id`, `created_by_principal_id` | carry concept, reserve per D2 | `principal_uid` (+ role prefixes; unset in v1) |
| `remote_agent_id` (McpDiscoveredAgent, ExternalAgentRuntimeBinding) | redesign — external agents become `EXTERNAL_AGENT` participants when the join flow ships (D5); discovery-side foreign handle is not a protocol uid | `external_agent_ref` (spec 05) |
| `profile_id`, `moderator_profile_id`, `agent_preset_ids` | redesign — agent profiles/presets are spec 05 agent configuration | spec 05 (`profile_uid` if kept as entity) |
| `session_id`, `agent_session_id` | redesign — sessions owned by spec 01 (`ses`) / spec 05 runtime session refs | `session_uid` |
| `command_id` (orchestrator) | drop — untyped OrchestratorCommand channel retired by invariant #4; typed replacements in spec 04 | — |

### Clients, devices, sync, push

| v2 field | Disposition | v3 name |
|---|---|---|
| `device_id`, `source_device_id`, `destination_device_id`, `requested_by_device_id` | rename — "device" and "client" unified as Client per N1 | `client_uid` (+ role prefixes) |
| `destination_client_id` | rename | `destination_client_uid` |
| `SyncResourceRef.id` (bare) | rename per N2 — banned bare `id`, typed per referenced entity | typed `*_uid` in a `oneof` (spec 09) |
| `transfer_id` | rename | `transfer_uid` (spec 11, `trf`) |
| `public_key`, `next_public_key` | redesign — crypto material, not identity | `PublicSigningKey` (algorithm + canonical key bytes, spec 01/09) |
| `invite_id` | drop for v1 — multi-user sharing deferred with D2; prefix reservation when it returns | — (spec 07 future) |

### Human interaction, feedback, approvals

| v2 field | Disposition | v3 name |
|---|---|---|
| `feedback_id` | redesign — three ask channels unify into one (charter 1b.2) | `ask_uid` (spec 06) |
| `approval_request_id` | redesign — same unification | `ask_uid` (spec 06) |
| `draft_id`, `insight_id`, `summary_id` | redesign — concierge/experience surfaces rebuilt in specs 06/11/12 | owning spec assigns `*_uid` |

### Grants, capabilities, security

| v2 field | Disposition | v3 name |
|---|---|---|
| `capability_id` | redesign — CapabilityService was fiction (invariant #7); capabilities become handshake discovery (spec 01) + grants (spec 07) | `grant_uid` / capability names |
| `policy_id`, `scope_id` | redesign into the grant model | spec 07 |

### Hosting profile: scheduling, skills, integrations, library

| v2 field | Disposition | v3 name |
|---|---|---|
| `job_id`, `run_id`, `step_id` | rename | `job_uid`, `run_uid`, `step_uid` (spec 08) |
| `skill_id`, `lineage_id`, `family_id`, `imported_skill_id`, `allowed/denied/add/remove/default_skill_ids` | redesign — skill catalog owned by spec 05 | `skill_uid` (+ role prefixes) |
| `action_id`, `default_action_ids`, `add/remove_action_ids` | redesign with skills | `action_uid` (spec 05) |
| `binding_id`, `connector_id`, `integration_id`, `endpoint_id`, `tool_id` | redesign — MCP/integration surface, spec 05 extension points | spec 05 |
| `template_id`, `space_template_id`, `scoped_template_ids`, `prompt_pack_id` | redesign — space templates/prompt packs pending a keep/drop decision in spec 04 | spec 04 |
| `experience_id`, `entry_id` | redesign — experiences/library entries become the memory store | `memory_entry_uid` (spec 11) |
| `artifact_id`, `source_artifact_id`, `imported_artifact_id` | rename | `artifact_uid` (+ role prefixes) |
| `checkpoint_id` | redesign | spec 11 |

### Voice, usage, events, misc

| v2 field | Disposition | v3 name |
|---|---|---|
| `call_id` | rename | `call_uid` (spec 12, `call`) |
| `usage_record_id` | rename | `usage_record_uid` (spec 10) |
| `event_id`, `trace_id`, `correlation_id`, `invocation_id` | drop — replaced by the one streaming model's `(stream_id, seq)` addressing and typed events (invariants #3, #4) | spec 03 |
| `provider_id`, `preferred_provider_id`, `byok_provider_id`, `local_model_provider_id`, `apple_speech_provider_id` | rename per N4 — provider names are foreign identifiers | `provider_ref` (+ role prefixes) |
| `model_id` | rename per N4 | `model_ref` |
| `calendar_id` | rename per N4 — OS-minted | `calendar_ref` |
| `idempotency_key` (59 uses) | carry per N5 | `idempotency_key` |
| `api_version` (per-message, 283 stamps) | drop — version negotiation moves to the handshake, once (invariant #2) | — (spec 01) |

---

*End of draft. Review cycle: one pass with the user, then versioned; subsequent changes via
changelog discipline (charter §9.3).*
