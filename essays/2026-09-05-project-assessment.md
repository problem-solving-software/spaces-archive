> **Archived document — 5 September 2026.** Originally `docs/project-assessment-2026-09-05.md` in the v3 `spaceskit` repository. Unchanged. References to files, evidence folders and queues that are not part of this showcase repository are left as written.

---

# Spaceskit assessment — 5 September 2026

Assessment of checkout `aa0742b`. This is an advisory review, not an amendment to the charter, accepted features, or execution queue. No implementation or normative specification was changed.

## Judgment

Spaceskit is overengineered relative to its current validation stage. There is substantial, valuable engineering here, but the project has built much of an agent platform before proving its first real provider workflow through the signed app. The immediate problem is scope and dependency structure, not insufficient implementation effort.

Keep the working foundations and cut the release contract. Do not start a fourth architecture or spend the next month making every existing subsystem elegant. First prove that Spaces earns a place in Carmine's daily work; then prove that sharing a Thread between agents is better than separate provider sessions.

This recommendation assumes the first customer is Carmine doing repository work on a Mac. If the intended first use is primarily away-from-Mac supervision, move one narrow phone experience ahead of a second provider, but still complete the real Mac execution path first.

## Development time and output

The charter was drafted on July 7. The earliest reachable commit is July 10, and the current checkout's latest commit is September 5: 57 elapsed calendar days of recorded repository history. This excludes earlier work in the abandoned stack.

Reachable history contains 838 commits, including 767 non-merge commits. Non-merge author dates span 34 distinct dates: July has 331 commits, August 225, and September 1–5 has 211. September 4 alone accounts for 165. These are output/history measures, not hours worked, developer-days, or a reliable measure of productivity. Multiple agents and branches make conversion into labor or cost particularly misleading.

| Period | What the record establishes |
|---|---|
| July 7–14 | Charter, Apple scaffold, geoknerated contracts, and early protocol implementation |
| July–August | Large expansion of durable Host domains, app surfaces, security, and acceptance infrastructure |
| August 21 | Recorded visible Mac conversation acceptance with a development Echo agent, synthetic Ask, and restart |
| September 1 | Explicit reset to first real Codex turn; release machinery deferred |
| September 3 | Signed startup diagnosed through several integration failures and eventually connected; permission provisioning remains a blocker |
| September 4–5 | Extensive provider, mobile, accounting, test, and ledger-extraction work; first signed Codex workflow still not recorded as accepted |

The initial charter estimated 1–2 weeks each for core specifications, profiles, and fake-host/conformance work, followed by 4–6 weeks for the reference runtime, with app work overlapping. That was already a roughly 7–12-week sequence after initial setup, without a bounded full-app estimate. It was never a convincing estimate for the entire present release contract.

The active queue targets September 15 and gives the four follow-on provider/device steps a combined 3.5 days. Treat those as optimistic task allowances. They omit the still-open critical path, live-consent scheduling, integration surprises, and sustained dogfood. September 15 could serve as a narrow Mac proof deadline; the current evidence does not justify confidence in the broader daily-driver promise.

## Current status: implementation versus proof

| Area | Assessment |
|---|---|
| Protocol and generated SDKs | Substantial implemented foundation; no demonstrated external adoption or universal-agent interoperability |
| Durable conversation and Mac UI | Real recorded Echo-agent conversation, Ask, navigation, and restart evidence; not proof of real coding-agent usefulness |
| Signed native runtime | Successful signed startup recorded after cleanup, version-pin, composition, and entitlement fixes; later source changes still need their own integrated acceptance |
| Codex | Adapter, custody, enrollment, and execution machinery exist; dedicated-profile login, no-tool/tool turns, and restart/orphan acceptance remain open |
| Permissions | Many source-backed management operations are implemented; September 4 closes Autonomy reads. Path evaluation, remaining mutations/enforcement, production composition, and consent UI still block admission |
| Claude | Major native custody and adapter pieces landed; enrollment/login and production completion remain open |
| Foundation Models | Native/Host fixture implementation and budget accounting landed; first live signed offline turn remains unproven |
| iPhone/iPad | Onboarding and simulator recovery demonstrated; physical-device, signed Devices page, and tunnel proof remain open. Current dogfood bootstrap shares owner authority, not independently revocable pairing |
| OpenCode/Grok | Partial adapters/design work; no accepted production workflow |
| Voice, Concierge, Watch, system integrations | Broader roadmap commitments; voice/Concierge/Watch work is explicitly stopped in the current queue |

