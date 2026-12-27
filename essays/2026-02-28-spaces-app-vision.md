> **Archived document — 28 February 2026 (last reviewed 6 March 2026).** Originally `_planning/reference/vision/spaces-app-vision.md` in the v1 `spaces` meta-repository. Changed only to remove private material: 1 private path or name replaced with a neutral placeholder (shown in `<angle brackets>` or reworded in place). References to files, evidence folders and queues that are not part of this showcase repository are left as written.

---

<!-- planning_classification: reference -->
<!-- planning_last_reviewed: 2026-03-06 -->

# Spaces App Vision

Date: 2026-02-28
Scope: `<home>/code/spaces`

## Product Definition

Spaces is a collaboration app for humans and agents working inside structured spaces.

Spaceskit is the protocol and reference runtime that powers coordination, identity, policy, and shared state across those spaces.

The app is the user-facing operating surface. The protocol/runtime is the execution and interoperability layer.

## Mission

Give every user a clean, low-friction place to coordinate agent work safely, from simple one-shot help to advanced multi-agent operations.

## North Star Outcome

A user can open Spaces, connect to a gateway, ask an orchestrator to run multi-agent work, and receive a clear, auditable result without wrestling infrastructure or security settings.

## Competitive Positioning

Spaces occupies a unique position in the multi-agent coordination landscape. Competitors fall into two camps: developer-centric terminal tools (AgentChattr, Oh-My-ClaudeCode) and broad channel-coverage control planes (OpenClaw). Spaces is neither.

What makes Spaces different:

1. Protocol rigor. 107 typed message types with proto-first contracts and parity gates. No competitor has comparable protocol discipline. This is the foundation for interoperability and trust.
2. Turn model variety. Seven orchestration strategies (sequential, round-robin, parallel-race, debate-synthesis, adaptive-auto, primary-only, first-success). Competitors offer either flat @mention routing or fixed pipelines.
3. Native Apple experience. SwiftUI on macOS/iOS/watchOS with voice integration. Competitors are browser-only or terminal-only.
4. Security and identity by default. Ed25519 device keys, encrypted transport policy, relay-first sharing. Competitors have no identity model.
5. Formalized human-in-the-loop. Typed feedback protocol (approve/reject/revise/defer) with timeout and watch companion escalation. Competitors have basic continue gates or nothing.

Spaces does not compete on channel breadth (OpenClaw) or zero-config CLI convenience (OMC). It competes on protocol discipline, native UX quality, and structured multi-agent orchestration with real security.

See `competitors.md` for detailed comparison matrix.

## Persona Lanes

### Grandma

Needs: simple server connect/join, easy invite links, plain language, safe defaults.

Success: can join a shared space and complete a task without technical setup knowledge.

### Enthusiast

Needs: self-hosted gateway, configurable policies, richer sharing, optional tuning.

Success: can run local plus external gateway modes and adjust behavior without custom code.

### Pro

Needs: custom models, plugins/connectors, MCP integrations, external agent runtimes.

Success: can attach external agents and enforce explicit security and policy boundaries.

### Developer (Platform Builder)

Needs: stable protocol contracts, typed SDKs (`client-swift`, `client-ts`), clear extension points, contract parity gates.

Success: can build a custom UX or integration on top of Spaceskit without forking the runtime. Proto-first contracts and generated SDK types make the protocol approachable.

Note: this persona is not an app user but a platform consumer. The SDKs, proto definitions, and contract gates exist to serve this lane. Product decisions that break protocol stability or skip parity gates damage this persona disproportionately.

## Architecture Model

### Core Components

1. Spaces app (`spaces-mac-ios`) on macOS/iOS as primary UX shell.
2. Embedded gateway profile for App Store-safe local-first runtime.
3. External gateway profile for advanced/self-hosted capabilities.
4. Spaceskit protocol surfaces for space lifecycle, turns, sharing, identity, orchestration, and feedback.
5. MCP bridge at gateway and space level for tool and external agent interoperability.
6. Voice interfaces on iOS/macOS with watch companion for confirmations/escalations.

### Connectivity Modes

1. Loopback local (`ws://127.0.0.1`) for embedded development and local runtime.
2. Encrypted non-loopback connectivity (`noise` or `wss`) for remote gateways.
3. Managed relay for cross-network sharing as default user path.

## Conversation Model

The chat experience is a structured timeline of turns, not a freeform message stream. Each turn has an explicit lifecycle (submitted → streaming → completed/failed), an owning agent, and a position in the space's turn history.

