> **Archived document — drafted 7 July 2026, amended through 6 September 2026.** Originally `spec/CHARTER.md` in the v3 `spaceskit` repository. Changed only to remove private material: 3 private paths or names replaced with a neutral placeholder (shown in `<angle brackets>` or reworded in place). References to files, evidence folders and queues that are not part of this showcase repository are left as written.

---

<!-- planning_classification: canonical -->
<!-- planning_last_reviewed: 2026-07-13 -->

# Spaceskit Protocol Charter — v3 rewrite, wire package `spaces.v1`

> Drafted 2026-07-07. Supersedes the *contract* layer of `_planning/backlog/app-v2-rewrite-plan.md`.
> The valid app-side decisions have now been consolidated into canonical `spec/APP-PLAN.md`; the
> old document is provenance only — see §8. Intent source: `MANIFESTO.md`.
> Status: **CONFIRMED 2026-07-07** — D1 (Spaceskit identity, fresh major version, working package
> root `spaces.v1`), D2 (participants reserved, ship single-user), D3 (evolve gateway organs),
> D4 (abandon whole old stack; amended 2026-08-23 to no-migration/no-fallback), D5 (participant model now, host-executed agents only), D6
> (first-class Threads + split coordination/effects planes + Apple security profile), D7
> (voice-first product + full iPhone client + Watch companion + hardened component boundaries),
> and D8 (Concierge control plane + scoped autonomy + biometric step-up) all resolved with the
> user. Voice (spec 12) is part of the first useful app milestone alongside
> durable chat. Task/automation ownership resolved 2026-07-07: native WorkItem model in
> spec 08, the harness becomes an ordinary protocol client via an adapter — see §8b. Feature set
> (§1c, all ten) accepted 2026-07-07. Blank-slate workspace: `<home>/code/spaceskit/`
> (this repo). The old stack at `<home>/code/spaces` (tag `v1-freeze`) is abandoned
> reference material — see D4 as amended 2026-08-23: no migration, no fallback, no support.

## September 5, 2026 — Reference-product release amendment

User-approved scope: preserve the Host as durable coordinator and hosted-execution home; add
observation of supported sessions started outside Spaces. Codex and Claude are release-tested;
all providers remain architecturally welcome. Same-owner external-session observation is not D5
external-agent join or federation and does not imply control of the originating process.

Mac Host/menu bar and work/configuration app, iPhone attention/replies/Live Activity, and a Watch
notification/voice companion through iPhone ship in the MVP. Apple 27 PTT, verified App Intents/
Siri/Shortcuts actions, and evaluated on-device assistance are integral. Target macOS 27 general
availability without asserting an unverified date. APP-PLAN M1/M2/M3/R replace old delivery gates.

D1–D8 and the twelve invariants retain their architectural/security intent. Sharing, multi-user,
autonomous missions, advanced automation/accounting and other providers retain code/specs/tests as
future modules; they are not all mandatory in the release. In particular the earlier §8b phrase
"always on in our product" no longer makes advanced Work scheduling a startup prerequisite.
D8 safe orientation/capture is in scope; effectful mission breadth is deferred. Accepted features
remain retained commitments with explicit release allocation in feature-candidates.md.
No partial capability advertisement, invented owner bypass, security downgrade, erased migrations
or blanket test deletion follows from modularity. Smaller capability profiles require exact
owning-spec amendments first. The standard ambition remains; external adoption is not an MVP gate.

This amendment supersedes conflicting release timing/sequence/full-feature requirements below,
not enabled-operation semantics. NEXT-STEPS remains the sole queue. Prior estimates are historical.

## September 6, 2026 — Codex-first execution amendment

User-approved (decisions D-A to D-D; record and rationale in
`docs/analysis/2026-09-06-full-review-and-codex-first-overhaul.md`). Spaces is a client of the user's own Codex
app-server, not a replacement for Codex or Claude Code: it adds attention, phone/Watch reach, OS
integration and Foundation Models on top of the installed CLIs. Spec 05 gains a fourth execution
profile, `provider_governed`: the provider's own sandbox, approval policy, tools and configuration
govern effects; the Host still mints the single-use lease for identity, audit, budget and Stop, and
the Worker mediates provider approval/user-input requests as ordinary spec 06 Asks. The profile is
labelled provider-governed everywhere and is never presented as containment. D7's
ContextManifest/lease rule is unchanged for `restricted`, `native` and `isolated`.

