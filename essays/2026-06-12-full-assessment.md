> **Archived document — 12 June 2026.** Originally `_planning/reference/2026-06-12-full-assessment-macos27.md` in the v1 `spaces` meta-repository. Changed only to remove private material: 1 private path or name replaced with a neutral placeholder (shown in `<angle brackets>` or reworded in place). References to files, evidence folders and queues that are not part of this showcase repository are left as written.

---

<!-- planning_classification: reference -->
<!-- planning_last_reviewed: 2026-06-12 -->

# Full Project Assessment: Protocol, App, Queue, and macOS 27 Impact

Date: 2026-06-12
Scope: spaceskit.v2 protocol, gateway, SDKs, spaces-mac-ios app, active Workbench queue, and the WWDC 2026 (macOS 27 "Golden Gate") platform impact.
Method: three parallel deep codebase audits + WWDC 2026 research + machine re-verification of Review-stage Workbench tasks (evidence recorded per task file).

---

## 1. Protocol (spaceskit.v2)

**Scope:** 37 proto files, ~5,244 lines, single `spaceskit.v2` package, 18 services:
Space, Coordinator, Scheduler, Skill, Profile, Capability, ConciergeCall, EventStream, Gateway, Sync, Sharing, Library, Health, Runtime, Integration, Usage, Experience, Speech.

**Maturity: high.** The agent-first concepts are genuinely modeled, not bolted on:
- Agent identity with revisioned personas, security scopes, default skills (`ProfileService`)
- Inter-agent calls with call handles, lineage, and hop-count fields (`CoordinatorService`)
- Turn execution modes (ASK/PLAN/EXECUTE) and 7 model strategies (sequential, round-robin, debate, parallel race, …)
- Default-deny capability grants scoped to principal + device (`CapabilityService`)
- Declarative skills (.md + frontmatter) plus executable actions (`SkillService`)
- Voice call orchestration with cross-device handoff and VoIP push (`ConciergeCallService`)

**Gaps / risks (protocol level):**
1. `api_version` is a per-message string but is **not validated per-RPC** by the gateway router (`gateway/packages/server/src/message-router*.ts`). No deprecation/migration story beyond "single v2".
2. **EventStream payloads are unversioned `google.protobuf.Struct`s** (38 event types) — event shape evolution can silently break subscribers (`proto/proto/spaceskit/v2/event_stream_service.proto`).
3. **Hop-count enforcement unconfirmed** — `hop_count` is carried but no max-hop circuit breaker was found; agent A→B→A recursion is not provably bounded.
4. Concierge **handoff token `signature` algorithm is unspecified** in the proto (implementation detail in `concierge-call-runtime-service.ts`).
5. IR-13 (risk register): 6 declared message types (AGENT_IDLE, NOTIFICATION, SPACE_STATE, SUBSCRIBE/UNSUBSCRIBE_NOTIFICATIONS, TASK_DEPENDENCY_RESOLVED) are unhandled.

## 2. Gateway

**Architecture: solid.** Bun + TS strict, 15 packages, SQLite WAL with 58 sequential migrations, Ed25519 device challenge/response auth, default-deny runtime profiles (embedded/external), WebSocket router (ports 9320/9420), Docker-ready.

Key subsystems: message router (5 modules), capability grant engine (`gateway-core`), coordination runtime (turn strategies, feedback/approvals), concierge call runtime (STT→LLM→TTS + handoff), scheduler (cron + calendar sync/drift), provider runtime (cloud APIs, CLI executors, local LM Studio/Ollama), MCP runtime, workbench runner.

**Test posture:** ~246 test files in gateway packages + ~149 in workbench. Full suite re-run 2026-06-12: see §6.

**Risks (gateway level), descending severity:**
1. **Health endpoint `/health?debug=1` returns extended diagnostics without auth** (`packages/server/src/health-http-routes.ts`) — fine local-first, a leak on shared deployments.
2. No multi-instance schema version negotiation — migrations assume atomic single-instance deploys.
3. Capability matrix per profile (embedded vs external) is not published anywhere — over-granting risk for integrators.
4. Scheduler drift detection only at sync time; revoked EventKit permission won't proactively alert (relates to IR-25).

## 3. SDKs

| SDK | Files | Tests | Verdict |
|---|---|---|---|
| client-swift | 91 (71 src) | 19 test files; 97 tests pass (2026-06-12) | Good, but mid-refactor on `codex/work-item-chat-surface` (10 modified + untracked `WorkItemTypes.swift`) |
| client-ts | 23 src | **2 test files** | **Critical gap.** The recent monolith split (`a742bd2`, `cdd7823`) landed with near-zero test validation |

Not exposed in either SDK: ExperienceService, SyncService, parts of LibraryService, OrchestratorSummary artifacts.

**Top SDK recommendation:** before any further client-ts refactoring, add a contract-test suite that round-trips the generated proto types against a live gateway (the workbench harness in `dev-services/` is the natural host).