Design principles:

1. Turn-based with streaming. Users submit input, agents respond via streaming deltas (`turn_stream`), and completed turns become persistent history. This is closer to a structured dialogue than a chat room.
2. Multi-agent conversations are orchestrated, not ad-hoc. The turn model strategy (sequential, round-robin, debate-synthesis, etc.) determines which agents speak and in what order. The orchestrator owns coordination; agents do not freelance.
3. Lightweight organic interaction via auto-wake. For less formal multi-agent discussion, `AGENT_POKE` enables agents to trigger each other without full orchestrator involvement — similar to @mention routing but protocol-typed and policy-gated.
4. Conversation coherence via threading. Reply threading (`replyToTurnId`) links responses to their context. Lineage tracking (`lineageId`) traces orchestrator-level call chains across agents.
5. Efficient agent polling via cursors. Agents (especially external MCP agents) consume new turns via cursor-based delta reads (`lastSeenTurnId`) to minimize token overhead.
6. Shared alignment via pinned decisions. Space-level decisions (agent-proposed, human-approved, injected into system context) provide lightweight consensus without full knowledge-base overhead.
7. Human gating at key boundaries. The feedback protocol (approve/reject/revise/defer) surfaces at permission boundaries, budget limits, and agent-to-agent hop ceilings. The user stays in control without micromanaging every turn.

See `chatting-mechanics-insights.md` for competitive references that informed these principles.

## Turn Model Strategy

Spaces supports seven orchestration strategies, selectable per space:

1. `SEQUENTIAL_ALL` — every agent speaks in declared order.
2. `PRIMARY_ONLY` — first agent only.
3. `FIRST_SUCCESS` — first agent to succeed stops the chain.
4. `ROUND_ROBIN` — cycle through agents across turns.
5. `PARALLEL_RACE` — agents compete, fastest wins.
6. `DEBATE_SYNTHESIS` — multi-agent discussion with coordinator synthesis pass.
7. `ADAPTIVE_AUTO` — dynamic routing based on intent classification.

Models 6 and 7 are defined but not yet fully implemented. Pipeline presets (ordered stage-based workflows like plan → execute → verify → fix) are a specialization of templates that layer structure on top of turn models.

This variety is a core differentiator. Competitors offer either flat @mention routing or fixed pipelines. Spaces lets users and templates choose the coordination pattern that fits the task.

## Persistence and Data Durability

Gateway is the source of truth for all space state: turn history, agent assignments, shared context, templates, decisions, and configuration.

Design principles:

1. Spaces are persistent by default. Turn history survives gateway restarts and client reconnects. App-local caches are performance-only and always refresh from gateway.
2. SQLite is the target persistence backend. The abstraction layer is complete; the write path is incomplete and is a critical production blocker (see `implementation-health-report.md`).
3. In-memory state is bounded. A2A task maps, resilience middleware, and agent session caches have TTL and max-size eviction policies.
4. Crash recovery is explicit. Checkpoint system exists for in-flight turns. Dead letter queue captures failed turns for inspection.

Completing the SQLite write path is a prerequisite for shipping to any persona beyond local development.

## Notification and Async Awareness Model

Spaces must handle long-running orchestrations where the user is not actively watching.

Design principles:

1. Watch companion is the primary out-of-app awareness surface for iOS users. Approval/escalation prompts route to watchOS for quick action (US-33).
2. Push notification infrastructure is declared in protocol (`SUBSCRIBE_NOTIFICATIONS`, `UNSUBSCRIBE_NOTIFICATIONS`) but not yet implemented. This is a gap.
3. Rate limit auto-resume keeps long-running orchestrations alive without user intervention. When a provider returns 429, the gateway retries with backoff and emits a `rate_limited` event so the UI can show a countdown.
4. Orchestrator summary artifacts provide a clear "done" signal. When a multi-agent orchestration completes, the summary is a first-class timeline artifact, not buried in streaming output.

## Cost and Resource Awareness

Agent orchestration consumes tokens, and users should understand and control costs.

Design principles:

1. Usage visibility is first-class. `USAGE_GET_SNAPSHOT` provides real-time usage data. Provider telemetry surfaces cost-relevant metrics.
2. Complexity-aware model routing is a future goal. Simple queries route to cheaper models, complex orchestration to capable models. This is additive and defaults to fixed per-agent model assignment until enabled.
3. Agent-to-agent hop ceiling (`maxAgentHops`) prevents runaway token consumption from recursive agent chains. Enforced via existing feedback protocol.
4. Cursor-based delta reads minimize token overhead for agents consuming turn history.

