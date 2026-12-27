<!-- planning_classification: reference -->
<!-- planning_last_reviewed: 2026-07-13 -->

> **REVIEWED DRAFT — spec 05 of the Spaceskit protocol rewrite (P1, hosting profile).
> Generated wire contracts and the portable execution oracle are implemented; black-box runtime
> acceptance remains open. Binding status follows CHARTER.md §9.3. Normative keywords
> (MUST/SHOULD/MAY) per RFC 2119. Package: `spaces.v1`.**

# Spec 05 — Agent Execution & Harnesses

## September 6, 2026 — Existing local CLI accounts and selectable models

User-approved provider setup amendment. For new reference-product local sessions, prefer the
installed Codex or Claude CLI's existing current-user account. The provider process owns credential
access and refresh; Spaces MUST NOT read, copy, migrate or forward provider credential bytes.
A separate managed account remains an explicit alternative. The existing managed selectors retain
their meanings and paths; persisted sessions MUST NOT be relabeled onto the new account source.
The local account sources use distinct opaque selectors
`spaces.provider-state.codex.local-user.v1` and
`spaces.provider-state.claude-code.local-user.v1`.

Native resolution derives the current OS user's home via effective-uid account lookup, never an
RPC path or inherited HOME. Its existing `.codex` or `.claude` root must be a canonical directory
owned by that uid, with no group/other write permission and no symlink in the path. The local home
need not be mode0700 or contain only provider files. Resolution is read-only: missing roots remain
absent and unsafe roots are not repaired. Temporary runtime state remains separately Spaces-owned.
The selected source must agree across account probes, execution, session resume and cleanup.
Using an existing account does not grant execution authority or enable ambient tools/settings;
existing ContextManifest, lease, provider configuration and native custody constraints still apply.
Readiness must distinguish missing installation, unsupported version, missing/unreadable account,
permission denial and ready state rather than demand a redundant login for an available account.

`HarnessDescriptor.models` is the Host-owned catalogue of supported executable model choices.
A client may select an advertised model through `ExecutionOverrides.model_ref` for a dispatch.
The Host validates provider/target compatibility before effects, preserves the exact choice in
committed dispatch/session identity and retry, and never silently substitutes another model.
Unsupported harness/reasoning/profile override fields remain refused until separately implemented.
The default model remains available; an empty/unavailable catalogue must not imply arbitrary
model support. Account authentication and model availability are independently projected facts.
`HarnessDescriptor.target_agent_uids` (field11) identifies the configured hosted Agents served by
that adapter. It is a duplicate-free list of typed `agt` uids, projected under the existing
host-wide harness read authorization. Clients match these with the admitted participant roster;
display names MUST NOT determine provider identity. Missing mapping permits default dispatch but
does not establish that an explicit model is compatible with a target.

The private `WorkerHarnessAccountProbeResponse` adds repeated `ModelDescriptor models` (field3)
and optional `model_catalogue_error_ref` (field4). Codex uses its supported `model/list` API after
account probing, with at most64 visible text-capable models, at most4 pages and a5-second total
catalogue deadline. Model refs are nonempty printable ASCII identifiers of at most128 bytes;
display names are nonempty control-free UTF-8 of at most128 bytes. Provider refs are fixed by
the adapter, never trusted from a provider response. Duplicate refs, malformed pages or exceeded
bounds invalidate the entire catalogue. The sole error ref is `provider.models_unavailable`;
it is mutually exclusive with model entries and does not erase successful account truth.
Missing account implies no catalogue. Publication is volatile and invalidated with readiness.
Claude publishes its supported `sonnet`, `opus` and `haiku` CLI aliases as adapter choices;
these aliases are not claims of account entitlement. Provider rejection remains an explicit error.

This amendment supersedes the earlier reference-product prohibition on local CLI profile reuse
and fixed-model-only release wiring. It does not change the old-stack no-migration decision,
managed profile contracts, provider version admission, execution permission or credential custody.

## September 6, 2026 — Codex-first execution contract

User-approved amendment (decisions D-A and D-B in
`docs/analysis/2026-09-06-full-review-and-codex-first-overhaul.md`). It resolves the pending
account/execution-source contract: Spaces is a client of the user's own Codex app-server and adds
attention, remote reach, OS integration and Foundation Models; it does not replace either CLI.

### Provider-governed execution profile

`ExecutionProfile` gains `EXECUTION_PROFILE_PROVIDER_GOVERNED = 4`. Under it the provider's own
configured sandbox, approval policy, tools, MCP servers, plugins and skills govern effects. The
Host still mints exactly one single-use ExecutionLease per attempt for identity, Dispatch/Turn
binding, budget, audit, Stop and expiry; the lease records the profile, and its path/tool/network
fields are recorded intent, not enforced boundaries. Clients, Settings, notifications and audit
MUST label such execution as provider-governed and MUST NOT present it as Spaces containment.
`RESTRICTED`, `NATIVE` and `ISOLATED` keep their semantics, including §8.4's rule that a lease
cannot be widened by provider configuration; that rule is scoped to those three profiles. An
EXECUTE Grant on the harness capability is still required, a revoked lease still delivers
`turn/interrupt`, and budgets still pause dispatch. Existing managed profiles and persisted
sessions keep their selectors and profile. Local-user account sources
(`spaces.provider-state.codex.local-user.v1`) execute only under `PROVIDER_GOVERNED` until a
reviewed containment proof exists for another profile.

Threads Spaces starts under this profile request an interception-capable per-thread approval
policy (`approvalPolicy` in `thread/start`/`thread/resume`; the exact value is the tuple's
schema-defined setting under which command, file-change and permission approvals are sent to the
connected client) so approvals reach Spaces; observed threads keep the user's configured policy.
Spaces MUST NOT rewrite the user's `config.toml`, hook trust hashes or credential store to achieve
this.

### Approvals and user input as server requests

For every app-server connection the Worker owns, the adapter MUST handle the server requests
`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
`item/permissions/requestApproval`, `item/tool/requestUserInput` and
`mcpServer/elicitation/request` by normalizing them into §6.4 inputs. An effect not already covered
by the live lease or mission envelope becomes one spec 06 Ask (`ASK_KIND_APPROVAL` for the three
approval kinds, `ASK_KIND_QUESTION` or `ASK_KIND_INPUT` for user input and elicitation). The
JSON-RPC response is sent only after a validated answer for the exact request id and current
target, or as a decline on deny, expiry, revocation or turn end. Unknown server request kinds are
declined before effect. `item/tool/call` remains lease-filtered per §6.5. A request resolved by the
provider's own UI or another client resolves the Ask as answered elsewhere, never as a Spaces
answer. The Worker keeps the provider request id as private correlation keyed by Ask uid; no new
public Ask field is introduced by this amendment.

### App-server transport and observation

§8.2's default transport is extended. The Worker MAY supervise
`codex app-server --listen unix://<Worker-owned path>` in a Spaces-owned mode-0700 directory, or
attach as an additional client to the user's local app-server daemon (`codex app-server daemon`;
control socket under `~/.codex/app-server-control/`; `codex app-server proxy`) after resolving that
home through this spec's native local-profile rules. The socket is never reachable beyond the local
user and is never the phone pairing endpoint. This connection is the primary Codex observation
source: `thread/list` with bounded pages and the `cwd`, `sourceKinds`, `modelProviders` and
`archived` filters, `thread/loaded/list`, `thread/read` or `thread/turns/list` for an exact
selected thread, and the `thread/started`, `thread/status/changed`, `thread/queue/changed`,
`turn/*` and `item/*` notifications received on that connection. Thread `source` maps to the
reported launch classification of spec 06 §4.7a. Runtime status is evidence at read time; a
persisted thread is not a live process. Coverage is recorded per launch surface: threads owned by
another app-server process (for example ChatGPT.app's own stdio child) are covered as stored
records only unless that process is the attached daemon. `hooks.json` lifecycle hooks remain a
fallback source for sessions the attached connection cannot see and are not extended. Existing
observation persistence, receipt, freshness and spec 06 §4.7a rules apply unchanged.

### Model and reasoning effort

`ExecutionOverrides.reasoning_effort_ref` (existing field 3) is admitted for dispatch. The adapter
publishes each model's supported efforts as `ModelDescriptor.reasoning_effort_refs` (repeated
string, field 6, added with the implementation; Codex: the tuple's schema-defined values, Claude:
empty). The Host validates the selection against that list, stores it with the exact model on the
Dispatch, keeps it through retry and regeneration, and propagates it to `thread/start` and
`turn/start`. Thread metadata with nullable `model` and `reasoningEffort` is accepted. Harness and
profile override fields remain refused: `PROVIDER_GOVERNED` is derived by the Host, never chosen
per dispatch. The Host mints a `PROVIDER_GOVERNED` lease exactly when the admitted target's
account source is a local-user selector (`spaces.provider-state.codex.local-user.v1`); a managed
source always yields the configured contained profile. The account source is a persisted
Host-local preference per provider (default managed) that the local owner changes through
Settings; changing it invalidates readiness like any source change.

### Account source selection

The local owner selects a provider's account source from Settings. `HarnessDescriptor` gains
`optional string account_source_ref = 12`: the admitted selector the Host currently binds for
that harness (`spaces.provider-state.codex.default.v1` or
`spaces.provider-state.codex.local-user.v1`; Claude analogously), projected under the existing
harness read authorization. `HarnessService` gains
`SetHarnessAccountSource(SetHarnessAccountSourceRequest) returns (SetHarnessAccountSourceResponse)`
with `SetHarnessAccountSourceRequest { string harness_ref = 1; string account_source_ref = 2;
string idempotency_key = 3; }` and `SetHarnessAccountSourceResponse { HarnessDescriptor harness = 1; }`.
Semantics: local-owner Principal only (the same predicate as spec 07 §3.4); the selector must be
in that provider's closed set, else refused before any effect; the choice is persisted in the
Host-local account-source preference (default managed), invalidates readiness exactly as a source
change does, and is recorded on the ordinary audit stream. Persisted sessions keep their selector;
an attempt already running under an issued lease completes under that lease. The method is
idempotent by key. It is part of `profile.harness/1`, whose method set is extended pre-release
by this amendment; the Host offers the capability only when the method is implemented and tested,
and Settings shows the bound source from the descriptor rather than from local state.

### Claude Code

Claude Code keeps observation through hooks plus hosted turns. The hosted adapter keeps one
supervised child per turn (the Worker executes exactly one lease per process generation and
reaps its child at the end of it) but runs that child as a bidirectional
`--input-format stream-json` / `--output-format stream-json` session with the documented stdio
permission channel (`control_request` / `control_response`, `can_use_tool` including
`AskUserQuestion`) mediated through §6.4 for the duration of the turn, so Claude approvals also
become Asks. Turn continuity remains `--resume` on the persisted session id; a control request
still pending when the turn ends is declined and the Ask expires. A child that outlives a turn is a
later option that requires a persistent Worker generation and is not implied here. `--safe-mode`
is a reviewed decision, not a default. The Claude sections below are otherwise unchanged.

## September 5, 2026 — MVP scope amendment

Codex and Claude are the reference-product release acceptance pair. Other providers remain welcome
through the same optional adapter boundary; their completion is not a release prerequisite.
The Host retains hosted execution AND observes supported-provider sessions started elsewhere.
External observation is not external-agent protocol join/federation (Charter D5 remains deferred).

Before implementing discovery, record a provider × launch-surface matrix covering installed version,
reviewed API/hook/read source, authorized scope, stable session mapping, source restart/freshness,
discover/read/notify/reply/approve/cancel support, test evidence and explicit unsupported fallback.
Cover all discoverable sessions within the supported authorized source; never claim inaccessible
vendor-app sessions are covered. No support is established by this prose alone.

Worker-owned adapters collect provider observations under explicit read authority and report them
to Host validation; the Host does not become a provider process runner or direct provider-store
reader. Intelligence receives bounded authorized context only. Prefer supported provider interfaces,
hooks or documented local records; do not scrape UI, mutate credential stores, attach a second
writer, or adopt process custody implicitly. Observation permissions do not imply execution control.
Reply/approval/cancel require a supported transport, exact current target, ordinary authority and
observable acknowledgement. Unsupported control is visibly observation-only with a handoff to the
origin; no fake acknowledgement or simulated Ask. Specs 04/06 own normalized identity/attention.

Foundation Models remains Intelligence-owned. APP-PLAN M3 adds a bounded on-device summary/attention
experiment with quality/latency/energy measurement; it does not silently expand operation 25's
current provider-only ABI or enable tools, guided generation, PCC or unrestricted session reads.
Any required new inference interface must be specified before implementation. Explicit provider
Asks bypass inference; unavailable/refused inference cannot hide a real need.

Thread context for Intelligence turns (September 7, 2026): the Host MAY include in the Apple
Intelligence agent's ContextManifest, and in the text it hands to operation 25, a bounded window
of prior Turns from the same Thread: at most 64 Turns and 48 KiB of UTF-8 text, oldest dropped
first, text and markdown parts only, no tool payloads, artifacts, memories, credentials or other
Threads. Every included Turn is listed in `ContextManifest.turn_uids`, the window is applied
identically to retry and regeneration, and the prompt assembly is deterministic so the manifest
digest covers it. This is bounded authorized context under the same Dispatch, Grant and budget
checks; it changes no ABI and grants no tools.

Source/version findings: [provider capability matrix](../../docs/provider-observation-capabilities-2026-09-05.md).
These are documentation and credential-free CLI evidence, not live observation acceptance.
Spec 06 §4.7a owns the implemented Host identity, scope and freshness mapping; authenticated
source enrollment and live coverage remain open.

### Host-owned observation persistence

The reference Host stores observation registrations and normalized latest evidence in a separate
protected local SQLite module. It is coordination state, never a provider transcript or Worker
private profile. Opening requires the existing lifetime exclusive-Host-ownership assertion.
Sources use Host-minted obr UIDs and retain owner Principal, provider ref and revocation state;
records use Host-minted obs UIDs unique for (source UID, opaque provider session ref). Source
creation/revocation requires an authorized local-owner controller; storage APIs are internal and
MUST NOT be exposed as an unauthenticated receipt or configuration route.

The first store permits at most 16 active sources and 1024 session rows per source. A new row
beyond the bound fails explicitly, without evicting reported needs. Source revocation prevents
further receipt and excludes its rows immediately. Tombstones remain so revoked IDs cannot be
reused. The initial same-owner observation profile stores no Space/Thread association; explicit
validated mapping is a later controller operation, never inferred from paths.

An ingress controller authenticates the exact source before calling storage. Each accepted
request carries a bounded opaque idempotency key (1–128 printable ASCII bytes), source UID,
provider session ref (1–1024 UTF-8 bytes, no control characters) and the closed generated evidence
kind. The Host transaction checks source revocation, replays a previously accepted identical
request without changing timestamps, rejects the same key with different normalized content,
and otherwise updates latest evidence plus conservative reported-need state per spec 06 §4.7a.
At most 4096 request receipts per source are retained in this first bounded profile; once full,
new requests are refused until an explicit reviewed maintenance/retention policy is implemented.
No receipt eviction silently re-enables replay. Capacity exhaustion must become source health
failure in the controller, not a successful dropped hook. No public receipt sequence is created.

Host receipt timestamps come from the injected Host clock. Persist no derived freshness or live
source set; sources begin UNKNOWN after restart until the ingress controller authenticates them
in that Host lifetime. Permission evidence outranks idle evidence; lifecycle reports never clear
reported need. Store binary generated records, normalized request digest and receipt/result only;
never raw hook JSON, secrets, paths or messages. Source registration and receipt methods are
unavailable to public clients until their authenticated controller is wired and accepted.

### First observation seam — private Claude hook normalization

The native ingress transport uses a dedicated HostAgent Mach service
`dev.spaceskit.Spaces.host-agent.observation`, never the UI presence service or Worker generation
slot. Its fixed bundled Worker helper must pass exact signing identity, same-team and same-OS-user
checks as well as source-token authentication. This paragraph selects the implementation boundary;
it does not advertise or enable a service before its listener, credential provisioning and bridge
are connected. Tokens are random 32-byte values, kept out of argv, environment, provider config,
logs and Host observation rows. Credential provisioning remains a required private native seam.

HostAgent owns a bounded volatile inbox of normalized receipts, independent of execution custody:
at most 16 active sources and 256 pending receipts. Source IDs and provider binding are supplied
only by the authenticated Host controller. Reset of an active source preserves its provider binding
and requires a different token; reset/revocation invalidates pending receipts. Local acknowledgement
handles carry a nonwrapping registration fence so a delayed acknowledgement cannot consume an
identical receipt from a later registration. Durable revocation tombstones belong to the Host store,
not an unbounded native inbox collection. A HostAgent restart loses all source authentication; persisted Host observations
remain UNKNOWN until reauthenticated. No transcript or provider path enters this inbox.

Admission into the inbox is not durable acceptance. The private Host bridge reads pending receipts
non-destructively and acknowledges their exact source/key/content only after the Host transaction
commits. An identical pending retry coalesces; a changed payload under the same key is rejected.
Capacity exhaustion refuses new input; it never evicts a pending need. The helper must report
success only after durable acknowledgement, otherwise an explicit unavailable/refused outcome.
There is no new public sequence. The initial transport implements no remote control or Ask answer.

Private native bridge operations 28 (`OBSERVATION_NEXT`) and 29 (`OBSERVATION_ACKNOWLEDGE`)
use the existing control lane's launch-nonce/request correlation and ownership gate, independently
of Worker generation/broker availability. The primary lane rejects them because its post-READY
reader waits for parent closure. NEXT has an empty request;
its response is one presence byte (0 = empty, with no trailing bytes; 1 = one pending receipt).
One receipt contains, in order: nonzero registration fence uint64, source UID text (max 36 UTF-8
bytes), provider ref text (max 256), idempotency key text (max 128 printable ASCII), provider
session ref text (max 1024, no Unicode Cc), evidence kind uint8 (1–6), and reported launch
classification uint8 (1–3). Integers are big-endian;
texts use the existing uint16 byte-length prefix. ACK sends that exact receipt without the presence
byte and returns an empty OK response only when the matching pending receipt was removed;
a stale/missing acknowledgement is NOT_FOUND. No token is carried in either operation.
The native Host polls without overlapping requests, validates and commits a receipt before ACK,
and treats failed bridge delivery as source-authentication loss. Storage rejection sends no ACK.
These operations alone do not register a source or expose the helper service.

The helper-facing service exports one NSXPC method, `submitObservation:reply:`, accepting bounded
Data and replying with integer status 0 (durably committed), 1 (refused) or 2 (unavailable).
The Data envelope is version byte 2, a uint16-length-prefixed 32-byte source token, then the same
receipt fields as ACK but without its registration fence (the inbox assigns that fence). Version 2
appends the classification byte after evidence kind. During the installed-helper transition,
version 1 `[1,0,32]` is accepted and maps only to UNKNOWN. With source UID exactly 36 bytes and the
other three texts nonempty and length-prefixed, complete version 1 envelopes are 83–1488 bytes and
complete version 2 envelopes are 84–1489 bytes. The 1500-byte transport bound is unchanged;
trailing bytes are rejected. NSXPC enforces the dedicated observation helper's
signing requirement before dispatch; the listener additionally checks effective OS user identity.
At most 16 connections are admitted. Replies may wait up to five seconds for durable ACK;
timeout, listener shutdown, reset or revocation never replies with committed status. A coalesced
retry may replace an older pending reply, completing that older reply as unavailable. Pending
reply tracking must stay bounded by the inbox rather than accumulate unbounded retry callbacks.