The app-server connection is the primary Codex observation source (thread listing and status over
a Worker-custodied Unix socket or the user's local app-server daemon); lifecycle hooks remain a
fallback. Claude Code keeps observation plus hosted turns and moves to a bidirectional stream-json
session so its approvals also become Asks. `reasoning_effort_ref` is admitted for dispatch.
D1–D8, the twelve invariants, D4's no-migration rule and the §1d credential rules are unchanged:
nothing here reads provider credential bytes or exposes an app-server beyond the local user.

## 1. Mission

> Source of truth for intent: **`MANIFESTO.md`** (repo root). The protocol is "the room, not the
> people in it" — a coordination protocol for multi-agent environments where the human stays at
> the center. Opinionated is a feature; protocols beat frameworks; the interface shapes the thinking.

Define an open **coordination protocol for multi-agent environments**: shared spaces where agents —
regardless of what framework or vendor built them — work on shared state, take turns in one
attributed ledger, and surface questions to a human who is actually present. The concrete v1
deployment shape is agent infrastructure on a shared computer: one host machine (or a small set of
paired machines) runs the room and executes agents; any number of clients (macOS/iOS/iPadOS/watchOS apps,
CLIs, other tools) dispatch, observe, drive, and govern through a single capability-gated contract.

Two protocol layers, cleanly separated (this is the manifesto's "not another runtime" made structural):
- **Coordination core** (the standard's heart): spaces, threads, turn ledger, dispatch, presence,
  human interaction, grants. Required for conformance.
- **Hosting/execution profiles** (what our reference host additionally implements): provider
  bindings, PTY terminals, scheduling, voice. Optional conformance profiles — a system can be a
  conforming *room* without being an agent *runtime*.

The ambition is standard-setting: implementable by someone who has never seen the Spaces codebase,
from the spec + conformance suite alone. Spaces (the app) is the flagship client; the gateway is
the reference host.

**Positioning vs the existing landscape** — the protocol deliberately does NOT compete with:
- **Agent frameworks** (per the manifesto): defining agent behavior, tool loops, model comms is
  their job. This is the contract any of them can adopt to sit in a shared room.
- **MCP** (agent ↔ tool): MCP is how an agent reaches tools/context. This protocol is how agents,
  humans, and their clients share a space. A conforming host SHOULD expose its capabilities to
  agents via MCP; the two compose.
- **ACP and provider session protocols**: how a client drives one local agent runtime. Spec 05
  defines a capability-driven adapter boundary: ACP is the preferred generic interoperability
  standard when it exposes the required features; a richer supported vendor app-server/SDK is not
  artificially demoted to a PTY fallback. The Spaces reference product recommends OpenAI Codex
  app-server as its preferred execution harness without making Codex types protocol law.
- **A2A** (agent ↔ agent/system): discovery and delegation to opaque remote agents. A2A adapters
  join their agents as external participants; A2A task/message types do not replace the room ledger.

The one-line pitch: *MCP standardized how agents reach tools; this standardizes the room they
work in together.*

## 1b. Design drivers from lived v1/v2 experience (user, 2026-07-07)

These three pains are first-class requirements; every relevant spec must answer them explicitly:

1. **Memory & artifacts across agents.** Sharing state/outputs between agents was a constant
   problem. v2 evidence: artifacts link to runs (not turns), no content-fetch RPC (bare local
   `uri`, useless from iPhone), `library_service` disconnected from the conversation. → dedicated
   spec 11: a space-scoped memory + artifact store with content transfer, addressable from every
   turn, readable/writable by all participants under grants.
2. **A unified, clean chat UI.** Hard in v1/v2 because the protocol never guaranteed a renderable
   contract: untyped Struct payloads, three parallel ask channels, plain-text-only deltas, no
   resume. The coordination core (specs 03/04/06) exists precisely to make the clean timeline
   *provable*: typed rich-content parts that stream, one event model, one ask channel.
3. **Streamlined voice/chat across all open spaces.** Voice was bolted per-space. → the voice
   profile (spec 12) is designed around **one Concierge interaction surface spanning all Spaces**, routing by
   space context, with the same turn ledger underneath — voice is another client of the room, not
   a separate system. The flagship product is press-to-talk first: the explicit release commits an
   ordinary Turn; raw audio is ephemeral unless the human deliberately saves a voice artifact.

Additional stated v3 goals: **multi-tenancy** (see D2 — upgraded from "maybe" to a goal),
**built-in safety** (grants/spec 07 is coordination-core, default-deny, plus provider guardrail
surfacing in spec 04), **latest technologies** (Bun/TS host, Swift 6 / SwiftUI / Apple-platform 27-only
clients — already the posture).

## 1c. Baked-in feature set (accepted 2026-07-07, all ten — normative; details in `feature-candidates.md`)

**Protocol:** P1 per-participant read cursors (specs 04+06 — the anchor for A2/A3/A5); P2 turn
annotations pin/react plus first-class Thread resolution (spec 04); P3 host-enforced space budgets & cost guards (spec 10 +
dispatch hook in 04, budget-hit surfaces as an Ask); P4 portable space bundles — signed and
recipient-encrypted sharing/export/import (spec 11 + hook in 09); P5 outbound event bridges/webhooks (spec 08 — a bridge is
just a subscriber with a cursor).
**App:** A1 ⌘K command palette over the IndexedEntity index; A2 "catch me up" on-device FM
summary since read cursor; A3 Live Activities + widgets/Watch surfaces off Space-ledger/attention
streams; A4 quick capture (global hotkey/PTT / share sheet / Action button / Watch); A5 actionable
notifications for Asks.

## 1d. Seamlessness & distribution (design driver, user-stated 2026-07-08) + adopted engineering decisions

**"The most seamless experience possible — not tons of installers."** Binding consequences:

1. **One artifact per platform.** On macOS, `Spaces.app` contains everything: the app, the
   embedded Host and Worker (Bun-compiled single binaries — no Node/npm/PM2 on user machines), the
   sandboxed Swift Intelligence service, optional Control broker, and protocol CLI. No separate
   gateway install, ever. On iOS/iPadOS the full App Store client pairs directly to the Mac Host;
   the watchOS companion relays immediate or queued requests through its paired iPhone in v1.
2. **Zero-configuration first run.** First launch registers the host as a login item/launchd agent
   and connects over loopback using the spec 01 peer-credential auto-trust floor (same OS user ⇒
   no product pairing dialog on the machine the host runs on). A user goes download → open →
   chatting with the first available default provider without a configuration wizard. For
   repository work, a healthy authenticated Codex app-server is the recommended harness and its
   existing ChatGPT/Codex login is preferred; Foundation Models remains the zero-install private
   reflex path where available. Required OS
   consent surfaces (login item, microphone/speech, notifications, local network, Apple data)
   remain explicit, just-in-time, revocable, and recoverable — they are never bypassed.
3. **Provider integration is automatic.** Agent-provider hook/config installation (the
   status-hook pattern below) happens when a provider is first used, not as a setup step.
   Providers remain unmodified vendor CLIs — integration cost per provider stays "launch
   command + hook installer" (Orca lesson).
4. **The CLI ships inside the app** and is exposed on demand (`spaces` command install à la
   VS Code's `code`), not as a separate download.
5. **Updates are app updates.** The embedded Host/Worker/Intelligence/Control/CLI version with the app; spec 01
   revision negotiation absorbs brief mixed-version windows across paired devices. The macOS
   distribution/update/rollback decision and verification gate are owned by `APP-PLAN.md`.

**Preferred execution-harness decision (user-confirmed 2026-07-13).** “Harness” has two distinct
meanings that MUST NOT be conflated. An **execution harness** is the Worker-owned runtime interface
for one agent session; OpenAI Codex app-server is the reference and recommended harness for
repository/software work. It supplies ChatGPT-owned authentication, model/account discovery,
persistent threads, structured turn/item events, approvals, dynamic tools, usage, interruption, and
versioned schemas. Spaces normalizes those capabilities behind spec 05 and keeps all public types
provider-neutral. The **personal work harness** in §8b is Carmine's retired external task/queue
scaffolding and remains outside the product. ChatGPT host login is recommended; API-key access is
advanced. Spaces never copies Codex credentials and does not bundle/silently install Codex until a
separate redistribution/update decision is approved.

**Adopted engineering decisions from the Orca code review** (2026-07-08, deepened 2026-07-10; details in
`reference/orca-findings.md`; binding on the owning specs/plans):
- Spec 05: **never infer agent status** — provider hooks + in-band OSC fallback only, made
  normative; **session resume records** (provider session id, transcript path, sanitized env)
  on `session_ref`; **agents are clients** — hosted agents reach the host through the protocol
  CLI as participants; provider types stay an open registry (thin integration surface). The
  preferred-harness profile is capability-based; Codex app-server is the full reference adapter,
  not the public protocol shape.
- Spec 08: **skip-with-reason instead of retry infrastructure**; **precheck command** as the
  eligibility primitive; **missed-run grace** as the only missed-run policy; size discipline —
  structurally no bigger than "one service + schedule parser + WorkItem entity".
- App plan: worktree lifecycle craft (recognizable auto-name pool → LLM rename on first work
  event; git-status delete-preflight before PTY teardown); **diff comments handed back to
  agents** (pairs with P2 annotations); attention model (state-transition notifications,
  cooldown + dedup key, retained until click).
- Host engineering: SQLite only where transactional invariants demand it — no second storage
  system without a transactional reason; atomic single-write persistence for simple state.
- **Steal the workflow, not the terminal model:** independent agent workspaces, fan-out/compare,
  persistent sessions, review feedback, and explicit state transitions carry. Orca's terminal-tab-
  worktree hierarchy does not become Spaces' information architecture. A worktree is execution
  provenance attached to a Thread, never the identity of the conversation or project.

**D6 — Threads, execution planes, and Apple-native security (confirmed 2026-07-10; hardened under
D7).** A Space is
the durable room/project; a **Thread** is a human-visible goal or work lane inside it. Every Space
has a default Main Thread. Turns retain a reply graph *within* a Thread; agent sessions and
worktrees are execution-profile attachments, not core conversation topology. The reference product
is split into a policy/data plane (**Host**) and effects plane (**Worker**), plus a sandboxed Swift
Intelligence service and optional high-risk Control broker. The Host owns ledgers, grants,
WorkItems, schedules, leases, and audit; the Worker owns
provider processes, tools, shell, git, and verification. The personal harness is only an external
WorkItem client. Apple-platform implementations additionally claim a normative Apple security
profile: algorithm-agile credentials with Secure Enclave P-256 preferred, Keychain/LARightStore,
protected App Group storage plus per-Space content encryption, signed-peer IPC and launch
constraints, just-in-time TCC and security-scoped workspace access. These guarantees map onto
portable protocol semantics; Apple API types never leak into the coordination core.
Research and source links: `reference/macos27-and-agent-standards.md`.

**D7 — Voice-first cross-device product and least-privilege context (confirmed 2026-07-10).**
Spaces is voice-first and transcript-backed: push-to-talk on Mac/iPhone/Watch creates ordinary
Turns, adaptive output speaks only concise acknowledgements/answers by default, and the iPhone is a
full Host client. The Watch is a focused companion relayed through iPhone in v1. Gate 0 first tries
to sandbox the Host as well as UI/Intelligence; only the Worker is broadly effectful, while
Accessibility/Apple Events/screen control live in a separately enabled Control broker. Every
execution is authorized by a single-use, Worker-bound lease over an explicit ContextManifest—an
agent receives selected Thread turns, memories, artifact versions, paths, tools, and network
policy, never ambient Space-wide access. The single exception (qualified 2026-09-03) is safe
on-device inference by the sandboxed Intelligence service (spec 05 §2, spec 07 §4.6.1(8)): it is
Host-authorized under the same Dispatch, Grant, budget, and context checks but runs no Worker and
holds no effectful authority. Native shell is trusted execution, not containment;
untrusted compatible code uses the isolated profile. Pairing is user-present, transcript-bound,
device-revocable, and relay-blind; Space sharing is sign-then-encrypt and imports carry no authority.

**D8 — Concierge control plane and scoped autonomy (confirmed 2026-07-10).** Spaces ships an
always-available Concierge across Mac, iPhone, and Watch: a low-latency local reflex layer captures
voice/text, resolves obvious navigation and private queries, and acknowledges immediately; a
strong reasoning layer may retrieve explicit context, propose a typed plan, and dispatch ordinary
Turns, Dispatches, and WorkItems. The Concierge is a controller and delegated participant, never a
shell, task runner, or second authorization engine. “Sees everything” means the Host-wide attention
projection plus grant-checked, explicit context retrieval—not ambient prompts or unrestricted
database access.

Balanced autonomy is the default. A human may approve a visible, expiring `AutonomySession` for an
exact mission envelope (Space/Thread/work scope, capabilities, paths, recipients/services, network,
execution profile, effects, budget, and time limits). Full autonomy is a broader **scoped session**,
never a global boolean: it cannot expand its own envelope, bypass hard blocks, disable audit, convey
credentials, or survive expiry/revocation. One mission-level Ask replaces tool-by-tool approval;
the Host re-prompts only on a material deviation and deduplicates equivalent concurrent prompts.
Every device shows active autonomy and exposes an immediate Stop.

On Apple platforms, high-risk or persistent mission approval uses Touch ID/Face ID/device-owner
authentication as step-up user-presence proof over the exact displayed approval digest. A remote
client proves that approval with a paired Secure Enclave signing key gated by user presence; a
transferable “biometrics succeeded” boolean is never trusted. Biometric approval cannot replace
macOS TCC/System Settings consent. Portable semantics remain a signed user-presence assertion and
Host-stamped audit method, never Apple API types on the wire.

## 2. Core nouns (carried from spaceskit.v2, renamed where v2 was inconsistent)

| Noun | Definition |
|---|---|
| **Host** (was: gateway) | The coordination/policy daemon owning ledger, grants, schedules, and leases—not effects. One `host_uid`. |
| **Client** | Anything speaking the protocol to a host (app, CLI, another host in paired mode). |
| **Space** | A workspace + conversation container. One `space_uid`, globally unique, the ONLY space key. |
| **Thread** | A durable, human-visible goal/work lane inside one Space. A default Main Thread keeps the concept optional in simple use. |
| **Participant** | Anyone in the room: `human \| hosted_agent \| external_agent` (D5). Every turn, presence row, and grant is attributed to a `participant_uid`. |
| **Agent** | A dispatchable worker; in v1, host-executed and bound to a provider runtime (PTY session or headless structured turn). |
| **Turn** | Immutable ledger entry inside a Thread; may reply to another turn in that Thread; attributed (agent, provider, model, cost, status). |
| **Dispatch** | One Thread input fanned to N agents; first-class `dispatch_uid` with N-of-M status. |
| **Worker** | The reference host's effects plane: provider processes, tools, shell, git, and verification. It consumes Host-issued execution leases and owns no coordination truth. |
| **Execution harness** | A Worker-supervised agent runtime exposing a declared subset of session lifecycle, structured events, approvals, tools, usage, and models. Codex app-server is the reference product's preferred harness. |
| **AgentSession** | A durable execution attachment between one Agent, one Thread, and one harness-owned foreign session ref; never conversation identity. |
| **Terminal** | A Worker-executed PTY session governed and exposed by the Host, streamable/drivable by capability-holding clients. |
| **Grant** | A capability decision (level, scope, expiry, audit) — the default-deny security core. |
| **AutonomySession** | An expiring, human-approved mission envelope that narrows ordinary grants for delegated Concierge/agent work; visible, auditable, and immediately revocable. |

## 3. Decisions required before spec fan-out

**D1 — Name & lineage.** The wire package today is `spaceskit.v2`. The manifesto largely settles
the branding question the original draft agonized over: **Spaceskit already names the protocol,
not the app** ("Spaceskit defines how agents coordinate in shared spaces"; the app is *Spaces*).
So the real choice is version lineage: (a) `spaceskit.v3` (honest continuation); (b) declare the
rewrite the first *public* protocol — "Spaces Protocol / Spaceskit", fresh `spaceskit.v1`-style
reset under a new package root to avoid colliding with the legacy v2 namespace (e.g. `spaces.v1`).
**Recommendation: keep the Spaceskit identity, fresh major version, new package root** — lineage
is honest in the changelog, the wire is clean, and "the room" branding from the manifesto carries.
(The earlier "neutral name like Agent Host Protocol" idea is withdrawn — hosting is now an optional
profile, not the identity.)

**D2 — Tenancy model.** "Shared computer for all kinds of agents" — shared by whom? (a) one human,
many devices, many agents (today's model); (b) additionally multi-user: OS-level users or invited
collaborators as first-class principals with per-principal grants. **Recommendation: design
identity/grants so (b) is expressible (a `principal` on every grant and turn), but ship (a);
multi-user conformance level deferred.** This is the classic thing that's impossible to retrofit
and cheap to reserve.

**D3 — Host implementation strategy.** (a) Evolve the existing Bun/TS gateway: keep domain cores
(executors, scheduler, grant engine, SQLite) and replace the hand-written WS/protocol layer with
generated handlers; (b) fresh host from zero. **Recommendation: (a).** The protocol review showed
the *contract layer* is what failed (dead codegen, hand mirrors, no gates); the domain logic
under it is tested and sound. Rewrite the boundary, port the organs. The old Swift native-helper
decision is deliberately split: Foundation Models move to a sandboxed Intelligence service, PTYs
stay in the Worker, and high-risk Apple control APIs move to an optional broker.

**D4 — App-plan interaction.** With a new protocol, the old app can't share SDKs with the new one,
so `app-v2-rewrite-plan.md` B1's "Classic targets consume the extracted packages" gate loses most
of its purpose. **Decision:** abandon the old stack (app + old gateway + spaceskit.v2); build the
new stack clean; extract from the old app only protocol-independent leaf code (SpacesDesign
tokens, SpacesVoice engines, Apple adapters); drop the dual-consumption requirement.

**Amended 2026-08-23 — no migration, no fallback.** There is no production data, no installed
base, and no customer, so there is nothing to migrate and nothing to fall back to. The old stack
is abandoned reference material: read it for prior art, never support, fix, or import from it.
No legacy identifier translation, export/import adapter, or old-stack compatibility surface will
be built. Reintroducing one requires a new recorded decision, not an appeal to this text.

**D5 — Foreign-agent participation (new, from the manifesto).** "Agents — regardless of what built
them — coordinate in shared spaces" implies a third role beyond client and host: an **agent
participant** that joins a space via the protocol *without being executed by our host* (a LangGraph
process, a teammate's agent on another machine, another host in federation). v2 has no such surface
— every agent is host-executed. Options: (a) v1 standard covers client↔host only, foreign agents
deferred; (b) **model the participant in the core specs now** — every turn/presence/grant
attributed to a `participant_uid` whose kind may be `human | hosted_agent | external_agent` — and
ship only host-executed agents, adding the external-agent join/handshake as a later spec revision.
**Recommendation: (b).** Same reserve-don't-build logic as D2: retrofitting participant identity
into a shipped ledger is a breaking change; carrying an enum is nearly free. This is the manifesto's
core differentiator — the specs should be *shaped* by it even if v1 doesn't ship it.

## 4. Design invariants (non-negotiable; each traces to a verified failure in v2)

1. **Schema-first, generated everywhere.** Protobuf + buf remains the schema language, with a
   canonical proto-JSON mapping for the WS transport. ALL wire types are generated — TS host
   handlers/types, TS client SDK, Swift client SDK. Hand-written mirrors are banned. *(v2 failure:
   `@spaceskit/contracts` imported by zero files; 262 hand-typed message strings; enum drift.)*
2. **Version negotiation at the handshake, once.** Protocol + capability versions exchanged when
   the session opens. No per-message `api_version`. *(v2: stamped 283×, validated 0×.)*
3. **One streaming model.** Every subscribable stream — Space ledgers, attention, terminals, boards, sync —
   uses the same machinery: `stream_id`, monotonic `seq`, `resume_from_seq`, `STREAM_GAP`,
   ledger-backed replay where durable, documented drop policy where not. *(v2: five conventions,
   none resumable on the chat path.)*
4. **Typed events.** `oneof` unions for every event family. `google.protobuf.Struct` only at
   explicitly documented extension points; binary is `bytes`, never base64 strings.
   *(v2: TraceEventEnvelope, OrchestratorCommand, base64 audio.)*
5. **One error model.** A single `Error` message (registry-coded, `retryable`, structured details)
   used by every RPC and stream. *(v2: five ad-hoc shapes.)*
6. **One identity scheme.** Every entity gets exactly one globally unique `*_uid`; no dual ids, no
   concept sharing a field name with a different concept. Naming table in spec 02 is law.
   *(v2: five names for the gateway id; `resource_id` meaning two things.)*
7. **Grants are the protocol's security core**, self-describing on the wire: levels
   (none/read/write/execute), decisions (allow/prompt/deny), principal, scope, expiry, audit
   events. A second implementation must be able to build the real security model from the spec
   alone. *(v2: enforced grant engine proto-invisible; CapabilityService was fiction.)*
8. **One pagination scheme** (opaque cursor + limit) on every list RPC, no exceptions. *(v2: four
   schemes; 80% of lists unbounded.)*
9. **Backpressure is specified**, per stream class: bounded per-subscriber queues, drop-oldest +
   gap signal for lossy streams (terminals), ledger-replay for lossless streams (turns).
   *(v2: none; `ws.send` return ignored.)*
10. **Extension + discovery story.** Namespaced extension fields, capability discovery at
    handshake, so third parties can extend without forking. Required for standard ambitions.
11. **The conformance suite is part of the protocol.** A host isn't conforming because it's ours;
    it's conforming because the suite passes. Ships as a runnable package against any endpoint.
12. **Sentinel hygiene.** No proto3-default-colliding sentinels (v2's `option_index = -1`), no
    stringly enums, no ambiguous units (`_ms`/`_seconds` suffixes mandatory), `Timestamp`
    everywhere.

## 5. Spec map (the fan-out plan — one doc per domain, drafted in parallel)

| # | Spec | Scope | Primary v2 source material |
|---|---|---|---|
| 00 | Charter & concepts | this doc, finalized | — |
| 01 | Transport & sessions | WS envelope, handshake, auth, version/capability negotiation, backpressure classes | envelope.ts, message-types.ts |
| 02 | Identity & resources | uid scheme, naming law, addressing, pairing identity | space_types, sync_types |
| 03 | Events & streaming | the one streaming model (invariant 3), replay, gaps | event_stream.proto, events.ts, concierge seq pattern |
| 04 | Conversation & ledger | Threads, intra-Thread reply graph, turns, dispatch groups, cancel/retry/regenerate per agent, rich content parts (typed, streamable), participant attribution/cost | space_template_messages, coordinator_service |
| 05 | Agent execution & harnesses *(hosting profile)* | preferred-harness capability profile; Codex app-server reference adapter; provider/model bindings; ContextManifest + single-use ExecutionLease; approvals/tools/usage; PTY terminals; persistent AgentSession refs | v1 Codex app-server adapter; terminal design in app-v2 plan; runtime_service |
| 06 | Attention, presence & human interaction *(core — the manifesto's "human actually present")* | host-wide attention projection, wait-states, answer-back, approvals — **unify v2's three ask channels into one** | agent_presence, feedback_types, approval events |
| 07 | Grants & security | invariant 7 in full; audit stream; participant-scoped grants; scoped autonomy sessions and user-presence proof | gateway-core grant engine (the real one) |
| 08 | Scheduling & automation *(hosting profile)* | jobs, runs, boards/work items | scheduler_service, workbench.ts |
| 09 | Pairing, remote control & push *(hosting profile)* | QR high-entropy claim, transcript-bound user-present pairing, pinned/revocable Client identity, outbound blind relay, remote Host presence, cursor reconnect, APNS opaque wake handles, Watch provenance; Host sync reserved | sync_service, concierge push, v1 Noise/Tailscale/relay lessons |
| 10 | Usage & observability | per-turn/participant/space usage + cost queries, health | usage_service, health_service |
| 11 | Memory & artifacts *(core)* | space memory store, artifact store with typed content transfer (chunked), turn↔artifact links, cross-agent handoff | library_service, artifact_types, driver 1b.1 |
| 12 | Voice *(profile)* | press-to-talk lifecycle, cross-space routing, ephemeral audio/transcription, adaptive response, Watch/iPhone handoff to/from ordinary turns | concierge_call_service, speech_service, driver 1b.3 |

Conformance split (per §1): specs 00–04, 06, 07, 11 form the **coordination core** (required);
05, 08, 09, 12 are **profiles** a host may claim. Spec 10 is core-lite (health required; cost
accounting part of the hosting profile).

Each spec = motivation → wire messages → semantics (MUST/SHOULD) → conformance checklist.
**Traceability rule:** every RPC/message/field in spaceskit.v2 gets an explicit disposition —
carry / rename / redesign / drop-with-reason — in a disposition matrix appended to its spec.
Nothing is lost silently. (165 RPCs, 19 services audited 2026-07-07; findings in session record.)

## 6. Deliverables & repo shape

1. **Spec repo** (public, new): `spec/` (docs 00–12 + canonical app plan), `proto/` (the schemas), `conformance/`
   (runnable suite), versioned releases, changelog discipline from day one.
2. **Generated SDKs**: TS (host + client) and Swift (client) — generated, never hand-mirrored;
   client-swift v3 becomes a thin generated core + ergonomic actor layer.
3. **Reference host**: evolved gateway (per D3) serving the new protocol; conformance-green.
4. **In-memory fake host** shipped with the conformance suite — makes client TDD (TimelineStore
   golden tests) possible before the real host lands, and proves the spec is implementable twice.
5. **Second client**: a tiny CLI client kept conformance-green — the honesty check that the
   protocol isn't secretly app-shaped.

## 7. Phasing (no external deadline; gates, not dates)

| Phase | Content | Gate | Rough size |
|---|---|---|---|
| P0 | Finalize charter (D1–D8), naming, repo scaffold | user sign-off on this doc | days |
| P1 | Coordination core: specs 01–04 + 06 + 07 + 11, plus voice (12) design — drafted in parallel, disposition matrices included | user review per spec; invariants hold across specs | 1–2 wk |
| P2 | Profiles: specs 05, 08–10; protos written from specs; buf breaking + lint CI from first commit | `buf lint` clean; conformance checklists complete | 1–2 wk |
| P3 | Fake host + conformance suite skeleton; generated TS/Swift SDKs compile | conformance suite runs green against fake host | 1–2 wk |
| P4 | Reference Host/Worker: port domain cores behind generated handlers (grant engine first); split effects into Worker, sandboxed Intelligence, and optional Control broker | conformance green against real Host | 4–6 wk |
| P5 | Spaces app per `spec/APP-PLAN.md`, delivered through signed vertical gates against generated SDKs and canonical fixtures | each APP-PLAN gate's user-visible proof and release contracts | incremental, overlaps P3/P4 |

Apple-platform 27-only posture carries over; the old all-purpose Swift sidecar does not. The fall
macOS 27 GM remains a natural target but is no longer a commitment — 0 users, 0 pressure.

## 8. Relationship to `app-v2-rewrite-plan.md`

- **Superseded:** Workstream A (terminal service is now spec 05 within the larger protocol);
  the "additive extension, existing 38 protos untouched" constraint (was load-bearing only under
  live-user pressure); B1's Classic-consumption gate (per D4).
- **Carried forward through redesign:** freeze discipline, dependency-injected app state, a pure
  chat timeline reducer, conversation-first navigation, verified Apple-platform adoptions, split
  native service boundaries, and still-relevant risks.
- **Canonical app owner:** `spec/APP-PLAN.md`. It resolves the separate-repo target layout,
  Developer ID distribution, generated fixture policy, vertical delivery order, migration,
  accessibility/localization, performance, diagnostics, update/rollback, and release evidence.
- The old plan is retained only as provenance and MUST NOT be used to choose milestones, targets,
  migration behavior, or release gates.

## 8b. The personal work harness is NOT part of the product

Explicit boundary (user asked 2026-07-07; clarified 2026-07-10 and disambiguated
2026-07-13): the **personal work harness**
(`<private work harness>`) is the personal task-preparation and queue system that drives *the
development process*. It is scaffolding around the product, not a component of it. Nothing in the
protocol, Host, Worker, or app depends on the harness; a v3 install MUST be fully usable by someone
who has never heard of it. The old filesystem seam (`SPACESKIT_WORKBENCH_PROJECTS_ROOT`) does not
carry. This boundary does not prohibit spec 05 execution harnesses: Codex app-server, ACP, vendor
SDKs, and PTYs are Worker-supervised agent runtimes, not task-queue infrastructure.

**Refined resolution (2026-07-08) — the harness capability becomes a first-class host service:**
The unifying insight: **a WorkItem is a dispatch with preconditions and verification** — "run
this prompt, with these agents, in this space, when eligible; done when these commands exit 0."
Every harness capability decomposes onto existing primitives: delegation = grants + budgets +
Asks; eligibility = queue state + grant/budget checks; acceptance = a typed verification
contract whose result the Worker reports and the Host records; recurrence = the spec 08 scheduler;
cross-project scope dissolves
because a project IS a Space. Therefore spec 08 defines the Work service as a first-class part
of the reference host (advanced scheduling is optional for the September 5 MVP) while remaining a **profile** in the standard
(a conforming room need not offer execution — the manifesto's "not another runtime" line).
**The v1 workbench dies as a surface**: work-item execution is an ordinary dispatch rendered in
the space's timeline; "boards" become a query view over WorkItems (sidebar + ⌘K lens), not a
separate app mode — no workbench variant targets in the v3 app. **Harness migration:** (1) it
stays untouched, external, driving the v3 build; (2) once spec 08 ships, a thin adapter syncs
harness tasks ↔ WorkItems for dogfooding; (3) if the native system wins the dogfood, each
project becomes a Space and `bin/task`/`bin/queue` are superseded by the protocol CLI
deliverable — the harness is obsoleted, never ported. Earlier resolution below retained for
provenance; where they differ, this refinement governs.

**Host/Worker boundary (binding).** Spec 08's Work service is a Host service because WorkItems,
schedules, eligibility, execution leases, attempts, and accepted results are durable facts. The
Host MUST NOT run provider processes, shell commands, git operations, tools, or verification
commands. A separately signed Worker claims a single-use execution lease, performs effects under
the lease's grants/path/environment/network/execution-profile constraints and explicit
ContextManifest, and reports typed progress/results. The Host validates state transitions and
remains the sole writer of coordination truth. A sandboxed Swift Intelligence service supplies
safe model operations without shell or database authority; an optional Control broker supplies
separately consented Apple-only effects. PTYs remain Worker-owned. Neither service is a scheduler.
A harness adapter may create/update/observe WorkItems solely
through the public protocol, with no privileged filesystem path or in-process plugin.

**Resolution (2026-07-07) — how the product handles the harness not shipping by default:**
1. **Spec 08 defines a native, self-contained WorkItem model.** Users create work items in the
   app (composer, quick capture A4, voice) or over the protocol; items carry the delegation
   semantics the harness proved out — `autonomous | supervised | manual` — expressed through the
   protocol's own primitives (grants for what an autonomous item may touch, budgets P3 for what
   it may spend, Asks for supervised checkpoints). Scheduling (cron-like jobs) and boards are the
   same spec. **A default install needs no external tooling to run tasks and automations.**
2. **The filesystem seam dies as a product surface.** `SPACESKIT_WORKBENCH_PROJECTS_ROOT`
   task-folder parsing does not carry into v3. External task-preparers integrate over the
   protocol like any client: create WorkItems via RPC, observe via streams, react via outbound
   bridges (P5).
3. **The harness becomes one such client.** A thin adapter syncs Carmine's personal harness queue
   into spec-08 WorkItems (and results back) — dogfooding the exact integration path any power
   user's tooling would use. The harness stays personal scaffolding; the product stays complete
   without it; and if Spaces' native boards eventually outgrow the harness, migration is gradual
   and personal, not architectural.

## 9. Honest risks

1. **Second-system effect.** The #1 killer of "rewrite everything" with no deadline. Mitigations:
   the disposition matrix forces every v2 concept through an explicit keep/drop decision (v2 *is*
   the requirements doc — 19 services of learned needs); timeboxed spec phases; the fake host
   forces early implementability contact; scope anchored to what the flagship app actually renders.
2. **Standards-for-one.** A standard nobody else implements is just documentation. Accept that:
   design as-if-public (invariants 10–11), but measure success by the flagship app shipping. The
   second client (CLI) is the minimum credible external consumer.
3. **Spec-drafting stall.** Specs that never converge. Mitigation: each spec has one review cycle
   with the user, then it's versioned and changes go through changelog discipline like code.
4. **Old-stack rot during the rewrite.** No longer a risk (amended 2026-08-23): the old stack is
   abandoned, not a fallback. It needs no fixes and carries no runnable guarantee. The real risk
   is inverted — spending effort supporting it. Do not.