## Extensibility Concept Map

The gateway has several extensibility surfaces that serve different purposes. These must remain conceptually distinct.

### Capabilities

Abstract system action types (e.g., "lists", "calendar", "messaging", "mcp") with pluggable providers. Agents invoke capabilities at runtime; the provider router selects the concrete implementation.

16 capability types are defined. A single type can have multiple providers (e.g., Apple Reminders and Google Tasks both provide "lists").

### Connectors

Integration routers for external services (WhatsApp, Discord, Apple Calendar, etc.). The 3-tier model is: connector families (service classes) → connector instances (configured accounts) → connector bindings (routing rules that map inbound/outbound traffic to orchestrators or spaces).

Connectors are a gateway-admin concern, not an agent-facing concern. Agents interact with capabilities; connectors sit behind capability providers.

### MCP Endpoints and External Agents

MCP endpoints are remote tool servers configured per-space. They serve two roles: (a) tools that become capability operations for agents, and (b) discovery of external agents that can join a space.

External agents (runtime kind `external_mcp`) are agents discovered at MCP endpoints and assigned to spaces via explicit approval. They are not connectors.

### Skills

Declarative markdown instructions injected into agent prompts. Skills provide context and behavioral guidance; they are not executable. Scoped to agents or templates.

### Terminology Clarity (Known Issues)

The current codebase has naming overlap that needs resolution:

1. "Connector" means three things: the integration router system, a runtime type (`runtime: "connector"` for TypeScript plugins), and a legacy `connector_states` table for model provider connections. These should be disambiguated.
2. "Binding" and "ExposureBinding" are used interchangeably for the same concept (connector routing rules). Pick one.
3. "Capability" refers to types, providers, and grants. These are architecturally separate but share a name. Consider using "capability type", "capability provider", and "capability grant" consistently.
4. Connector binding selectors (`Record<string, unknown>`) have no schema validation per family. This should be addressed before shipping connector UX.

See `implementation-health-report.md` for full audit of naming issues.

## UX Shell Definition

1. Left sidebar: spaces, gateways, navigation, status.
2. Center timeline: chat, turn stream, orchestrator and agent interactions.
3. Right contextual panel: scratchpad files, linked context, and space configuration.

This shell is consistent across personas; complexity scales by revealed controls, not by switching apps.

## Security Model Decisions (This Planning Cut)

1. Encrypted non-local transport is required.
2. Sharing identity baseline is device-key identity.
3. Apple ID sharing gate is policy-based (`apple_id_strict` mode), not globally required.
4. Existing device identity and key lifecycle model remains foundation for authn/authz.

## Sharing Model Decisions (This Planning Cut)

1. Managed relay is the default path for cross-network invite distribution and join.
2. Direct gateway join remains a fallback when reachability and policy allow.
3. Existing `space.share_*` surfaces remain compatibility baseline.

## Extensibility Model Decisions (This Planning Cut)

1. Space-level MCP endpoint management is first-class product scope.
2. External agent bridge flow (discover, approve, bind) is explicit app workflow scope.
3. Pro-level workflows can attach external runtimes without bypassing gateway policy.

## Terminology Mapping

1. Use `Spaces` for product-facing planning and UX docs.
2. Use `Spaceskit` when referencing protocol/runtime/code identifiers.
3. Keep wire/API names unchanged unless an explicit contract change is planned.
4. Use "capability type" / "capability provider" / "capability grant" to disambiguate capability concepts.
5. Use "connector" only for the integration router system. Use "runtime type" for the execution mode. Rename or namespace the legacy `connector_states` table.
6. Use "binding" (not "exposure") for connector routing rules in all new code.

## Non-Goals (This Planning Cut)

1. Full enterprise IAM/SCIM stack.
2. Mandatory Apple ID for all users and all sharing scenarios.
3. Full marketplace and publishing workflow for templates/profiles.
4. Full telephony/call-center voice stack.
5. Rich real-time analytics dashboard for all intermediate agent states.
6. Full complexity-aware model routing engine (additive, not required for MVP).
7. Full notification infrastructure beyond watch companion (protocol declared, implementation deferred).

## Planning Alignment

