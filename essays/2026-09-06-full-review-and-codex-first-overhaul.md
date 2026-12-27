> **Archived document — 6 September 2026.** Originally `docs/analysis/2026-09-06-full-review-and-codex-first-overhaul.md` in the v3 `spaceskit` repository. Changed only to remove private material: 1 private path or name replaced with a neutral placeholder (shown in `<angle brackets>` or reworded in place). References to files, evidence folders and queues that are not part of this showcase repository are left as written.

---

# Full review and Codex-first overhaul proposal — 2026-09-06

Review of specs, delivery status and the accepted feature set against the tree at `cec37d53`
plus the uncommitted Codex 0.153.4 re-pin, with a proposal for the next overhaul. This is a
design/review record for Carmine and implementing agents. NEXT-STEPS remains the sole queue.

**Status: all four decisions (§5) accepted by Carmine on 2026-09-06.** Lane 1 is done: the
charter, specs 04/05/06/07, APP-PLAN §11, feature-candidates, NEXT-STEPS and the status site
carry the amendments (REVIEW-LOG entry "Codex-first execution contract").

Verified this session: `bun run typecheck` passes; the four Codex Worker test files touched by
the re-pin pass (65 tests). Full Bun/Swift suites were not rerun here; a concurrent agent recorded
558 Codex/hosted-Host passes and a signed Release build in
`evidence/mvp/2026-09-06-codex-01534-candidate/README.md`.

## 1. Where the product stands

All four gates (M1/M2/M3/R) are open. M1 is closest: the signed Host, Mac app, Now board, provider
Settings, narrow permissions, Claude hook observation and one app-originated Foundation Models turn
are real. Nothing away-from-Mac exists yet beyond pairing transport.

### 1.1 Wire truth: what the production Host offers

The production entrypoint is `host/src/native-runtime.ts` (compiled into `SpacesHostRuntime`).
Its ServerHello (`host/src/native-conversation-server-configuration.ts:35-66`) offers exactly:
`core.conversation/1`, `core.asks/1`, `core.attention/1`, `core.health/1`, and, when a harness
service exists, `profile.harness/1` and `profile.harness.permissions/1`.

Built, validated, tested and **not advertised**: `core.grants/1` (public runtime refused by
construction, `host/src/hrouter-misc.ts:791`), `core.memory/1`, `core.artifacts/1`,
`core.transfer/1`, `core.bundles/1`, `core.budgets/1`, `profile.work/1`, `profile.bridges/1`,
`profile.usage/1`, `transport.binary/1`. `profile.voice/1` routes only Begin/Commit/Cancel PTT
plus one more; the six handoff/speech RPCs are hard `unavailable`
(`host/src/host-method-capability-policy.ts:112-121`). Pairing RPCs are `unavailable` on the WS
router by design; pairing runs through the dedicated pre-auth HTTPS claim handler plus Noise
(`host/src/pairing-http-handler.ts`, `native-pairing-runtime.ts`). This matches the September 5
release allocation, so it is a scope fact, not a defect. It does mean the MVP wire is six
capabilities wide.

### 1.2 Spec verdicts

| Spec | Verdict | Evidence |
|---|---|---|
| 01 transport | Partial: handshake, capability fail-closed, no binary frames | `hrouter-connx-group0.ts:615,629` |
| 02 identity | Implemented | SpaceService fully routed |
| 03 streaming | Implemented | subscribe/unsubscribe as control methods |
| 04 threads/ledger | Implemented, strongest area | 17 ConversationService RPCs; `durable-space-ledger.ts` |
| 05 harnesses | Implemented for hosted Codex/Claude in a narrowed profile: no approvals, no dynamic tools, no steer/fork | §4.1 preferred profile vs `x-codex-app-server-harness-misc.ts:536-629` |
| 06 attention/asks | Attention implemented and offered; Asks routed | `native-conversation-server-configuration.ts` |
| 07 grants | Built; public route disabled; narrow harness-permission profile substitutes | `hrouter-misc.ts:791`, spec 07 §3.4 |
| 08 work/bridges | Built, tested, not offered (deferred module) | `durable-bridge-service.ts`, `bridge-delivery-worker.ts` |
| 09 pairing/push | Pairing and Noise built; **no APNS, notifications or Live Activity anywhere** | grep over host and app returns nothing |
| 10 usage/budgets | Built, not offered | `dlctx-budget.ts` |
| 11 memory/artifacts | Built, not offered | policy `:16-22,73-76` |
| 12 voice | PTT RPCs routed; handoff/speech absent; Mac capture built but no caller | `PttDeliveryCoordinator.swift` has zero call sites |