The one-shot Worker helper links the native observation NSXPC client directly. The retained
`SpacesWorkerObservation.node` wrapper is a test/future Bun integration, not a shipped hook helper.
Before submitting it requires the exact HostAgent signing identifier and its own signing team;
lookup stays in the caller's user bootstrap namespace. Its blocking call has a six-second outer
deadline (covering the service's five-second durable-ACK wait) and invalidates the connection on
completion, interruption or timeout. Unknown replies and missing signing identity are unavailable,
never successful acceptance. Unavailable does not prove non-commit: a lost or late reply may
follow a durable transaction. Any retry preserves the exact source, idempotency key and normalized
content; it must not mint a new key for the same submission. This call must not run inside a hosted
execution generation.

The externally launched hook executable is a distinct native `SpacesObservationHelper`, signed as
`dev.spaceskit.Spaces.observation-helper`. The execution `SpacesWorkerRuntime` retains its
WorkerXPC-parent/HostAgent-responsible launch constraints and is not a hook command. The observation
listener accepts only the dedicated helper identity, same team and effective user. The helper uses
native bounded JSON normalization in the Worker layer; a shared synthetic fixture corpus checks its
agreement with the existing TypeScript parser. It introduces no JavaScript engine or duplicate Bun
runtime and grants no execution/PTY custody.

The helper derives a normalized, untrusted launch report from its own process environment only. It
reads `CLAUDE_CODE_ENTRYPOINT`; the evidence-gated table contains one entry:
`claude-desktop` maps to INTERACTIVE_SURFACE. An unset, empty, or other value maps to UNKNOWN.
The helper never emits AUTOMATION or CONFLICTING. It forwards only the one-byte classification,
reads no provider files, transcript, PID record, or raw hook payload for launch classification, and
no raw environment value reaches the wire. A caller can spoof the environment, so this report does
not establish provider authorship or human activity. The reviewed capture is retained under
`evidence/mvp/2026-09-06-session-origin/`.

Source credentials are volatile, native-only registrations. The same helper-restricted NSXPC
interface provides `sourceCredential:reply:`: request Data is two uint16-length-prefixed UTF-8 texts
(source obr UID, provider ref; maximum 296 bytes); reply is integer status plus Data. Only an exact
currently registered source/provider returns status 0 and its 32-byte token. Unknown, revoked or
mismatched sources are refused (1); unavailable service or a closed/busy endpoint is 2; failure replies carry empty Data.
This operation cannot register/reset a source, cannot return owner keys, and is unavailable to UI,
phone and arbitrary local peers. The helper obtains the token in memory over that authenticated
connection before submitting normalized evidence. The two calls share the same six-second outer deadline;
the helper also enforces a nine-second process ceiling including bounded stdin, and reports only
fixed diagnostics and exit outcomes. Its initial CLI accepts only `--source <obr UID> --provider
claude`; unknown events exit successfully without requesting credentials. Known evidence exits
0 only for durable acceptance, 77 for refusal, 69 for unavailable/uncertain outcome, and malformed
input or invocation fails with 65 or 64 respectively. Tokens are not persisted in Keychain, provider
config or App Group state, and all native registrations are lost at HostAgent restart. Rehydration
must come from the Host's authorized durable source set, never helper discovery or an unknown source.
This removes the need to share any owner Keychain access group with the helper. A local actor able
to invoke the signed helper can submit untrusted provider evidence for an enabled source; observation
never proves provider authorship, human approval or execution authority.

### Local source controller

The MVP configuration controller selects one active source per exact configured local owner and
provider. Repeated enable returns the existing source UID without rotating its token; disable is
idempotent, durably revokes first, and reenabling mints a fresh UID. Ambiguous existing multiple
active sources are refused, never merged. Generic internal source storage remains available for
future configurations. Only Claude observation is currently enabled by the implementation registry;
the provider-ref shape remains extensible.

The Mac controller uses a separate `dev.spaceskit.Spaces.host-agent.observation-control` NSXPC
service restricted to `dev.spaceskit.Spaces.mac`, same signing team and effective OS user. This
fixed native local-app authority maps to the Host's configured local-owner principal; neither a
shared bootstrap key nor loopback alone grants this route. It is separate from attention reads,
harness user-presence approval and Login Items. Requests are query (0), enable (1) or disable (2),
plus a bounded provider ref. No remote/public protocol method or new public sequence is introduced.

The private `configureObservation:reply:` request is action uint8 followed by provider-ref text
(uint16 UTF-8 byte length); maximum request size is 259 bytes. Its reply is status integer and
snapshot Data: status 0 includes the snapshot encoding below; refused (1) and unavailable (2)
carry empty Data. Each connection permits one pending reply, bounded to five seconds. Timeout
or connection close detaches the callback but does not retract an admitted Host command. Completion
is exactly once even when acknowledgement precedes installation of the local timeout handle.

Native pending controller commands are FIFO, capped at 16, with nonwrapping process-local uint64
handles; callbacks may time out, but admitted commands remain until Host acknowledgement so
uncertain mutations are not silently discarded. Private ownership-gated control-lane operation 30
(`OBSERVATION_CONFIG_NEXT`) has an empty request and replies with presence byte 0 alone or 1 plus
handle uint64, action uint8 and provider ref text (uint16 UTF-8 length, maximum 256 bytes, no Cc).
Operation 31 (`OBSERVATION_CONFIG_ACKNOWLEDGE`) sends that handle, status uint8 (0 applied/query
result, 1 refused), then the Host's current source snapshot. A snapshot is count uint8 (maximum 16)
followed by source obr UID text (maximum 36) and provider ref text (maximum 256) for every active
source of the configured owner; duplicate source IDs/provider refs are refused. Maximum ACK body
is 4746 bytes. Native replaces its registration set before completing the Mac callback; unchanged
source/provider pairs retain credentials and pending receipts, new sources get random 32-byte
tokens, removed sources lose credentials and pending receipts. Failure must not partly publish a
new native registration set.

Operation 32 (`OBSERVATION_SOURCES_SYNCHRONIZE`) carries the same snapshot without handle/status
and returns empty OK. The Host sends it on startup from protected durable state, before serving
queued configuration commands or receipts. This restores enabled sources after restart without
marking their evidence fresh. All three operations use existing control-lane nonce/correlation and
Host ownership checks; the primary lane rejects them. A failed bridge exchange withdraws native
observation availability. Production native service lifetime is tied to the session-owned configuration
inbox: listeners remain inactive until the first successful source synchronization, and session
close invalidates both listeners and their outstanding replies. A readiness callback is local
lifecycle state only, never evidence freshness or a public sequence. The Mac exposes local Claude source registration in Gateway settings through this route. Its
status means registration only, not hook installation, a running session, or receipt freshness.
An unavailable or uncertain result clears the displayed registration state until a successful
query. Signed acceptance still requires proving the actual Mac/helper/Host journey.

### Claude hook setup from the Mac

The Mac configures a user-selected Claude configuration folder, writing only `settings.json` there.
Folder access comes from the native file chooser; it does not imply access to provider credentials,
transcripts or another folder. Source registration remains a separate authenticated Host operation.
Setup requires an active Claude source and a helper inside the current signed app bundle. The
configuration uses the documented command-plus-args exec form with the exact bundled helper path,
`--source <obr UID> --provider claude`; there is no shell interpolation or source token in JSON.

Install the six normalized events (SessionStart, UserPromptSubmit, PermissionRequest, Notification,
Stop, SessionEnd). Notification matches permission_prompt or idle_prompt. Use async command hooks
for ordinary events, but a synchronous SessionEnd hook with a ten-second timeout so provider
teardown can deliver its final event; helper execution retains its nine-second ceiling. No hook
returns a permission decision or model context. Hook failures do not claim accepted observation.

Setup merges rather than replaces unrelated settings/hook groups. It may replace only an exact
Spaces-generated group for the current helper path (including its fixed args/timeout/async shape),
with a validated obr source UID. A changed or unfamiliar group is preserved. This makes repeated
setup and source reenrollment idempotent at the current app path. Moving the app leaves an old-path
hook requiring explicit cleanup; it never authorizes broad deletion by name or substring.
Malformed/non-object settings and incompatible hook/event shapes are refused. Input is bounded to
one MiB; setup produces a concrete merged document before committing it. Existing content is
backed up before replacement; concurrent changes detected before replacement are refused and can
be retried. Configuration status is separate from event freshness. Show the selected folder and
that new hook delivery remains unproven until an authenticated event arrives. Do not alter managed
policy or disableAllHooks to force activation. Actual provider behavior is pinned to reviewed
[Claude hook documentation](https://code.claude.com/docs/en/hooks).

The first credential-free implementation seam is a pure Worker-side parser for documented
Claude Code hook JSON, separate from the hosted print-mode parser. It accepts at most 64 KiB
of UTF-8 JSON text, validates an object with a bounded nonempty provider session reference
(maximum 1,024 UTF-8 bytes, no control characters), and normalizes only `SessionStart`,
`UserPromptSubmit`, `PermissionRequest`, `Notification`, `Stop`, and `SessionEnd` observations.
Unknown event kinds or unknown Notification types yield no observation, never a guessed state.
Notification evidence distinguishes `permission_prompt` from `idle_prompt`; other types do not
establish a human need. `Stop` means a response stopped, not task success or process exit.
`SessionStart` is discovery evidence, not proof the agent is working.

Output retains only the provider session reference and event classification. Prompt/assistant text,
tool arguments, cwd, transcript paths and other fields are discarded; parser errors contain fixed
codes, never input content. The result is untrusted provider evidence, not a wire message, grant,
identity assertion, live state or answerable Ask. No event timestamp/order is invented by the parser.
Hook installation, authenticated receipt, scope binding, freshness, deduplication and Host projection
are separate required seams before shipping observation. This parser installs no hook, reads no
provider files, opens no listener and exercises no control; unknown inputs cannot widen authority.

This amendment governs the release scope described here; unchanged wire/security behavior below
remains binding. See [APP-PLAN](../APP-PLAN.md) and the dated REVIEW-LOG entry.

Defines the optional hosting profile that turns a conforming room into an agent-execution
environment: **execution harness discovery**, provider/model bindings, persistent
`AgentSession`s, explicit `ContextManifest`s, single-use `ExecutionLease`s, structured and PTY
execution, terminal streams, approval/tool mediation, session recovery, and harness lifecycle.

This spec deliberately does not turn Spaceskit into an agent framework. The coordination core
owns Spaces, Threads, Turns, Dispatches, Asks, Grants, and the ledger. A harness owns one agent
runtime session. The reference Worker adapts the harness into the room.

The Spaces reference product's **preferred and reference execution harness is OpenAI Codex
app-server**, authenticated with the user's existing ChatGPT/Codex session when available. This
product choice is binding on the reference product, not on protocol conformance: Codex names and
payloads MUST NOT leak into public Spaceskit types.

Companions: spec 01 (transport/auth/capabilities), spec 02 (uids and naming), spec 03 (streaming),
spec 04 (Threads/Turns/Dispatches), spec 06 (Asks and answer commit mode), spec 07 (Grants,
AutonomySession, execution authorization), spec 08 (WorkItems), spec 10 (usage/budgets), and
spec 11 (memory/artifacts).

---

## 1. Motivation and vocabulary

### 1.1 Why a harness profile exists

V1 mixed four concerns inside one provider abstraction: model invocation, agent-session lifecycle,
tool execution, and rendering. Rich runtimes such as Codex app-server expose resumable threads,
structured plans and work items, server-initiated approvals, dynamic tools, model/account health,
and cancellation. Flattening those into `generate(messages) -> text` discards the information the
Spaces ledger and remote clients need. Conversely, copying Codex's protocol into Spaceskit would
make one vendor's session model the room's public contract.

This spec places a narrow adapter boundary between those failures. Rich harness events normalize
into Spaceskit facts. Less capable harnesses declare an honest subset. No adapter fabricates a plan,
approval, usage report, or resumable session that its runtime did not provide.

### 1.2 Canonical terminology

| Term | Meaning |
|---|---|
| **Spaceskit protocol** | Provider-neutral coordination contract: the room. |
| **Host** | Policy/data plane and sole writer of coordination truth. |
| **Worker** | Effects plane that consumes a Host-issued lease and supervises harnesses, tools, shell, git, and PTYs. |
| **Execution harness** | A runtime interface that owns an agent session and exposes some combination of start/resume/steer/cancel, structured events, approvals, tools, usage, and model discovery. |
| **Harness adapter** | Worker-owned translator between one harness protocol and this profile. |
| **Provider/model** | The model service and model selected inside a harness, identified by foreign `provider_ref` and `model_ref`. |
| **Personal work harness** | Carmine's former external task-preparation/queue system. It is unrelated to an execution harness and remains outside the product (charter §8b). |

An execution harness is not necessarily a model provider. Codex app-server is a full execution
harness that can use OpenAI models through ChatGPT subscription access or API-key access. A direct
Responses API adapter may be a provider adapter without implementing the complete harness profile.

---

## 2. Architecture and ownership

```text
Client -> Host -> Dispatch / policy / ledger
                  |
                  | signed, short-lived, single-use ExecutionLease
                  v
                Worker -> HarnessAdapter -> Codex app-server / ACP / SDK / PTY
                  |              |
                  |              +-> provider-native events and requests
                  +-> normalized progress/results -> Host -> Space ledger
```

1. The **Host** validates the Dispatch, Grants, AutonomySession, budget, workspace binding, and
   requested execution profile. It materializes the exact context and mints an execution lease.
2. The **Worker** authenticates the Host, verifies and consumes the lease, constructs the harness
   configuration, and starts or resumes one harness session.
3. The **harness adapter** maps provider-native notifications and requests to neutral execution
   events. It cannot write the Host database or append ledger entries directly.
4. The **Host** validates reported state transitions and commits normalized facts to the ledger.
5. A tool, command, file write, network action, or approval outside the lease stops before the
   effect and returns to Host policy. The harness is never a parallel authorization authority.

The public protocol exposes durable execution state and terminal control. The Host↔Worker lease
transport is authenticated local IPC in the reference product; other implementations MAY use a
remote Worker if they preserve the same trust and replay properties.

**Intelligence provider-adapter lane (amended 2026-09-03).** Exactly one exception to
Worker-owned execution exists. The sandboxed Intelligence service (spec 07 §4.6.1(8)) may serve a
Turn as a provider-only adapter under `harness_ref = "apple.foundation-models"`,
`provider_ref = "apple"`, and `AGENT_PROVIDER_SESSION_PERSISTENCE_EPHEMERAL`, with no provider
session ref and no provider state ref. The Host performs its ordinary Dispatch, `profile.execution/1`,
budget, context-materialization, deadline, and lifecycle checks, then requests inference through
the private native bridge (spec 01 operation 25) instead of minting an `ExecutionLease`; no Worker
takes part. The lane performs safe on-device inference only: no tools, shell, workspace, network,
provider token, guided generation, or Private Cloud Compute in v1. The prompt is the materialized
context text bounded to 65,536 UTF-8 bytes; the completed text is bounded to 262,144 bytes; the
Host applies one fixed wall bound. Provider outcomes map to spec 01 statuses: provider unavailable
→ `UNAVAILABLE`, quota or rate limit → `RESOURCE_EXHAUSTED`, wall bound → `DEADLINE_EXCEEDED`, any
other failure → `INTERNAL`. An interrupted or superseded Turn suppresses a late reply; a Host
restart fails the in-flight Turn rather than resuming it. The ledger sequence is `TurnStarted`,
exactly one `TurnPartAdded` after completion, then `TurnCompleted`, which carries usage only when
Intelligence reported it (spec 04 §5.4; spec 10 §2). No `profile.harness/1` authentication or
LocalAuthentication is required because no authentication flow starts; the Turn still requires
`profile.execution/1` execute on its Space (§9, spec 07 §4.2), with the ordinary owner bypass.

The reference Intelligence adapter currently implements one model registry entry,
`model_ref = "apple.default"`, backed by `SystemLanguageModel.default`. It MUST return provider
unavailable for an unsupported model reference instead of silently substituting the default.
`apple.foundation-models` is the harness reference, not a model alias. The foreign model registry
remains open for future adapters/catalog entries; this restriction describes this adapter's actual
selection support and does not close the protocol registry.

### 2.1 Reference Apple Host↔Worker composition

The Apple reference product implements that local IPC as a private production composition; it is
not another Spaceskit transport and does not add a public capability, RPC, frame, or SDK type.
`SpacesWorkerRuntime` is a production-only executable distinct from the signed `SpacesWorker`
diagnostic payload. Adding it MUST NOT change the diagnostic payload's source-content allowlist,
hashes, imports, capabilities, or verifier boundary.

`SpacesWorkerXPC` authenticates the signed Host peer with the Apple signed-peer requirement before
accepting work. It then brokers only bounded, operation-typed frames whose bodies are the exact
generated protobuf binary for the existing component-only lease requests/responses and typed
results. The XPC service supervises one runtime generation, rejects malformed private envelopes,
oversized frames, out-of-order, duplicate, or peer-mismatched traffic before runtime delivery, and
withdraws the generation when either endpoint exits. Generated protobuf body validation remains at
the Worker/Host contract endpoints. The private envelope supplies local framing and lifecycle only;
it MUST NOT reinterpret generated fields or introduce an alternate lease/result contract.

The Host remains the sole owner of the coordination database, durable lease CAS, ledger, result
validation, and atomic domain commits. Neither `SpacesWorkerXPC` nor `SpacesWorkerRuntime` receives
an App Group entitlement, the Host database or App Group path, grant tables, or an ambient
credential collection.
The Worker receives only the exact generated lease/context and non-exportable handles required for
the supervised attempt and returns bounded generated results for Host validation. Provider,
harness, shell, tool, git, and PTY effects remain Worker-owned as specified by this document.

The bounded production black-box slices use a deterministic test-only harness to exercise E2, E6,
both the non-resumable and resumable branches of E8, and E13 without reading a real provider login
or credential store.
The harness is acceptance scaffolding, not a public harness or shipping provider behavior: it emits
a fixed typed result, supports a deliberate post-consume crash, and exposes bounded lifecycle
evidence for orphan detection. The successor slice additionally proves deterministic structured
progress, exact-compatible reconnect, and lost-completion-ack replay. Real provider-history
reconciliation and child-effect evidence remain production-harness work. Passing these slices does
not claim the remaining E1–E16 cases or production Codex integration.

---

## 3. Entities and references

### 3.1 AgentSession (`ags_`)

An `AgentSession` is the durable Spaceskit attachment between one configured Agent, one Space
Thread, and one harness-owned session. It is execution provenance, not conversation identity.

- One Spaces Thread MAY have many AgentSessions, including multiple Codex agents.
- One AgentSession belongs to exactly one Agent and one Thread.
- One Agent/participant MAY have concurrent AgentSessions in different Threads or attempts. Session
  control always addresses `agent_session_uid`; spec 06 projects one activity per AgentSession and
  MUST NOT collapse concurrent activity into a single participant location.
- `provider_session_ref` is foreign and opaque. For Codex it contains the Codex thread reference;
  it is never used as `thread_uid` and never exposed as a protocol uid.
- Restarting or upgrading the Worker MUST NOT mint a new AgentSession merely because the child
  process changed. A new harness conversation does mint a new AgentSession.

### 3.2 WorkspaceCheckout (`wco_`)

A `WorkspaceCheckout` records the workspace root/bookmark and optional git worktree attached to an
AgentSession. It carries provenance and deletion-preflight state; it does not grant filesystem
authority. Authority comes only from the active ContextManifest and ExecutionLease.

### 3.3 ExecutionLease (`exl_`)

An `ExecutionLease` is a Host-minted, Worker-bound immutable authorization epoch for exactly one
execution attempt. It is short-lived, single-consumption, nonce-bearing, replay-protected, and
bound to:

- principal, participant, AgentSession, Dispatch, target Turn, and optional WorkItem;
- optional `autonomy_session_uid` plus the approved mission digest;
- execution profile (`RESTRICTED | NATIVE | ISOLATED | PROVIDER_GOVERNED`; the last per the
  September 6 Codex-first amendment);
- ContextManifest digest;
- exact workspace paths/bookmarks and permitted tools/MCP surfaces;
- network policy, process/environment policy, budget/resource limits, and expiry;
- required progress, result, and audit obligations;
- the approving Ask/Client/assertion lineage when approval contributed authority; and
- an optional predecessor lease when a suspended attempt continues under newly approved authority.

For an autonomy-tagged lease, `autonomy_envelope_sha256` is exactly SHA-256 over the deterministic
canonical-proto encoding of the complete approved `AutonomyEnvelope`; it is not a caller-selected
or JSON digest. The Host MUST resolve one current, durable authority view before initial issuance,
before allocating native Worker generation, before consumption, and before issuing any recovery
successor. The view binds the active `AutonomySession`, its sole approval Ask/Client/assertion
lineage, the exact canonical live authorizing Grant set, security/registry evaluation revision,
and any approved Budget/dispatch-count reservation. Dispatch, session, and lease autonomy identity
must be either all absent or exactly equal. An immutable digest-bound snapshot is inserted in the
same transaction as the lease; absence, stale evaluation, partial provenance, or any widening
fails closed. Historical completed snapshots remain auditable after later expiry or revocation.

The Host persists lease state before delivery. The Worker presents the signed lease and nonce over
authenticated Host↔Worker IPC; the **Host** atomically compare-and-swaps it from `ISSUED` to
`CONSUMED` and returns the durable result. The Worker has no path to mutate lease storage. A second
consumption fails. Revocation or Stop makes the Host atomically mark an issued/consumed lease
`REVOKED`; temporal loss at the signed lease boundary or of an underlying Grant marks it
`EXPIRED`. Either transition notifies the bound Worker. The Worker
checks liveness before every effect and interrupts active execution. Revocation/expiry notification
is not ordinary request/response traffic: it must remain concurrently deliverable while the Worker
is blocked inside a harness or waiting for the normal lease exchange.

If policy prompts for a material deviation, the current lease is never amended. The Worker suspends
before the effect. After approval, the Host creates a fully signed successor with
`predecessor_execution_lease_uid`, revokes the predecessor, and only then permits the Worker to
consume the successor and continue the same Turn/attempt. Reusing the predecessor or issuing a
successor before the approval transaction commits is forbidden.

Starting an execution-harness child for a leased attempt is itself a process effect. Before spawn,
the Worker MUST require a configured executable registry ref present in
`authority.process.executable_refs`, the exact full
argument-vector digest in `argument_vector_sha256s`, every child environment key in
`environment_key_refs`, and `maximum_child_process_count >= 1`. An absent or empty
`ProcessAuthority` authorizes no child process. Harness selection comes only from the consumed
Host-returned `AgentSession.harness_ref`; environment variables, CLI flags, provider/model refs,
and `HarnessOption` values MUST NOT select an adapter. Lease-free discovery/probe subprocesses
remain governed by the separately bounded, credential-free, grant-gated posture in §8.2.1.

### 3.4 ContextManifest

`ContextManifest` is an immutable value object identified by its canonical SHA-256 digest, not a
separate entity. It lists only the material selected for this attempt:

- Thread turns and content ranges;
- MemoryEntry uids;
- immutable Artifact `(artifact_uid, version, sha256)` references;
- exact workspace roots and path prefixes;
- allowed tools/MCP servers and schemas;
- permitted environment keys and secret handles;
- network destinations/policy;
- provider/harness options allowed for this attempt.

An AgentSession never receives ambient Space-wide context, the Host database, raw grant tables,
unselected artifacts, or transferable credentials.

---

## 4. Capability profile

The hosting profile declares three session capabilities:

| Capability | Surface | Required by reference product |
|---|---|---|
| `profile.harness/1` | harness discovery, health, authentication instructions, models/features | yes |
| `profile.harness.permissions/1` | narrow local-owner management of the owner’s `profile.harness/1` execution Grant | optional Apple reference surface |
| `profile.execution/1` | Agents, AgentSessions, execution control and normalized status | yes |
| `profile.terminal/1` | PTY lifecycle, input/resize, terminal output stream | Gate 5A |

These are optional for coordination-core conformance. A product claiming the Spaces reference
hosting profile MUST implement `profile.harness/1` and `profile.execution/1`.
The optional `profile.harness.permissions/1` surface is defined by spec 07 §3.4. It does not
make `core.grants/1` or the ordinary GrantService reachable, and it is not a partial substitute
for that capability. Its four methods use the ordinary Grant resources and are available only
through the exact local-owner, live-owner-Participant, transport-owned-loopback route defined
there. Public capability omission of `core.grants/1` therefore does not disable this complete
narrow profile; absence or mismatch of its internal Grant-management authority does.

### 4.1 Preferred Harness Profile

Harness features are registry-coded strings (spec 02-N15). The initial registry is:

| Feature | Meaning |
|---|---|
| `auth.host_login` | Reuse a harness-owned interactive/account login. |
| `auth.api_key` | Harness accepts API-key authentication without exposing the key to clients. |
| `models.list` | List available models and defaults. |
| `session.start` | Start a persistent harness session. |
| `session.resume` | Resume by `provider_session_ref`. |
| `session.fork` | Fork a harness session without rewriting Spaces history. |
| `session.steer` | Add input to an active run. |
| `session.interrupt` | Interrupt active work. |
| `session.archive` | Archive harness session state. |
| `events.structured` | Stream typed lifecycle and work-item events. |
| `approvals.command` | Request command approval before execution. |
| `approvals.file_change` | Request file-change approval before mutation. |
| `tools.dynamic` | Invoke Worker-exposed, lease-filtered dynamic tools. |
| `usage.tokens` | Report token usage scoped to the active run/session. |
| `usage.rate_limits` | Report provider rate-limit/quota windows when available. |
| `schema.describe` | Expose a version-matched machine-readable protocol schema/capability set. |

A harness is **preferred-profile complete** when it supports start, resume, interrupt, structured
events, at least one approval surface, dynamic tools, model discovery, and schema/version health.
Missing features remain absent from the descriptor; the adapter MUST NOT infer them.

The Spaces reference product SHOULD recommend a healthy preferred-profile-complete harness over a
text-only or PTY-only adapter. It MUST respect an explicit user-selected harness.

### 4.2 Grantable capability registry

This table completes spec 07 §4.1's registry metadata. `default_decision` applies to non-owner
principals when no explicit Grant matches; the Host still intersects every allowed action with an
active lease and, where present, AutonomySession.

| Capability | Grantable | Levels | Accepted scopes | Default | Context derivation |
|---|---:|---|---|---|---|
| `profile.harness/1` | yes | read, execute | `host_wide` | DENY | Host-wide discovery/authentication; authentication additionally requires local user presence. |
| `profile.execution/1` | yes | read, execute | `host_wide`, `space_uid` | DENY | Space comes from AgentSession/Dispatch; control derives participant and session from the addressed uid. |
| `profile.terminal/1` | yes | read, execute | `host_wide`, `space_uid`, `terminal_uid` | DENY | Terminal lookup supplies Space/AgentSession; input/resize/close are execute. |
| `host.files` | yes | read, write | `host_wide`, `space_uid`, `path_prefix` | PROMPT | Canonical candidate path and Space from the normalized file operation. |
| `host.shell` | yes | execute | `host_wide`, `space_uid`, `path_prefix` | PROMPT | Canonical working directory/path plus exact executable/argument digest. |
| `host.git` | yes | read, write, execute | `host_wide`, `space_uid`, `path_prefix` | PROMPT | Canonical repository/worktree path plus normalized git operation. |
| `host.network` | yes | execute | `host_wide`, `space_uid` | PROMPT | Space plus normalized destination/service refs; domain/port bounds live in the lease authority. |
| `host.mcp` | yes | execute | `host_wide`, `space_uid` | PROMPT | Space plus MCP server/tool/schema fingerprint from the normalized call. |
| `host.tools` | yes | execute | `host_wide`, `space_uid` | PROMPT | Space plus tool ref/schema fingerprint from the normalized call. |
| `host.secrets` | yes | read | `host_wide`, `space_uid` | PROMPT | Space plus non-exportable secret-handle ref; secret values never enter evaluation context. |

For each effect the Host constructs the spec-07 `EvaluateGrantRequest` from the session principal,
acting participant, capability/level, Space, Terminal, and canonical path fields above. The
additional normalized operation metadata is hashed into the prompt-dedup context and copied into
the exact `ExecutionAuthority`; it is not inferred from provider text. A capability absent from this
registry cannot appear in a lease.

---

## 5. Wire sketch

Illustrative proto; normative schemas will be emitted in P2.

```proto
syntax = "proto3";
package spaces.v1;

enum HarnessState {
  HARNESS_STATE_UNSPECIFIED = 0;
  HARNESS_STATE_UNAVAILABLE = 1;
  HARNESS_STATE_NEEDS_INSTALL = 2;
  HARNESS_STATE_NEEDS_AUTH = 3;
  HARNESS_STATE_READY = 4;
  HARNESS_STATE_DEGRADED = 5;
  HARNESS_STATE_ERROR = 6;
  HARNESS_STATE_AUTHENTICATING = 7;
}

message HarnessDescriptor {
  string harness_ref = 1;                 // open foreign registry, e.g. openai.codex-app-server
  string display_name = 2;
  string version_ref = 3;
  HarnessState state = 4;
  repeated string feature_refs = 5;       // §4.1 registry
  repeated ModelDescriptor models = 6;
  optional string account_display_name = 7;
  optional Error error = 8;
  optional string authentication_ref = 9; // foreign active-flow ref; privacy-shaped by Host
  optional google.protobuf.Timestamp effective_expires_at = 10;
}

message ModelDescriptor {
  string provider_ref = 1;
  string model_ref = 2;
  string display_name = 3;
  bool recommended = 4;
  repeated string feature_refs = 5;
}

enum AgentSessionState {
  AGENT_SESSION_STATE_UNSPECIFIED = 0;
  AGENT_SESSION_STATE_STARTING = 1;
  AGENT_SESSION_STATE_READY = 2;
  AGENT_SESSION_STATE_RUNNING = 3;
  AGENT_SESSION_STATE_WAITING_ASK = 4;
  AGENT_SESSION_STATE_INTERRUPTING = 5;
  AGENT_SESSION_STATE_COMPLETED = 6;
  AGENT_SESSION_STATE_FAILED = 7;
  AGENT_SESSION_STATE_DISCONNECTED = 8;
  AGENT_SESSION_STATE_ARCHIVED = 9;
}

enum AgentProviderSessionPersistence {
  AGENT_PROVIDER_SESSION_PERSISTENCE_UNSPECIFIED = 0;
  AGENT_PROVIDER_SESSION_PERSISTENCE_EPHEMERAL = 1;
  AGENT_PROVIDER_SESSION_PERSISTENCE_PERSISTENT = 2;
}

message AgentSession {
  string agent_session_uid = 1;
  string agent_uid = 2;
  string participant_uid = 3;
  string space_uid = 4;
  string thread_uid = 5;
  string harness_ref = 6;
  string provider_ref = 7;
  string model_ref = 8;
  optional string provider_session_ref = 9;
  AgentSessionState state = 10;
  optional string terminal_uid = 11;
  optional string workspace_checkout_uid = 12;
  google.protobuf.Timestamp created_at = 13;
  google.protobuf.Timestamp updated_at = 14;
  optional Error last_error = 15;
  AgentProviderSessionPersistence provider_session_persistence = 16;
  optional string provider_state_ref = 17;
}

message SelectedArtifact {
  string artifact_uid = 1;
  uint32 artifact_version = 2;
  bytes content_sha256 = 3;
}

enum ExecutionNetworkMode {
  EXECUTION_NETWORK_MODE_UNSPECIFIED = 0;
  EXECUTION_NETWORK_MODE_NONE = 1;
  EXECUTION_NETWORK_MODE_ALLOW_LIST = 2;
  EXECUTION_NETWORK_MODE_UNRESTRICTED = 3;
}
message ExecutionNetworkPolicy {
  ExecutionNetworkMode mode = 1;
  repeated string destination_refs = 2;
}

enum ExecutionProfile {
  EXECUTION_PROFILE_UNSPECIFIED = 0;
  EXECUTION_PROFILE_RESTRICTED = 1;  // no shell
  EXECUTION_PROFILE_NATIVE = 2;      // trusted host execution, not containment
  EXECUTION_PROFILE_ISOLATED = 3;    // isolated compatible workload
  EXECUTION_PROFILE_PROVIDER_GOVERNED = 4;  // provider's own sandbox/approvals govern; never containment
}

// Per-dispatch preferences, never authority. The Host validates them against the selected
// harness descriptor, Grants, AutonomySession, and the ExecutionLease it later mints.
message ExecutionOverrides {
  optional string harness_ref = 1;
  optional string model_ref = 2;
  optional string reasoning_effort_ref = 3;
  optional ExecutionProfile execution_profile = 4;
}

message ContextManifest {
  repeated string turn_uids = 1;
  repeated string memory_entry_uids = 2;
  repeated SelectedArtifact selected_artifacts = 3;
  repeated string workspace_path_prefixes = 4;
  repeated string tool_refs = 5;
  repeated string mcp_server_refs = 6;
  repeated string environment_key_refs = 7;
  repeated string secret_handle_refs = 8;
  ExecutionNetworkPolicy network_policy = 9;
  bytes canonical_sha256 = 10;
  repeated SelectedTurn selected_turns = 11; // exact content ranges; when present supersedes
                                              // whole-turn selection in turn_uids for that Turn
  repeated ToolSchemaSelection tool_schemas = 12;
  repeated HarnessOption harness_options = 13;
}

message SelectedTurn {
  string turn_uid = 1;
  repeated ContentRange content_ranges = 2;
}
message ContentRange { uint32 start_part_index = 1; uint32 end_part_index_exclusive = 2; }
message ToolSchemaSelection {
  string tool_ref = 1;
  string media_type_ref = 2;
  bytes canonical_schema = 3;
  bytes schema_sha256 = 4;
}
message HarnessOption {
  string option_ref = 1;
  string media_type_ref = 2;
  bytes canonical_value = 3;
  bytes value_sha256 = 4;
}

message ProcessAuthority {
  repeated string executable_refs = 1;
  repeated bytes argument_vector_sha256s = 2;
  repeated string environment_key_refs = 3;
  repeated string secret_handle_refs = 4;
  uint32 maximum_child_process_count = 5;
}

For the v1 single-child profile, an argument-vector digest is
`SHA-256(UTF8("spaces.v1/process-argument-vector/v1\0") || u32be(argc) ||
each(u32be(UTF8(argument).byte_length) || UTF8(argument)))`. The vector is the complete array passed
to process spawn, including the resolved executable path at index zero. Empty vectors, NUL, invalid
Unicode, and values exceeding unsigned 32-bit framing fail closed; empty arguments are admitted and
frame unambiguously as `u32be(0)` followed by zero bytes. An executable ref is a stable trusted-registry
name resolved to an absolute executable by Worker configuration; it is neither a path nor a shell
command. The current wire has independent repeated executable-ref and argv-digest fields, and this profile permits exactly one of each. General
multi-command pairing requires an owning additive wire decision rather than positional inference.
message ResourceAuthority {
  optional uint64 maximum_wall_time_ms = 1;
  optional uint64 maximum_cpu_time_ms = 2;
  optional uint64 maximum_memory_bytes = 3;
  optional uint64 maximum_output_bytes = 4;
  optional uint64 maximum_token_count = 5;
  optional MonetaryAmount maximum_cost = 6;
  optional uint64 maximum_context_bytes = 7;
}
message ExecutionObligations {
  uint64 progress_interval_ms = 1;
  bool report_tool_calls = 2;
  bool report_file_changes = 3;
  bool report_usage = 4;
  bool report_final_verification = 5;
}
message ExecutionAuthority {
  repeated CapabilityAllowance capability_allowances = 1; // spec 07 shapes
  repeated string workspace_path_prefixes = 2;
  repeated ToolSchemaSelection tools = 3;
  repeated string mcp_server_refs = 4;
  ExecutionNetworkPolicy network_policy = 5;
  ProcessAuthority process = 6;
  ResourceAuthority resources = 7;
  repeated string effect_refs = 8;
  ExecutionObligations obligations = 9;
}

enum ExecutionLeaseState {
  EXECUTION_LEASE_STATE_UNSPECIFIED = 0;
  EXECUTION_LEASE_STATE_ISSUED = 1;
  EXECUTION_LEASE_STATE_CONSUMED = 2;
  EXECUTION_LEASE_STATE_COMPLETED = 3;
  EXECUTION_LEASE_STATE_REVOKED = 4;
  EXECUTION_LEASE_STATE_EXPIRED = 5;
}

enum ExecutionLeasePurpose {
  EXECUTION_LEASE_PURPOSE_UNSPECIFIED = 0;
  EXECUTION_LEASE_PURPOSE_AGENT_TURN = 1;
  EXECUTION_LEASE_PURPOSE_WORK_PRECHECK = 2;
  EXECUTION_LEASE_PURPOSE_WORK_VERIFICATION = 3;
  EXECUTION_LEASE_PURPOSE_BRIDGE_WEBHOOK = 4;
  EXECUTION_LEASE_PURPOSE_BRIDGE_COMMAND = 5;
}

message ExecutionLease {
  string execution_lease_uid = 1;
  string worker_ref = 2;
  string principal_uid = 3;
  string participant_uid = 4;
  optional string agent_session_uid = 5;
  optional string dispatch_uid = 6;
  optional string turn_uid = 7;
  optional string work_item_uid = 8;
  optional string autonomy_session_uid = 9;
  optional bytes autonomy_envelope_sha256 = 10;
  ExecutionProfile execution_profile = 11;
  bytes context_manifest_sha256 = 12;
  bytes nonce = 13;
  google.protobuf.Timestamp issued_at = 14;
  google.protobuf.Timestamp expires_at = 15;
  bytes host_signature = 16;
  optional bytes mission_digest_sha256 = 17;
  ContextManifest context_manifest = 18;
  ExecutionAuthority authority = 19;
  bytes authority_sha256 = 20;
  optional string predecessor_execution_lease_uid = 21;
  optional string approval_ask_uid = 22;
  optional string approval_client_uid = 23;
  optional bytes approval_assertion_sha256 = 24;
  reserved 25; // mutable Host lease state is not part of the immutable signed token
  repeated string authorizing_grant_uids = 26;
  ExecutionLeasePurpose purpose = 27;
  optional string work_attempt_uid = 28;
  optional string bridge_uid = 29;
  optional bytes operation_input_sha256 = 30;
  optional bytes materialized_context_sha256 = 31;
}

message MaterializedContentPart {
  uint32 part_index = 1;
  ContentPart part = 2;
}
message MaterializedTurn {
  string turn_uid = 1;
  string participant_uid = 2;
  repeated MaterializedContentPart content_parts = 3;
  string thread_uid = 4;
  string space_uid = 5;
}
message MaterializedExecutionContext {
  string input_turn_uid = 1;
  repeated MaterializedTurn turns = 2;
}

message ConsumeExecutionLeaseRequest {
  string execution_lease_uid = 1;
  string worker_ref = 2;
  bytes nonce = 3;
  bytes host_signature = 4;
}
message ConsumeExecutionLeaseResponse {
  ExecutionLease lease = 1;
  google.protobuf.Timestamp consumed_at = 2;
  ExecutionLeaseState state = 3;
  MaterializedExecutionContext materialized_context = 4;
  AgentSession agent_session = 5;
  uint64 acknowledged_progress_seq = 6;
  Turn acknowledged_turn = 7;
  optional AgentTurnProviderBinding provider_turn_binding = 8;
  optional WorkEffectInvocation work_effect_invocation = 9;
  optional BridgeDeliveryInvocation bridge_delivery_invocation = 10;
}
message BindAgentSessionProviderRequest {
  string execution_lease_uid = 1;
  string provider_session_ref = 2;
  string idempotency_key = 3;
  AgentProviderSessionPersistence provider_session_persistence = 4;
}
message BindAgentSessionProviderResponse { AgentSession agent_session = 1; }
message AgentTurnProviderBinding {
  string turn_uid = 1;
  string agent_session_uid = 2;
  string provider_session_ref = 3;
  string provider_turn_ref = 4;
  google.protobuf.Timestamp bound_at = 5;
  string establishing_execution_lease_uid = 6;
  AgentProviderSessionPersistence provider_session_persistence = 7;
  optional string provider_state_ref = 8;
}
message BindAgentTurnProviderRequest {
  string execution_lease_uid = 1;
  string provider_turn_ref = 2;
  string idempotency_key = 3;
}
message BindAgentTurnProviderResponse { AgentTurnProviderBinding binding = 1; }
enum AgentTurnProviderTerminalOutcome {
  AGENT_TURN_PROVIDER_TERMINAL_OUTCOME_UNSPECIFIED = 0;
  AGENT_TURN_PROVIDER_TERMINAL_OUTCOME_COMPLETED = 1;
  AGENT_TURN_PROVIDER_TERMINAL_OUTCOME_CANCELLED = 2;
  AGENT_TURN_PROVIDER_TERMINAL_OUTCOME_FAILED = 3;
}
enum AgentTurnProviderTerminalSource {
  AGENT_TURN_PROVIDER_TERMINAL_SOURCE_UNSPECIFIED = 0;
  AGENT_TURN_PROVIDER_TERMINAL_SOURCE_TERMINAL_OBSERVATION = 1;
  AGENT_TURN_PROVIDER_TERMINAL_SOURCE_AUTHORITATIVE_CANCEL_CONFIRMATION = 2;
}
enum AgentTurnProviderSessionDisposition {
  AGENT_TURN_PROVIDER_SESSION_DISPOSITION_UNSPECIFIED = 0;
  AGENT_TURN_PROVIDER_SESSION_DISPOSITION_REUSABLE = 1;
  AGENT_TURN_PROVIDER_SESSION_DISPOSITION_NOT_PROVEN_REUSABLE = 2;
}
message AgentTurnProviderTerminalReceipt {
  AgentTurnProviderBinding binding = 1;
  bytes provider_turn_binding_sha256 = 2;
  string harness_ref = 3;
  string provider_ref = 4;
  AgentTurnProviderTerminalSource terminal_source = 5;
  AgentTurnProviderTerminalOutcome outcome = 6;
  AgentTurnProviderSessionDisposition session_disposition = 7;
  string validator_ref = 8;
  bytes evidence_schema_sha256 = 9;
  bytes evidence_sha256 = 10;
  bytes evidence = 11;
  google.protobuf.Timestamp observed_at = 12;
  google.protobuf.Timestamp recorded_at = 13;
  string predecessor_execution_lease_uid = 14;
}
message RecordAgentTurnProviderTerminalRequest {
  string predecessor_execution_lease_uid = 1;
  bytes provider_turn_binding_sha256 = 2;
  AgentTurnProviderTerminalSource terminal_source = 3;
  AgentTurnProviderTerminalOutcome outcome = 4;
  AgentTurnProviderSessionDisposition session_disposition = 5;
  string validator_ref = 6;
  bytes evidence_schema_sha256 = 7;
  bytes evidence_sha256 = 8;
  bytes evidence = 9;
  google.protobuf.Timestamp observed_at = 10;
  string idempotency_key = 11;
}
message RecordAgentTurnProviderTerminalResponse {
  AgentTurnProviderTerminalReceipt receipt = 1;
}
message ProviderTurnCleanupCommand {
  string predecessor_execution_lease_uid = 1;
  AgentTurnProviderBinding binding = 2;
  bytes provider_turn_binding_sha256 = 3;
  string harness_ref = 4;
  string provider_ref = 5;
  string idempotency_key = 6;
}
message AgentTurnHeartbeat {}
message AgentTurnProgress {
  oneof progress {
    AgentTurnHeartbeat heartbeat = 1;
    TurnPartAdded part_added = 2;
    TurnPartDelta part_delta = 3;
    TurnPartUpdated part_updated = 4;
  }
  optional string provider_event_ref = 5;
}
message ReportAgentTurnProgressRequest {
  string execution_lease_uid = 1;
  uint64 progress_seq = 2;
  AgentTurnProgress progress = 3;
}
message ReportAgentTurnProgressResponse {
  uint64 acknowledged_progress_seq = 1;
  optional uint64 committed_space_ledger_seq = 2;
  google.protobuf.Timestamp acknowledged_at = 3;
}
message AgentTurnAskIntent {
  AskKind kind = 1; // QUESTION, CONFIRMATION, or INPUT only
  string prompt = 2;
  string body = 3;
  repeated AskOption options = 4;
  bool allows_free_text = 5;
  optional string default_option_key = 6;
  optional uint64 timeout_ms = 7;
  AskExpiryBehavior expiry_behavior = 8;
  optional ExtensionDetail extension = 9;
}
message RequestAgentTurnAskRequest {
  string execution_lease_uid = 1;
  uint64 acknowledged_progress_seq = 2;
  AgentTurnAskIntent intent = 3;
  string idempotency_key = 4;
}
message PreparedAgentTurnAskResolution {
  string ask_uid = 1;
  string execution_lease_uid = 2;
  uint64 worker_generation = 3;
  AskState state = 4;
  AskResolution resolution = 5;
  AnswerCommitMode committed_mode = 6;
  bytes runtime_binding_sha256 = 7;
  bytes delivery_sha256 = 8;
  google.protobuf.Timestamp prepared_at = 9;
}
message RequestAgentTurnAskResponse {
  PreparedAgentTurnAskResolution prepared_resolution = 1;
}
message AcknowledgeAgentTurnAskResolutionRequest {
  string ask_uid = 1;
  string execution_lease_uid = 2;
  bytes delivery_sha256 = 3;
  string idempotency_key = 4;
}
message AcknowledgeAgentTurnAskResolutionResponse {
  Ask ask = 1;
  AgentSession agent_session = 2;
  uint64 committed_space_ledger_seq = 3;
  google.protobuf.Timestamp acknowledged_at = 4;
}
message RevokeExecutionLeaseRequest {
  string execution_lease_uid = 1;
  string reason_ref = 2;
}
message RevokeExecutionLeaseResponse {
  ExecutionLease lease = 1;
  ExecutionLeaseState state = 2;
}
message ExecutionLeaseInterruption {
  ExecutionLease lease = 1;
  ExecutionLeaseState state = 2; // REVOKED or EXPIRED only
  string reason_ref = 3;
  uint64 worker_generation = 4;
  google.protobuf.Timestamp force_at = 5;
}
enum ExecutionInterruptionCleanupDisposition {
  EXECUTION_INTERRUPTION_CLEANUP_DISPOSITION_UNSPECIFIED = 0;
  EXECUTION_INTERRUPTION_CLEANUP_DISPOSITION_HARNESS_ACKNOWLEDGED = 1;
  EXECUTION_INTERRUPTION_CLEANUP_DISPOSITION_CHILDREN_REAPED = 2;
  EXECUTION_INTERRUPTION_CLEANUP_DISPOSITION_FORCED_PROCESS_GROUP_TERMINATION = 3;
}
message AcknowledgeExecutionLeaseInterruptionRequest {
  string execution_lease_uid = 1;
  bytes interruption_sha256 = 2;
  string idempotency_key = 3;
  ExecutionInterruptionCleanupDisposition cleanup_disposition = 4;
}
message AcknowledgeExecutionLeaseInterruptionResponse {
  ExecutionLease lease = 1;
  ExecutionLeaseState state = 2;
  optional Turn turn = 3;
  optional AgentSession agent_session = 4;
  optional uint64 committed_space_ledger_seq = 5;
  optional WorkAttempt work_attempt = 6;
}
message CompleteExecutionLeaseRequest {
  string execution_lease_uid = 1;
  bytes result_sha256 = 2;
  optional AgentTurnCompletion agent_turn = 3; // required only for AGENT_TURN
  optional TurnUsage final_lease_cumulative_usage = 4; // lease-local; spec 10
  string idempotency_key = 5;
  uint64 final_progress_seq = 6;
}
message AgentTurnCompletion {
  TurnStatus terminal_status = 1;       // COMPLETED, FAILED, or CANCELLED only
  repeated ContentPart final_parts = 2; // complete final Turn-part snapshot
  optional Error error = 3;
}
message CompleteExecutionLeaseResponse {
  ExecutionLease lease = 1;
  ExecutionLeaseState state = 2;
  optional Turn turn = 3;
  optional AgentSession agent_session = 4;
  optional uint64 committed_space_ledger_seq = 5;
}
message WorkerLeaseExchangeRequest {
  oneof request {
    ConsumeExecutionLeaseRequest consume = 1;
    BindAgentSessionProviderRequest bind_provider = 2;
    ReportAgentTurnProgressRequest report_progress = 3;
    CompleteExecutionLeaseRequest complete = 4;
    AcknowledgeExecutionLeaseInterruptionRequest acknowledge_interruption = 5;
    BindAgentTurnProviderRequest bind_turn_provider = 6;
    ReportUsageRequest report_usage = 7; // spec 10 request on this private relay only
    ReportWorkEffectResultRequest report_work_effect_result = 8; // spec 08
    RequestAgentTurnAskRequest request_ask = 9;
    AcknowledgeAgentTurnAskResolutionRequest acknowledge_ask_resolution = 10;
    ReportBridgeDeliveryResultRequest report_bridge_delivery_result = 11;
  }
}
message WorkerLeaseExchangeResponse {
  oneof response {
    ConsumeExecutionLeaseResponse consume = 1;
    BindAgentSessionProviderResponse bind_provider = 2;
    ReportAgentTurnProgressResponse report_progress = 3;
    CompleteExecutionLeaseResponse complete = 4;
    AcknowledgeExecutionLeaseInterruptionResponse acknowledge_interruption = 5;
    BindAgentTurnProviderResponse bind_turn_provider = 6;
    ReportUsageResponse report_usage = 7; // spec 10 response on this private relay only
    ReportWorkEffectResultResponse report_work_effect_result = 8; // spec 08
    RequestAgentTurnAskResponse request_ask = 9;
    AcknowledgeAgentTurnAskResolutionResponse acknowledge_ask_resolution = 10;
    ReportBridgeDeliveryResultResponse report_bridge_delivery_result = 11;
  }
}

// Authenticated component IPC only. The Host implements every transition and durable CAS; this
// service is never granted to remote/client sessions and is not a public remote-control surface.
service WorkerLeaseService {
  rpc ConsumeExecutionLease(ConsumeExecutionLeaseRequest) returns (ConsumeExecutionLeaseResponse);
  rpc BindAgentSessionProvider(BindAgentSessionProviderRequest)
      returns (BindAgentSessionProviderResponse);
  rpc BindAgentTurnProvider(BindAgentTurnProviderRequest)
      returns (BindAgentTurnProviderResponse);
  rpc ReportAgentTurnProgress(ReportAgentTurnProgressRequest)
      returns (ReportAgentTurnProgressResponse);
  rpc RequestAgentTurnAsk(RequestAgentTurnAskRequest)
      returns (RequestAgentTurnAskResponse);
  rpc AcknowledgeAgentTurnAskResolution(AcknowledgeAgentTurnAskResolutionRequest)
      returns (AcknowledgeAgentTurnAskResolutionResponse);
  rpc CompleteExecutionLease(CompleteExecutionLeaseRequest) returns (CompleteExecutionLeaseResponse);
  rpc RevokeExecutionLease(RevokeExecutionLeaseRequest) returns (RevokeExecutionLeaseResponse);
  rpc AcknowledgeExecutionLeaseInterruption(AcknowledgeExecutionLeaseInterruptionRequest)
      returns (AcknowledgeExecutionLeaseInterruptionResponse);
}

// Authenticated component IPC for a Host-selected provider cleanup adapter. This is independent of
// the Worker lease exchange and never consumes an ISSUED recovery successor.
service ProviderTurnCleanupService {
  rpc RecordAgentTurnProviderTerminal(RecordAgentTurnProviderTerminalRequest)
      returns (RecordAgentTurnProviderTerminalResponse);
}

For `AGENT_TURN`, completion requires `agent_turn` plus the final lease-local cumulative usage and
the Host validates/commits the result, spec-10 charge, terminal Turn event, and Dispatch aggregate
in one transaction. For Work/Bridge purposes, typed result bodies travel through spec 08's
component-only report RPCs, which complete the lease in the same transaction; a bare
`result_sha256` can never advance domain state.

The Host materializes the selected immutable Turn bodies before lease delivery. It encodes one
`MaterializedExecutionContext` in signed prompt order, hashes its Spaces Canonical Proto Encoding,
and places that 32-byte digest in `ExecutionLease.materialized_context_sha256`. The consume response
returns those exact bytes plus the exact stored `AgentSession`; the Worker recomputes the digest and
requires every materialized `thread_uid`/`space_uid` to equal that session. It rejects a missing,
extra, duplicate, reordered, cross-Thread/cross-Space, out-of-range, or mismatched part before
any harness call. `input_turn_uid` is the Dispatch input Turn. Each part retains its original index
and must match `ContextManifest.selected_turns`, or the whole Turn when selected only by
`turn_uids`. The effective selected set is their union; each list is duplicate-free and a
`selected_turns` entry is the sole range override for its uid. The Host orders the union by the
spec-04 first-appearance `(Space-ledger seq, DispatchCreated ordinal)` order, requires both manifest
lists to preserve that relative order, requires the completed Dispatch input Turn last and in full,
and excludes the target output Turn, nonterminal Turns, and Turns first appearing after the input.
Ranges are nonempty, increasing, nonoverlapping, nonadjacent, within the durable part vector, and
emit exact original indices. Canonical context bytes must not exceed signed `maximum_context_bytes`, and the complete
canonical outer consume exchange response—including lease, session, timestamp, progress head, the
current acknowledged target Turn, and protobuf framing—must not exceed the 1,048,576-byte
generated-body cap. The Host rejects either
oversize condition before the consume CAS. The Worker independently verifies both after decode;
there is no opaque option, runtime serializer, Worker database read, or private alternate body.

The interruption/acknowledgement request is shared by consumed `AGENT_TURN` and Work shell leases.
Spec 08 owns the Work terminal classification. A Work acknowledgement requires
`CHILDREN_REAPED` or trusted `FORCED_PROCESS_GROUP_TERMINATION`, may return the atomically updated
`WorkAttempt`, and MUST NOT fabricate an AgentSession, Turn, or Space-ledger coordinate. Bridge
cleanup remains purpose-specific and unavailable until its owning result contract is executable.

The component exchange uses the generated `WorkerLeaseExchangeRequest`/`Response` oneofs on the
private native relay. After an Agent-Turn consume it permits zero or more strictly ordered
bind/progress/usage rounds, at most one live Agent-Turn Ask round, then exactly one terminal
completion or interruption acknowledgement.
After a Work consume it permits exactly one field-8 `ReportWorkEffectResult` or interruption
acknowledgement. After a Bridge consume it permits exactly one field-11
`ReportBridgeDeliveryResult`; the consume response's authenticated field-10 invocation is the sole
source of the destination and canonical body. The field-7 usage
arm reuses spec 10's generated `ReportUsageRequest`/`Response`; it does not add another
`WorkerLeaseService` RPC or expose the Worker relay to ordinary clients. A Worker accepts only the
Host-derived attribution for its exact live lease. `stop_required` is sticky and blocks the next
divisible provider/tool effect while leaving exact report replay, cleanup, progress, and terminal
completion available. `ExecutionLeaseInterruption`
travels on the independent Host→Worker control path and is not inserted into the response oneof.
`interruption_sha256` is SHA-256 over its Spaces Canonical Proto Encoding; the acknowledgement must
echo that exact digest, carry a non-unspecified cleanup disposition, and use the ordinary exchange
only after harness cleanup. `HARNESS_ACKNOWLEDGED` returns the reusable session to `READY`.
`CHILDREN_REAPED` or `FORCED_PROCESS_GROUP_TERMINATION` returns a bound foreign session to
`DISCONNECTED`; an unbound session returns to `READY` because no foreign conversation exists.
The forced disposition is accepted only from the trusted native supervisor after process-group
reaping, never from a self-asserted Worker request. The private Apple relay binds that proof to the
exact Worker generation and `interruption_sha256`; Swift and C echo those opaque proof bytes but do
not synthesize this protobuf acknowledgement. The Host constructs the forced acknowledgement from
durable interruption truth only after the native proof succeeds and the stored `force_at` has
arrived. The initial terminal reason registry is `turn_cancelled`, `dispatch_cancelled`,
`autonomy_stopped`, `grant_revoked`, `approval_client_revoked`, `lease_expired`,
`wall_time_exceeded`, and `host_shutdown`. Only `lease_expired | wall_time_exceeded` pair with
`EXPIRED`; every other terminal reason pairs with `REVOKED`. `lease_expired` covers temporal loss
of the signed lease itself or any immutable underlying Grant named by it; the durable
authority-loss journal retains the precise causal Grant set, so the Worker-facing reason does not
erase provenance. Every valid terminal pair makes this target Turn `CANCELLED` after cleanup.

`budget_cap_decreased` and `accounting_cap_exceeded` are distinct nonterminal `REVOKED` controls.
They fence authority before delivery, disconnect the AgentSession after graceful or trusted forced
cleanup, and leave the Turn and Dispatch in their existing nonterminal states so a separately
authorized successor may resume them. `accounting_cap_exceeded` is Host-policy suspension caused
by another target's accepted shared-cap report; it is never an actor-attributed cancellation.
An `ISSUED` accounting sibling with no allocated Worker generation may be fenced immediately. If
a generation was already allocated, the same fence transaction MUST also persist a request bound
to that exact generation and cutoff witness. The Host then uses the authenticated native
generation-teardown operation and durably records its `generation || request_sha256` receipt.
Revocation prevents Consume immediately, but absence MUST NOT be inferred from the issued state,
the disconnected AgentSession, a losing start error, or Host restart; a successor cannot rely on
native quiescence until the receipt exists.
Swift and C relay layers remain protobuf-opaque. Every body is one canonical generated message;
sequence gaps, duplicate private frames, unknown oneofs, and a body above 1,048,576 bytes fail
closed.

message ListHarnessesRequest { uint32 limit = 1; optional string cursor = 2; }
message ListHarnessesResponse {
  repeated HarnessDescriptor harnesses = 1;
  optional string next_cursor = 2;
  reserved 3; // no harness state stream exists; pagination is not an H2 snapshot
}
message ProbeHarnessRequest { string harness_ref = 1; }
message ProbeHarnessResponse { HarnessDescriptor harness = 1; }

message BeginHarnessAuthenticationRequest {
  string harness_ref = 1;
  string mode_ref = 2;
  string idempotency_key = 3;
}
message BeginHarnessAuthenticationResponse {
  string authentication_ref = 1;
  optional string authorization_url = 2;
  optional string user_code = 3;
  google.protobuf.Timestamp expires_at = 4;
}
message CancelHarnessAuthenticationRequest {
  string harness_ref = 1;
  string authentication_ref = 2; // foreign Worker-adapter flow reference; never provider login id
}
message CancelHarnessAuthenticationResponse { HarnessDescriptor harness = 1; }

message ListAgentSessionsRequest {
  optional string space_uid = 1; optional string thread_uid = 2;
  optional AgentSessionState state = 3; uint32 limit = 4; optional string cursor = 5;
}
message ListAgentSessionsResponse {
  repeated AgentSession agent_sessions = 1;
  optional string next_cursor = 2;
  reserved 3; // current entity query; live activity is spec 06 snapshot state
}
message GetAgentSessionRequest { string agent_session_uid = 1; }
message GetAgentSessionResponse { AgentSession agent_session = 1; }
message InterruptAgentSessionRequest { string agent_session_uid = 1; string reason = 2; }
message InterruptAgentSessionResponse { AgentSession agent_session = 1; }
message ForkAgentSessionRequest {
  string agent_session_uid = 1; string target_thread_uid = 2; string idempotency_key = 3;
}
message ForkAgentSessionResponse { AgentSession agent_session = 1; }

service HarnessService {
  rpc ListHarnesses(ListHarnessesRequest) returns (ListHarnessesResponse);
  rpc ProbeHarness(ProbeHarnessRequest) returns (ProbeHarnessResponse);
  rpc BeginHarnessAuthentication(BeginHarnessAuthenticationRequest)
      returns (BeginHarnessAuthenticationResponse);
  rpc CancelHarnessAuthentication(CancelHarnessAuthenticationRequest)
      returns (CancelHarnessAuthenticationResponse);
}
service AgentExecutionService {
  rpc ListAgentSessions(ListAgentSessionsRequest) returns (ListAgentSessionsResponse);
  rpc GetAgentSession(GetAgentSessionRequest) returns (GetAgentSessionResponse);
  rpc InterruptAgentSession(InterruptAgentSessionRequest) returns (InterruptAgentSessionResponse);
  rpc ForkAgentSession(ForkAgentSessionRequest) returns (ForkAgentSessionResponse);
}

message ProviderClientEvent {
  string provider_event_ref = 1; // open harness-native event kind, diagnostic only
  string content_type_ref = 2;   // e.g. application/json or text/plain
  bytes payload = 3;             // bounded and privacy-redacted before publication
  optional string correlation_ref = 4;
}
```

`ContextManifest.canonical_sha256` is computed using spec 01 §4.1.1 Spaces Canonical Proto
Encoding v1 with that field cleared. `ExecutionLease.authority_sha256` is computed over the same
canonical encoding of `authority`. `ExecutionLease.host_signature` is computed over
`"spaces.v1/execution-lease" || 0x00 || deterministic_proto(ExecutionLease)` with `host_signature`
cleared, where `deterministic_proto` means spec 01 §4.1.1, and covers every other lease field,
including the complete embedded manifest/authority,
mission/envelope digests, predecessor, approval lineage, Grants, nonce, Worker, and expiry. Mutable
Host lease state is stored beside the signed token and returned by transition IPC; it is not signed
back into the immutable authorization.
The Worker recomputes both digests before requesting Host CAS consumption and rejects any mismatch.
Implementations MUST reject a digest/signature that used a different canonicalization.

Lease subject fields are purpose-closed. `AGENT_TURN` requires `agent_session_uid`, `dispatch_uid`,
and `turn_uid` and forbids `work_attempt_uid`/`bridge_uid`. A work precheck or verification lease
requires `work_item_uid` and `work_attempt_uid`, forbids `bridge_uid`, and MAY omit agent-session,
Dispatch, and Turn identity when the effect occurs outside a Dispatch. A bridge lease requires
`bridge_uid`, forbids work/agent/Dispatch/Turn identity, and binds the exact canonical destination
and body through `operation_input_sha256`. Every non-agent purpose requires that digest; a missing,
extra, or cross-purpose subject field fails before lease consumption. Spec 08 owns the WorkAttempt/
Bridge lifecycle and destination semantics; this spec continues to own signature, single-use CAS,
Worker binding, expiry, authority, revocation, and result acceptance.

For an agent Turn, `resources.maximum_token_count` and `resources.maximum_cost` carry the strictest
effective ceilings from spec 10 reservations, Dispatch caps, live Budgets, any approved override,
the approved autonomy binding, and Host policy. The Worker MUST report cumulative usage through
spec 10 `UsageService.ReportUsage` under this exact live lease, stop before the next divisible
provider/tool effect when a cap is reached, and never treat a missing cost as zero. A successor
lease may widen a cap only after the Host atomically reserves the increase and completes any
required budget/autonomy approval.

Authentication responses contain instructions, never credentials. `authentication_ref` is a
Worker-adapter-minted opaque foreign flow reference distinct from Codex's provider-native login
identifier; the latter never leaves the Worker. It is 1–128 UTF-8 bytes. Harness-adapter-minted
handles occupy the foreign harness namespace and use `_ref` under spec 02-N4; they are not
Host/protocol entities, never receive a typed uid, and do not become provider login ids. Apple v1
admits `BeginHarnessAuthentication` only for exactly two harnesses — `openai.codex-app-server` and
`anthropic.claude-code` — with exact mode `auth.host_login`, the authenticated same-host local
owner, `profile.harness/1 execute`, and a fresh single-use local-user-presence result bound to the
canonical request over authenticated component IPC. Remote begin and client-supplied presence
Booleans are denied. For `openai.codex-app-server`, the Worker maps this mode only to Codex
app-server `account/login/start { type: "chatgpt" }`; device-code and API-key modes are not v1
fallbacks.
The response carries a bounded HTTPS authorization URL, no `user_code`, and the earlier of the
provider expiry or a Host-owned ten-minute deadline.

For `anthropic.claude-code`, the Worker maps this mode only to the fixed argv
`claude auth login --claudeai`, spawned under exactly the same Worker custody as Codex enrollment —
spec 01 operation 28, the admitted installed image, the `.claude` store inside the closed persistent
profile, and no caller-supplied path, argv, environment, or login mode. Subscription login is the
sole v1 mode: API-key and device-code modes are not fallbacks. The Worker must obtain the actual bounded HTTPS browser-launch request, apply the byte-identical
lexical accept/reject rule below, and return it unchanged as `WAITING_FOR_USER`. The September6
pinned observation proves that stdout prints a different, manual-code redirect URL; that printed
URL is not an admissible source for the loopback-only flow. The browser handoff mechanism must
preserve the Worker/Apple-effects boundary and exact generation custody. Until its transport and
enrollment-only environment contract are implemented and reviewed, operation28 remains unavailable.
A development browser recorder is not a production handoff implementation. The browser-request URL must
have the exact path `/cai/oauth/authorize`, no fragment, and exactly one `redirect_uri` query
parameter. After one query decoding, that parameter must be exactly
`http://localhost:<port>/callback`, where port is a canonical decimal integer in 1..65535. Reject
userinfo, alternate hosts, omitted/zero/noncanonical ports, additional callback path/query/fragment,
and the printed manual-code redirect. This shape check does not authenticate the handoff or prove
listener custody; the native supervisor must bind the request to its admitted live enrollment child.

The private native browser-request exchange uses one connected AF_UNIX socket per attempt, after
reciprocal kernel-audit-token code identity and admitted bundle-digest validation. It is not a
public protocol stream. The supervisor sends `SCBH` (four ASCII bytes), version byte1, its existing
nonzero enrollment generation (u64 big-endian), and a fresh 32-byte cryptographic challenge.
The signed helper echoes those 45 bytes, followed by its own `getppid()` (u32 big-endian), URL
length (u16 big-endian, 1..2048), and the unchanged URL bytes, then half-closes its write side.
The supervisor rejects a mismatched echo, malformed length, embedded NUL, trailing bytes, or
missing EOF. Its admission callback must revalidate the active generation, the authenticated
helper's relationship to the live sealed Claude child, and the URL before consuming the request.
Only then does it send the one-byte acknowledgement `1`. This acknowledgement is delivery
acceptance, not login completion; waiting for Claude to exit before sending it would deadlock
the loopback flow. A lost acknowledgement never makes a consumed request reusable.
Socket I/O has one monotonic deadline of at most ten seconds per exchange, within the existing
enrollment deadline. Shutdown cancels a pending exchange; every outcome shuts down the socket,
and no socket is reused. Admission callbacks must be bounded and recheck cancellation before
consumption. No raw URL is persisted or logged. This transport alone does not authorize Begin,
release process custody, register operation28, or expand the production environment contract.

The browser-request endpoint is a dedicated signed `SpacesBrowserHandoff` executable beside
`SpacesWorkerRuntime` in the Worker bundle's Helpers directory. It accepts exactly one original
URL argument, never a command or browser action, and exits without logging that argument.
For operation28 only, native enrollment may append exactly three native-selected values to the
ordinary six-key Claude environment: `BROWSER` is that admitted helper's absolute path,
`SPACES_CLAUDE_HANDOFF_SOCKET` is the generation-owned socket path, and
`SPACES_WORKER_GENERATION` is the existing nonzero generation in canonical decimal. These are
not bearer credentials and are not client-supplied authority. Execution and account-probe
environments remain unchanged. No shell expansion or ambient browser override is allowed.
The socket is mode0600 under a fresh user-owned mode0700 directory and has a canonical path
without symlink components. The helper requires the same effective user and Developer ID team;
it compares the live `dev.spaceskit.Spaces.worker-runtime` peer digest with the validated sibling
runtime code file before sending URL bytes. The enclosing Worker bundle and sibling helper digest
must also be admitted by the native supervisor. The one-shot helper imposes a ten-second process
deadline covering connection and signing checks as well as transport. It launches no subprocess.
These helper rules authorize only relaying the browser request. The supervisor still owns sealed
Claude child/generation validation, Begin admission, callback validation and exact cleanup.
 The account probe is the fixed argv
`claude auth status --json` behind spec 01 operation 29; the Worker extracts only the account-present
Boolean and one bounded display-only account name (max 256 bytes) and never returns or logs an
account identifier, email, organization id, token, or raw account object. When that probe already
proves an account, Begin returns `ACCOUNT_ALREADY_PRESENT` without starting a login.
The pinned 2.1.236 account-status decoder accepts at most 16,384 stdout bytes, strict UTF-8 JSON
with no duplicate keys, and only the observed first-party subscription shapes. Present means exit
0, `loggedIn: true`, `authMethod: "claude.ai"`, `apiProvider: "firstParty"`, and the four string
metadata fields `email`, `orgId`, `orgName`, `subscriptionType`. Absent means exit1,
`loggedIn: false`, `authMethod: "none"`, `apiProvider: "firstParty"`, and no metadata fields.
Present metadata must be nonempty, at most 4,096 UTF-8 bytes per field, without C0/C1/DEL controls;
it is validated and discarded. Unknown fields, other auth/provider variants, malformed output or
exit/status contradictions are unavailable, never absent. This implementation projects only the
Boolean and omits the optional display name. Decoding alone supplies no custody or readiness:
operation29 must additionally validate the installed image and prove exact-generation reap.

Claude Code completes its subscription login through a loopback OAuth callback that the provider
child itself listens for. That enrollment-only loopback callback is explicitly authorized for the
duration of the operation-28 generation and for no other purpose: it binds no Grant, opens no
listening surface owned by Spaces, and is torn down with the generation. The app opens the validated
URL; the Worker never launches a browser, a browser-opening helper, or any other Apple effect. The
signed browser-request relay above performs only native IPC and does not open the URL. The manual
pasted-code fallback is not accepted in Apple v1 — no client-supplied code, token, or completion
Boolean is admitted — and any completion path other than the authorized loopback callback followed
by an authoritative `claude auth status --json` read fails closed as unsupported.

The Apple v1 authorization-origin registry is per-harness and closed. For
`openai.codex-app-server` it admits the exact lowercase HTTPS prefixes
`https://auth.openai.com/` and `https://chatgpt.com/`. For `anthropic.claude-code` it admits exactly
one prefix, `https://claude.com/`, pinned by the September6 non-completing observation of installed
2.1.236 (`evidence/mvp/2026-09-06-claude-login-observation`). This is the authorization origin, not
the callback origin. It must be compiled as the constant `CLAUDE_CODE_AUTHORIZATION_ORIGIN`.
Origin validation alone does not authorize Begin or establish a working browser handoff. A
harness never accepts another harness's origins. Worker and Host apply one byte-identical
lexical accept/reject rule: after the prefix, path uses only the RFC3986 `pchar` set plus `/`, and
query/fragment use `pchar` plus `/` and `?`; raw bytes are ASCII, `%` is followed by exactly two
uppercase hexadecimal digits, and delimiters occur in path/query/fragment order. No case or other
origin normalization, userinfo, port, alternate origin, or missing origin slash is accepted. They
percent-decode each component exactly once using shortest-form valid UTF-8, reject encoded ASCII
unreserved bytes, decoded C0/C1/DEL/U+2028/U+2029, and path segments exactly `.` or `..`. The
original input bytes are returned unchanged and must be at most 2,048 UTF-8 bytes. Expanding this
registry, for either harness, requires a pinned compatibility observation of that harness plus a
dated review-log decision; a
provider-returned arbitrary HTTPS URL is never opened merely because TLS is present.

`CancelHarnessAuthentication` is idempotent for the exact harness/authentication pair and is
admitted only for the initiating Principal or authenticated local owner with
`profile.harness/1 execute`; it requires no second presence ceremony. Clients poll `ProbeHarness`
for status. A matching successful `account/login/completed` is necessary but insufficient for a
login-started flow: completion requires a subsequent authoritative `account/read` showing an
account. The only no-login completion evidence is operation 20's `ACCOUNT_ALREADY_PRESENT`,
emitted from its initial authoritative account read and still completed/released through operation
24. EOF,
`account/updated`, child exit, and login-start success are never completion evidence. Neither begin
nor cancel returns ChatGPT refresh tokens, API keys, Codex credential-store contents, or a
provider-native login identifier.

For `anthropic.claude-code` the same rules hold with the Claude reads substituted: the only no-login
completion evidence is operation 28's `ACCOUNT_ALREADY_PRESENT`, and a login-started flow completes
only when the authorized loopback callback settles and a subsequent authoritative
`claude auth status --json` read shows an account. Child exit, EOF, an exit status of zero, or the
child having printed a URL is never completion evidence. Cancellation terminates and positively
reaps exactly that enrollment generation's process group through spec 01 operation 21; it never runs
`claude auth logout` and never mutates durable Claude-owned credential state, so a cancel cannot sign
the user out of a session Spaces did not create. Neither begin nor cancel returns Anthropic OAuth
tokens, refresh tokens, API keys, Keychain contents, or `.claude/.credentials.json` bytes.

For the pinned `0.153.4` foreign account schema, the Worker normalizes an omitted nullable
account-read `account`, account-updated `authMode`/`planType`, and login-completion `error` to null.
A present ChatGPT account still requires its original `type`, nullable `email`, and nonempty
string `planType`; its nested `planType` is neither optional nor nullable. The Worker validates and
discards optional login-completion `onboardingEntrypoint` metadata (null or `life_sciences` only).
The login-completion identifier still MUST be a valid, nonempty identifier matching the active
flow; omitted/null identifiers are not completion evidence. Unknown fields, credential-bearing
fields, and unsupported account/authentication variants still reject. These foreign-schema
normalizations confer no authority and add no public fields or authentication modes.

A late exact cancel for a retained terminal flow is idempotent success and returns the current
privacy-shaped descriptor without another Worker effect. A changed/unknown ref fails. Expiry always
drives the exact active generation through operation 21 and is not terminal until positive reap.
Revocation/expiry of the governing execute Grant is an authority cutoff: the Host system owner
drives operation 21 for the exact active generation without requiring a now-impossible public
Cancel grant check, and the flow cannot outlive positive reap or the cleanup quarantine.

Begin idempotency is scoped by authenticated Principal, method, and `idempotency_key`. A committed
exact canonical request replays its stored response without consuming a second presence result or
starting a second generation; a changed request conflicts. The record is retained through the
response expiry and terminal flow projection, including Host restart. A request that failed before
commit consumes its failed presence result but creates no idempotency record; retry requires a new
presence ceremony and may reuse the same key. Transport `request_uid` is never the operation key.

For a trusted installation with a ready profile layout, Host startup and each explicit
`ProbeHarness` refresh revalidate account truth through the private
spec-01 account-probe operation that belongs to the probed harness. That routing is closed and
fixed: `openai.codex-app-server` probes through operation 22 and its persistent execution generation
is operation 17; `anthropic.claude-code` probes through operation 29 and its persistent execution
generation is operation 26. There is no other pairing, no default, and no fallback — probing a
Claude descriptor through operation 22 or a Codex descriptor through operation 29 is a protocol
violation, not a degraded path — and a harness with no registered probe operation is unavailable
rather than assumed present. Wherever the rules below name operation 22 or operation 17, they mean
that harness's member of this mapping.

For an explicit public `ProbeHarness`, the Host first projects the current authenticated layout
observation. If installation trust is absent or the layout is `unknown`, `absent`, `partial`, or
`unsafe`, the Host returns that static `UNAVAILABLE`/`NEEDS_INSTALL` descriptor without invoking
the provider account probe. This gate does not fabricate account absence: a safe absent layout may
still admit first-use Claude Begin, and a successful first-use Begin promotes the live layout to
`ready`, after which the next explicit Probe performs the fresh provider account read. While an
enrollment flow is active, Probe retains its existing poll-and-terminal-commit precedence.

Each probe path is closed and read-only with identical semantics on both sides. Operation 22 starts
the verified Codex app-server and calls only `account/read`; operation 29 runs the verified Claude
image's fixed `claude auth status --json`. Both return a display-safe present/absent projection with
at most one bounded display-only account name, prove exact-generation reap, never start login, and
therefore require no user-presence ceremony. A pre-restart account result is not authoritative;
`account/updated` or its Claude-side equivalent account-status change, execution authentication
failure, profile change, or installed-image seal change invalidates readiness for that harness only.
Harness `READY` requires a fresh verified account result from that harness's own probe operation
plus the existing installation/profile/activation gates; login completion alone remains
`NEEDS_AUTH` or unavailable. Native dispatch reads this readiness at each preparation attempt;
a Boolean captured before startup probing cannot authorize or permanently suppress later execution.
Later invalidation must refuse new preparation without affecting another harness's readiness.
A queued target for which no lease was issued remains eligible for re-admission. The reference
Host releases its volatile claim and retains the existing commit retry floor; a later ledger commit
or a verified not-ready-to-ready transition may reconsider that work through the same serial queue.
This wake-up creates no authority and must re-read durable target/lease state and ordinary policy.
Repeated ready observations do not generate repeated wake-ups; stop removes the readiness observer.
No timer or immediate self-retry is introduced for an unavailable target.

An active authentication flow is already authoritative Host truth and owns the single generation,
so `ProbeHarness` short-circuits to its `AUTHENTICATING` projection and does not launch the harness's
probe operation (22 for Codex, 29 for Claude Code). The probe operation runs only when no enrollment
generation or unreaped teardown obligation owns the slot. After the flow becomes terminal and its
exact reap is proven, the next explicit probe may run that harness's probe operation.

Likewise, while an activated persistent execution generation is live — operation 17 for Codex,
operation 26 for Claude Code — its current-run execution-auth
evidence is authoritative account truth and Probe does not contend for the single slot with
that harness's probe operation. An execution authentication failure immediately invalidates
readiness and begins the
ordinary exact-generation teardown; state remains degraded/unavailable until reap, after which
the probe operation may re-establish account truth. The probe operation is mandatory only when no
enrollment, execution, or unreaped teardown generation owns the slot.

Probe admission is bounded, per harness and by the same numbers on each side. There is at most one
Host-wide account probe in flight per harness and all
concurrent authorized callers of that harness join that exact result. A successful same-process result may satisfy
explicit probes for at most five seconds while Host instance, installed-image seal, profile layout,
and invalidation epoch remain identical; a cached result is scoped to the harness that produced it
and never satisfies a probe of the other harness; restart always clears it. Outside that window one
Principal may cause at most six new launches per rolling sixty seconds and the Host at most thirty,
counted independently per harness;

The Host security registry retains separate keyless internal hosted-agent identities for the
installed Codex, Apple Foundation Models, and Claude Code profiles. Claude Code uses the immutable
binding `spaces.native-hosted-claude-code/1`, alongside `spaces.native-hosted-intelligence/1`;
these bindings are distinct Principal/Participant projections and must survive Host reopen. An
unknown internal binding is invalid and cannot be created or treated as a provider fallback.
joined calls do not consume another launch. Excess receives `RESOURCE_EXHAUSTED` with bounded
retry-after and never queues or occupies the provider slot. Failure results are not cached as
authenticated truth.

Privacy shaping is a `HarnessDescriptor` rule on every surface, including List, Probe, and Cancel
responses: only the initiating Principal or authenticated local owner may receive an active
`authentication_ref` and `effective_expires_at`, and only while the descriptor state is
`HARNESS_STATE_AUTHENTICATING`. The effective expiry is the exact Host-stored earlier of the
provider expiry and Host ten-minute deadline. All other readers and every terminal projection
receive the same state with both fields absent. The Host remains the sole authority for expiry,
cancellation, operation 21, teardown, and terminal projection.

While a flow is `starting`, `waiting_for_user`, `cancelling`, or `verifying_account`,
`ProbeHarness` returns `HARNESS_STATE_AUTHENTICATING`. For the initiating Principal or authenticated
local owner it also returns the active foreign `authentication_ref`, allowing cancel after UI
reconnect; other authorized readers see the state but not the ref. At cancellation, expiry,
failure, or verified completion the ref is cleared and state projects to the applicable existing
terminal state. Thus polling remains authoritative and the app never infers an active flow from a
stale Begin response alone.

The Host obtains those active/terminal transitions through private operation 24, never from a
client assertion. Host polls after Begin, on public Probe, and at expiry. A terminal projection is
accepted only with exact generation/ref correlation and positive reap; completed additionally
requires authoritative account presence proven either by correlated login completion plus its
subsequent read or by operation 20's already-present initial read. The native supervisor retains the exact terminal result
for replay across lost acknowledgement. If Host restarts before the Worker-minted ref commits, the
durably allocated generation is recovered through operation 21's ref-absent pre-response-orphan
shape and must be positively reaped before capability exposure or a successor.

An authorized Apple client may use an `AUTHENTICATING` descriptor containing both active fields to
start or re-arm one reconnect-safe Probe loop. That loop is keyed by Host uid, publication
generation and epoch, live session/API instance, authentication ref, and effective expiry. Manual
refresh, Begin follow-up, and recurring polling share one Probe single-flight; polling waits two
seconds after each completed attempt. Each attempt is bounded by the earlier of five monotonic
seconds after send or the remaining wall-clock duration to `effective_expires_at`.

Once a Probe has been sent, local timeout or abandonment removes and resumes its response waiter
exactly once, records one request-uid tombstone, stops the loop, and poisons only the Probe lane for
that exact session/API instance. Cancellation before send records neither. A late response is
discarded and clears only the tombstone; the old Probe lane stays poisoned until replacement
session publication. A normally returned transport or Probe failure instead projects the existing
degraded state and stops recurring polling without a tombstone or poison, so a later explicit
refresh may use the same still-valid connection. A client deadline never asserts Host cancellation,
operation 21, teardown, reap, or terminal state.

A terminal-observing public Probe returns only after operation 24 has exact ref/generation
correlation, positive reap, durable terminal commit, byte-identical terminal replay with
`acknowledge_terminal = true`, and a release receipt. That Probe never chains into the harness's
account-probe operation — operation 22 for Codex, operation 29 for Claude Code. Only a later
explicit Probe may enter that harness's account-truth path.

Task 6 compatibility re-pin evidence uses six canonical schema bodies in this exact order:
`codex_app_server_protocol.schemas.json`, `codex_app_server_protocol.v2.schemas.json`,
`ClientRequest.json`, `ClientNotification.json`, `ServerNotification.json`, and
`v1/InitializeResponse.json`. A private non-numbered diagnostic performs two sequential uncached
closed-custody observations, proves their exact predeclared `codex-cli 0.149.0` version and common
candidate seal while validating each fixed-name body tuple independently, applies the reviewed
closed compatibility evaluator under a transaction-wide exclusion,
and atomically publishes a canonical container, receipt, classification, and terminal capture
binding. The declaration binds evaluator/serializer paths and byte digests; the separate reviewed
RC-R1 checkpoint manifest binds their containing commit, so no committed source embeds its own
commit hash.
The immutable release-binding digest is SHA-256 over the exact canonical binding object frozen by
the Task 6 polling design. Its transport into HostAgent is only the exact 70-byte `SCRC` v1 frame:
magic, u16 big-endian version, preparation-receipt digest, release-binding digest, and EOF. The
classifier receives no path or caller-selected framing field and rejects any non-exact context.
HostAgent consumes the launcher pipe once; the classifier request and transaction fence bind the
two digest values, not a second read or descriptor identity. The context is never published.
Classification repeats those two digest values but not a current evaluator/serializer commit;
commit provenance belongs to the reviewed checkpoint manifest and immutable preparation receipt.
This diagnostic has no authority to change the production pin, readiness, profile, account truth,
or operations 17, 19, 20, or 22; accepting evidence requires a separate reviewed re-pin change.

For local adapter development, the explicit spec 01 development exception permits a repository-
only, locally Developer ID-signed pinned-Bun collector with a distinct development identity,
using the production native image validator and closed discovery
exports. It captures the actual installed version and two matching six-body observations without
assuming the Task 6 candidate version or constructing release evidence. Its artifacts are input
to manual compatibility review only. Review MUST cover all currently constructed/consumed
handshake, enrollment/account, turn/resume/read, approval, and usage surfaces, including surfaces
not represented by an older closure fixture. Preserve historical fixtures and release bindings;
record any newly supported tuple and necessary adapter changes deliberately. Production exact-pin
admission remains in force until that change, and signed normal execution is verified separately.

---

## 6. Execution semantics

### 6.1 Dispatch and session selection

1. A Dispatch targets Agents, not harness sessions. The Host resolves each Agent's binding.
2. The binding names `harness_ref`, `provider_ref`, default `model_ref`, and allowed execution
   profiles. All are open registry values; no provider enum exists.
3. A compatible live AgentSession in the target Thread MAY be resumed. Otherwise the Host creates
   a new AgentSession and the Worker starts a harness session.
4. Resumption is legal only when Agent, Thread, harness, tool-schema fingerprint, workspace
   binding, and security posture remain compatible. A changed tool surface or weaker sandbox
   starts/forks a new session rather than silently resuming stale authority.
5. The AgentSession stores the latest opaque `provider_session_ref`. The Host ledger remains the
   recovery source for conversation truth; a harness transcript is execution provenance, not a
   substitute ledger.

For a newly started foreign conversation, `thread/start` is the sole harness call allowed before
binding because it returns the server-minted reference. The Worker then sends
`BindAgentSessionProvider` under the consumed lease and waits for the durable Host acknowledgement
before `turn/start` or any model, tool, shell, filesystem, or network effect. The Host derives the
session from the live lease: absent-to-value binds once, an exact idempotency-key/request replay
returns the stored acknowledgement, and a different reference or payload conflicts. A resumed
conversation receives the already-bound reference from the consumed `AgentSession` and does not
replace it. Every new binding explicitly declares `EPHEMERAL` or `PERSISTENT`; unspecified legacy
bindings remain nonrecoverable. For `PERSISTENT`, the Host selects and durably stores one opaque
`provider_state_ref` before execution, and the binding must match that exact protected provider
state. `EPHEMERAL` carries no provider-state reference. A Worker-supplied provider-session
reference, even when durable, cannot by itself promote an ephemeral session to persistent state.

When the selected harness returns a server-minted per-Turn reference, the Worker sends
`BindAgentTurnProvider` with that nonempty reference and waits for its durable acknowledgement
before accepting or reporting provider progress. The Host derives the Spaces Turn, AgentSession,
provider-session reference, and establishing lease from the current consumed execution. Binding is
absent-to-value exactly once per Spaces Turn; exact request replay returns the stored
acknowledgement, while a changed lease, provider Turn reference, or idempotency payload conflicts.
A harness without an authoritative per-Turn reference remains nonresumable; the Worker and Host
never invent one. A recovery successor receives the existing `AgentTurnProviderBinding` in its
consume response and never sends a second provider start. A crash before this binding is durably
acknowledged remains fail-closed: neither channel state nor provider-session membership invents
the missing provider Turn identity. The Turn binding copies the already-established provider
persistence and opaque state reference; changed persistence or state conflicts. Recovery-successor
issuance requires an exact persistent session/Turn pair with the same nonempty state reference.
An ephemeral or unspecified provider Turn is terminalized as nonresumable after a Worker crash
even when both provider references were durably bound.

Provider cleanup is a separate authenticated component exchange and never consumes an `ISSUED`
recovery successor. A Host-selected, provider-specific validator accepts only bounded,
schema-digest-pinned structured evidence correlated to the exact durable provider session and Turn.
The Host sends one canonical `ProviderTurnCleanupCommand` naming the revoked predecessor, exact
persistent binding and digest, harness/provider refs, and idempotency identity. It names no
successor lease or Worker generation. A cleanup-only child receives that command and the
Host-selected provider state, performs no Worker lease exchange, and returns at most one canonical
terminal-record request. The authenticated Host boundary revalidates and records that request
immediately; the cleanup transport itself has no durable mutation authority.
The request binds the canonical `AgentTurnProviderBinding` digest, predecessor lease, closed
terminal source/outcome, explicit session disposition, validator/schema identity, exact evidence
bytes and digest, observation time, and idempotency key. The Host reruns that deterministic
validator before first insert and whenever the receipt is read after restart. It Host-stamps
`recorded_at` and stores immutable canonical request, receipt, response, and digests. Exact replay
returns the stored receipt; any changed binding, evidence, normalized fact, validator, or
idempotency payload conflicts. `NOT_PROVEN_REUSABLE` means only that readiness was not proven; it
does not assert provider failure.

Sending `turn/interrupt`, receiving its ordinary response, EOF, child exit, process-group reap,
timeout, an adapter exception, a missing Turn, or `DISCONNECTED` state is never provider-terminal
evidence. An authoritative cancel confirmation counts only when the pinned provider contract says
it is terminal; otherwise the cleanup adapter must observe official structured terminal state for
the exact bound Turn. Evidence bodies are minimal status/correlation records and never raw
transcripts, prompts, credentials, tool payloads, or provider secrets.

The pinned Codex app-server `0.153.4` adapter requires non-experimental `thread/read` with
`includeTurns`. Provider-terminal evidence is the minimal canonical projection of an exact
matching durable thread id, exact matching Turn id, one of `completed | interrupted | failed`,
and its non-null `completedAt`. `inProgress`, a missing or duplicate matching Turn, an unknown
status, or an accepted `turn/interrupt` produces no receipt. `thread/read` terminality alone does
not prove that the provider session is reusable. Only a persistent non-ephemeral Codex session
under stable protected provider state is eligible for this post-crash query; the isolated
ephemeral execution fixture is not production recovery evidence. The packaged cleanup operation
uses the following closed WorkerXPC resolver rather than inheriting ambient credentials or
accepting caller-chosen private paths.

The Apple v1 execution, enrollment, and cleanup resolver supports exactly one persistent Codex
profile. Its opaque selector is `spaces.provider-state.codex.default.v1`; it is never parsed as, or
accompanied by, a path. For the effective uid, WorkerXPC resolves that selector to the dedicated
root `~/Library/Application Support/Spaces/ProviderState/Codex/default-v1`, with
`HOME` equal to that root, `CODEX_HOME` equal to its `.codex` child, and `TMPDIR` equal to its `tmp`
child. The provider root, `.codex`, and `tmp` must be canonical, symlink-free, owned by the effective
uid, and mode `0700`. Spaces may create only those three empty directories using
descriptor-relative no-follow operations and must revalidate after creation; it never repairs an
unsafe owner or mode, deletes unsafe contents, or follows a symlink. A missing layout is absent; an
incomplete safe-empty layout is partial and may be completed; a nonempty partial layout or any
ownership/mode/link contradiction is unsafe. There is no ambient `~/.codex` fallback or migration.

The Apple v1 persistent-profile registry is closed to exactly the following two providers. It is a
compile-time descriptor table: the root name, store child name, and selector of each row are
compiled-in constants and are never caller-supplied, XPC-supplied, or otherwise derived from a
request. WorkerXPC selects a row solely by exact byte equality against one of the two selectors and
resolves the user home through `getpwuid_r` for the effective uid; it never reads `HOME`, `PWD`, or
any ambient path from its own environment.

| Selector | Provider root under `~/Library/Application Support/Spaces/ProviderState/` | Store child | `HOME` | Store env key | `TMPDIR` |
|---|---|---|---|---|---|
| `spaces.provider-state.codex.default.v1` | `Codex/default-v1` | `.codex` | the provider root | `CODEX_HOME` | the `tmp` child |
| `spaces.provider-state.claude-code.default.v1` | `ClaudeCode/default-v1` | `.claude` | the provider root | `CLAUDE_CONFIG_DIR` | the `tmp` child |

Both rows obey identical custody rules. Explicit native setup may create the fixed shared ancestor
directories `Spaces/ProviderState` and the selected `Codex` or `ClaudeCode` parent beneath the
existing user-owned, canonical `Library/Application Support` directory. Newly created ancestors
are mode0700 and are revalidated through descriptor-relative no-follow operations. During ancestor preparation, existing
private ancestors must already have the expected owner/mode and must never be repaired or
replaced. Existing complete profiles retain their prior admission rules; this amendment does not
retroactively reclassify them. Read-only resolution does not create ancestors or profile directories. Unknown provider
parent names are refused; no caller-controlled ancestor path is accepted.
The provider root, the store child, and `tmp` must be
canonical, symlink-free, owned by the effective uid, and mode `0700`. Apart from the fixed setup ancestors above, Spaces may create only those
three empty directories using descriptor-relative no-follow operations and must revalidate after
creation; it never repairs an unsafe owner or mode, deletes unsafe contents, or follows a symlink. A
missing layout is absent; an incomplete safe-empty layout is partial and may be completed; a nonempty
partial layout or any ownership/mode/link contradiction is unsafe. There is no ambient `~/.codex` or
`~/.claude` fallback and no migration into either root. A shared implementation of these rules is
permitted only while Codex classification, mutation behaviour, operation-17 bytes, and the emitted
operation-17 environment stay exactly as specified above; adding a third row requires a dated
review-log decision.

A read-only native Claude layout observation uses the fixed current-user managed path and the
existing closed profile state/reason registry. A missing managed ancestor is absent only after
all existing ancestors through canonical `Library/Application Support` have been validated;
missing or uninspectable prerequisites are not evidence of absence. Existing private managed
ancestors must be owned by the effective uid, mode0700, and symlink-free. Observation never
creates or repairs directories and never probes credentials. This internal observation alone
adds no public operation or Host readiness claim; its authenticated delivery is required before
production enrollment can consume it.

For Claude first use, the Host may admit an otherwise authorized operation28 Begin when the
observed profile is absent with no safety reason. It must not project that observation as ready
before the native operation succeeds. Partial, unsafe, or reason-bearing absent observations
remain unavailable at this Host admission boundary. Native operation28 still resolves, creates
and revalidates the fixed profile before launching the Worker; a validated successful Begin
response therefore establishes profile-layout readiness, but not account or execution readiness.
The Host must not overwrite a newer layout observation with that result. Failed, malformed or
stale responses establish no layout readiness. Codex startup preparation is unchanged, and
operation29 remains read-only with no first-use creation side effect.

Before each HostRuntime launch, HostAgent also obtains a read-only Claude layout observation
through the closed authenticated Worker request in spec01 and carries its independent state/reason
pair in HELLO after the Codex pair. Worker unavailability remains unknown; it never implies absence.
This observation does not authorize enrollment or establish account/execution readiness.
The Host retains unknown as unknown in its internal layout model and projects that harness as
UNAVAILABLE; it must not substitute an absent layout that would permit first-use Begin. A safe
partial observation carries no fabricated safety reason and still refuses Begin. Service-owned
account observations share the provider's existing readiness owner, capturing its invalidation
revision before the native read begins. A result arriving after invalidation or shutdown cannot
restore readiness. This handoff allocates no additional Worker generation and does not change
native custody or the durable-terminal-before-ack ordering.

Before every HostRuntime child launch or respawn, HostAgent makes a fresh, serialized request to
the authenticated WorkerXPC service containing exactly the fixed selector
`spaces.provider-state.codex.default.v1`. WorkerXPC refuses the request while any ordinary provider
or enrollment generation is active. When idle, it creates the root, `.codex`, and `tmp` only when
the observed layout is absent, using the same descriptor-relative no-follow creation and
post-create revalidation above. A partial or unsafe layout is reported without mutation; WorkerXPC
never repairs with chmod/chown or deletes content. The reply is exactly two bytes: the closed profile
state and closed reason registry in spec 01. It exposes no resolved path. HostAgent does not cache
the result; WorkerXPC unavailability projects unknown/none without preventing the core Host from
launching. Native execution and enrollment operations still revalidate the profile at effect time.

The fixed executable is `/Applications/ChatGPT.app/Contents/Resources/codex`. The exact installed-
image predicate is shared by discovery, operation 17, enrollment, cleanup, and the Worker's native
provider launch. It follows no symlink and admits no alternate path. `/` is always uid 0/gid 0,
non-group/world-writable, and ACL-free. `/Applications` is exactly uid 0/gid 80, mode `0755` or
`0775`, non-world-writable, and ACL-free. The predicate accepts either the retained root branch,
with `ChatGPT.app`, `Contents`, and `Resources` one observed uid-0 owner chain and a uid-0 leaf,
or the sole non-root branch, with Host euid exactly 502 distinct from image owner and
`ChatGPT.app`, `Contents`, `Resources`, and the leaf one exact uid-501/gid-80 mode-`0755` chain.
Every component is ACL-free; the leaf is regular, executable, and link-count one. The validator
retains the leaf descriptor and revalidates descriptor device/inode/type/owner/mode/link-count and
the no-follow path identity before reporting or launch; any wrong owner/gid/mode, ACL, symlink,
mixed-owner chain, hardlink, non-executable, writable, euid drift, or swap fails closed.

The outer `ChatGPT.app` must independently pass strict all-architectures notarized Developer-ID
validation for identifier `com.openai.codex`, team `TEAM000000`, Developer-ID Application
certificate OIDs `1.2.840.113635.100.6.2.6` and leaf `1.2.840.113635.100.6.1.13`, Hardened Runtime, a stapled
notarization ticket and successful assessment, and sealed-resource validation covering the leaf.
The leaf independently passes strict all-architectures Developer-ID validation for identifier
`codex`, the same team and certificate OIDs, and Hardened Runtime. Stapled-ticket presence and assessment are distinct;
when the available OS APIs cannot prove that distinction, the evidence is recorded as unavailable
and the predicate fails closed. The canonical 60-byte seal and its operation-19 evidence remain
unchanged.
Spaces provisions only the empty protected directory topology. Codex alone owns and writes its
credential store beneath `.codex`; Spaces never reads, copies, logs, syncs, or migrates credential
bytes. Cleanup never performs an independent credentialed
Bun.spawn or version probe. Operation 19 performs only bounded credential-free discovery through
the verified native launch path, which is the sole authority for each live discovery image. Missing,
unsafe, replaced, or unsupported profile state is
unavailable; there is no fallback to `PATH`, ambient `SPACES_*`, another Codex installation, or a
caller-selected path.

An ordinary execution uses private bridge operation 17 only when the Host's exact durable
AgentSession names `openai.codex-app-server`, provider `openai`, `PERSISTENT`, and that selector.
The selector is generation-bound in the same frame as the opaque lease. After validating the
operation-17 digest against same-session operation-19 evidence, HostAgent forwards the selector,
provider-state reference, and exact six seal fields to WorkerXPC. WorkerXPC adds only those values
and the reserved `SPACES_CODEX_PROVIDER_TMPDIR` value to its otherwise constructed-from-scratch
Worker environment; it never forwards an executable path because the Worker pins that constant.
It does not replace the Worker's ambient `TMPDIR`;
only a future selected provider child may receive that private temporary directory. Reserved
`SPACES_*` launch authority is never materialized into `HarnessContext.environment`, even when a
lease manifest and process authority both name it. Operation 7 keeps its prior frame, seven-key XPC
request, and Worker environment. Missing or unsafe selected state fails before Worker spawn; there
is no fallback to operation 7. After durable consume, the Worker rejects an absent, changed, or
unexpected native selector before invoking the harness.

An ordinary Claude Code execution uses private bridge operation 26 under the identical rules when
the Host's exact durable AgentSession names harness `anthropic.claude-code`, provider `anthropic`,
`PERSISTENT`, and selector `spaces.provider-state.claude-code.default.v1`. Operation 26 never
launches Codex and operation 17 never launches Claude Code; neither is a fallback for the other, and
neither falls back to operation 7. The Worker environment for operation 26 and the environment of the
Claude child it spawns are the two disjoint sets fixed by spec 01: the Worker receives the generic
Worker keys plus `SPACES_CLAUDE_CODE_PROVIDER_STATE_REF`, `SPACES_CLAUDE_CODE_PROVIDER_HOME`,
`SPACES_CLAUDE_CODE_PROVIDER_TMPDIR`, and the Claude seal keys, and the Claude child receives exactly
`CLAUDE_CONFIG_DIR`, `HOME`, `LANG`, `NO_COLOR`, `PATH`, and `TMPDIR` with no `SPACES_*` name and no
seal authority. `SPACES_CLAUDE_CODE_EXECUTABLE` is never emitted because the Worker pins that path.

An OpenCode Agent Client Protocol execution exists in v1 only as a **fixture-half** lane, decided
2026-09-04: `harness_ref = "opencode.acp-fixture"`, executable ref
`spaces.acceptance.opencode-acp-execution-fixture.v1` resolved through the Worker's configured
executable registry to the acceptance fixture and nothing else (no installed image, no `PATH`
lookup, no caller-supplied path), `network_policy = NONE` with an empty allow-list, `EPHEMERAL`
sessions only, and no persistent profile row. The Worker speaks ACP protocol version 1 over the
child's stdio with the fixed argv `[<resolved fixture>, "acp", "--pure", "--cwd", <workspace>]`
digested under the normative v1 argument-vector domain, client capabilities
`fs.readTextFile = false`, `fs.writeTextFile = false`, `terminal = false`, and `mcpServers = []`. The
ACP session id is the opaque `provider_session_ref`; OpenCode returns no authoritative per-Turn
reference, so its Turns are nonresumable. Every `session/request_permission`, `fs/*`, or `terminal/*`
client request and every `tool_call` update is an effect: the adapter answers `cancelled` (never
`allow_once`/`allow_always`), sends `session/cancel`, and fails closed; the permission option set is
closed to `once`/`always`/`reject`. Usage is taken only from the `session/prompt` response `usage`;
`usage_update` and `cost` are discarded; a `refusal` stop is a legitimate provider terminal and a
provider `max_tokens` stop is not evidence that the signed token cap was exceeded. Admitting the
installed OpenCode image, a persistent profile row, provider credentials, network authority, and
ALLOW mediation of ACP permissions each require a dated review-log decision.

### Verified installed-Codex launch

Operation 19 is discovery-only. It executes exactly two credential-free observation commands and
reports their evidence; it never creates, binds, or authorizes a provider session, and no amount of
operation-19 evidence is by itself permission for arbitrary or credentialed execution.

A completed discovery rejection of the pinned version/schema tuple leaves Codex unavailable while
the Host's unrelated services remain usable. Spec 01 defines the narrowly admitted empty-output
rejection exits and mandatory identity/deadline/cleanup checks. This is not successful evidence,
an automatic pin update, or a downgrade of malformed native responses to ordinary unavailability.

The broker's first strict executable report authors the exact candidate seal for discovery. The
preflight Worker requires that complete seal and invokes only two separately named native addon
operations: fixed `--version` and fixed `app-server generate-json-schema`. Both use the compiled-in
executable path and fixed native-built argv/environment, start suspended, and compare the live PID's
identifier, team, Hardened Runtime, CDHash, and file facts to the candidate before resuming. The
native addon owns one canonical, effective-uid-owned, mode-0700, symlink-free temporary root; no
caller may supply an executable, argv, environment, cwd, root, or output path. It retains the root,
`.codex`, and sibling `schemas` directories through `O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC`
descriptors, binds child cwd to the retained root descriptor, and fixes `HOME=.`,
`CODEX_HOME=.codex`, and schema output `--out schemas`. The version child is exactly reaped before
the schema child may start. Any mismatch is killed and exactly reaped without resume; any unknown
reap fences the addon and outer supervisor. Production discovery has no generic Bun/Node-spawn
fallback.

Only after the exact schema child is reaped may the addon open the four fixed schema names with
`openat` on the retained `schemas` descriptor. Each file MUST be regular, effective-uid-owned,
link-count one, not group/world-writable, nonempty, bounded, and stable across the read's
before/after `fstat`. The addon returns the bytes directly to TypeScript, which MUST NOT reopen a
schema pathname.

Schema bytes are descriptor-custodied, pinned compatibility evidence; they are not
cryptographically attributable to the verified child rather than a hostile same-uid process.
Executable authority is the broker-authored seal plus the suspended child's live-process
validation. Same-uid substitution can therefore only deny discovery or substitute the exact
already-pinned contract. Any behavioral mismatch against the real sealed provider fails closed in
the restricted adapter before provider effects.

The actual Codex process is launched by the Worker, through a signed native addon shipped inside
the Worker bundle. That binding — not the WorkerXPC spawn — is what starts the provider. WorkerXPC
spawns the Worker runtime; an earlier revision that implied otherwise is corrected in spec 01.

The addon exists to close a time-of-check/time-of-use gap that cannot be closed from TypeScript:
between validating a file and executing it, the path can be swapped or the image replaced. It
therefore MUST:

1. revalidate the sealed identity against the on-disk image before launching;
2. launch with the child **started suspended**, so the process exists having executed nothing;
3. re-derive the six file facts and ask the kernel, by process identifier, for the signing
   identity of the image it *actually* loaded — identifier, team, hardened-runtime flag, and
   CDHash — and compare all of it against the seal;
4. construct the entire result while the child is still suspended;
5. deliver `SIGCONT` only once every comparison has passed and nothing fallible remains.

On any mismatch the child is killed **while still suspended** and is never resumed: a rejected
image must not be granted instructions. The kill and the reap target the exact positive process
identifier and never the process group. This is a required exception to the ordinary
group-teardown rule, and it is safe precisely because the child is suspended, has no descendants,
and deliberately shares the Worker's own generation process group: a group signal here would reach
the Worker and its siblings. No set-process-group flag is ever set at this spawn.

**WorkerXPC remains the sole owner of process-group teardown.** The addon owns exactly one
suspended-child exception above; it never settles, quarantines, or signals a group.

The launch authority is deliberately minimal. There is no generic spawn, no caller-supplied argv,
no caller-supplied environment, and no path authority: the path argument is an untrusted hint that
must equal the one compiled-in canonical path, and argv is fixed. The child environment is fixed
and ambient-free — exactly `HOME`, `CODEX_HOME`, `PATH=/usr/bin:/bin`, `TMPDIR=/private/tmp`,
`LANG=C`, `LC_ALL=C`, and `NO_COLOR=1`. The private sealed-identity environment names are Worker
authority and are never forwarded to the child. The handle returned to JavaScript is an opaque
external, not a process identifier, so JavaScript cannot signal a process or a group.

Ownership rules are the shared two-branch installed-image predicate from spec 01: the root branch
keeps the uid-0 executable and uid-0 owner chain, while the only non-root production branch is
Host euid exactly 502 distinct from image owner uid 501, with `ChatGPT.app`, `Contents`,
`Resources`, and the executable leaf one exact uid-501/gid-80 mode-`0755` chain. `/` remains uid
0/gid 0 and `/Applications` remains exactly uid 0/gid 80 mode `0755` or `0775`; both are
non-world-writable and ACL-free. Every branch requires no extended ACL, a regular executable leaf,
and link count one. The provider `HOME` and its `.codex` root MUST be owned by the effective user.
A debug/test seam MAY relax fixture ownership and the pinned publisher so ad-hoc signed fixtures
are testable; it MUST NOT relax the sealed-identity comparison or select a third ownership profile.

The reap is the sole release authority. Only a wait that returns that exact process identifier
releases the single-provider slot, and it does so exactly once; `ECHILD` or any other outcome
means the addon cannot account for a child it created, and it fail-stops permanently rather than
releasing. The reap MUST be asynchronous with respect to the JavaScript event loop: a blocking
wait would stop the Worker draining the provider's own pipes, deadlocking against a provider whose
exit depends on those pipes being read. End-of-file on a pipe is never exit authority — a
descendant may hold the pipe open, and a provider may close its own output while still running.
A generation slot is released only on a proven reap, never in a `finally`, and an unknown reap
leaves the generation non-reusable.

One Worker generation may hold at most one live provider, and cleanup uses this same verified
path and the same admitted seal as execution.

The six fields have one canonical 60-byte seal representation: CDHash (20 bytes), followed by
device, inode, size, modification-time seconds, and modification-time nanoseconds as big-endian
u64 values; nanoseconds MUST be below 1,000,000,000. The Host durably stores this seal and its
SHA-256 digest with the Worker generation before persistent launch. Private operation 17 carries
the digest prefix in its authenticated envelope and private operation 15 carries the public
cleanup command together with the exact predecessor seal. After a Host or bridge restart, cleanup
MUST use that persisted predecessor seal; a fresh operation-19 result can never substitute for it.
These are private envelope extensions only; the public protobuf messages remain unchanged.

This resolver selects provider history state and a vendor-owned protected profile; it does not
provision, read, or migrate a login, credential file, or provider token. Spec 07's protected-secret
rule forbids Spaces-owned token storage but does not require a third-party harness to abandon its
own protected credential store. The provider token may therefore exist only as Codex-owned state
beneath the dedicated `.codex` directory and must never enter Spaces storage, IPC, logs, support
bundles, or a caller-supplied process environment.

Ordinary successful Turn completion changes the persistent AgentSession from `RUNNING` to `READY`,
preserves `provider_session_ref`, and clears `last_error`; it never means the harness conversation
is `COMPLETED`. `COMPLETED` is reserved for a future explicit close operation, and `ARCHIVED` for an
explicit archive operation. A failed Turn does not by itself prove the foreign conversation failed:
official structured harness state determines `READY`, `DISCONNECTED`, or `FAILED`.

### 6.2 Status truth

Adapters MUST derive state only from official structured events, official provider hooks, child
process lifecycle, or explicitly negotiated in-band OSC for PTYs. Prompt text, terminal glyphs,
CPU use, elapsed time, and output silence are not authoritative status signals.

An adapter unable to determine state reports `DISCONNECTED` or `DEGRADED`; it does not guess
`READY`, `WAITING_ASK`, or `COMPLETED`.

### 6.3 Structured event normalization

The adapter maps harness events to the owning Spaceskit domains:

| Harness event | Spaceskit destination |
|---|---|
| user/agent message and lifecycle | spec 04 Turn parts/status + Space ledger |
| plan update | spec 08 neutral WorkItem/plan projection, linked to Dispatch/Turn |
| command execution | spec 08 work event; terminal output only when a Terminal exists |
| file change/diff | spec 08 change/artifact projection; artifact bytes via spec 11 |
| tool call/result | spec 08 typed tool work event |
| approval request | spec 07 evaluation; spec 06 Ask only when policy prompts |
| token usage/rate limits | spec 10 usage/budget projection |
| provider reasoning/debug feed | bounded `STREAM_KIND_PROVIDER_CLIENT`; never required for transcript rebuild |

Raw provider payloads MAY appear only in privacy-redacted debug metadata or the lossy provider-client
stream. Public first-class messages and SDK models MUST use neutral names.

An Agent-Turn Ask uses one correlated two-phase ordinary exchange; it is not an unsolicited
Host-to-Worker control. The Worker may propose only bounded `QUESTION`, `CONFIRMATION`, or `INPUT`
content. The Host derives Space, Thread, Turn, Dispatch, asking Participant, timestamps, and actual
commit mode from the exact current consumed lease and Worker generation; `APPROVAL` and `BUDGET`
remain Host-policy-owned paths. The request's `acknowledged_progress_seq` must equal the durable
Turn progress head. In one transaction the Host either replays the exact request or appends
`ask.raised`, stores the immutable runtime binding, and moves the AgentSession
`RUNNING → WAITING_ASK`; it then deliberately withholds the correlated response while the Ask is
pending. Answer, expiry, or cancellation first records an inert prepared-resolution delivery whose
digest binds the exact candidate resolution, Ask, lease, generation, original request, binding,
and chosen mode. The Host returns that preparation as the response to `request_ask`; the Worker
may validate and retain it but MUST perform no resumed effect. The Worker's next ordinary request
must acknowledge the exact `delivery_sha256`. Only that acknowledgement transaction may win the
Ask terminal CAS, append `ask.resolved`, record runtime receipt, move the session
`WAITING_ASK → RUNNING`, and store the final response. The Worker may resume only after receiving
that final acknowledgement response. Cancellation remains on the independent interruption lane
and races the prepared Ask through the same one-winner terminal law. A failed prepared response
leaves the Ask pending and the generation untrusted; restart resolves a dead `IN_PLACE` binding as
`session_lost` before presence. `FORK_RESUME` uses a separately authorized successor/new-run path
and never pretends that the original Worker accepted the answer.

Schema v62 implements the first production-fenced half of this law. An immutable binding journals
the canonical Worker request, current consumed lease, exact Worker generation, AgentSession,
Space/Thread/Turn/Dispatch, asking Participant, acknowledged progress head, stamped raise
sequence/envelope digest, materialized-context digest, and recomputable runtime-binding digest.
A separate live-ownership projection permits at most one pending Agent-Turn Ask per session.
Exact request replay is checked before the `RUNNING` precondition; a fresh request appends
`ask.raised`, stores both projections, moves the session to `WAITING_ASK`, and advances Attention
in one transaction. This storage operation remains unreachable from the production coordinator
until terminal delivery and every `WAITING_ASK` interruption/recovery path are implemented.

Schema v63 adds the second durable half without activating execution. One immutable preparation
journal stores the exact terminal candidate, canonical resolution, response bytes, preparation
time, runtime binding, and a domain-separated delivery digest whose preimage excludes its own
field. Preparation mutates no Ask, session, ownership, ledger, capacity, or Attention state. A
separate immutable receipt journals the exact acknowledgement request and response, generation,
delivery digest, committed ledger coordinate/envelope digest, acknowledgement time, and
domain-separated receipt digest. Its transaction alone may append the ordinary terminal Ask,
delete active ownership, move `WAITING_ASK → RUNNING`, and advance Attention; exact replay is
byte-stable after restart.

The ordinary interruption lane now accepts either a running execution with no live Ask or the exact
waiting binding. In the latter case its lease-fencing transaction preempts any inert preparation,
appends a terminal cancellation, removes active ownership, advances Attention, and moves the
session to `INTERRUPTING`; graceful or trusted forced finalization then completes the existing Turn
cancellation law. Nonresumable crash reconciliation similarly records `agent_detached` before the
failed Turn. Resumable provider disconnect records the same cancellation before preserving the
provider Turn in a disconnected session, and interruption finalization names the exact retired Ask
so an earlier resolved Ask on the lease cannot satisfy cleanup. Production remains fenced pending
Budget/accounting waiting cutoffs, public answer/expiry integration, and Attention activity
projection.

Schema v64 adds the pre-presence recovery gate without treating repository restart as evidence.
The coordinator first enumerates exact active `IN_PLACE` bindings and must obtain a privately
branded positive native-absence proof for every bound Worker generation. Proof failure keeps all
durable state unchanged and prevents the gate from completing. A successful transaction records
actorless `EXPIRED/session_lost`, removes active ownership, advances Attention, and atomically
chooses the existing runtime disposition: nonresumable execution fails the Turn and session while
completing the lease; persistent provider-session plus provider-Turn execution revokes the lease,
disconnects the session, and preserves the running Turn. A domain-separated immutable receipt
binds the Ask/runtime digest, exact generation/proof, error, disposition, ledger envelope,
resulting snapshots, and Attention coordinate for restart replay and audit. Router/Attention
construction remains a caller-owned step after this awaited gate; the production handshake stays
fenced by the remaining dependencies above.

The public Router now assigns ordinary QUESTION/CONFIRMATION/INPUT answers to an asynchronous
runtime-owned controller instead of the Budget policy path. It passes only the authenticated
session-derived actor after Space authorization and the human/non-asker check, and the synchronous
route remains unavailable so a public success cannot escape before exact Worker acknowledgement.
The storage preparation boundary rejects human answer candidates at or after `expires_at`;
deadline equality belongs to the actorless timeout/default contender. Activation remains fenced
until the durable public-source journal, timeout driver, and coordinator delivery loop make that
pending round trip restart-safe.

Schema v65 supplies that durable public-source boundary without activating delivery. One immutable
source row owns each prepared Agent-Turn Ask resolution. A public answer binds the exact
Principal/method/idempotency key/canonical request and the original session-derived participant and
Client attribution; timeout binds the exact durable expiry schedule and carries no actor. Source
and preparation commit together, so answer/default equality has one pre-ack winner. Exact Worker
acknowledgement writes the final public replay result in the same transaction as `ask.resolved`;
interruption or `session_lost` may still preempt an inert source without creating false success.
Published v64 preparations migrate only as explicit legacy provenance. The still-fenced private
preparation primitive uses a separate internal source kind so new work cannot impersonate migrated
history.

The Host coordinator exercises this protocol only through a branded test-only runtime. The
ordinary exchange loop remains the sole Worker relay owner: it raises or replays the canonical Ask,
waits level-triggeredly for durable preparation, delivers that exact response, and accepts no next
ordinary request except the exact acknowledgement. Public callers wait for the acknowledgement
transaction, while caller abort detaches only that waiter. Timeout, interruption, malformed
next-frame, and exact Worker request replay all converge on final durable Ask truth. This does not
activate production `core.asks/1`; AgentSession Attention activity remains required.

Budget and accounting controls now own the same Ask winner law. A consumed cap-decrease or sibling
suspension may cut off `RUNNING` or `WAITING_ASK`; in the latter case its transaction cancels the
exact Ask as `agent_detached`, removes active ownership, restores the purpose-specific nonterminal
session to `RUNNING`, and stores the retired Ask UID on the interruption. Settlement remains
available until graceful or forced cleanup disconnects the session without terminalizing its Turn.
Committed Ask facts publish before the matching Attention changes and exact request replay
publishes neither again. Budget routing also adopts committed interruption truth synchronously
before returning the update response; only native delivery waits for the response handoff, and a
replayed response rediscovers pending delivery. Accounting adopts every consumed sibling before
advancing the triggering usage response. Both adoption paths recheck a concurrently prepared Ask
before Worker delivery, so durable interruption truth cannot be followed by a stale answer.

Grant authority loss uses the same response fence. A fresh enforcement mutation returns its exact
system-expiry cutoff rather than only audit envelopes. The Worker coordinator synchronously adopts
each consumed generation and stored force deadline before a routed Grant answer, creation, or
revocation response can be exposed; only the native control exchange waits for response handoff.
Issued generation teardown and recovery-successor cleanup remain journal-owned asynchronous work.
Exact mutation replay does not repeat the sweep, while startup reconstructs and re-arms any
delivery that outlived its response.

The recovered Worker coordinator is also the single continuous temporal-authority owner. Before a
public listener is exposed it performs one catch-up pass, then schedules the minimum of the next
ACTIVE AutonomySession effective deadline and the next live Grant expiry. Each due pass samples one
trusted `now` and one force deadline, materializes AutonomySession expiry before generic Grant
expiry, adopts every consumed-generation cutoff synchronously, and starts the independent durable
delivery lanes concurrently. Grant-audit publication only wakes the owner to re-query durable
truth; it does not install a mutation-local timer. Nanosecond deadlines are rounded up to the first
representable millisecond, failed sweeps retry after a bounded delay, and only one sweep may execute
at a time. Recovered listener shutdown first stops accepting work and then stops and joins this
owner, preventing another expiry transaction after shutdown returns.

The async Host composition boundary now enforces that pre-Router recovery ordering for any future
public listener. It first verifies that the Worker coordinator owns the exact Router repository,
then awaits positive-proof Agent-Turn Ask session-loss recovery, synchronously re-arms all durable
pending interruptions, constructs the Router and its first Attention epoch, and finally binds the
loopback listener. A recovery rejection or repository mismatch exposes neither Router nor
listener. The packaged native runtime does not yet compose the public Router, so this boundary is
an enforced construction primitive rather than an activated service.

Schema v66 supplies the spec-06 projection source without overloading `AgentSession.updated_at`.
Each canonical session has one durable state/timestamp sidecar; migration backfills the retained
state, startup audits exact cardinality and equality, and only a real state transition changes its
timestamp. The repository returns exact current Turn/Dispatch ownership and the exact pending
Agent-Turn Ask for `WAITING_ASK`. Every fresh mutation that changes serialized activity identity
or state advances Attention inside the same transaction and publishes after commit; exact
idempotent replay does neither. Provider-session binding refreshes the activity because the
serialized foreign ref changed but deliberately preserves the state-transition timestamp.

This clears execution's Attention dependency without advertising `core.asks/1`. At the v66
checkpoint, activation still required replacing the branded test-only Ask
coordinator/controller composition and entering through the recovery-gated listener boundary.

The ordinary Agent-Turn lane is now production-configurable behind that capability fence. A
module-branded runtime supplies only the Host Ask-UID allocator, while the same
`HostWorkerExecutionCoordinator` instance continues to own execution, interruption, deadline,
acknowledgement, and positive-proof restart recovery. Recovered WebSocket composition rejects a
different repository, an unavailable Worker Ask lane, or a conflicting answer controller, and
injects that exact coordinator as the Router's ordinary answer owner only after recovery. This is
composition readiness, not `core.asks/1` activation. Schema v67 separately completes only the
external `FORK_RESUME` wire Raise/Cancel lane; Agent-Turn `IN_PLACE` ownership remains exclusively
generation-bound to this coordinator, and the Grant-answer owner is composed separately below.

The recovered composition now also binds Grant approval answers to the exact source-first
Principal authorization coordinator. It verifies exact ledger and durable-security ownership,
synchronizes the Principal mirror after Worker Ask/interruption recovery, and proves the ready
Host matches the Router's `ServerHello` before exposure. This closes the Grant answer ownership
slot without changing Work PROMPT admission or either public capability fence.

Component progress is a durable acknowledgement protocol, not a second public event stream.
`progress_seq` starts at one per Turn and survives successor leases. Exactly `last + 1` may commit;
an exact stored request replay returns its stored acknowledgement, a different request at an old
sequence conflicts, and a gap fails. Heartbeats mutate no ledger state. Part add/delta/update reports
use the existing neutral spec-04 shapes and return the committed Space-ledger sequence. Only one
report may be outstanding per Worker execution. Provider-native event references are optional,
opaque deduplication evidence and never become public ordering. Usage remains spec 10's cumulative
`ReportUsage` contract and plan/work reports remain spec 08-owned.
The consume response returns the durable `acknowledged_progress_seq` so a successor Worker resumes
from the exact head rather than guessing or reading Host storage. It also returns
`acknowledged_turn`, the current durable running target Turn after every acknowledged part
add/delta/update. The Worker requires its identity and status to match the lease/session and uses
its parts as the initial final-snapshot prefix. This is Host ledger truth; provider history is used
only to determine what foreign work occurred after that acknowledged prefix.

Completion names `final_progress_seq`, which must equal the durable Turn progress head, and carries
an idempotency key. The Host stores the canonical full request and response: an exact retry after a
lost acknowledgement returns the stored response without another event, while changed content
conflicts. `AgentTurnCompletion.final_parts` is the complete final part snapshot. The Host reconciles
it with acknowledged part progress, rejects deletion or an impossible delta/update history, appends
only the remaining legal facts, and commits the terminal Turn, Dispatch aggregate, lease completion,
usage settlement, and AgentSession transition atomically.
`AgentTurnCompletion` carries Turn outcome, not foreign-session health. In the current generated
surface, ordinary completed, cancelled, or failed Turn completion therefore returns the reusable
AgentSession to `READY` and does not copy a Turn error into `AgentSession.last_error`. A pre-bind
nonresumable Worker crash may terminalize both the Turn and its session; after durable binding, a
Worker crash instead revokes the consumed lease and marks the session `DISCONNECTED` while leaving
the running Turn available for the separately specified compatible-successor recovery path.

### 6.4 Approval mediation

Harness approval requests are inputs to Host policy, not decisions:

1. Worker normalizes the requested effect and sends it with the active lease to the Host.
2. If the effect is already exactly covered by the live lease, the Host returns `ALLOW`; the
   adapter answers the harness without creating another Ask.
3. If ordinary policy returns `PROMPT`, the Host atomically suspends the effect and raises the one
   canonical Ask. Answer delivery uses spec 06's `IN_PLACE` or `FORK_RESUME` truthfully.
4. `DENY`, expired/revoked lease, material mission deviation, or failed OS consent returns a
   harness-native decline/cancel response before the effect.
5. A mission-level approval may cover many identical in-envelope harness requests. Tool-by-tool
   re-prompting is forbidden when nothing material changed.

An approved request that was outside the consumed lease does not mutate or revive that lease. The
Host atomically records the approval, issues an immutable successor carrying the approval
Ask/Client/assertion lineage and predecessor uid, and revokes the predecessor. The Worker resumes
only after Host CAS consumption of the successor. A denied/cancelled/expired Ask produces no
successor.

The Worker SHOULD keep harness approval mode at an interception-capable setting. It MUST NOT set a
provider bypass such as `never ask` unless sandbox configuration and the active lease together
enforce the complete approved envelope and every uncontained effect remains mediated.

Under `PROVIDER_GOVERNED` (September 6 amendment) the provider's configured approval mode is the
interception setting for observed threads; for Spaces-started threads the adapter requests an
interception-capable per-thread policy so requests reach this section. A hardcoded `never` for
installed profiles is not permitted where the harness descriptor advertises approval mediation.

### 6.5 Tools and context

- The adapter exposes only tools named by the active lease. Dynamic tool schemas are fingerprinted;
  a changed fingerprint prevents unsafe session resume.
- Tool calls carry stable call refs, are idempotent where the underlying action permits, and report
  typed success/error results.
- Credentials are referenced by non-exportable secret handles and resolved at the narrowest
  execution point. They are never included in prompts, ContextManifest bodies, logs, or ledger
  events unless the user explicitly supplied the value as conversation content.
- MCP is a tool/context transport beneath the adapter. MCP sessions do not become Spaces Threads,
  participants, or ledger streams.

### 6.6 Cancellation, Stop, and failure

- Per-agent cancellation interrupts only the target AgentSession/Turn and updates Dispatch N-of-M
  state through spec 04.
- Universal Stop invalidates matching leases first, then interrupts harness turns/processes. A
  harness that ignores interruption is terminated by the Worker after a bounded grace period.
- Lease-bound cancellation serializes against consumption and ordinary completion. For an
  initial `ISSUED` lease, the bound Turn is still `QUEUED`: the Host atomically records the
  cancellation request, changes the lease to `REVOKED` (or `EXPIRED` for time expiry), and directly
  commits the spec-04 queued-Turn cancellation and induced Dispatch aggregate. The queued Turn must
  remain pristine. A `READY` AgentSession remains reusable; a pre-execution `STARTING` session whose
  provider readiness was never confirmed becomes `DISCONNECTED` with a retryable cancellation
  error. No Worker generation has consumed the lease, so this path creates no generated
  interruption, grace deadline, delivery, or cleanup acknowledgement. An `ISSUED` recovery successor
  still names a `RUNNING` Turn and is not this queued shortcut; cancelling it requires proof that the
  predecessor execution is already cleaned before terminalization. That proof is private Host
  state, not a synthetic Worker acknowledgement. It binds the predecessor lease uid, its last
  Worker generation, the exact successor lease uid, and two independently validated facts:
  the predecessor Worker/process group is absent, and the durably bound provider turn is either
  authoritatively cancelled or already terminal. Channel EOF, an adapter exception, an absent
  in-memory generation, or `DISCONNECTED` AgentSession state alone proves neither fact. The Host
  allocates every Worker generation in durable Host storage before native start; allocation is
  database-wide monotonic, survives restart, and never reuses a generation when the same `ISSUED`
  lease is retried. A pre-migration or otherwise unrecorded generation is ineligible for this
  proof and fails closed. The Host persists the canonical proof bytes and digest before allowing
  the successor cancellation
  transaction; a changed predecessor, generation, successor, provider reference, or proof digest
  conflicts.

  The native absence fact is its own immutable Host receipt. Its trusted relay query is keyed only
  by the durable predecessor Worker generation and returns an exact generation-bound native proof;
  a caller-created echo is not trusted evidence. The native broker may issue that proof only after
  it positively reaps the direct child and observes `ESRCH` for the complete process group.
  `ECHILD`, channel EOF, an IDLE broker, or an unknown generation is not equivalent evidence.
  The Host receipt binds that proof to the revoked
  predecessor and exact current `ISSUED` recovery successor, stamps the observation/record time,
  and digests the complete canonical envelope. Receipt insertion reruns exact-successor authority,
  current-lease, running Turn/Dispatch target, disconnected AgentSession, provider-session,
  provider-Turn, and latest-generation invariants. Receipt recovery may remain readable after later
  terminalization, but eligibility to cancel still requires the separate current-state checks and
  the independently validated provider-terminal receipt. Absence receipt insertion alone changes
  no lease, Turn, Dispatch, AgentSession, interruption journal, or public ledger fact.

  The Host then assembles one immutable combined proof for the exact successor. Assembly is
  permitted only while that successor remains current and `ISSUED`, and only when both durable
  source receipts resolve to the same predecessor, AgentSession, Spaces Turn, and provider Turn.
  Its canonical digest binds both full source-receipt digests, the provider-binding digest and
  provider refs, normalized terminal/reusability facts, predecessor/generation/successor identity,
  Host assembly time, and idempotency identity. Recovery revalidates both source receipts before
  accepting the combined proof. Assembly itself is inert: it does not consume or revoke a lease,
  terminalize a Turn, alter a session, create an interruption, or append a public ledger fact.

  Once that proof exists, cancelling an unconsumed recovery successor is one transaction: validate
  that it is still the Turn's current `ISSUED` lease, store the exact attribution and proof digest,
  change the successor to `REVOKED`/`EXPIRED`, retain only previously acknowledged parts and usage,
  commit `TurnCancelled` plus the induced Dispatch aggregate, and preserve the original
  `started_at`. An explicit cancellation stores its requesting participant in the canonical v1
  request. System expiry stores no participant and uses a distinct canonical v2 request whose
  system-attribution arm is legal only for `EXPIRED/lease_expired`; actor and system attribution
  are mutually exclusive. It creates no generated interruption, grace deadline, or Worker cleanup
  acknowledgement because the successor never ran. The AgentSession becomes `READY` only when the
  provider evidence explicitly proves reusable readiness after cancellation; otherwise it remains
  `DISCONNECTED` with the terminal provider evidence retained. Exact retry returns the stored
  terminal truth without a second provider cancel, Worker teardown, or ledger append. If either
  proof fact is missing or retryably unavailable, point cancellation remains retryable
  `UNAVAILABLE`; an enclosing autonomy batch fails its complete transaction closed. In both cases
  the running Turn is unchanged.

  If the Host already allocated a private generation while waiting for consumption, it requests
  idempotent private capability teardown after the durable cutoff. The same terminal transaction
  stores that exact generation and cancellation-request digest, and public success waits for the
  authenticated operation-16 proof binding both values. A retry after Host restart reissues only
  that exact tuple through a replacement authenticated session; it may not infer success from the
  terminal Turn, relay state, operation-14 generation echo, EOF, or a caller-created proof shape.
  Teardown failure remains retryable, an already-recorded receipt prevents a second destructive
  effect, and WorkerXPC receipt loss fails closed. Operation 7 is asynchronous at the Host boundary,
  and a late start response that loses to operation 16 cannot republish the generation. This is private
  process-reap evidence rather than a generated interruption. For
  a `CONSUMED` lease, running cancellation is a two-phase durable protocol. First, the Host
  atomically records the cancellation request plus `CONSUMED -> REVOKED` (or `-> EXPIRED`). Only
  after that commit may it deliver an authenticated interruption bound to the exact lease uid and
  active Worker generation. The Turn remains `RUNNING` during cleanup. A graceful Worker
  acknowledgement is legal only after the harness has
  acknowledged interruption or every child has been reaped. If grace expires, the Worker or its
  supervisor terminates the complete child process group and the Host uses that proven termination
  as the acknowledgement. The Host then commits `TurnCancelled`, its induced Dispatch aggregate,
  partial usage, and AgentSession health in one finalization transaction; the lease remains
  `REVOKED`/`EXPIRED`. Only already acknowledged parts and usage are retained. A revoked lease can
  never use `CompleteExecutionLease`, and an interruption acknowledgement cannot add progress,
  parts, or usage. `CancelDispatch` does not create a broader Worker control primitive: after
  spec 04 snapshots its selected targets, each target independently uses this same lease CAS and
  two-phase cleanup. The Host may deliver cleanup controls concurrently, but it reports public
  Dispatch cancellation success only after every selected target has reached durable terminal
  truth. A retry attaches to existing interruption/finalization journals and never redelivers a
  changed cutoff or replaces the first requesting participant.
- Consumption, completion, and cancellation race on the same durable lease row. If issued-lease
  cancellation commits first, later consumption fails before any effect. If consumption commits
  first, cancellation must use the consumed-generation cleanup protocol. If completion commits first,
  later cancellation is the terminal idempotent no-op and no interrupt is delivered. If
  revocation/expiry commits first, completion conflicts and only cancellation finalization may
  terminalize the Turn. Duplicate cancellation, delivery, acknowledgement, and forced-cleanup
  observations return stored truth and produce no second terminal fact. Crash reconciliation is a
  separate path and MUST NOT stand in for intentional cancellation.
- The generated control contract is AGENT_TURN-only and carries the stored revocation/expiry result, registry reason, and
  bounded grace deadline from Host to Worker, and a digest-bound cleanup acknowledgement with a
  closed cleanup disposition from Worker or the trusted native supervisor to Host. Transport
  authentication alone is insufficient: the Worker also requires the
  embedded immutable lease to equal its consumed lease and the control generation to equal its
  active generation. Wrong-lease, stale-generation, malformed, or post-completion control fails
  closed without affecting unrelated work. The native relay must provide a control path independent
  of the blocking normal exchange; closing the data channel or sending a generic transport error is
  not an authenticated cancellation signal.
- The private forced-cleanup proof path is independent of both the ordinary exchange and a blocked
  graceful interruption. Its request binds the exact Worker generation and interruption digest.
  The trusted Host invokes it only at or after durable `force_at`. Because that timestamp is already
  the end of the graceful interval, the native supervisor adds no second TERM grace: it immediately
  kills the whole process group, waits through `EINTR` until the direct child is reaped, and proves
  the process group is absent before returning the exact bound proof. A direct-child exit alone,
  channel closure, timeout, finite polling exhaustion, or best-effort signal is not proof. Exact
  duplicate proof observations return the same terminal truth; changed binding or stale generation
  cannot affect another generation. The Host then uses a separate trusted-supervisor ledger path to
  construct and commit `FORCED_PROCESS_GROUP_TERMINATION`; the Worker acknowledgement path continues
  to reject that disposition. On Host-runtime restart, pending durable interruptions are enumerated
  before any successor Worker start. The Host may retry only the exact stored generation/digest
  proof through a replacement authenticated client, with one attempt in flight and bounded
  backoff. A malformed proof or missing native receipt remains blocked; the Host does not infer
  cleanup truth or clear the startup gate.
- `resources.maximum_wall_time_ms`, when present, is one attempt-wide execution/effect budget
  beginning at the Host's successful consume commit (`consumed_at`). It covers provider bind,
  harness child startup/initialization, turn execution, progress, and the ordinary completion commit
  attempt; per-read or per-RPC timers do not reset it. The effective soft deadline is the earlier of
  `consumed_at + maximum_wall_time_ms` and `expires_at`. Host and Worker both enforce it: reaching it
  prevents another effect locally, while the Host performs the authoritative `EXPIRED` transition
  and interruption protocol. Cancellation cleanup/finalization may finish after that soft deadline
  but creates no authorized execution effect. Its grace deadline is a separate Host-policy bound
  carried in the control message and cannot widen lease expiry or wall authority. The v1 Host hard
  cap from interruption commit to `force_at` is 5,000 ms; policy may choose a shorter interval.
- Before provider-session binding, a Worker/adapter crash has no recoverable foreign reference and
  terminalizes nonresumable work exactly once. A provider-session binding without an authoritative
  provider-Turn binding is also nonresumable; it never authorizes the Host to guess which foreign
  Turn ran. After both bindings are durable, a crash marks the session `DISCONNECTED`, revokes the
  consumed predecessor, and recovery uses an exact-compatible signed successor lease for the same
  running Turn. A possibly-delivered provider `turn/start` is never blindly resent; official
  structured provider state/history decides whether to resume, replay normalized progress, or
  terminalize. A lost bind, progress, or completion acknowledgement is recovered through its exact
  durable replay rule.
- A crash-recovery successor is distinct from an approval/deviation successor. It requires a
  durably bound `DISCONNECTED` AgentSession, the same running Turn, and a `REVOKED` current
  predecessor. Every signed field is byte-for-byte equal to that predecessor except the new lease
  uid, nonce, issuance/expiry, cleared-then-recomputed Host signature, and
  `predecessor_execution_lease_uid`, which names the revoked token. Worker binding, subject,
  profile, manifest/materialized-context digests and bodies, authority/digest, autonomy/mission,
  approval lineage, and authorizing Grants do not change. Current Grants, autonomy, budgets, and
  policy are revalidated before signing; if unchanged authority would widen the remaining live
  envelope, recovery is refused until a separately specified narrowing/approval path exists.
  Issuance inserts the immutable signed successor and swaps the Turn's current-lease pointer in one
  transaction while leaving the session `DISCONNECTED`. Consumption changes only successor state
  and the session back to `RUNNING`, preserves the original Turn `started_at`, context, progress
  head, and acknowledged parts, and emits no second `TurnStarted`.
- A distinct **usage-narrowed recovery successor** closes recovery after partial Budget or Dispatch
  aggregate spend. It is available only while the Turn retains at least one live durable Budget or
  aggregate usage binding. Relative to the exact crash-recovery successor above, all immutable
  subject, Worker, profile, context, autonomy, approval, Grant, and non-usage authority fields
  remain byte-for-byte equal, while `resources.maximum_token_count` and/or
  `resources.maximum_cost` plus the derived authority digest may change. At least one usage cap
  MUST become strictly narrower; cap presence remains exact, and a predecessor cap cannot be
  removed, increased, or change currency. Issuance revalidates the signed successor against every
  current reservation and aggregate-allocation remainder in the same current-lease CAS transaction,
  preserves the predecessor pricing basis, and binds the new lease to the same immutable
  reservation identities.
  Exact replay revalidates the same narrowed authority and binding set. Consumption retains the
  same no-second-`TurnStarted` rule. This recovery class does not itself authorize a Budget
  mutation or synthesize a cap-decrease replan; spec 10's atomic invalidation/replan transaction
  must first establish any changed current holds.
- A distinct **pre-consume Budget replacement** resumes a pristine queued Turn after spec 10
  invalidates an `ISSUED`, never-consumed predecessor during an atomic cap decrease. It uses the
  same signed predecessor back-link and strict usage-only narrowing rules, inherits immutable
  pricing, Budget-reservation, and Dispatch aggregate-allocation identities, inserts fresh exact
  bindings for the replacement, and swaps the Turn's current-lease pointer without changing Turn,
  Dispatch, session, aggregate allocations, or ledger facts. It is not crash recovery: its first
  consumption
  requires the Turn still `QUEUED`, the session still `READY` or `STARTING`, no provider binding,
  progress, usage, interruption, completion, or Worker generation on the predecessor, and emits
  exactly one `TurnStarted`. Exact issuance replay remains historical after consumption. Before
  consumption, ordinary queued cancellation/expiry owns terminalization and hold release. The
  no-generation path may replace immediately. If the Host already allocated a predecessor Worker
  generation, schema v32 first records an immutable Budget-specific teardown request bound to the
  exact signed predecessor, latest generation, and complete Budget-invalidation set. The
  controller reuses private operation 16 with that request digest, persists its authenticated
  `generation || request_sha256` receipt, and only then issues a freshly signed replacement.
  Request and receipt replay survive Host restart; a missing or changed native receipt leaves the
  queued Turn suspended. The receipt proves only that obsolete generation's absence and late-start
  fencing. It does not authorize a replacement, terminalize the Turn, release holds, or substitute
  for current pricing, Budget, aggregate, subject, and current-lease validation.
- A distinct **consumed Budget supersession** stops authority after spec 10 wins an atomic cap
  decrease against a `CONSUMED` lease. `budget_cap_decreased` is a closed private
  `REVOKED` reason accepted only when an immutable Budget-supersession row binds the exact cap
  replan invalidation, Worker generation, interruption digest, cutoff, and force deadline. It
  reuses the ordinary generated `ExecutionLeaseInterruption` control and the one exact
  settlement-after-revocation report, but it MUST NOT use ordinary cancellation finalization:
  cleanup appends a separate nonterminal receipt, changes the AgentSession from `RUNNING` to
  `DISCONNECTED`, retains the provider bindings, acknowledged Turn parts, usage, current revoked
  predecessor, `RUNNING` Turn/Dispatch, and existing holds, and emits no conversation fact. The
  generated acknowledgement response returns that retained running Turn and disconnected session;
  because no ledger fact is appended, `committed_space_ledger_seq` is the current durable Space
  ledger head observed in the same finalization transaction, not a newly committed event sequence.
  Exact replay returns the same response. Ordinary terminal acknowledgement rejects this purpose,
  and the nonterminal path rejects every cancellation/expiry reason.
  Only after that receipt may the existing usage-narrowed recovery-successor path continue a
  persistent provider-bound Turn, with no second `TurnStarted` and with authority revalidated
  against the post-settlement reservation and Dispatch-aggregate remainder. A zero remainder, an
  unavailable persistent provider binding, changed Grants/autonomy, or any other failed successor
  precondition leaves the Turn durably nonterminal and suspended; it never fabricates cancellation
  or wider authority. Graceful acknowledgement must precede `force_at`; trusted forced cleanup is
  accepted only at or after `force_at`, under the same exact generation/interruption proof as
  ordinary consumed cleanup.
- Bind-ack recovery observes the already-bound provider ref and never binds again. Progress-ack
  recovery uses the returned head and acknowledged Turn snapshot, skips facts already committed,
  and continues at `head + 1`. If completion committed before its acknowledgement, durable terminal
  Host truth wins and no successor is issued; an exact stored completion request may replay its
  response, and Host orchestration may return the stored completion without launching another
  Worker. A changed old request still conflicts.
- Shutdown drains new work, interrupts or checkpoints sessions according to declared capability,
  terminates PTYs/provider children, and proves no orphaned process remains.

---

## 7. Terminal profile

`Terminal` (`trm_`) is Worker-owned and Host-governed. `STREAM_KIND_TERMINAL_OUTPUT` is lossy,
scope `terminal_uid`, with byte-preserving `TerminalEvent` payloads and the spec 03 gap rules.

```proto
message TerminalEvent {
  oneof event {
    bytes output = 1;
    TerminalSize resized = 2;
    TerminalExited exited = 3;
  }
}
message TerminalSize { uint32 column_count = 1; uint32 row_count = 2; }
message TerminalExited { int32 exit_code = 1; optional string signal_ref = 2; }
```

Input, resize, and close require execute-level terminal grants scoped to the AgentSession/Space.
Read-only subscribers may observe output under read grants. Terminal output is hostile: clients
bound parser memory, sanitize links, and never allow escape sequences to invoke app actions.

Recognizable workspace/worktree names are presentation. Deletion requires git-status preflight and
explicit resolution of uncommitted/untracked changes before PTY teardown or filesystem removal.

---

## 8. Reference harness: OpenAI Codex app-server

### 8.1 Product policy

The Spaces reference product:

1. SHOULD auto-detect a locally available `codex` executable and probe app-server health.
2. SHOULD recommend Codex app-server for repository/software work when it is healthy and
   authenticated.
3. SHOULD prefer the Codex-owned ChatGPT browser sign-in/host credential store; API-key mode is an
   advanced alternative. Enterprise access-token mode MAY be exposed when the installed Codex
   version supports it.
4. MUST NOT copy, persist, log, or sync Codex/ChatGPT credentials. Codex owns its credential store
   and refresh lifecycle.
5. MUST respect an explicit user-selected harness/provider and remain usable with other adapters.
6. MUST NOT bundle or silently install Codex until redistribution, signing, update, and license
   policy are separately approved. Guided install is a product decision, not protocol behavior.

### 8.2 Process and protocol boundary

- The Worker supervises `codex app-server --listen stdio://` as a local child by default. Under
  the September 6 Codex-first amendment it MAY instead own a `unix://` socket child or attach to
  the user's local app-server daemon within that amendment's bounds.
- Spaces remote control terminates at the Spaces Host. The reference product MUST NOT expose Codex
  app-server's experimental WebSocket listener to the internet or use it as the phone pairing
  surface.
- The adapter performs the app-server `initialize`/`initialized` handshake once per connection and
  identifies itself with stable client metadata.
- It starts/resumes/forks Codex threads, starts/steers/interrupts turns, reads notifications, and
  answers server-initiated approval/tool requests.
- App-server schemas are version-specific. The adapter SHOULD generate/read the installed version's
  schema during development/compatibility testing, records the tested Codex version range, and
  capability-probes before relying on optional or experimental methods.
- Experimental app-server methods are used only after explicit capability opt-in; missing optional
  methods degrade the declared harness feature set rather than crashing unrelated execution.

#### 8.2.1 Restricted discovery baseline

The reference adapter's noninteractive discovery probe is deliberately smaller than an execution
or authentication probe. It resolves an explicitly selected local executable, reads `codex
--version`, generates the installed app-server JSON schemas into an isolated temporary directory,
and performs exactly one `initialize` / `initialized` exchange over `stdio://`. It MUST use an
isolated `HOME` and `CODEX_HOME`, an allow-listed environment with no provider credential variables,
an isolated neutral working directory, bounded JSON-lines stdout/stderr, a handshake deadline, and
bounded TERM→KILL cleanup of the direct probe child. It MUST NOT call account, login, model,
thread, turn, tool, shell, filesystem, MCP, or provider app-server methods.

For the first restricted adapter profile, the required nonexperimental client-request methods are
exactly `initialize`, `thread/start`, `thread/resume`, `thread/read`, `turn/start`, and
`turn/interrupt`; the required client notification is `initialized`. A missing member produces
`HARNESS_CAPABILITY_MISSING` and the harness is unsupported. All other methods and notifications
are optional at discovery time. Unknown optional notifications are ignored without state mutation.
A server request received before the initialize response gets an explicit JSON-RPC decline; one
received after `initialized` fails the probe and closes the connection before effect. This minimum
set only establishes compatibility for later start/resume/read/turn/cancel wiring, including
structured terminal retrieval, and does not claim those operations have executed.

The current tuple may add the schema-defined optional `emittedAtMs` integer to a server
notification envelope. The strict parser accepts it only as a JavaScript-safe integer, preserves
it as untrusted metadata, and never accepts it on a response or server request. Unknown optional
notifications, including the initialize-time remote-control status notification, remain ignored
without state mutation.

The current supported compatibility tuple is exactly `codex-cli 0.153.4`, aggregate schema
digest `e59f6d85b90aea65fc9ccae4cd0c477b6e02ac8afff9987c10667e69cd9a5aa7`, and v2 schema digest
`34e30a06f1be8f98dccfb6d47e08ef2237fb07a616f2140ccd86071227d6c403`. Any tuple change requires
review and a deliberate adapter update. Schema digests use RFC 8785 JSON Canonicalization Scheme:
valid Unicode, ECMAScript JSON primitive serialization, UTF-16 code-unit object-name order, and
preserved array order. Raw generated JSON bytes are not a reproducibility boundary because the
generator may emit semantically identical object members in different orders. The adapter never
substitutes a runtime's unspecified object
serialization for a Spaceskit wire encoding; these digests identify the foreign app-server schema
only.

Discovery/handshake acceptance does not close E1, E3, resumable E8, E10, or E13. The generated
contract now defines bounded digest-bound materialized Turn content delivery, durable pre-effect
`provider_session_ref` binding, normalized progress/report acknowledgement, and the successful-turn
transition that keeps a persistent AgentSession resumable. A real `turn/start` remains gated on the
Host/Worker/native implementation and black-box acceptance of that contract. The Worker MUST NOT
infer those values from opaque harness options or read Host storage directly.
Adapter-internal parse, bound, timeout, and cleanup failures are not new public error registry
members; the eventual Host integration MUST map them to the existing public harness errors before
they cross a generated protocol boundary.

#### 8.2.2 Restricted execution fixture baseline

The first execution adapter proof is an offline, credential-free app-server fixture, not an
installed-provider or authentication proof. It accepts exactly one materialized input Turn with
exactly one `TextPart` at index zero and maps it losslessly to
`input: [{ "type": "text", "text": value }]`. Any selected prior Turn, second part, non-text part,
or malformed index fails before `thread/start`; general transcript rendering remains unspecified.

The exact successful order is `initialize`, `initialized`, one ephemeral `thread/start`, durable
`BindAgentSessionProvider` acknowledgement of the returned nonempty `thread.id`, one `turn/start`,
durable `BindAgentTurnProvider` acknowledgement of the returned nonempty `turn.id`, one final-answer
`item/completed`, one awaited `TurnPartAdded` acknowledgement, and a matching `turn/completed` with
status `completed`. Requests use a private empty working directory and
isolated `HOME`/`CODEX_HOME`, `sandbox = "read-only"`, `approvalPolicy = "on-request"`, and a
`readOnly` turn sandbox with `networkAccess = false`. The baseline mode reports explicit zero usage.
Unknown optional notifications are ignored; every server request, effectful item type, correlation
mismatch, non-completed terminal, malformed/oversized frame, timeout, or premature exit fails
closed and the direct fixture child is reaped.

A distinct signed token-cap fixture mode purpose-closes the pinned
`thread/tokenUsage/updated` notification for one newly started provider thread and one Turn. It
requires exact matching thread/Turn ids and exact safe nonnegative integer breakdowns for `last`
and `total`; cached input cannot exceed input, reasoning output cannot exceed output,
`totalTokens` must equal input plus output, `total` must be component-wise at least `last`, and
nonzero `cacheWriteInputTokens` fails closed until its accounting law is frozen. Because this mode
starts a fresh thread under one lease, `total.inputTokens`, `total.outputTokens`, and
`total.cachedInputTokens` map respectively to lease-cumulative prompt, completion, and cached
prompt tokens. Reasoning output is a subset of output and is not added again.

Every accepted cumulative observation is component-wise monotonic. Its evidence digest is
domain-separated and binds the exact supported Codex tuple, provider thread/Turn ids, and canonical
normalized `TurnUsage`; envelope time and arrival order are not evidence. Exact duplicates reuse
the same idempotency key and produce no second Host report. The Worker awaits the Host usage
acknowledgement before reading further provider truth. A returned sticky stop blocks the next
divisible provider/tool effect, not observation of an already completed Turn; this fixture initiates
no further effect and still accepts the official terminal notification. Terminal completion under `report_usage` requires an acknowledged observation and
carries the complete acknowledged `TurnUsage`, including explicit cached-token presence. During
interruption, registered cleanup awaits an in-flight observed report. If that ordinary report loses
the cutoff race, cleanup retries the latest observed unacknowledged value through the sole
post-revocation settlement path with a distinct deterministic settlement key. If the ordinary
report committed above cap but its acknowledgement was lost, the Host permits only an exact
zero-delta confirmation and rejects any widening. Settlement finishes before the harness reaps the
direct child and acknowledges cleanup. The coordinator returns a cutoff-late ordinary request
without durable acknowledgement so the Worker can enter that settlement path, and races the
resulting exchange wait against terminal interruption truth so trusted forced cleanup can overtake
a Worker that never emits the retry.

The offline fixture alone uses executable ref
`spaces.acceptance.codex-execution-fixture.v1`, one exact full-argv digest, the lexically ordered
environment-key set `CODEX_HOME, HOME, LANG, LC_ALL, NO_COLOR, PATH, TMPDIR`, one exact private cwd
in both manifest and authority path prefixes, `network_policy = NONE`, and
`maximum_child_process_count = 1`. Positive output and context bounds are mandatory. The baseline
accepts no obligation or token cap; the usage mode requires exactly `report_usage = true` plus one
positive `maximum_token_count`, with all other obligations false. A cap without that obligation,
the obligation without a cap, and every other resource/obligation widening fail before spawn.
`maximum_wall_time_ms` remains rejected until one overall lease/Stop-aware deadline is implemented;
unsupported authority, resources, tools, MCP, secrets, effects, or harness options
fail before spawn. This acceptance-only ref never authorizes an installed Codex executable.
The Worker rechecks signed lease time before spawn, initialization completion, thread start,
provider binding, turn start, progress acknowledgement, and terminal completion. Full Stop/
revocation delivery for a live provider, post-force reconciliation, and one cancellable overall
deadline remain open beyond the fixture cleanup proof.

This proves only the Worker adapter → generated bind/progress/completion path. It does not prove a
live Codex provider execution, credential handling, repository access, provider network policy,
shell/tool containment, live/resumed-provider usage baselines, failed/interrupted Turn mapping,
resume, or descendant cleanup. The fixture-only notification and interruption proofs do not show
that a live provider reports before beginning its next indivisible effect, nor establish a
baseline for an existing provider thread. In particular Codex `read-only` may still permit read-only commands and is
not equivalent to Spaceskit `RESTRICTED` no-shell authority. Installed execution remains blocked
until the owning contracts freeze credential-safe configuration, one resolved cwd, provider-only
network access, complete tool suppression or independent containment, live usage ordering/baselines,
deadline propagation, and structured post-effect failure results.

#### 8.2.3 Fresh persistent execution fixture baseline

The next credential-free proof is a separate explicitly injected fixture runner. It does not
loosen or replace §8.2.2 and is never registered by the shipping production entrypoint. The Host
preselects exact `openai.codex-app-server` / `openai` identity, `PERSISTENT` provider-session
persistence, and `spaces.provider-state.codex.default.v1` before lease issuance. The Worker cannot
choose or promote that selector.

The fixture uses a distinct executable authority ref
`spaces.acceptance.codex-persistent-execution-fixture.v1`, an empty private workspace, and a
separate private provider root containing exactly `.codex` and `tmp`. All directories are
canonical, mode `0700`, and nonsymlinked. The child environment contains exactly `CODEX_HOME`,
`HOME`, `LANG`, `LC_ALL`, `NO_COLOR`, `PATH`, and `TMPDIR`; `HOME` names the provider root,
`CODEX_HOME` its `.codex` child, and `TMPDIR` its `tmp` child. The fixture contains no credential
and rejects every credential-like environment variable.

The successful fresh order is `initialize`, `initialized`, one `thread/start` with
`ephemeral = false`, durable `BindAgentSessionProvider(..., PERSISTENT)` acknowledgement preserving
the exact protected state ref, one `turn/start`, durable `BindAgentTurnProvider` acknowledgement
preserving the same persistence/state ref, one acknowledged final-answer part, and matching
terminal completion. The adapter verifies the exact returned Codex home, workspace, model/provider,
read-only/no-network posture, non-ephemeral thread, foreign thread/Turn correlation, and both
binding acknowledgements before each later effect. Host close/reopen preserves the resulting READY
AgentSession and exact Turn binding; completion replay launches no second fixture generation.

This proof establishes persistent binding and restart journal behavior only. Directory existence,
`initialize` success, and fixture completion are not authentication evidence. It performs no
provider login, credential read, provider network access, shell/tool effect, or installed Codex
execution, and the shipping dispatcher remains `HARNESS_NOT_CONFIGURED`.

For a later Spaces Turn on that same compatible persistent `AgentSession`, the consumed durable
`provider_session_ref` selects `thread/resume`; the Worker MUST NOT send `thread/start` or
`BindAgentSessionProvider`. Under the pinned `0.153.4` schema the request supplies the
stored `threadId` plus explicit `cwd`, approval, read-only sandbox, model, and provider overrides.
The response must preserve that exact thread id and restricted posture and contain at least one
historical terminal Turn. Before `turn/start`, the fixture emits one correlated
`thread/tokenUsage/updated` observation for the last historical terminal Turn. The Worker retains
that provider-thread cumulative, starts and durably binds the new provider Turn, and reports a
zero lease cumulative whose 32-byte evidence digest binds the provider baseline before it accepts
any new-Turn usage notification. Only that acknowledged baseline permits subsequent provider
cumulatives; each lease cumulative is component-wise `provider total - provider baseline`.
Provider totals below either the baseline or the last observation, lease-local component
regression, a missing or malformed baseline, or changed thread/Turn correlation fails closed.

The Host accepts that otherwise-forbidden zero-delta first report only when the current Turn has an
exact provider-Turn binding under this lease and its persistent AgentSession provider binding was
established by an earlier lease. It journals the request/evidence and zero attribution revision
before acknowledging it; fresh sessions, unbound Turns, ephemeral sessions, missing evidence, and
later zero-delta keys remain invalid. Host close/reopen plus a newly allocated Worker generation
therefore resumes the same foreign thread and cannot charge the prior provider cumulative again.
An exact structured `threadNotFound` error maps to `provider_session_not_found` / `NOT_FOUND`;
another schema-valid resume error maps to `provider_session_resume_rejected` /
`FAILED_PRECONDITION`. Both use fixed public messages, preserve the durable provider reference on
the reusable AgentSession, and replay the failed completion without another Worker launch.

#### 8.2.4 Structured failure completion

The first structured failure slice is closed to a fresh, zero-progress execution for which the
adapter proves that no provider thread, Turn, tool, billing, binding, progress, or usage effect was
attempted. The proof is Worker-internal and adapter-owned, not a caller field or wire boolean. A
Codex adapter may produce it only before writing any `thread/start`, `thread/resume`, or
`thread/fork` byte and, if it spawned a child, only after bounded cleanup positively completes.
Unexpected `item/*` or `turn/*` input taints the execution as possibly effectful even when received
during initialization.

The Worker accepts this proof only when the consumed AgentSession has no provider session ref, the
consume response has no provider Turn binding, and the acknowledged progress sequence and Turn
parts are both empty. Interruption is checked before classification and again before completion;
an interruption winner emits no failed completion. Unknown exceptions, arbitrary unclassified
`WorkerRuntimeError`, ambiguous cleanup, authentication-required state, session loss, and
completion-channel failure retain the crash/interruption/recovery paths.

The initial allowlist and public mapping are exact:

| internal adapter reason | `Error.code` | fixed public message | retryable |
|---|---|---|---:|
| `HARNESS_NOT_INSTALLED` | `CAPABILITY_UNAVAILABLE` | `Codex is unavailable` | false |
| `HARNESS_VERSION_UNSUPPORTED` | `UNSUPPORTED_VERSION` | `Codex version is unsupported` | false |
| `HARNESS_CAPABILITY_MISSING` | `CAPABILITY_UNAVAILABLE` | `Codex capability is unavailable` | false |

These `HARNESS_*` values are internal adapter reason refs, not additional members of the public
`ErrorCode` enum. Every public harness failure carries exactly one canonical
`spaces.v1.HarnessFailureDetail` in `Error.details`; it binds the closed neutral
`failure_reason_ref`, `harness_ref`, `agent_session_uid`, and `execution_phase_ref`, plus only the
applicable `resource_limit_ref`, `child_exit_code`, or `interruption_reason_ref`. It never copies
causes, provider payloads, JSON-RPC error text, stderr, paths, foreign refs, content, environment,
or stack data, and it carries no retry-after. For these three pre-effect mappings,
`CompleteExecutionLease` carries `FAILED`, no final parts, exact zero lease-local usage,
`final_progress_seq = 0`, and the ordinary deterministic `complete:<execution_lease_uid>` key.
Provider-produced final parts remain subject to the signed output bound. The bounded typed Error is
control metadata under the fixed generated-body cap and cannot make an otherwise unreportable
resource stop exceed its own output ceiling. The Worker accepts the
completion acknowledgement only when its exact terminal Turn/error/parts/usage, READY unchanged
AgentSession with no `last_error`, original lease, and nonzero committed ledger sequence all match.
The structured post-effect registry is exact:

| `failure_reason_ref` | `Error.code` | retryable | required bounded detail |
|---|---|---:|---|
| `harness_not_installed` | `CAPABILITY_UNAVAILABLE` | false | phase `discovery` |
| `harness_capability_missing` | `CAPABILITY_UNAVAILABLE` | false | phase `discovery` |
| `provider_process_spawn_failed` | `UNAVAILABLE` | true | phase `spawn` |
| `provider_process_exited` | `UNAVAILABLE` | true | phase + optional nonzero `child_exit_code` |
| `provider_unresponsive` | `DEADLINE_EXCEEDED` | true | active phase |
| `provider_protocol_violation` | `FAILED_PRECONDITION` | false | active phase |
| `harness_compatibility_mismatch` | `UNSUPPORTED_VERSION` | false | phase `discovery` or `initialize` |
| `server_request_declined` | `CAPABILITY_UNAVAILABLE` | false | phase `turn` |
| `wall_deadline_exceeded` | `DEADLINE_EXCEEDED` | false | phase `turn`, interruption `wall_time_exceeded` |
| `execution_cancelled` | `CANCELLED` | false | phase `turn`, exact interruption reason |
| `output_limit_exceeded` | `RESOURCE_EXHAUSTED` | false | `maximum_output_bytes` |
| `context_limit_exceeded` | `RESOURCE_EXHAUSTED` | false | `maximum_context_bytes` |
| `token_limit_exceeded` | `RESOURCE_EXHAUSTED` | false | `maximum_token_count` |
| `cleanup_failed` | `INTERNAL` | false | phase `cleanup`; physical reap already proved |

After a provider bind or acknowledged progress, a classified failed completion retains exactly the
already acknowledged final-part prefix and the last acknowledged lease-local usage. It cannot add
provider output or usage during failure completion. The Host validates the exact registry
code/message/retryability/detail tuple, rebinds its harness/session fields to durable truth, and
commits the failed Turn, Dispatch aggregate, usage, lease completion, and journal atomically.
Restart revalidates the canonical request, response, typed detail, hashes, and ledger mirrors.

Cancellation and wall expiry do not use ordinary failed completion and do not change their
revoke-first semantics. After graceful or proven forced cleanup, `TurnCancelled` and the durable
`Turn.error` carry the `execution_cancelled` or `wall_deadline_exceeded` mapping and exact stored
interruption reason; status remains `CANCELLED`. An ambiguous reap, unavailable cleanup proof,
arbitrary Worker exception, authentication-required state, session loss, or completion-channel
failure still uses the existing interruption/crash/recovery path and cannot fabricate a structured
completion. `cleanup_failed` is available only when the child/process group is already positively
reaped and a later cleanup condition fails, so classification never weakens the zero-orphan rule.

#### 8.2.5 Installed live-turn acceptance profile

The first installed-provider acceptance is an opt-in signed diagnostic, not a generally advertised
harness configuration. It resolves only the OpenAI-signed ChatGPT-bundled executable and the
effective user's existing Codex-owned `HOME`/`CODEX_HOME`; Host and Worker may validate those
directory identities and modes but MUST NOT open, copy, enumerate, print, persist, or transmit any
credential file. The Codex child alone owns credential access and refresh.

The exact signed process authority covers `codex app-server --listen stdio:// --strict-config`, an
empty MCP override, and disabled shell, unified-exec, app, browser, computer-use, image-generation,
multi-agent, and fan-out feature gates. Manifest and authority carry one empty private working
directory, no tool schemas/refs, no MCP refs, no secrets/effects, and the single allow-listed
destination ref `openai.codex-app-server/provider`; the Codex tool sandbox remains read-only with
`networkAccess = false` and approvals are `never`. Every server request or non-final agent item
still fails closed. This profile is evidence for one simple no-tool prompt only, not proof that an
arbitrary future Codex configuration or model can never expose another effect surface.

One non-resetting 120-second wall bound applies across initialization, fresh persistent thread and
Turn start, structured notifications, usage acknowledgement, completion, and cleanup. Acceptance
must additionally start a second real provider Turn, durably bind its provider Turn id, exercise
the ordinary revoke-before-interrupt path, and reap every signed Host/Worker/Codex descendant. The
successful Turn is accepted only from a final-answer item, matching terminal snapshot, and at least
one exact correlated nonzero `thread/tokenUsage/updated` observation durably attributed before
terminal truth. The command is `bun run gate2:live-codex:accept`; it may require an unlocked GUI
login keychain for Developer ID signing but never interactive stdin.

### 8.3 Mapping

| Codex app-server | Spaceskit |
|---|---|
| Codex thread id | `AgentSession.provider_session_ref` |
| `thread/start`, `thread/resume`, `thread/fork` | AgentSession lifecycle; never Spaces Thread identity |
| `turn/start` | one agent execution for a Dispatch target Turn |
| `turn/steer` | in-flight steering under the same lease or an amended lease |
| `turn/interrupt` | per-agent cancellation / Stop delivery |
| `turn/plan/updated` | neutral plan/work projection |
| `item/started`, `item/completed` | neutral typed work events |
| agent-message deltas/completion | spec 04 content parts and final Turn |
| command/file-change approval request | Host grant/mission evaluation, optionally one Ask |
| dynamic tool request | lease-filtered Worker tool call |
| token/rate-limit notification | spec 10 usage/quota projection |

The adapter preserves Codex ids only as foreign refs/debug correlation. No public type or enum is
prefixed `Codex`.

### 8.4 Sandbox and tool posture

The Worker maps `ExecutionProfile`, approved paths, network policy, and approval policy into Codex
turn/thread options. For `RESTRICTED`, `NATIVE` and `ISOLATED`, Codex-native shell/file tools are
permitted only inside the active lease and a lease cannot be widened by a Codex configuration file,
ambient MCP server, plugin, skill, app, or user-global tool registration; the adapter either
constructs an isolated Codex configuration for the run or proves that the ambient configuration is
no more permissive than the lease. Under `PROVIDER_GOVERNED` the ambient configuration governs and
is recorded, never contained; approvals are mediated per §6.4 and the September 6 amendment.

Production dispatch is exact and fail-closed. Only `harness.acceptance` with the exact private
`provider.acceptance` / `model.acceptance` identity and `NATIVE` profile can reach the deterministic
acceptance runner. Its option set is closed to empty success or exactly one of the documented crash
fixtures; duplicates, mixtures, malformed values, and extras fail. Exact
`openai.codex-app-server` reaches a configured Codex runner and rejects acceptance options. Unknown
or unconfigured harness refs fail before a harness effect. `ProductionWorkerRuntime` has no
deterministic default; unit tests may still inject an explicit runner. The production Host MUST NOT
issue the acceptance identity. No current production issuance caller or route constructs it; it
exists only in the explicit packaged-acceptance command. The boundary is the authenticated
Host-returned exact session identity plus the signed lease's session uid, profile, and manifest
options—not a claim that the AgentSession body itself is signed.

---

## 9. Grant mapping and errors

| Surface | Grant check |
|---|---|
| list/probe harnesses and models | `profile.harness/1` read, host-wide |
| begin interactive harness authentication | `profile.harness/1` execute, host-wide + local user presence |
| cancel interactive harness authentication | `profile.harness/1` execute, host-wide; initiating Principal or local owner |
| list/get AgentSessions | `profile.execution/1` read on Space |
| dispatch/start/resume/fork/steer/interrupt | `profile.execution/1` execute on Space plus spec 07 lease evaluation |
| subscribe provider-client raw stream | `profile.execution/1` read on Space; debug visibility policy also applies |
| terminal subscribe | `profile.terminal/1` read on Space |
| terminal input/resize/close | `profile.terminal/1` execute on Space |

Internal harness reason refs added by this spec. Public APIs map them to the closed neutral
`ErrorCode` categories above or on their owning discovery/authentication surface:

| Code | Retryable | Meaning |
|---|---:|---|
| `HARNESS_NOT_INSTALLED` | false | configured harness executable/runtime is absent |
| `HARNESS_AUTH_REQUIRED` | false | harness requires its own sign-in flow |
| `HARNESS_VERSION_UNSUPPORTED` | false | installed protocol version lacks required baseline features |
| `HARNESS_CAPABILITY_MISSING` | false | requested operation is not declared by this harness |
| `HARNESS_SESSION_LOST` | depends | provider session ref cannot be resumed |
| `EXECUTION_LEASE_EXPIRED` | false | lease expired before or during use |
| `EXECUTION_LEASE_REPLAYED` | false | already-consumed lease presented again |
| `EXECUTION_LEASE_REVOKED` | false | Host revoked this authorization epoch before the effect |
| `EXECUTION_LEASE_STATE_CONFLICT` | false | Host CAS found a non-consumable/non-completable state |
| `EXECUTION_SCOPE_DEVIATION` | false | requested effect exceeds the lease/mission envelope |
| `WORKER_UNAVAILABLE` | true | effects Worker is not currently healthy |

Errors use spec 01's single `Error` shape and include affected `harness_ref`, AgentSession uid, and
retry guidance only when disclosure policy permits.

---

## 10. Security and privacy requirements

1. Host and Worker mutually authenticate with signed-peer/launch constraints in the Apple profile.
2. The Worker receives no Host database access and no ambient provider-secret collection.
3. Lease signatures cover every security-relevant field and the canonical ContextManifest digest.
4. Environment inheritance is deny-by-default; allowed keys are explicit and secret values are
   injected at the narrowest point.
5. Provider/harness output is hostile input. Bound frame, line, item, diff, terminal, and log sizes.
6. Reasoning/provider-client streams are privacy-sensitive, bounded, optional, and excluded from
   support bundles by default.
7. Harness authentication state may report account display metadata but never tokens or raw auth
   files.
8. Adapter logs redact prompts, artifact bodies, credentials, full commands containing secrets,
   and provider-native payloads by default.
9. A remote client cannot invoke the Worker or harness directly; it authenticates to the Host and
   receives exactly the same grant/lease enforcement as a local client.

---

## 11. Conformance checklist

The generated-contract phase supplies a portable E1–E17 behavior oracle and shared canonical
ContextManifest/Ed25519 ExecutionLease and Worker Ask vectors verified by TypeScript and Swift.
This proves wire
shape, cleared-field digest/signature parity, lease CAS expectations, and fixed dispatch/event
mounts; it does not mark the black-box Worker/harness/process checklist complete.

The bounded Apple black-box phases cover E2, E6, both halves of E8, and E13 through the private
composition in §2.1. Their deterministic harness MUST prove successful structured completion and
ledger rebuild, replay rejection before child launch, a nonresumable Worker crash producing one
explicit failed terminal fact before a restarted Worker accepts a new Dispatch, a bound crash
continuing through an exact-compatible successor without a second `TurnStarted`, durable replay of
a lost completion acknowledgement without launching a Worker, and zero descendant processes after
every normal/crash shutdown. They MUST run without real provider credentials, network access,
interactive login, or a persistent harness process. The other checklist items remain open. The
recovery-successor and acknowledged-output rules in §6.6 now own replacement of a consumed lease;
E15 approval successors remain separate because they can change authority only through their exact
approval transaction and lineage.

The packaged acceptance harness may request its deterministic post-consume crash with the signed
`HarnessOption` tuple `option_ref = "spaces.acceptance.crash-after-consume.v1"`,
`media_type_ref = "application/json"`, canonical UTF-8 value `true`, and the SHA-256 of those four
bytes. The Worker recognizes only that exact tuple, only after the Host consume CAS succeeds, and
terminates before a harness effect or completion request. This is a test-only use of the existing
opaque harness-option contract; it is not a new public operation, ambient environment switch, or
provider behavior.

The resumable packaged case uses the separate test-only signed tuple
`option_ref = "spaces.acceptance.bind-progress-crash.v1"`, `media_type_ref = "application/json"`,
canonical UTF-8 `true`, and its SHA-256. On the initial unbound session the deterministic harness
binds the literal test-only provider ref, commits one part prefix, and terminates; on the exact
successor it observes the stored binding and acknowledged prefix, appends one delta, and completes.
It performs no provider, credential, login, network, tool, shell, or filesystem call and is not a
public recovery trigger.

- [ ] E1. A Spaces Thread with two Codex agents creates two AgentSessions and two distinct foreign
      provider session refs; neither ref is used as `thread_uid`.
- [ ] E2. Start → structured event stream → completion rebuilds the same final Turn/Work projection
      after client reconnect from the Space ledger.
- [ ] E3. A matching provider session ref resumes only when harness, tool fingerprint, workspace,
      and security posture remain compatible; a mismatch starts/forks explicitly.
- [ ] E4. A harness lacking structured plans emits no fabricated plan.
- [ ] E5. A command inside the active lease proceeds without a redundant Ask; a path/network/tool
      deviation pauses before effect and raises exactly one policy Ask or denies.
- [ ] E6. Concurrent or post-consume replay of an active ExecutionLease fails
      `EXECUTION_LEASE_REPLAYED` and produces no second child process or effect. An identical
      orchestration retry after durable completion returns the stored completion with generation
      zero and likewise launches no Worker or effect.
- [ ] E7. Expiry, Grant revocation, AutonomySession Stop, and revocation of a Client named in a
      lease's approval lineage prevent new effects and interrupt exactly the dependent active work
      within the bounded shutdown deadline; unrelated Client revocation does not stop the lease.
- [ ] E8. Worker crash leaves Host ledger facts intact; a resumable harness reconnects by foreign
      ref, while a nonresumable run fails explicitly without duplicate final Turns.
- [ ] E9. Unknown/optional Codex notifications do not corrupt state; missing required methods mark
      the harness unsupported with a typed error.
- [ ] E10. ChatGPT host login completes without Spaces reading or persisting Codex credentials.
- [ ] E11. No Codex-prefixed public proto/SDK type exists; raw ids/payloads remain foreign refs or
      redacted debug metadata.
- [ ] E12. Slow terminal and provider-client consumers receive exact gaps per spec 03; Space ledger
      completion remains lossless.
- [ ] E13. Quit/update/uninstall leaves no orphaned Worker, Codex app-server, provider, shell, or PTY
      process.
- [ ] E14. Native execution is labelled trusted execution; untrusted compatible code uses isolated
      mode; restricted mode cannot launch shell.
- [ ] E15. A deviation Ask suspends before effect. Approval issues a signed successor naming the
      predecessor and exact approval lineage; the predecessor is revoked before successor
      consumption, cannot be replayed, and denial/expiry issues no successor.
- [ ] E16. Two concurrent AgentSessions for one participant in different Threads remain separately
      controllable and appear as two spec-06 activities; no aggregate presence field chooses one.
- [ ] E17. A live Agent-Turn Ask raises before `WAITING_ASK`, withholds its correlated Worker
      response while pending, prepares an inert digest-bound resolution, and commits exactly one
      terminal Ask only after the exact generation acknowledges it. The Worker resumes only after
      the Host returns the final acknowledgement response; interruption can win without delivering
      both outcomes.

The restricted discovery acceptance in §8.2.1 supplies executable foundation for E9 only. It does
not check E9 until production integration proves state degradation. It does not supply E13 evidence:
the standalone probe verifies its direct children, while full descendant containment and cleanup
remain the packaged production Worker's responsibility.

---

## 12. V1 disposition

| V1 surface | Disposition |
|---|---|
| generic `ModelProvider.generate/stream` | redesign as a subset adapter beneath the harness profile |
| Codex app-server provider implementation | port behavior deliberately into the Worker adapter; do not copy v2 public contracts |
| Codex thread handle | rename/contain as `AgentSession.provider_session_ref` |
| provider-specific streamed items | normalize into specs 04/08/10; raw form debug-only |
| feedback handler for command/file approval | redesign through spec 07 evaluation + spec 06 Ask |
| gateway dynamic-tool bridge | redesign as lease-filtered Worker tools with schema fingerprint |
| CLI executor/TUI scraping | fallback-only PTY adapter; status inference forbidden |
| provider enums | drop; `harness_ref`, `provider_ref`, and `model_ref` are open foreign registries |
| filesystem checkpoint entity | drop; ledger truth + provider session ref + P4 bundle cover the valid cases |

### Codex lifecycle observation reference adapter — September 6, 2026

The reviewed Codex0.153.4 hook schema supplies stdin JSON with `hook_event_name` and
`session_id`. The signed one-shot observer accepts SessionStart, UserPromptSubmit,
PermissionRequest, Stop and SessionEnd, mapping them to the existing session_started,
input_submitted, permission_requested, response_stopped and session_ended evidence kinds.
Unknown events are ignored. No Notification/approval completion or execution success is inferred.
Input remains bounded to64KiB and session reference to1024 control-free UTF-8 bytes. Provider
payload content, cwd and transcript paths are discarded. Codex launch classification remains
unknown; any child-agent reporting must not be attributed as a parent-session transition.

Setup adds owned hooks without replacing `notify` or unrelated hooks and does not modify
provider trust hashes. The user reviews/trusts the hooks through Codex's own mechanism. Until
that activation and real receipt are proven, setup is not evidence of coverage. Lifecycle hooks
cover only emitting configured sessions, not all existing CLI/Desktop sessions; no second
app-server writer, transcript scan, account login or execution authority is introduced.

For the existing managed-account flow, a fresh confirmed account and failed execution activation
MUST NOT be presented as missing authentication. Project DEGRADED with the existing unavailable
error while preserving the READY admission gates. Account presence is an explicit current-source
observation, not inferred from a display name or persisted enrollment state. This clarifies the
earlier NEEDS_AUTH-or-unavailable wording without authorizing execution or switching account source.
