<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/icon/spaceskit-dark.png">
  <img src="assets/icon/spaceskit-light.png" alt="Spaceskit" width="88">
</picture>

# Spaces: a failed experiment

[Replay the complete surviving Host ledger](replay/index.html) · [Current manifesto, 2 May 2026](MANIFESTO.md) · [Original manifesto, 7 March 2026](manifesto/original-2026-03-07.md)

I built Spaces through 2026 as a human-in-the-loop operating layer for AI agents. Agents would decompose work, draft changes and queue decisions. I would review, approve or escalate from a shared space on my Mac or phone. The interesting part was the shared state: attributed turns, explicit questions, permissions and durable history across agents, instead of moving context between separate chat windows.

The gateway, later called the Host, only ever talked over local sockets on my Mac. It never served a real user. I built two generations of the system before establishing that the shared room was useful for real work.

The replay is the clearest record of that gap. The durable database contains **31 ledger events, 12 turns, 7 dispatches and 2 asks across 2 spaces and 4 participants**. The replay also preserves six earlier events from a pre-reset backup, for 37 events in total. Across those two databases there are one test owner identity, two synthetic askers and two echo-agent identities. Four agent replies repeat their input. The durable database has 163 tables and 269 indexes. One queued turn never started; another remains running with a pending question. This is the complete recorded real activity in the surviving ledgers, not a demonstration invented for this page. The September review records one later on-device Foundation Models turn; that database does not survive here. No signed Codex workflow was recorded as accepted in those assessments.

## How it got here

Spaces started as a local project called **ai-conference**. On **18 February 2026** implementation began from a spec that was already written, and by that evening a Swift Mac app was compiling. On **21 February** it was renamed Spaces. The GitHub organization **spaceskit** was created the next day. The first repositories were created on **7 March 2026**, each as one initial commit of work already under way. The separate Spaceskit v3 repository began on **10 July 2026**.

**v1, March to July:** a Bun WebSocket gateway, TypeScript and Swift clients, a protobuf contract and a Mac/iOS app, spread across seven repositories. The contract covered coordination, agent identity, approval feedback, scheduling, sharing and voice. The [July rewrite plan](essays/2026-07-06-app-v2-rewrite-plan.md) described the app as 315 Swift files and roughly 75.5k lines around a monolithic `AppState` singleton with 33 companion/extension files. Those are the assessment's measurements, not measurements of the smaller source snapshot here.

**v3, from July:** one combined repository, a new `spaces.v1` contract, and a split between the durable Host and a Worker responsible for provider execution. [Charter decision D4](essays/2026-07-07-spaceskit-charter.md) abandoned the whole old stack. The v3 history now has **970 reachable commits**, including later archival/privacy maintenance. On 5 September the assessment counted **838 commits in 57 elapsed calendar days**. Commit counts describe output, not hours or usefulness.

By August the Mac conversation path could send to an echo agent, stream its response, render an Ask, commit an answer and restore the conversation after restart. By September signed startup and some observation worked. Development was stopped and the repository marked archived on **9 September 2026**. It was not a completed release.

## Why it stopped

The [5 September assessment](essays/2026-09-05-project-assessment.md) put it directly:

> Spaceskit is overengineered relative to its current validation stage.

I made the first useful interaction depend on too much of the platform. Provider enrollment required a Grant; production permission admission brought path evaluation, principal operations, audit, expiry, recovery and consent UI into the path to one prompt. Meanwhile budgets, autonomy, portable encrypted bundles, work boards, several providers, mobile and voice all had contracts and implementation obligations of their own. Tests could validate those parts without proving that I could use the signed app for a real task.

The [6 September review](essays/2026-09-06-full-review-and-codex-first-overhaul.md) makes the integration gap concrete. Memory, artifacts, transfers, bundles, budgets, work, bridges and usage had code and tests but were not advertised by the production Host. It offered conversation, asks, attention, health and conditional harness capabilities. All four release gates were still open. Hosted Codex could run a bounded turn, but its adapter had no server-request handler for command approval, file-change approval, permission requests or user input. The approval loop I wanted could not be exercised through that path as built.

The security contract also exceeded the demonstrated boundary. The September assessment records symbolic validation of provider network destinations without external enforcement around the child process. Adding seals and checks did not make that containment claim true. The next proposal changed the execution contract to let the provider govern effects and to make Spaces a client of the user's Codex.

The v1 monolith had already led to a rewrite. In v3, extracting the ledger into more files did not remove the dependency web. I kept spending effort on the machinery around the workflow while the workflow itself remained unaccepted. The documents support that explanation. They do not establish a market rejection: I never got far enough to test one.

## What is here

These are curated source snapshots, not the original repositories or their histories. The Apple apps are discussed in the essays; the full app projects are not included.

| Snapshot | Source lines | Test lines |
|---|---:|---:|
| v3 Host | 175,319 | 90,434 |
| v3 Worker | 26,265 | 20,253 |
| v3 CLI | 3,428 | 733 |
| v3 shared | 4,242 | 967 |
| v1 gateway | 135,259 | 56,745 |
| v1 TypeScript client | 9,102 | 107 |
| v1 Swift client | 16,682 | 3,940 |

Counts are physical lines including comments and blanks in TS, Swift, C, Objective-C and headers. Generated code is excluded; tests are classified by path/name. Acceptance code, test helpers and migrations can remain in the source column. [The counting script](tools/count-lines.py) states the method. The v1 protobuf snapshot contains a further 5,398 lines. These are scope measurements, not a production-logic or quality score.

Start with the [v3 source and verification notes](v3/README.md), the [v1 clients and gateway](v1/README.md), or the [dated essays](essays/README.md). Open [replay/index.html](replay/index.html) directly in a browser: it needs no build, server or external requests. Its [decoded JSON](replay/ledger.json) and [provenance notes](replay/README.md) are included.

Fresh build/test results, known failures, snapshot revisions and privacy edits are recorded in those READMEs and [SNAPSHOT.md](SNAPSHOT.md). A large test suite is part of what I built. It did not establish that the product worked for anyone.

MIT licensed; see [LICENSE](LICENSE). Existing package and public test-vector notices are retained in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