### 1.3 Accepted feature set

| Feature | State |
|---|---|
| P1 read cursors | On the wire under `core.conversation/1` |
| P2 annotations/resolution | On the wire |
| P3 budgets, P4 bundles, P5 bridges | Complete and tested in the Host; deferred, not advertised |
| A1 ⌘K palette | Partial: navigation over resident Spaces/Threads, matches MVP allocation |
| A2 catch-up | Absent as a feature; FM adapter is generic prompt-in/text-out only |
| A3 Live Activity/widgets/Watch | Absent; watchOS target is an 11-line placeholder |
| A4 quick capture/PTT | Partial: macOS SpeechAnalyzer capture and delivery are built and tested, no hotkey, menu, intent or share extension calls them |
| A5 actionable Ask notifications | Absent; no `UNUserNotificationCenter` usage in the repo |
| App Intents, Siri, Shortcuts, Spotlight | Nothing exists |

Foundation Models: two attention experiments failed their bar (72-call: missed all 12 needs; typed:
11 correct, 12 misses, 1 false alert). The adapter has no domain prompt. Catch-up over the read
cursor is the one FM feature with a clear win and only prompt/plumbing cost.

### 1.4 Weight

Host source is 171k lines; `durable-space-ledger.ts` is 17,070 lines in one class with about 333
methods, `hrouter-misc.ts` 5,932. Test files: 414 total, 299 in host, 14 in conformance. Largest
Swift: `ConversationSession.swift` 2,683, `NativeHostBridgeSession.swift` 1,696, HostAgent
`main.swift` 1,640, `AppModel.swift` 1,421. None of this blocks M1; the lane rule (an over-limit
file never grows) is the right control and is already applied.

## 2. Review of the September 6 provider/model overhaul

Delivered by Codex lanes in `c080f33b..cec37d53` plus the uncommitted re-pin. Verdict: sound and
honest. Strengths: bounded `model/list` catalogue with explicit error ref, exact model identity
through dispatch/retry/regeneration, no credential reads, native argv parity proven against a real
child, focused extractions, and a clean 0.153.4 re-pin whose two schema digests are byte-identical
to alpha.5 with behavioral loopback evidence.

Findings, in priority order:

1. **Hosted Codex can never raise an approval Ask.** Installed profiles hardcode
   `approvalPolicy: "never"` (`worker/src/x-codex-app-server-harness-misc.ts:536,550,570,629`) and
   no server-request handler exists for `item/commandExecution/requestApproval`,
   `item/fileChange/requestApproval`, `item/permissions/requestApproval` or
   `item/tool/requestUserInput`. The M1 exit criterion "approvals" and the whole away-from-Mac loop
   cannot be exercised with hosted Codex as built. This is the gap the overhaul below closes.
2. **The account-source decision is the real blocker** (NEXT-STEPS item 2). The read-only local
   profile resolver is done and tested; it is unconnected because the execution contract for
   "user's own Codex config" is undecided. §3 proposes the answer.
3. **Codex observation landed on the weaker mechanism.** `hooks.json` lifecycle hooks give
   coarse untrusted reports for newly configured sessions only. The 0.153.4 app-server exposes
   `thread/list` (filters `cwd`, `sourceKinds`, `modelProviders`, `archived`, `searchTerm`),
   `thread/loaded/list`, `thread/read`, `thread/turns/list`, and notifications
   `thread/started`, `thread/status/changed`, `thread/queue/changed`, `turn/*`, `item/*`. Keep the
   hook path as fallback; do not extend it.