## 4. App (spaces-mac-ios)

**Architecture:** 306 Swift files; ~58k LOC shared, ~2k macOS-specific (7 files), platform targets SpacesmacOS / SpacesiOS / SpacesiPad + Workbench variants + Mail extension. Deployment target **macOS/iOS 26.0**, fully sandboxed. 44 test files (~18k lines), zero TODO/FIXME markers.

**macOS leverage inventory** (the showcase surface):

| Feature | Implementation | Apple framework |
|---|---|---|
| Reminders adapter (CRUD) | `Sources/macOS/AppleRemindersEventKitAdapter.swift` + `EventKitAppleRemindersStore.swift` | EventKit |
| Calendar adapter | `Sources/macOS/AppleCalendarEventKitAdapter.swift` | EventKit |
| Mail observation | `Sources/MailExtension/` + `AppleMailMailKitAdapter.swift` | MailKit extension |
| Concierge voice calls | `Sources/Shared/ConciergeCallSupport.swift` | AVFoundation + custom |
| Cross-device call handoff | `SpacesmacOSApp.swift` (NSUserActivity) | Handoff/Continuity |
| Approval notifications (Approve/Reject/Defer/Revise) | `BackgroundApprovalNotificationCoordinator.swift` | UserNotifications |
| GPU concierge aura | `ConciergeMetalSurface.swift` | Metal/MetalKit |
| OS-agent tools (listSpaces, getSpaceSummary, getCurrentSurfaceSummary, handoffToSpace) | `FoundationModelsSpacesControl*.swift` `@available(macOS 26.0)` | FoundationModels |
| Keychain Ed25519 keys | `KeychainAuthKeyStore.swift` | Security |

**Voice stack (all on-device):** WhisperKit 0.17 (STT, bundled base.en) + Silero-VAD + Kokoro-82M (TTS, vendored, MLX-accelerated) with fallback chain Kokoro → ElevenLabs → AVSpeechSynthesizer (`VoiceEngineRouter.swift`).

**Quality:** strong test culture for an app this size; the main caveat is the large uncommitted refactor (§7).

## 5. macOS 27 "Golden Gate" impact matrix

WWDC 2026 context: macOS 27 ships system-wide MCP support (Siri 2.0 / Core AI can invoke app-hosted MCP servers), a Gemini-licensed Siri with autonomous chaining, expanded Foundation Models (Dynamic Profiles multi-agent primitive, image input, third-party models incl. Claude via the same Swift API, free PCC tier for small developers, open-sourcing later in summer), new App Intents entity/intent schemas feeding Spotlight's semantic index, View Annotations for on-screen Siri actions, Intel support dropped, Liquid Glass transparency refinements.

| Spaces feature | Current implementation | macOS 27 native alternative | Recommendation |
|---|---|---|---|
| Tool/capability exposure to outside agents | IntegrationService + mcp-runtime (gateway) | **System-wide MCP**: Siri/Core AI invokes app-hosted MCP servers | **Highest-leverage adoption.** Expose the gateway's MCP runtime as a system-registered MCP endpoint so Siri 2.0 can drive Spaces. Protocol stays intact; this is a new front door, not a replacement. |
| STT: WhisperKit + Silero-VAD | Custom, MLX, bundled models | **SpeechAnalyzer** (SpeechTranscriber/DictationTranscriber/SpeechDetector), reportedly ~2× faster than Whisper Large V3 Turbo, zero bundle weight | Add SpeechAnalyzer as default STT backend behind the existing engine-router abstraction; keep WhisperKit as fallback/offline-pinned option. Removes GPLv3 dependency and ~bundle size. SpeechDetector can replace Silero-VAD. |
| TTS: Kokoro/ElevenLabs/AVSpeech | Custom router | Improved system voices | Keep Kokoro — the concierge voice is product identity. No action. |
| Multi-agent orchestration | CoordinatorService turn strategies | **Foundation Models Dynamic Profiles** (declarative multi-agent sessions, on-device) | Complementary, not competitive: use Dynamic Profiles for the *local/free tier* of turn execution; keep the coordinator as the cross-device/cross-provider orchestrator. Worth a spike. |
| Provider routing (cloud/CLI/local) | provider-runtime | FM framework now routes to Claude/Gemini server-side via one Swift API + free PCC tier | Evaluate FM-as-a-provider inside provider-runtime (a new executor). Free PCC tier could become the zero-config default for new users — aligns with the local-first product direction. |
| Siri agents with autonomous chaining | Spaces coordinator + concierge | Siri 2.0 does cross-app chaining itself | Positioning: Spaces is the *persistent, auditable, multi-device* orchestrator; Siri is ephemeral. Lean into capability grants/audit trail as the differentiator. Expose entry points (below) rather than competing. |
| Discoverability | none (app-internal) | **App Intents entity schemas → Spotlight semantic index; View Annotations** | Annotate spaces, skills, and work items as App Intents entities so they're natural-language reachable. Extends the existing FoundationModels control tools. |
| EventKit adapters | Custom adapters → gateway capabilities | unchanged (EventKit stable) | No replacement signal at WWDC 26. Keep; adapter pattern already insulates the protocol. |
| FoundationModels control tools | `@available(macOS 26.0)` | API expanded in 26-era SDK | Re-test under macOS 27 SDK; adopt image input where useful (e.g. screenshot-to-space context). |
| UI | Liquid Glass era | transparency slider, refinements | Minor UI audit during the 27 beta cycle. |
| Intel Macs | n/a (already arm64, min macOS 26) | Intel dropped | No action; already ahead of the cut. |