Do not report the project as a percentage complete. A mostly implemented platform can still have zero accepted real-provider journeys. The useful measures are successful real tasks, time to first result, approval reliability, restart recovery, and voluntary repeated use.

## Measured footprint

Tracked-file measurements at the reviewed checkout, using filename/path heuristics to separate tests and generated code:

| Area | Non-test, non-generated code lines |
|---|---:|
| Host | 168,420 |
| Apple app/packages | 58,530 |
| Worker | 22,107 |
| CLI | 3,428 |
| Shared TypeScript | 3,730 |

Across the measured TS/TSX/Swift/C/C++/Objective-C/header files, there are approximately 258,000 non-test, non-generated lines, 159,000 test lines, and 85,000 generated SDK lines. The first number includes migrations and acceptance/fixture code not classified as tests; it is not a precise production-logic count. Shell/Ruby tooling is not included. The repository has 2,023 tracked paths.

There are 24,770 lines of Markdown under `spec/`, including an 8,345-line review log. `NEXT-STEPS.md` is 892 lines. These are not inherently waste, but their size makes understanding current truth expensive.

Concrete concentration problems remain:

- `host/src/durable-space-ledger.ts`: 17,103 lines.
- `host/src/hrouter-misc.ts`: 6,663 lines.
- `SpacesXPCSecurity.c`: 5,721 lines.
- `ConversationSession.swift`: 2,702 lines.
- Sixty measured non-test, non-generated code files exceed 700 lines, including the explicitly exempt 10,786-line migration file.

The schema is at version 87. That alone is not bloat: appended migrations are history. The meaningful concern is the number of coupled features demanding durable state and recovery before first use.

Filename-based Host/Worker measurements find approximately 15,534 implementation lines for budgets and 5,000 for autonomy, excluding their tests and code embedded in shared large files. These are rough scope indicators, not a dead-code estimate or a deletion target.

## Where complexity is costing the product

1. **An overly broad first-use dependency.** First-provider enrollment requires an explicit Grant, while production capability admission requires a broad permission lifecycle. That brings path evaluation, Principal operations, audit, Autonomy reads, expiry, recovery, and UI into the path to one prompt. Correctness within that contract does not establish that the contract is the right MVP scope. Define a coherent smaller supported owner-only permission surface in the specs; do not bypass existing checks or advertise an incomplete capability.

2. **Breadth precedes validation.** Five provider directions, mobile, advanced budgets, and a large WorkItem system compete with the unaccepted Codex path. Adding providers repeats custody, authentication, compatibility, error, accounting, and restart obligations. The abstraction's value should be demonstrated by a second useful participant, not five partial integrations.

3. **Security promises exceed demonstrated enforcement.** The September 4 review log explicitly records that provider network destinations are validated symbolically but are not externally enforced around the provider child. The system's many seals and checks do not close that gap. Choose and document the actual supported trust model: either implement the promised external boundary or amend the promise for trusted local installed providers. Retain authentication, protected credentials, real approvals, and reliable stop/custody behavior.

4. **Refactoring can become a parallel product.** Ledger extraction is justified, and adversarial reviews have caught real behavior changes. But moving methods while retaining the same dependency web does not remove product complexity. Extract the seams required for the active workflow; pause broad kernel rounds unless they block its correctness or delivery.

5. **Planning history obscures current state.** The queue preserves an obsolete Autonomy-read next step, then closes it hundreds of lines later. The generated timeline's manual narratives still describe Foundation Models as unimplemented and OpenCode as not started, contrary to later queue entries. Maintain a short present-tense queue and archive narrative; derive the status view from that same state.

6. **Verification effort is not translating into acceptance quickly enough.** The recorded broad suite reaches 2,593 passing Bun tests, while the first signed provider workflow remains open. Those tests are valuable; the missing complement is frequent testing through the actual signed app. Fixture success, build success, and live usefulness are distinct claims.