1. Security-first roadmap sequencing adds Phase `0C` before broader UX expansion.
2. New stories `US-29` through `US-33` define transport, relay, identity policy, MCP bridge, and watch approvals.
3. Existing stories (`US-19`, `US-22`) and `TD-03` are patched to reflect these defaults.
4. Competitive insights from `chatting-mechanics-insights.md` are folded into existing tasks (US-20, US-25, US-26, US-32, TD-02, TD-05).
5. Implementation health tracked in `implementation-health-report.md`; SQLite persistence is the highest-priority production blocker.
6. Extensibility terminology cleanup is tracked as a prerequisite for connector and capability UX work.

## Implementation Status Note (2026-03-01)

Gateway reboot implementation now includes Freeze-Gate hardening plus core collaboration/governance baseline:

1. Freeze-Gate/P0-P1 hardening landed:
   - explicit orchestrator target-space auth
   - share identity policy enforcement
   - relay-share v2 payload contract
   - shell/network/allowlist security scope enforcement
   - persistence fail-closed for external profile
   - metadata-driven workspace write guard (`pathArgs`)
2. Staged collaboration primitives landed:
   - changeset lifecycle APIs (`create/list/upload/submit/review/apply/diff`)
   - staged file workflow with review-gated apply
3. Quota + usage governance landed:
   - space/participant quota policies and usage snapshots
   - deterministic quota enforcement on changeset flows
4. Workspace layout baseline landed:
   - repo-bound workspace roots now provision `.space` metadata
   - managed spaces default to the gateway-managed Documents root
   - there is no compatibility path back to `.spaces`; embedded macOS defaults to `~/Documents/Spaces` while external/non-macOS hosts keep their configured `spacesRoot` or db-root fallback
   - workspace payload includes `metadataStatus` and `gitRepoDetected`
5. Effective tool introspection landed:
   - `space.get_effective_tools` matrix with deny reasons
6. Hourly lifecycle maintenance landed:
   - invite expiry, stale changeset expiry, staging cleanup, quota reconciliation
7. Sandbox routing + control-plane hardening landed:
   - execution origin propagates to capability invocation
   - guest/connector filesystem+shell operations route to sandbox backend policy path
   - external profile now requires a real sandbox runtime module and rejects host passthrough
   - sandbox success/failure SLO counters now surface in gateway health/debug payloads
   - orchestrator control-plane commands now include room/skill listing + creation and room handoff
8. HTTP transport surfaces landed:
   - REST façade endpoints for changeset upload/diff, usage, and effective tools are now exposed under `/v1/spaces/...`
   - `spaces-admin` JSON-RPC MCP facade transport is exposed at `/mcp/spaces-admin`
   - relay resolver/proxy endpoints are exposed at `/v1/share/relay/resolve` and `/v1/share/relay/join`
9. Transport authorization hardening landed:
   - orchestrator command service now enforces caller identity context + share-policy authorization when configured
   - external-profile REST + MCP transport paths fail closed when authenticated principal identity is missing
10. Collaboration role-depth hardening landed:
   - read-only principals are denied create/upload/submit changeset actions
   - review/apply now require owner or configured moderator role in shared spaces
11. App/client relay-default follow-through landed:
   - invite link generation now carries relay envelope metadata when available
   - invite acceptance now resolves relay route first and uses relay proxy join as canonical path
   - legacy direct token joins remain as compatibility fallback
12. Observability rollout surfaces landed:
   - gateway now emits structured relay lifecycle events (`share.relay.resolve/join.*`)
   - gateway now exposes Prometheus metrics at `/metrics`
   - gateway now exposes dashboard summary snapshots at `/v1/observability/summary`
   - health/debug payload now includes relay subsystem SLO state in addition to sandbox state
13. Observability deployment assets landed:
   - Prometheus scrape/rule config and Grafana provisioning/dashboard files are now versioned under `gateway/deploy/monitoring`
   - Alertmanager routing config is now versioned under `gateway/deploy/monitoring/alertmanager`
   - local docker-compose now boots gateway + Prometheus + Alertmanager + Grafana with dashboard provisioning and webhook alert sink wiring
14. Remaining non-gateway follow-through:
   - production receiver destinations and secret management remain an environment operations step

## Canonical References

1. `competitors.md` — competitive landscape and comparison matrix
2. `chatting-mechanics-insights.md` — chat mechanic analysis and recommendations
3. `implementation-health-report.md` — source-derived codebase health audit
4. `roadmap.md` — execution sequencing
5. `issues-and-risks.md` — risk register
6. `specs/gateway-feature-matrix.md` — protocol coverage
7. `specs/protocol-ui-gap-inventory.md` — UI parity gap tracking
8. `specs/relay-sandbox-observability-rollout.md` — production dashboards and alert rules for relay/sandbox SLOs
