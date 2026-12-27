// Agent-presence "departure board" GatewayClient APIs.
//
// Subscription-primary, poll-fallback: `listActiveAgents` serves the initial
// load and the degraded poll path; `subscribeAgentPresence` flips the live
// path on (snapshots arrive on `client.events` as `.agentPresenceUpdated`);
// `answerAgent` delivers an answer back to a waiting agent (honest tiering via
// `AnswerDeliveryMode`).

import Foundation

extension GatewayClient {
    /// Unary snapshot of currently-waiting local agents. Used for the initial
    /// load and as the poll fallback when no live subscription is available.
    public func listActiveAgents(
        payload: AgentPresenceListPayload = .init()
    ) async throws -> [AgentPresenceRow] {
        let data = try await sendAndWait(type: MessageType.agentPresenceList, payload: payload)
        let response = try decoder.decode(AgentPresenceListResponsePayload.self, from: data)
        return response.agents
    }

    /// Unary snapshot including `generatedAt`, for callers that want the full
    /// `AgentPresenceSnapshot` (e.g. to mirror the live-push payload exactly).
    public func listAgentPresence(
        payload: AgentPresenceListPayload = .init()
    ) async throws -> AgentPresenceSnapshot {
        let data = try await sendAndWait(type: MessageType.agentPresenceList, payload: payload)
        let response = try decoder.decode(AgentPresenceListResponsePayload.self, from: data)
        return AgentPresenceSnapshot(agents: response.agents, generatedAt: response.generatedAt)
    }

    /// Subscribe to the gateway-wide agent-presence broadcast topic. Subsequent
    /// snapshots arrive on `client.events` as `.agentPresenceUpdated`.
    ///
    /// Returns an `AsyncStream<AgentPresenceSnapshot>` filtered from the shared
    /// event stream, so callers can iterate snapshots directly without matching
    /// on the `GatewayEvent` enum.
    @discardableResult
    public func subscribeAgentPresence(
        payload: AgentPresenceSubscribePayload = .init()
    ) async throws -> AsyncStream<AgentPresenceSnapshot> {
        let events = self.events
        _ = try await sendAndWait(type: MessageType.agentPresenceSubscribe, payload: payload)
        return AsyncStream { continuation in
            let task = Task {
                for await event in events {
                    if case let .agentPresenceUpdated(snapshot) = event {
                        continuation.yield(snapshot)
                    }
                }
                continuation.finish()
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    /// Deliver an answer to a waiting agent. Honest delivery: the result's
    /// `deliveryMode` reports whether the answer landed in the live session
    /// (`inPlace`), spawned a new run (`forkResume`), or was not delivered
    /// (`readOnly`, e.g. answer-back disabled server-side).
    public func answerAgent(
        key: String,
        optionIndex: Int? = nil,
        optionLabel: String? = nil,
        text: String? = nil,
        expectedHash: String? = nil,
        apiVersion: String? = nil,
        idempotencyKey: String? = nil
    ) async throws -> AnswerAgentResult {
        let payload = AgentAnswerPayload(
            apiVersion: apiVersion,
            idempotencyKey: idempotencyKey,
            key: key,
            optionIndex: optionIndex,
            optionLabel: optionLabel,
            text: text,
            expectedHash: expectedHash
        )
        return try await answerAgent(payload)
    }

    /// Deliver an answer to a waiting agent using a prebuilt payload.
    public func answerAgent(_ payload: AgentAnswerPayload) async throws -> AnswerAgentResult {
        let data = try await sendAndWait(type: MessageType.agentAnswer, payload: payload)
        let response = try decoder.decode(AgentAnswerResponsePayload.self, from: data)
        return AnswerAgentResult(
            ok: response.ok,
            deliveryMode: response.deliveryMode,
            deliveredAnswer: response.deliveredAnswer,
            agent: response.agent,
            error: response.error
        )
    }
}
