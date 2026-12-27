// AgentPresenceTypes.swift - Agent-presence "departure board" domain types.
//
// Hand-written DTOs mirroring proto/spaceskit/v2/agent_presence_service.proto.
// The gateway re-broadcasts infra-pulse's local-agent detector view over the
// space-agnostic "agent-presence" topic; these types let the app map directly
// onto its existing AgentRow with minimal change.

import Foundation

/// Which local AI coding CLI produced this presence row.
/// Mirrors proto `AgentProvider`.
public enum AgentProvider: String, Codable, Sendable {
    case claude
    case codex
    case opencode
}

/// Why a session is waiting on the user. Mirrors proto `AgentWaitStatus`
/// (and the infra-pulse detector's WaitStatus).
public enum AgentWaitStatus: String, Codable, Sendable {
    case question
    case plan
    case permission
    case turnEnd = "turn_end"
    case working
    case idleDead = "idle_dead"
}

/// How an answer was (or would be) delivered back to the waiting agent.
///
/// HONEST tiering — the app must badge fork-resume distinctly:
/// - `inPlace`: answer landed in the live session (opencode `prompt_async`,
///   Codex app-server `thread/inject_items` / request reply).
/// - `forkResume`: a NEW non-interactive run was spawned (`claude --resume -p`,
///   or Codex fork-resume fallback); the original session is left behind.
///   The app should badge this "continued in a new run".
/// - `readOnly`: answer-back is disabled/unavailable; nothing was delivered.
/// - `unspecified`: the gateway could not resolve a mode (proto
///   `ANSWER_DELIVERY_MODE_UNSPECIFIED`). Also the decode fallback for unknown
///   future values, so a new mode never turns into a client-side decode crash.
public enum AnswerDeliveryMode: String, Codable, Sendable {
    case unspecified
    case inPlace = "in_place"
    case forkResume = "fork_resume"
    case readOnly = "read_only"

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = AnswerDeliveryMode(rawValue: raw) ?? .unspecified
    }
}

/// A single multiple-choice option lifted from a structured ask.
/// Mirrors proto `AgentWaitOption` (and the detector's WaitOption).
public struct AgentWaitOption: Codable, Sendable {
    public let label: String
    public let description: String?

    public init(label: String, description: String? = nil) {
        self.label = label
        self.description = description
    }
}

/// The detector's view of one waiting session (mirrors proto `AgentPresenceRow`).
///
/// `at` is fractional epoch milliseconds (`double` in proto) — kept as `Double`
/// so the raw detector value survives without truncation.
public struct AgentPresenceRow: Codable, Sendable {
    public let key: String
    public let provider: AgentProvider
    public let sessionId: String
    public let cwd: String
    public let status: AgentWaitStatus
    public let summary: String
    /// Session title as assigned by the producing CLI (Claude summary line,
    /// Codex thread_name) or derived from the first prompt. Optional —
    /// JSON-transport extension ahead of the proto.
    public let title: String?
    public let options: [AgentWaitOption]
    public let hash: String
    /// Fractional epoch milliseconds (proto `double`).
    public let at: Double
    public let live: Bool

    public init(
        key: String,
        provider: AgentProvider,
        sessionId: String,
        cwd: String,
        status: AgentWaitStatus,
        summary: String,
        title: String? = nil,
        options: [AgentWaitOption] = [],
        hash: String,
        at: Double,
        live: Bool
    ) {
        self.key = key
        self.provider = provider
        self.sessionId = sessionId
        self.cwd = cwd
        self.status = status
        self.summary = summary
        self.title = title
        self.options = options
        self.hash = hash
        self.at = at
        self.live = live
    }
}

/// Full current set of waiting agents, pushed on every change so late
/// subscribers stay consistent. Mirrors proto `AgentPresenceSnapshot`.
public struct AgentPresenceSnapshot: Codable, Sendable {
    public let agents: [AgentPresenceRow]
    /// Fractional epoch milliseconds (proto `double`).
    public let generatedAt: Double

    public init(agents: [AgentPresenceRow], generatedAt: Double) {
        self.agents = agents
        self.generatedAt = generatedAt
    }
}

/// Result of answering a waiting agent. Mirrors proto `AnswerAgentResponse`,
/// plus the resolved `AnswerDeliveryMode` so the app can badge how the answer
/// was delivered.
public struct AnswerAgentResult: Codable, Sendable {
    public let ok: Bool
    public let deliveryMode: AnswerDeliveryMode
    public let deliveredAnswer: String?
    public let agent: AgentPresenceRow?
    public let error: GatewayError?

    public init(
        ok: Bool,
        deliveryMode: AnswerDeliveryMode,
        deliveredAnswer: String? = nil,
        agent: AgentPresenceRow? = nil,
        error: GatewayError? = nil
    ) {
        self.ok = ok
        self.deliveryMode = deliveryMode
        self.deliveredAnswer = deliveredAnswer
        self.agent = agent
        self.error = error
    }
}