## Recommended scope reset

Keep for the first usable build: one owner, one Mac, one selected workspace, Spaces/Threads, attributed streaming, Codex, explicit execution permission, app approvals, stop/cancel, durable history, restart recovery, and basic provider/session health. Reuse generated types, a single stream model, SQLite, and the Host/Worker split.

Freeze for MVP: Claude, Grok, OpenCode, Foundation Models expansion, advanced budgeting/accounting, autonomous missions, scheduling/boards/bridges, portable encrypted bundles, voice, Watch, widgets, Spotlight/App Intents, and broad refactoring. Keep existing artifacts; freezing a feature does not authorize destructive cleanup or removal of active safeguards.

After the first live loop works, test two agents in one Thread on one real task. Two Codex sessions can test attribution and coordination before adding another login/custody integration. If a second vendor is the essential value proposition, use Claude as the second participant and defer mobile until that proof exists.

The decisive question is whether the shared room reduces coordination work. Define one concrete trial: one agent proposes a change, another reviews it, and Carmine supervises through one Thread. If that is no better than separate sessions after a week of actual use, reconsider the product before building the remaining platform.

The radical change is to demote the public-standard ambition and ten accepted features from release obligations to hypotheses. Keep the protocol as an internal implementation contract until actual consumers justify a standard. This explicitly requires amendments to the charter, app plan, and owning specifications; this assessment does not silently override them.

## Proposed delivery plan and estimates

Estimates are planning ranges, not measured forecasts. They assume one accountable integrator, continued coding assistance, available signing/login consent, and a frozen scope. They describe the recommended smaller product, not completion of the present gates.

| Stage | Allowance | Exit evidence |
|---|---|---|
| Reset scope and dependency contract | 1–2 working days | One short queue; explicit owner-only MVP permission/trust contract; deferred features removed from the release critical path |
| Complete the signed Codex vertical path | 5–10 working days | Fresh profile, supported grant setup, real no-tool turn, approved and denied tool turn, cancellation, restart, no orphan descendants |
| Real-task dogfood and shared-room trial | 5–10 working days, partly overlapping once usable | Daily repository work; repeatable recovery; two attributed agents on a real task; recorded friction and failures |
| Small external Mac pilot | Further 1–3 weeks if dogfood succeeds | A few people install and complete useful work without the developer guiding every step; appropriate signing/distribution and first-run proof |

Thus roughly 2–4 weeks is a reasonable allowance for a credible internal MVP under reduced scope; a small external pilot could take roughly 3–7 weeks from the reset. Confidence is limited until the first signed real turn succeeds. The complete current Mac/iPhone/voice/Concierge/automation release is a months-scale undertaking; assigning a tighter date from commit counts would be false precision.

Use a two-working-day diagnostic checkpoint on the enrollment blocker. If the narrow path still demands substantial unrelated lifecycle work, explicitly revisit the contract instead of opening another unbounded implementation lane. Do not react by rewriting the whole repository.

## Verification and limits

Reviewed the charter, manifesto, README, active queue, relevant app-plan and feature sections, historical acceptance evidence, timeline narrative, Git history, and selected native composition/router/ledger/provider code. Fresh checks: `bun run typecheck` passed with installed Bun 1.4.0; 21 native-runtime/integration/provider-dispatch tests passed with pinned Bun 1.3.14, 84 assertions. These tests do not prove live provider login or signed execution.

No full Bun or Swift suite, new signed build, UI acceptance, live login, or physical-device test was performed. Historical green counts remain historical evidence. The optional local agent-document scanner was unavailable at its configured path; document drift findings above come from direct comparison. Existing untracked files were preserved. No code, security policy, live data, or normative queue was changed.

Primary evidence: `NEXT-STEPS.md` (especially permission work, September 4 landed work, and post-5A-min order); `spec/APP-PLAN.md` sections 7–8; `spec/CHARTER.md` sections 7 and 9; `spec/feature-candidates.md`; `evidence/gate3a/20260821-sunday-mvp/README.md`; `spec/specs/REVIEW-LOG.md` September 4 network-enforcement audit; `host/src/native-conversation-runtime.ts`; Git history at the reviewed commit.
