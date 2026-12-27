> **Archived document — drafted 5–6 July 2026, marked superseded 7 July 2026.** Originally `_planning/backlog/app-v2-rewrite-plan.md` in the v1 `spaces` meta-repository. Changed only to remove private material: 2 private paths or names replaced with a neutral placeholder (shown in `<angle brackets>` or reworded in place). References to files, evidence folders and queues that are not part of this showcase repository are left as written.

---

<!-- planning_classification: canonical -->
<!-- planning_last_reviewed: 2026-07-07 -->

# Spaces App Rewrite (v2) — Orca-Inspired, Protocol-Preserving, macOS 27 Launch

> ## ⚠️ SUPERSEDED (2026-07-07) by the protocol v3 track
> Charter: `<home>/code/spaceskit/spec/CHARTER.md` (decisions D1–D5 confirmed).
> Workstream A is absorbed into spec 05; the "protocol-preserving" premise and B1's
> Classic-consumption gate are dropped (D4: whole v1 stack frozen instead). **B2 (state
> architecture), B3 (chat-first surface), B4 (verified 27-native adoptions), and decision 7
> (Swift PTY sidecar) remain the app-side reference** and carry into the v3 app plan.
> This doc is retained for provenance.

> Living plan. Drafted 2026-07-05/06 from a codebase audit (app, proto, gateway, SDKs) + two design passes.
> **2026-07-07: B4/M5 API assumptions verified against Apple docs (Cupertino MCP) — see B4 revisions. Next: execute M0a.**

## Context

