import XCTest
@testable import SpaceskitClient

final class GatewayClientAgentPresenceCodableTests: GatewayClientTestCase {

    func testAgentPresenceListResponseDecoding() throws {
        let json = """
        {
            "agents": [
                {
                    "key": "claude:abc123",
                    "provider": "claude",
                    "sessionId": "abc123",
                    "cwd": "/Users/example/code/spaces",
                    "status": "question",
                    "summary": "Which migration strategy should I use?",
                    "options": [
                        { "label": "In place", "description": "Modify existing rows" },
                        { "label": "Fork", "description": null }
                    ],
                    "hash": "deadbeefcafe0001",
                    "at": 1748800000123.5,
                    "live": true
                }
            ],
            "generatedAt": 1748800000200.25
        }
        """
        let response = try JSONDecoder().decode(
            AgentPresenceListResponsePayload.self,
            from: Data(json.utf8)
        )

        XCTAssertEqual(response.agents.count, 1)
        let row = try XCTUnwrap(response.agents.first)
        XCTAssertEqual(row.key, "claude:abc123")
        XCTAssertEqual(row.provider, .claude)
        XCTAssertEqual(row.sessionId, "abc123")
        XCTAssertEqual(row.status, .question)
        XCTAssertEqual(row.options.count, 2)
        XCTAssertEqual(row.options.first?.label, "In place")
        XCTAssertEqual(row.options.first?.description, "Modify existing rows")
        XCTAssertNil(row.options.last?.description)
        XCTAssertEqual(row.hash, "deadbeefcafe0001")
        // Fractional epoch ms must survive without truncation.
        XCTAssertEqual(row.at, 1748800000123.5, accuracy: 0.0001)
        XCTAssertTrue(row.live)
        XCTAssertEqual(response.generatedAt, 1748800000200.25, accuracy: 0.0001)
    }

    func testAgentWaitStatusSnakeCaseDecoding() throws {
        let json = """
        {
            "agents": [
                {
                    "key": "codex:x",
                    "provider": "codex",
                    "sessionId": "x",
                    "cwd": "/tmp",
                    "status": "turn_end",
                    "summary": "Done.",
                    "options": [],
                    "hash": "h",
                    "at": 1.0,
                    "live": false
                }
            ],
            "generatedAt": 2.0
        }
        """
        let response = try JSONDecoder().decode(
            AgentPresenceListResponsePayload.self,
            from: Data(json.utf8)
        )
        XCTAssertEqual(response.agents.first?.provider, .codex)
        XCTAssertEqual(response.agents.first?.status, .turnEnd)
    }

    func testAgentPresenceSnapshotDecoding() throws {
        let json = """
        { "agents": [], "generatedAt": 42.5 }
        """
        let snapshot = try JSONDecoder().decode(
            AgentPresenceSnapshot.self,
            from: Data(json.utf8)
        )
        XCTAssertTrue(snapshot.agents.isEmpty)
        XCTAssertEqual(snapshot.generatedAt, 42.5, accuracy: 0.0001)
    }

    func testAnswerAgentResponseForkResumeDecoding() throws {
        // Claude is FORK_RESUME only — the app must badge "continued in a new run".
        let json = """
        {
            "ok": true,
            "deliveryMode": "fork_resume",
            "deliveredAnswer": "Use in-place migration.",
            "agent": null,
            "error": null
        }
        """
        let response = try JSONDecoder().decode(
            AgentAnswerResponsePayload.self,
            from: Data(json.utf8)
        )
        XCTAssertTrue(response.ok)
        XCTAssertEqual(response.deliveryMode, .forkResume)
        XCTAssertEqual(response.deliveredAnswer, "Use in-place migration.")
        XCTAssertNil(response.agent)
        XCTAssertNil(response.error)
    }

    func testAnswerAgentResponseInPlaceDecoding() throws {
        let json = """
        {
            "ok": true,
            "deliveryMode": "in_place"
        }
        """
        let response = try JSONDecoder().decode(
            AgentAnswerResponsePayload.self,
            from: Data(json.utf8)
        )
        XCTAssertEqual(response.deliveryMode, .inPlace)
        XCTAssertNil(response.deliveredAnswer)
    }

    func testAnswerAgentResponseReadOnlyDisabledDecoding() throws {
        // Answer-back disabled server-side: read_only with an error.
        let json = """
        {
            "ok": false,
            "deliveryMode": "read_only",
            "error": { "code": "FAILED_PRECONDITION", "message": "answer-back disabled" }
        }
        """
        let response = try JSONDecoder().decode(
            AgentAnswerResponsePayload.self,
            from: Data(json.utf8)
        )
        XCTAssertFalse(response.ok)
        XCTAssertEqual(response.deliveryMode, .readOnly)
        XCTAssertEqual(response.error?.code, "FAILED_PRECONDITION")
    }

    func testAgentAnswerPayloadEncodesProvidedFields() throws {
        let payload = AgentAnswerPayload(
            key: "claude:abc",
            optionIndex: 1,
            text: "go ahead",
            expectedHash: "h1"
        )
        let dict = try encodeJSONObject(payload)
        XCTAssertEqual(dict["key"] as? String, "claude:abc")
        XCTAssertEqual(dict["optionIndex"] as? Int, 1)
        XCTAssertEqual(dict["text"] as? String, "go ahead")
        XCTAssertEqual(dict["expectedHash"] as? String, "h1")
    }

    func testAgentPresenceMessageTypeConstants() {
        XCTAssertEqual(MessageType.agentPresenceList, "agent_presence.list")
        XCTAssertEqual(MessageType.agentPresenceSubscribe, "agent_presence.subscribe")
        XCTAssertEqual(MessageType.agentAnswer, "agent_presence.answer")
        XCTAssertEqual(MessageType.agentPresenceUpdated, "agent_presence.updated")
    }
}
