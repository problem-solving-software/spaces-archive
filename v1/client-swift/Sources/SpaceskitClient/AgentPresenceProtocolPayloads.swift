// AgentPresenceProtocolPayloads.swift - Agent-presence list/subscribe/answer payloads.
//
// Mirrors proto/spaceskit/v2/agent_presence_service.proto request/response
// envelopes, following the same hand-written Codable convention as
// WorkbenchProtocolPayloads.swift / SchedulerWorkbenchProtocolPayloads.swift.

import Foundation

// MARK: - List

public struct AgentPresenceListPayload: Codable, Sendable {
    public let apiVersion: String?
    public let providers: [AgentProvider]?
    public let includeInactive: Bool?
    public let limit: Int?

    public init(
        apiVersion: String? = nil,
        providers: [AgentProvider]? = nil,
        includeInactive: Bool? = nil,
        limit: Int? = nil
    ) {
        self.apiVersion = apiVersion
        self.providers = providers
        self.includeInactive = includeInactive
        self.limit = limit
    }
}

public struct AgentPresenceListResponsePayload: Codable, Sendable {
    public let agents: [AgentPresenceRow]
    public let generatedAt: Double
}

// MARK: - Subscribe

public struct AgentPresenceSubscribePayload: Codable, Sendable {
    public let apiVersion: String?
    public let providers: [AgentProvider]?
    public let includeInactive: Bool?
    public let includeInitialSnapshot: Bool?

    public init(
        apiVersion: String? = nil,
        providers: [AgentProvider]? = nil,
        includeInactive: Bool? = nil,
        includeInitialSnapshot: Bool? = nil
    ) {
        self.apiVersion = apiVersion
        self.providers = providers
        self.includeInactive = includeInactive
        self.includeInitialSnapshot = includeInitialSnapshot
    }
}

/// Ack returned by the subscribe request. The live snapshots arrive
/// asynchronously on `client.events` as `.agentPresenceUpdated`.
public struct AgentPresenceSubscribeResponsePayload: Codable, Sendable {
    public let subscribed: Bool?
}

// MARK: - Answer

public struct AgentAnswerPayload: Codable, Sendable {
    public let apiVersion: String?
    public let idempotencyKey: String?
    public let key: String
    public let optionIndex: Int?
    public let optionLabel: String?
    public let text: String?
    public let expectedHash: String?

    public init(
        apiVersion: String? = nil,
        idempotencyKey: String? = nil,
        key: String,
        optionIndex: Int? = nil,
        optionLabel: String? = nil,
        text: String? = nil,
        expectedHash: String? = nil
    ) {
        self.apiVersion = apiVersion
        self.idempotencyKey = idempotencyKey
        self.key = key
        self.optionIndex = optionIndex
        self.optionLabel = optionLabel
        self.text = text
        self.expectedHash = expectedHash
    }
}

public struct AgentAnswerResponsePayload: Codable, Sendable {
    public let ok: Bool
    public let deliveryMode: AnswerDeliveryMode
    public let deliveredAnswer: String?
    public let agent: AgentPresenceRow?
    public let error: GatewayError?
}