4. `~/.codex/hooks.json` currently contains no Spaces hook and `~/.claude/settings.json` points
   at `/private/tmp/spaces-control-reader.5g0PvE/…/SpacesObservationHelper`. Stable installation
   is still owed, as NEXT-STEPS says.
5. Minor: `ProviderCatalogueDetails.swift` (uncommitted) builds the user-facing string
   "Detected provider version:" in code via `Text(verbatim:)`, bypassing String Catalogs.
6. Minor: `thread/start` metadata now carries nullable `model` and `reasoningEffort`
   (Codex 0.153.0); Spaces refuses reasoning overrides, so GPT-6 Astra's five effort levels
   (`low` to `max`) are unreachable from the composer.

## 3. Codex-first overhaul

### 3.1 Thesis

Carmine's premise holds: Codex is the far richer integration because app-server is a real
bidirectional JSON-RPC surface (about 90 client methods, 10 server requests, 70+ notifications in
0.153.4) with a local daemon (`codex app-server daemon`, control socket
`~/.codex/app-server-control/app-server-control.sock`, `proxy` for additional clients). Claude Code
offers per-turn print mode, hooks, `claude agents --json` and cloud Remote Control. Spaces should
therefore become **a client of the user's Codex**, adding attention, phone/Watch reach, OS glue and
Foundation Models on top, and keep Claude at observation plus hosted turns. This does not replace
either CLI and removes custody that Spaces cannot honestly claim anyway.

### 3.2 The decision to record (charter/spec 05 amendment)

Add an execution profile **`provider_governed`** beside `restricted`/`native`/`isolated`: the
provider's own sandbox and approval policy govern effects; Spaces mediates approvals and Asks but
does not contain. The Host still issues the lease for identity, audit, budget and stop; the lease
is labelled provider-governed and never presented as containment, consistent with the existing
"native is not strong containment" rule. Spec 05 §8.2 gains "or a Worker-custodied Unix socket";
§8.4's "lease cannot be widened by a Codex configuration file" is scoped to `restricted`.
The user's current config (`approval_policy = "never"`, `sandbox_mode = "danger-full-access"`,
MCP servers, plugins) is respected for observed threads; Spaces-started threads pass
`approvalPolicy: "on-request"` in `thread/start` so approvals reach Spaces.

### 3.3 Lanes, in dependency order

1. **Spec lane (Claude-owned, no code).** Record the `provider_governed` profile, the Unix-socket
   transport, app-server observation as primary Codex source, and `reasoning_effort` as an admitted
   override. REVIEW-LOG entries; NEXT-STEPS item 2 resolved by reference.