**Net assessment:** nothing in macOS 27 *replaces* the protocol — Apple's stack is single-device and ephemeral where Spaces is persistent, multi-device, and auditable. The big wins are *adoption* plays: system MCP registration (Spaces becomes the agent backend Siri can call), SpeechAnalyzer (smaller/faster/cleaner STT), FM provider tier (free on-device + PCC inference), and App Intents discoverability. The Workbench tasks for these were intentionally **not** created (user decision 2026-06-12); revisit after the 27 beta SDKs land.

## 6. Review-queue machine verification (2026-06-12)

Baseline git state at verification time: gateway `main@abb0510` (clean), proto `main@601cad0` (clean), client-swift `codex/work-item-chat-surface@6f97387` (10 modified + 1 untracked), client-ts `main@a742bd2` (3 modified), dev-services `main@6750bbe` (18 modified), spaces-mac-ios `codex/work-item-chat-surface@1731010` (~80 modified, `ChatDebugExport.swift` deleted).

Shared baseline results:
- `gateway bun run typecheck` — PASS
- `gateway bun run contract-gate` (buf generate + diff) — PASS
- `client-ts bun run build` (tsc) — PASS
- `client-swift swift test` — PASS (97 tests, 1 skipped, 0 failures)
- `gateway bun test` (full) — see task evidence (recorded per task)
- `xcodebuild SpacesmacOSWorkbench build` — **fails on the dirty working tree** (deleted `ChatDebugExport.swift` still referenced by project.pbxproj); re-verified green from a clean worktree of committed HEAD `1731010` (see task evidence). The dirty-tree breakage is WIP fallout of the work-item-chat-surface refactor, not a regression in any review task.

Disposition summary is recorded in each task file under `<private task store>`; headline: machine-verifiable tasks closed where all commands pass and no manual gate remains; manual-gated tasks stay in Review with fresh evidence; T-0042 received a spec repair (verification commands added); T-0079 remains Blocked with no documented unblock criteria — owner should add explicit blocker/unblock conditions.

## 7. Work-in-flight inventory (uncommitted)

The `codex/work-item-chat-surface` effort spans 4 submodules and is the single biggest operational risk right now:

| Submodule | Branch | Dirty state |
|---|---|---|
| spaces-mac-ios | codex/work-item-chat-surface | ~80 modified, 1 deleted (breaks xcodebuild), 3 untracked |
| client-swift | codex/work-item-chat-surface | 10 modified, 1 untracked (`WorkItemTypes.swift`) |
| client-ts | main | 3 modified (workbench API) |
| dev-services | main | 18 modified, 1 untracked (`full-reset.sh`) |

**Recommendation:** land or stash this branch soon. Until then, every xcodebuild-based verification on the working tree is broken (project.pbxproj references the deleted `ChatDebugExport.swift`), which silently blocks the automation loop's app-side verification.

## 8. Risk register highlights (cross-checked 2026-06-12)

- **IR-01 (Critical, Open):** cross-network sharing invite links point at loopback-only endpoints (US-30). Still the top open risk.
- 10 High in-progress risks; most await live-device smokes (IR-03/04/24/25/29/41/42).
- IR-36: no dedicated accessibility audit (baseline VoiceOver only) — worth scheduling given the app's showcase ambition.
- Register last reviewed 2026-05-31; this assessment re-confirms IR-13 (unhandled message types) and the client-ts test gap (not currently in the register — consider adding as a new IR).

## 9. Recommended next actions (not queued, per user decision)

1. **Land/close the work-item-chat-surface branch** — restores xcodebuild verifiability for the whole queue.
2. **client-ts contract-test suite** — highest-severity engineering gap.
3. **macOS 27 beta spike** (when SDKs land): system MCP registration + SpeechAnalyzer backend + FM provider executor + App Intents entities, in that order of leverage.
4. **Protocol hardening trio:** per-RPC api_version validation, hop-count circuit breaker, EventStream payload versioning.
5. **Burn down the live-QA backlog** — 8+ review tasks are blocked solely on human device smokes; one dedicated dogfood session would clear most of them.
6. Add unblock criteria to T-0079; add a client-ts-test-gap entry to issues-and-risks.
