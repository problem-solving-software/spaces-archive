import XCTest
@testable import SpaceskitClient

final class GatewayClientTypesCodableTests: GatewayClientTestCase {

    // MARK: - Types Codable

    func testTurnResultDecoding() throws {
        let json = """
        {
            "turnId": "turn-123",
            "spaceId": "space-456",
            "output": "Hello from agent",
            "status": "completed",
            "mode": "assistant",
            "effort": "high"
        }
        """
        let data = json.data(using: .utf8)!
        let result = try JSONDecoder().decode(TurnResult.self, from: data)

        XCTAssertEqual(result.turnId, "turn-123")
        XCTAssertEqual(result.spaceId, "space-456")
        XCTAssertEqual(result.output, "Hello from agent")
        XCTAssertEqual(result.status, .completed)
        XCTAssertNil(result.error)
        XCTAssertEqual(result.mode, "assistant")
        XCTAssertEqual(result.effort, "high")
    }

    func testGatewayIntegrationsSnapshotDecodesSupportedInterconnectors() throws {
        let json = """
        {
            "groups": [],
            "supportedInterconnectors": [
                {
                    "bundleId": "jira-cli",
                    "bundleDisplayName": "Jira CLI",
                    "bundleDescription": "Gateway-managed Jira CLI bundle.",
                    "availabilityStatus": "inactive",
                    "detected": false,
                    "executablePath": null,
                    "installHint": "Install `jira` on the gateway host and make it resolvable, then rescan CLI Tools.",
                    "toolIds": ["jira.issue.view"],
                    "toolCount": 1,
                    "managedEnabled": true,
                    "healthStatus": "unknown",
                    "healthMessage": "Jira CLI is not detected on this gateway.",
                    "updatedAt": "2026-03-09T10:00:00Z"
                }
            ],
            "generatedAt": "2026-03-09T10:00:00Z"
        }
        """
        let snapshot = try JSONDecoder().decode(GatewayIntegrationsSnapshot.self, from: Data(json.utf8))

        XCTAssertEqual(snapshot.supportedInterconnectors?.first?.bundleId, "jira-cli")
        XCTAssertEqual(snapshot.supportedInterconnectors?.first?.availabilityStatus, .inactive)
        XCTAssertEqual(snapshot.supportedInterconnectors?.first?.toolCount, 1)
    }

    func testGatewayErrorDecoding() throws {
        let json = """
        {
            "code": "AUTH_FAILED",
            "message": "Invalid signature"
        }
        """
        let data = json.data(using: .utf8)!
        let error = try JSONDecoder().decode(GatewayError.self, from: data)

        XCTAssertEqual(error.code, "AUTH_FAILED")
        XCTAssertEqual(error.message, "Invalid signature")
    }

    func testWorkbenchPolicyDecodesRunnerCapabilities() throws {
        let json = """
        {
            "defaultExecutionMode": "supervised",
            "autonomousEnabled": true,
            "maxParallelRuns": 2,
            "requireExplicitAutonomousOptIn": true,
            "requireAiShippableForAutonomous": true,
            "runnerAvailable": true,
            "scenarioDiscoveryAvailable": true,
            "supportedExecutionModes": ["supervised", "autonomous"],
            "supportedVerificationModes": ["machine_readable", "review_only"],
            "updatedAt": "2026-05-23T12:00:00.000Z"
        }
        """
        let policy = try JSONDecoder().decode(WorkbenchPolicy.self, from: Data(json.utf8))

        XCTAssertEqual(policy.defaultExecutionMode, .supervised)
        XCTAssertEqual(policy.runnerAvailable, true)
        XCTAssertEqual(policy.scenarioDiscoveryAvailable, true)
        XCTAssertEqual(policy.supportedExecutionModes, [.supervised, .autonomous])
        XCTAssertEqual(policy.supportedVerificationModes, [.machineReadable, .reviewOnly])
    }

    func testWorkbenchScenarioCatalogAndRunPayloadsDecode() throws {
        let catalogJson = """
        {
            "layers": [
                {
                    "layerId": "harness-smoke",
                    "name": "Harness Smoke",
                    "description": "Deterministic checks.",
                    "scenarioIds": ["harness.smoke.noop"]
                }
            ],
            "scenarios": [
                {
                    "scenarioId": "harness.smoke.noop",
                    "layerId": "harness-smoke",
                    "name": "Deterministic Harness Smoke",
                    "description": "No-op scenario.",
                    "tags": ["deterministic"],
                    "requiredCapabilities": [],
                    "defaultEnabled": true
                }
            ]
        }
        """
        let catalog = try JSONDecoder().decode(
            WorkbenchListScenariosResponsePayload.self,
            from: Data(catalogJson.utf8)
        )
        XCTAssertEqual(catalog.layers.first?.layerId, "harness-smoke")
        XCTAssertEqual(catalog.scenarios.first?.scenarioId, "harness.smoke.noop")

        let runJson = """
        {
            "scenarioRunId": "scenario-run-1",
            "status": "completed",
            "config": {
                "layerIds": ["harness-smoke"],
                "scenarioIds": ["harness.smoke.noop"],
                "providerIds": ["local"]
            },
            "overallStatus": "passed",
            "startedAt": "2026-05-23T12:00:00.000Z",
            "finishedAt": "2026-05-23T12:00:01.000Z",
            "durationMs": 1000,
            "summary": "1 scenario passed, 0 failed, 0 blocked, 0 skipped.",
            "reportArtifactId": "artifact-1"
        }
        """
        let run = try JSONDecoder().decode(WorkbenchScenarioRun.self, from: Data(runJson.utf8))
        XCTAssertEqual(run.scenarioRunId, "scenario-run-1")
        XCTAssertEqual(run.status, .completed)
        XCTAssertEqual(run.config.layerIds, ["harness-smoke"])
        XCTAssertEqual(run.overallStatus, .passed)
        XCTAssertEqual(run.durationMs, 1000)
    }

    func testAppConciergeActionRequestDecodesWorkbenchNavigationActions() throws {
        let json = """
        {
            "requestId": "request-workbench",
            "action": "open_workbench_run",
            "gatewayId": "gateway-main",
            "params": {
                "queueItemId": "spaces/T-0001",
                "runId": "run-1"
            }
        }
        """
        let payload = try JSONDecoder().decode(AppConciergeActionRequestPayload.self, from: Data(json.utf8))

        XCTAssertEqual(payload.requestId, "request-workbench")
        XCTAssertEqual(payload.action, .openWorkbenchRun)
        XCTAssertEqual(payload.gatewayId, "gateway-main")
        XCTAssertEqual(payload.params?["queueItemId"]?.value as? String, "spaces/T-0001")
        XCTAssertEqual(payload.params?["runId"]?.value as? String, "run-1")
    }

}