2. **Worker: attached app-server client.** One supervised `codex app-server --listen unix://<spaces-owned path>`
   (or attach to the user's daemon when present; verify multi-client semantics of `proxy`).
   Initialize once, `account/read`, `model/list`, `thread/list` with `sourceKinds` and `cwd`
   filters, `thread/loaded/list`, subscribe to `thread/status/changed` and `turn/*`. Emit existing
   observation evidence kinds; map thread `source` to the reported launch classification. Tests:
   loopback fixture as in `run-behavioral-candidate.ts`, stale-connection re-read, bounded pages.
   Verify whether ChatGPT.app's stdio child threads appear only as stored (`thread/list`) and not
   loaded; record per launch surface in the capability matrix.
3. **Worker: approvals and asks as server requests.** Handle the four `item/*` server requests plus
   `mcpServer/elicitation/request`; project to spec 06 Asks; answer via the JSON-RPC response with
   exact request id and current-target validation; `turn/interrupt` for Stop. Fail closed on
   unknown request kinds. This is what makes M1 "approvals" and M2 "reply" reachable.
4. **Host/Swift: model plus reasoning effort.** Admit `reasoning_effort` in `ExecutionOverrides`,
   persist with the exact model, show effort in the composer picker; catalogue shows GPT-6 Astra
   and the Fast tier when `model/list` returns them. Accept nullable `model`/`reasoningEffort`
   thread metadata.
5. **Local account source switch.** Connect the tested resolver for Codex under
   `provider_governed`; managed selectors untouched. Claude stays on the current contract until
   lane 7.
6. **OS glue (Claude-owned UI).** Menu bar attention item with an activity vocabulary; global PTT
   hotkey wired to the existing `PttDeliveryCoordinator`; Mac `UNUserNotificationCenter`
   actionable Ask notifications (no APNS needed on Mac); first App Intents: Open Thread, Answer Ask,
   Quick Capture. Reuse the OpenClaw patterns in §4.
7. **Claude upgrade (smaller).** Move hosted Claude from `--print` per turn to bidirectional
   `--input-format stream-json` with the permission-prompt control channel so its approvals also
   become Asks; decide `--safe-mode` explicitly (it keeps managed-policy hooks).
8. **Foundation Models catch-up (A2).** One prompt over Thread turns since the read cursor, tap-through
   links, honest unavailable state. Do not revive attention classification without held-out cases.

Done means, for the whole overhaul: start a Codex thread from the Mac, walk away, receive a
command approval as a Spaces Ask, answer it, and see the turn complete — with the user's own
ChatGPT login and no credential bytes read.

### 3.4 GPT-6 Astra

Released 2026-09-03; Codex 0.153.1 added first-class support and 0.153.4 makes it the bundled
default. Local config already selects `model = "gpt-6-astra"` at medium effort. As a Spaces runtime
model it needs no code beyond lane 4. As a lane implementer: rollout is staged and OpenAI runs
safety monitoring that can pause tool-using tasks, so trial it on one TypeScript lane before
replacing Sol on native C or ledger work; confirm the build machine's Codex binary version before dispatch.

## 4. OpenClaw: what to borrow

OpenClaw (`openclaw/openclaw`, commit `11a11028`, MIT © OpenClaw Foundation) is a Node gateway
plus native Swift apps. Swift under `apps/macos/Sources` and `apps/shared/OpenClawKit` is portable
with attribution in a bundled notices file; provider icons, device tables, Sparkle and the
`swabble` wake-word daemon carry separate terms and must not be lifted.

Ranked for Spaces:

1. `PermissionManager.ensure(_:interactive:)` plus `SystemSettingsURLSupport` — CODE. Seven TCC
   capabilities with correct notDetermined/denied branches and deep links; fills APP-PLAN §4.7
   recovery UI.
2. `VoicePushToTalk.swift` — CODE, about 50 lines. Global right-Option press/release monitor; the
   missing caller for A4.
3. `IconState.swift` activity vocabulary — UI. idle/working × tool kind → SF Symbol badge for the
   menu bar.
4. Quick Chat floating panel with focused-app text capture and inline permission gate that polls
   and unblocks — UI concept for quick capture.
5. `NotificationManager` withdraw-on-focus lifecycle — CONCEPT; matches the P1 suppression rule.
6. Exec-approval push bridge plus card-based approval queue with keyboard control — CONCEPT/UI
   for A5 and M2.
7. `MacNodeCodexThreadCatalog` and `CodexAppServerThreadClient` — reference for lane 2 (app-server
   child with idle timeout, `thread/list`, `thread/turns/list`, response bounds). Port the policy;
   Spaces' client is TypeScript.
8. `cli-auth-seam.ts` — Spaces' probe is already stricter; borrow only the email length/CRLF check.
9. iOS `LiveActivityPresentationArbiter`, `PushRegistrationManager`, `PushEnrollmentConsent` —
   CONCEPT for the one bounded Live Activity and APNS enrollment in M2.

Skip: launchd gateway supervision and port-ownership detection (Spaces uses `SMAppService` and a
Host instance lock), Sparkle wiring beyond reference, Canvas, wake word (D7 is PTT-first).

## 5. Decisions for Carmine (all accepted 2026-09-06)

- **D-A** Adopt `provider_governed` execution for Codex (§3.2). Resolves NEXT-STEPS item 2.
- **D-B** Make the attached app-server client the primary Codex observation source; keep hooks
  as fallback.
- **D-C** Trial GPT-6 Astra on one TypeScript lane; keep Sol for native/ledger until proven.
- **D-D** Keep the temp-path observation helper until stable hook installation lands, or stop
  now and reinstall when lane 2 replaces it.