Spaceskit has a mature protocol (spaceskit.v2: 38 proto files, 19 services) and a solid gateway, but the app (315 Swift files, ~75.5k LOC, monolithic `AppState` singleton with 33 companion/extension files) has grown organically. The plan: **keep the protocol/gateway/SDKs intact, completely rewrite the app** using [stablyai/orca](https://github.com/stablyai/orca) (an Electron "ADE for a fleet of parallel agents": parallel worktrees, first-class terminals, compare/merge) as inspiration — with one differentiator: **each Space is chat-first** — a single chat timeline to converse with all dispatched agents, terminals available on demand. Launch is aligned to the macOS 27 "Golden Gate" public release (~fall 2026).

**Exploration verdicts (from codebase audit 2026-07-05):**
- The protocol already supports the vision's core: multi-agent dispatch (`SubmitSpaceInput.target_agent_ids` + `ConversationTopology`), per-agent streaming (`TurnStream` deltas), immutable per-space turn ledger with threading, agent presence wait-states + answer-back.
- The app has a **clean SDK boundary** (zero raw protocol code — everything via the `GatewayClient` actor in client-swift), making a rewrite feasible without touching the backend.
- **One protocol extension is required**: there is no terminal/PTY capture or streaming anywhere today.

**Decisions (user-confirmed):**
1. *(2026-07-05)* Terminals via **gateway PTY streaming** (new additive protocol service) — terminals viewable from all devices, survive app restarts.
2. *(2026-07-05)* Rewrite as **new targets in the same spaces-mac-ios repo** (XcodeGen); old targets keep building during transition, deleted at launch.
3. *(2026-07-05)* **All platforms** (macOS + iOS + iPad) ship at launch.
4. *(2026-07-05)* **Full surface parity at v1**: voice/concierge, Apple integrations (EventKit/Mail), scheduler + workbench boards.
5. *(2026-07-06)* **PTY-native agent sessions are the primary execution mode** for CLI agents; the hand-rolled stream-json stdout parsers are retired in favor of official structured side-channels (Claude Agent SDK / session-transcript tailing, Codex app-server).
6. *(2026-07-06)* **macOS/iOS 27 is the mandatory minimum** for the new targets — no 26-era fallbacks; zero users, frontier posture. The gateway stays Bun/TS (PTY is an isolated adapter, not an architecture problem).
7. *(2026-07-07)* **PTYs are owned by a Swift native-helper sidecar process — primary design, not a fallback.** Kills the node-pty-under-Bun risk with Darwin-native PTY code, and the same helper is the designated host for the Foundation Models provider bridge in M5 (FM is a Swift-only API the Bun process can't call). Gateway rewrite in Swift considered and rejected (Claude Agent SDK is TS-native; gateway is the stability anchor for the app rewrite).

---

## Workstream 0 — Freeze v1, persist the plan, triage the backlog (first, before any code)

### 0.1 Freeze v1 development
- Rename the existing targets/schemes in `project.yml` to make frozen status unmistakable: `SpacesmacOS` → `SpacesClassicmacOS`, `SpacesiOS` → `SpacesClassiciOS`, `SpacesiPad` → `SpacesClassiciPad` (+ display-name suffix "(Classic)"). **Keep bundle IDs, app groups, and keychain access groups unchanged** — existing installs keep working and the v2 data-migration path (M1) depends on them.
- Freeze policy: Classic targets accept **P0/P1 bug fixes only**, no feature work. They keep building in CI/verification for the whole transition — they are the extraction correctness gate (every package PR must leave them green).
- The Workbench variant targets and Mail extension follow the same rename pattern.

### 0.2 Persist this plan as a living doc
- This file (`_planning/backlog/app-v2-rewrite-plan.md`) is the iteration surface for the rewrite. Update `planning_last_reviewed` on each pass.

### 0.3 Backlog triage — archive v1-only, keep v2-relevant
Current state: 32 task files in `<private task store>` (8 in active queue states) and ~50 user stories in `_planning/backlog/user-stories/`.

Triage rule (applied per item in one supervised pass):
- **Keep**: anything protocol/gateway/SDK-side or product-capability-level that survives the rewrite — e.g. T-0082/T-0084 (token orchestrator / usage service, gateway-side), T-0083 (model registry refresh), T-0085 (operator persona), and platform stories like US-16 (voice providers), US-29/30/31 (sharing/relay), US-74 (orchestration mechanics), US-75 (rich content contract), US-76 (session resumption), US-77 (APNS), US-78 (MailKit).
- **Archive with redirect note**: anything targeting the old SwiftUI chrome/shell — e.g. T-0080 (onboarding polish on old shell), UI-chrome stories US-24, US-37–46, US-58, US-65, US-67 — each archived with a pointer to the new umbrella story. Ambiguous items (e.g. T-0009 approval-notification bug: bug in frozen v1 vs parity requirement for v2) get resolved during the pass, defaulting to "fold into the v2 parity checklist (M4) + archive the v1 task".
- **Create**: one new umbrella story `US-82-app-v2-orca-inspired-rewrite.md` (references this plan) + concrete Workbench tasks per milestone slice (`Parallel` fields: proto/gateway terminal tasks serial with each other; app package extractions parallelizable; delegation mostly `supervised`, gateway test-backed slices `autonomous`).
- Update `story-task-map.md` and `issues-and-risks.md` in the same pass; validate with `harness/bin/queue --project spaces` + `harness/bin/refresh`.

---

## Workstream A — Protocol + Gateway: Agent Terminal Streaming

Additive extension; existing 38 protos untouched. Follow the `ConciergeCallService` precedent (request/response RPCs + sequenced server-push events).

### Proto (new file `proto/proto/spaceskit/v2/agent_terminal_service.proto`)
- `AgentTerminalService`: `ListTerminals`, `SubscribeTerminal(resume_from_seq)` → stream, `UnsubscribeTerminal`, `SendTerminalInput`, `ResizeTerminal`, `CloseTerminal`.
- `AgentTerminalOutputChunk { terminal_id, seq (monotonic, resume key), bytes data (raw PTY bytes — typed `bytes`, NOT Struct/base64-string; avoids the TraceEventEnvelope versioning mistake) }`.
- `AgentTerminalDescriptor` carries `state (OPEN/EXITED/CLOSED)`, `rows/cols`, `interactive`, `last_seq`, `scrollback_start_seq`, exit code.
- Lifecycle events incl. `STREAM_GAP { next_seq }` for subscriber-overflow recovery.
- WS message types `terminal.*` in `gateway/packages/server/src/protocol/message-types.ts`; subscription is **explicit per-terminal** (high-volume; must not piggyback on space subscriptions).
- Regenerate: `cd proto && buf generate`; commit generated output; contract-gate stays green.

### Gateway
- New module `gateway/packages/core/src/terminals/`: `PtyAdapter` interface with impls — **primary: Swift native-helper sidecar** (decision 7): a small SwiftPM executable in the gateway repo (e.g. `gateway/native/spaces-native-helper/`) owning PTYs via Darwin APIs (`posix_openpt`/`openpty`, `posix_spawn`), speaking a length-framed binary protocol to the gateway over stdio or a unix socket; gateway supervises it (spawn, heartbeat, restart; helper death ⇒ terminals transition to EXITED + STREAM_GAP semantics already in the protocol). Fallbacks kept behind the same interface: `node-pty` (dynamic import), `script(1)` wrapper (read + input, no resize), fake echo PTY for tests. `TerminalSession` (seq assignment, 16 KiB/16 ms chunk coalescing, per-subscriber bounded queue → drop + STREAM_GAP), `TerminalManager` registry shared with `SpaceManager`. The helper is deliberately generic ("native helper", not "pty helper") — M5 adds the Foundation Models provider bridge as a second service in the same process.
- **Execution-model pivot (2026-07-06): PTY-native is the primary mode for CLI agents.** TTY detection flipping CLIs into TUI mode is embraced, not avoided — the real TUI under a PTY *is* the session. Structure is never scraped from the terminal; it comes from official per-provider side-channels, retiring the patched `cli-executor-*-stream-parser.ts` files:
  - **Claude Code**: PTY TUI session + **session-transcript tailing** (`~/.claude/projects/<project>/<session>.jsonl` — well-formed JSONL with turns/tool calls) feeding the turn ledger and presence detection. For headless turns (scheduler, workbench, no terminal needed): a new executor on the official **Claude Agent SDK** (`@anthropic-ai/claude-agent-sdk`, TypeScript — Anthropic's maintained equivalent of the current hand-rolled parser).
  - **Codex**: `codex app-server` (JSON-RPC) as the structured channel; TUI under PTY for the visible terminal session.
  - **Gemini CLI** *(correction 2026-07-07: the third existing parser is `cli-executor-gemini-stream-parser.ts`, not opencode)*: needs its own structured side-channel decision (ACP/server mode vs keeping its parser last); **opencode is net-new provider scope, not a parser migration** — descope from the retirement gate or schedule separately.
  - Pure-API providers (Anthropic SDK direct, LM Studio, Foundation Models): no terminal; clients render terminal affordances only when a descriptor exists.
  - Two executor forms remain long-term: *interactive PTY session* (primary, visible/drivable terminal) and *headless structured turn* (SDK/app-server) — chosen per dispatch, both writing the same turn ledger.
- Scrollback: in-memory ring (~2 MiB/terminal) + SQLite spill. Migration `057-v17-agent-terminals.ts` in `gateway/packages/persistence/src/migrations/` (slot verified free 2026-07-07; latest is 056) (`terminal_sessions`, `terminal_scrollback`), new repo `terminal-sessions.ts`. Client restart → `ListTerminals` + `SubscribeTerminal(resume_from_seq)` replays then splices live.
- Capability gating: new `agent.terminal` capability on the existing default-deny grant engine — `read` → list/subscribe, `write` → input/resize/close. Interactive-on-Mac is a grant-policy default, not a protocol restriction.
- Wiring mirrors concierge: new `bootstrap/src/services/agent-terminal-runtime-service.ts`, `server/src/handlers/terminal-handlers.ts`; touch `message-router-space-services.ts`, `transport-handlers.ts`, bootstrap composition root, `provider-runtime/src/cli-executor-runner.ts` (+ `cli-executor-command-types.ts`).

### SDKs (additive)
- client-swift: `GatewayClientTerminals.swift` extension on the actor — `listTerminals`, `subscribeTerminal → AsyncStream<AgentTerminalEvent>` (per-terminal stream keeps hot bytes out of the shared event stream), `sendTerminalInput`, `resizeTerminal`, `closeTerminal`; new `GatewayEvent.terminal` case routed in `GatewayClientMessageHandling.swift`.
- client-ts: `gateway-client-terminal-api.ts` with `AsyncIterable<AgentTerminalEvent>` / `Uint8Array` chunks. (Respect the standing recommendation: land the client-ts contract-test suite before/with this.)

---

## Workstream B — App Rewrite (spaces-mac-ios)

### B1. Package extraction (`Packages/` local SPM, consumed by Classic AND new targets)
Layering: `SpaceskitClient` → `SpacesFoundation` → {`SpacesCore`, `SpacesDesign`} → {`SpacesChatKit`/`SpacesChatUI`, `SpacesVoice`, `SpacesTerminalKit`, `SpacesAdapters`} → `SpacesConcierge` → apps.

| Package | Extracts (from `Sources/Shared` unless noted) |
|---|---|
| SpacesCore | `KeychainAuthKeyStore`, gateway lifecycle/connection/health (`AppState+Gateway*`, `AppGatewayConnectionModels`), invite/join, onboarding bootstrap — AppState extensions become `GatewaySessionManager`, `GatewayHealthMonitor`, `InviteJoinCoordinator`; old AppState delegates to them during transition |
| SpacesChatKit (no SwiftUI) | `Chat/ChatModels`, `ChatEventHandler*`, `ChatTranscriptStore`, rich-content parsing/render-plan mapping + new `TimelineStore` reducer |
| SpacesChatUI | `MessageBubble`, `RichContentView`, `ChatInputBar*` — shared by old and new chat |
| SpacesVoice | `VoiceCoordinator*`, `VoiceEngineRouter`, WhisperKit/Kokoro/Silero/ElevenLabs support (Kokoro/MLX post-build scripts stay app-target level) |
| SpacesConcierge | `ConciergeController*`, `ConciergeCallStore*`, Metal surfaces |
| SpacesAdapters | `Sources/macOS/Apple{Reminders,Calendar,Mail}*Adapter`, `GatewayNativeAdapterCoordinator`, `MailShared/` |
| SpacesTerminalKit (new) | SwiftTerm dep; `RemoteTerminalSession` feeding `Terminal.feed()`; `TerminalStreamTransport` protocol so it builds against a mock before the gateway service lands |
| SpacesDesign / SpacesFoundation | tokens/material/badges; flags/env/utilities |

**Extraction correctness gate: Classic targets keep building green through every package PR.** Main cost is `public` annotations. Tests move with their code into SPM; EventKit adapter tests keep a thin hosted target (TCC).

### B2. State architecture (replaces the AppState singleton — referenced by 86 of 315 Sources files)
- `AppEnvironment`: @MainActor dependency container via `.environment()` — no singletons; test roots build fakes.
- App-scope @Observable stores: `GatewayStore`, `SpaceDirectoryStore`, `SchedulerStore`, `WorkbenchStore`, `OnboardingStore`.
- `GatewayEventRouter` (actor, per connection): consumes the SDK `AsyncStream<GatewayEvent>` once, multiplexes per-space substreams.
- `SpaceSession` (per-space @MainActor @Observable, LRU ~3, torn down on eviction): owns `TimelineStore`, `AgentRosterStore`, `DispatchController`, `TerminalSessionStore`, `PresenceStore`, `ComposerState`.
- Repositories (`TurnRepository`, `PresenceRepository`) over the `GatewayClient` actor — protocol-typed, scripted-fake testable. Swift 6 strict-concurrency clean.

### B3. The chat-first space surface
- **`TimelineStore` = pure reducer** (the central new test seam): ledger backfill (`listSpaceTurns` pages) + live `TurnStream` deltas keyed `(turnId, agentId)`, seq-ordered with out-of-order buffering and done-reconciliation against the authoritative ledger. Output entries: `.user`, `.agent(agentId, streaming|final)`, `.dispatchGroup` (parallel replies grouped under the user turn via `replyToTurnId`, topology badge, side-by-side compare — the Orca nod), `.presence(waitState)` with inline answer-back chips → `answerAgent`.
- **Terminals: SwiftTerm** (decisive; custom VT renderer is months of work for no payoff). Remote-feed only, never `LocalProcess`. macOS: bottom drawer + inspector tab, splits = multiple sessions; iPad: inspector column; iPhone: full-screen push from agent chip.
- One `SpaceScreen` adapted per platform: NavigationSplitView (macOS/iPad), NavigationStack + bottom sheet (iPhone).
- Navigation shell (Orca-minimal): sidebar = Spaces (presence dots) · Boards (Scheduler, Workbench) · gateway-health chip → Settings scene. `Navigator` @Observable with a Codable route enum replaces AppState's ~15 selection booleans; deep links, Handoff, and App Intents map to routes in one place.

### B4. macOS 27 native — mandatory minimum (no legacy support)
New targets set deployment target **macOS/iOS 27.0**; development runs on Xcode 27 betas all summer (Classic targets stay on 26 for the frozen v1). No 26-era fallbacks anywhere:
1. **Siri front door = App Intents + App Schemas, NOT system MCP registration.** *(Verified 2026-07-07: no public API exists to register an app's MCP server system-wide — zero hits in Apple docs; WWDC26 lists the Siri surfaces as App Intents with App Schemas (`@AppEntity(schema:)`/`@AppIntent(schema:)`), `IndexedEntity` semantic indexing, and the new View Annotations API. Apple's MCP direction is inverted: the OS exposes App Intents *as* MCP tools to agents.)* So: invest fully in App Intents/App Schemas coverage of the gateway's capabilities — that is what Siri and any future Apple MCP bridging can reach. The gateway can still ship its own MCP server for third-party agent clients, but as spaceskit surface, not an OS registration.
2. **SpeechAnalyzer** (Speech framework, **available since 26.0** — not 27-only) is *the* STT engine: `SpeechTranscriber` module with volatile/fast results, confidence + audio-time-range attributes, `AssetInventory`-managed on-device models; `DictationTranscriber` as the required fallback on hardware where `SpeechTranscriber.isAvailable == false` (two-tier engine choice, not one). **SpeechDetector does NOT replace Silero-VAD for turn-taking** *(verified: it's a power-saving gate inside the analyzer; `SpeechDetector.Result` currently exposes no speech/no-speech events to the client)* — keep Silero (or derive endpointing from volatile transcriber results + `.audioTimeRange`) for hands-free wake/turn-taking; use SpeechDetector only as the in-session transcription gate. WhisperKit demoted to an optional offline model pack (or dropped if SpeechAnalyzer's offline quality holds — empirical test during betas; note narrower locale coverage + hardware gating vs Whisper); removes the GPLv3 dep and bundled model weight.
3. **Foundation Models provider executor** as the zero-config default for new users — *(verified 2026-07-07)* real but **tiered, not flat-free**: on-device `SystemLanguageModel` (4,096-token context; use `contextSize`/`tokenCount(for:)` rather than hardcoding) plus the 27-SDK **`PrivateCloudComputeLanguageModel`** (32K context, reasoning levels, no API keys — but network-only, needs a PCC entitlement, free tier gated on App Store Small Business Program <2M downloads, and a per-user daily quota via `quotaUsage`/`isLimitReached`). "Dynamic Profiles" is mid-session model/tool/instruction switching for agentic flows, **not** the PCC access mechanism. Default-provider ladder: PCC (entitled + quota left) → on-device (`.available`) → third-party via the 27-SDK `LanguageModel` protocol (FM framework now accepts any provider — evaluate as our provider seam) → BYO key. Must handle `.deviceNotEligible` / `.appleIntelligenceNotEnabled` / `.modelNotReady`, locale support checks, guardrail refusals in chat UX, and 4K on-device context (session summarize/re-seed). **Execution host: the FM executor lives in the Swift native-helper sidecar** (decision 7) behind the existing provider executor interface — the Bun gateway cannot call the Swift-only FM API.
4. **App Intents entities** for spaces/skills/work items (extends `FoundationModelsSpacesControl*.swift`), unconditional — via plain `AppEntity` + `EntityQuery`/`EntityStringQuery` + `IndexedEntity` with `@Property(indexingKey:)` (Spotlight semantic index), **not assistant schemas** (Apple's predefined domains don't cover our concepts). Adopt 27-only View Annotations (onscreen "this/that" resolution for rebuilt Siri), `IndexedEntityQuery`, and the App Intents Testing framework; Interactive Snippets (`SnippetIntent`, 26+) for approvals/answer-back chips.
Beta-instability hedge shifts from "26 fallbacks" to: keep each adoption behind the existing seams (`VoiceEngineRouter`, provider executor interface) so a broken beta API can be stubbed without blocking other milestones.

> ✅ **B4 assumptions verified 2026-07-07** against Apple docs (Cupertino MCP + WWDC26 sources). Net changes: Siri front door is App Intents/App Schemas (no system MCP registration API exists); SpeechDetector cannot replace Silero for turn-taking; PCC free tier is conditional (Small Business Program + entitlement + daily quota); speech + FM base APIs are 26.0+, PCC/View Annotations/`LanguageModel` protocol are 27-only.

---

## Phasing (July → late Oct 2026)

| Milestone | Duration | Content | Gate |
|---|---|---|---|
| **M0a** | 2–3 days | Workstream 0: Classic rename + freeze policy, backlog triage (archive v1-only, US-82 umbrella + milestone tasks created) | Queue validates via `queue`/`refresh`; Classic targets build after rename |
| **M0** | 2–3 wk | Package extraction (3–4 parallel PR streams); Workstream A phases 1–2 in parallel (proto + core read path with fake PTY) | 4 Classic targets build; `swift test` + `gateway bun test` green |
| **M1** | 2 wk | `SpacesNext` targets (all 3 platforms compile day 1, **deployment target 27.0, Xcode 27 beta**); AppEnvironment + Navigator + connect flow + spaces list + read-only chat via TimelineStore; verify keychain/app-group migration to new bundle IDs **now, not at the end**. Gateway in parallel: land the **Claude Agent SDK headless executor** side-by-side with the old parser (parity tests) | New targets show live read-only chat; SDK executor passes parser-parity tests |
| **M2** | 3 wk | Dispatch (`target_agent_ids` + topology picker), live stream merge, roster, presence/answer-back, rich-content parity. Riskiest UX milestone — reducer golden tests front-loaded in M0/M1 | Multi-agent conversation E2E |
| **M3** | 3 wk, ∥ M2 | TerminalKit against mock transport → real gateway PTY service (handlers/gating, PTY adapter, interactive TUI sessions); Codex app-server + Claude transcript-tailing structured channels; **retire the old stream parsers** once ledger parity holds | Terminal view of a live TUI agent from macOS + iPad; old parsers deleted |
| **M4** | 3 wk | Voice/concierge parity, EventKit/Mail adapters + Mail extension re-pointing, scheduler/workbench boards, approval notifications | Existing manual smoke runbook passes on new targets |
| **M5** | 3–4 wk (tracks 27 betas → GM) | 27-native surfaces finalized (system MCP registration, SpeechAnalyzer/SpeechDetector as sole voice stack, FM default provider, App Intents), WhisperKit keep-or-drop decision, polish, **delete Classic targets** | Deletion criteria below; full pass on GM SDK |

**Classic-target deletion criteria:** smoke runbook 100% × 3 platforms; Mail extension verified; data migration verified; boards parity; 2-week dogfood with zero P1s; all 47 test files ported or explicitly retired.

**Process (per project CLAUDE.md):** this is a major-feature; Workstream 0 (M0a) is the mandated backlog decomposition. Canonical metrics source: gateway aggregation; rollout flag: extend `SpacesRolloutFlags.swift` to gate the new targets' surfaces.

## Verification
- Gateway: `cd gateway && bun test && bun run typecheck`; contract-gate (buf generate + diff); PTY tests — ring truncation, resume-from-seq exactness (no dup/no gap), subscriber overflow → STREAM_GAP, SQLite replay round-trip, capability-denial tests, fake-pty echo e2e (`/bin/cat` under script wrapper); sidecar tests — IPC framing round-trip, helper-crash → EXITED/STREAM_GAP recovery, no orphaned PTY children after kill (`swift test` in the helper package + gateway-side integration); Agent SDK executor parser-parity tests against pinned fixtures.
- SDKs: `client-swift swift test` (+ new terminal round-trip tests); client-ts contract tests against a live gateway.
- App: TimelineStore golden tests from scripted `GatewayEvent` JSON fixtures (out-of-order seq, interleaved agents, reconnect/backfill overlap, done-reconciliation); `ScriptedGatewayClient` fakes; PTY chunk fixture playback for TerminalKit; `xcodebuild` per target (from clean worktree if the tree is dirty — known pbxproj sensitivity).
- Goal-oriented end check: dispatch 2+ agents in parallel topology in one space → both stream into one timeline with attribution → open the terminal drawer and watch/drive one agent's live TUI → quit/relaunch app → scrollback replays.

## Top risks
1. ~~node-pty under Bun~~ **retired by decision 7** (Swift sidecar is primary). Residual risk shifts to **sidecar process lifecycle/IPC**: supervision + restart, orphaned PTY children, framing bugs — mitigated by heartbeat + kill-children-on-exit (`SIGHUP` via session leader), IPC framing round-trip tests, and the protocol's existing EXITED/STREAM_GAP semantics on helper death; `node-pty`/`script(1)` fallbacks stay behind the adapter interface.
2. **Session-transcript tailing fragility** — Claude Code's JSONL transcript format is not a stable public API; pin per-CLI-version fixtures in tests, and keep the Agent SDK executor (officially maintained) as the structured source wherever a visible TUI isn't required.
3. **Executor migration scope** — retiring the stream parsers while keeping turn-ledger semantics identical is a bigger gateway change than a simple tee; mitigate by landing the Agent SDK headless executor first (behind the existing executor interface, side-by-side with the old parser until parity tests pass).
4. **Extraction churn** (84 files reference AppState) — facade delegation, Classic targets never break.
5. **Timeline reconciliation correctness** — pure reducer + golden tests, front-loaded.
6. **Parity breadth vs ~14 weeks** — extraction (not rewrite) of voice/boards is the mitigation; declared cut line: boards ship in "classic" chrome; terminals fall back to read-only output view if PTY work slips.
7. **macOS 27 beta API instability with a 27-only baseline** — each adoption stubbed behind its seam (`VoiceEngineRouter`, executor interface) so a broken beta never blocks other milestones; final validation against the GM SDK.
8. **PCC free-tier eligibility + quota** *(added 2026-07-07)* — the FM default-provider story degrades if Spaces doesn't qualify for the Small Business Program PCC tier or users burn the daily quota; the 4-tier ladder (PCC → on-device → `LanguageModel`-protocol provider → BYO key) is the mitigation, and on-device 4K context forces session summarize/re-seed regardless.

## Open items
1. ~~Verify B4 API assumptions (Cupertino MCP)~~ — **done 2026-07-07**, B4 rewritten in place; corrections also applied to Workstream A (gemini parser, not opencode; migrations path) and counts.
2. ~~SwiftTerm vs new 27 SDK terminal APIs~~ — **done**: no first-party terminal/text-grid API in the 27 SDK; SwiftTerm is healthy (active maintenance, zero Swift-6 data-race-safety errors, remote-feed is the documented pattern used by Secure Shellfish/La Terminal/CodeEdit). Decision stands.
3. Decide WhisperKit keep-as-optional vs drop — **empirical, during 27 betas** (M5): test SpeechAnalyzer offline quality + locale coverage on target hardware; DictationTranscriber fallback quality on older devices is part of the same test.
4. Decide Gemini CLI structured side-channel (ACP/server mode vs keeping its parser last in the retirement order); confirm whether opencode support is in scope at all for v1.
5. **Next: execute M0a (Workstream 0).**
