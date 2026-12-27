import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { create } from "@bufbuild/protobuf";
import { ObservationEvidenceKind, ObservationFreshness, ReportedLaunchClassification } from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import { GrantLevel as GrantLevelValue } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { SubscribeRequestSchema, StreamRefSchema, StreamSelectorSchema } from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import { StreamKind } from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import { DurableObservationStore } from "./durable-observation-store.ts";
import { authenticate, fixture, request, uid } from "./host-router-helpers.ts";

function snapshot(hostUid: string, connection: ReturnType<typeof authenticate>["connection"], requestUid: string) {
  const events: Parameters<Parameters<typeof connection.attachEventSink>[0]>[0][] = [];
  const detach = connection.attachEventSink((event) => { events.push(event); return true; });
  const response = connection.handleRequest(request(requestUid, "spaces.v1.StreamControlService.Subscribe", SubscribeRequestSchema, create(SubscribeRequestSchema, {
    streams: [create(StreamSelectorSchema, { stream: create(StreamRefSchema, { kind: StreamKind.ATTENTION, scopeUid: hostUid }), start: { case: "fromNow", value: true } })],
  })));
  response.afterResponse?.();
  detach();
  const event = events[0];
  return event?.event.case === "attention" ? event.event.value : undefined;
}

describe("durable observations in Host attention snapshots", () => {
  test("projects receipts without hosted identity or Ask fabrication and fails closed", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-observation-attention-"));
    const values = fixture();
    let next = 1;
    const store = new DurableObservationStore({ path: join(directory, "observations.sqlite"), assertExclusiveHostOwnership: () => {}, uid: (prefix) => uid(prefix, next++), clock: () => new Date("2026-07-14T18:00:00.000Z"), authorizeSourceMutation: () => true });
    const source = store.registerSource(values.principal.principalUid, "claude");
    const authenticatedSources = new Set([source.observationSourceUid]);
    const observationReader = {
      ownerPrincipalUid: values.principal.principalUid,
      readRows: () => store.listActiveRows(values.principal.principalUid),
      authenticatedSourceUids: () => authenticatedSources,
    };
    const configuration = { ...values.configuration, observationReader };
    configuration.serverHello.capabilities.find(value => value.name === "core.attention")!
      .limits.max_attention_observed_sessions = 1n;
    let connection = authenticate(configuration, values.pair.privateKey).connection;
    try {
      store.acceptReceipt({ observationSourceUid: source.observationSourceUid, idempotencyKey: "r1", providerSessionRef: "claude-session", evidenceKind: ObservationEvidenceKind.INPUT_SUBMITTED, reportedLaunchClassification: ReportedLaunchClassification.INTERACTIVE_SURFACE });
      store.acceptReceipt({ observationSourceUid: source.observationSourceUid, idempotencyKey: "r2", providerSessionRef: "other-session", evidenceKind: ObservationEvidenceKind.SESSION_STARTED, reportedLaunchClassification: ReportedLaunchClassification.AUTOMATION });
      const first = snapshot(configuration.serverHello.hostUid, connection, uid("req", 900));
      expect(first?.observedSessions).toHaveLength(1);
      expect(first?.projection?.omittedObservedSessionCount).toBe(1);
      expect(first?.observedSessions[0]?.reportedLaunchClassification).toBe(ReportedLaunchClassification.INTERACTIVE_SURFACE);
      expect(first?.observedSessions[0]?.lastReportedInputReceivedAt).toEqual(first?.observedSessions[0]?.lastEvidenceReceivedAt);
      expect(first?.observedSessions[0]?.freshness).toBe(ObservationFreshness.RECENT);
      expect(first?.agents).toEqual([]);
      expect(first?.pendingAsks).toEqual([]);
      const originalNeedAt = first?.observedSessions[0]?.lastReportedInputReceivedAt;
      const replay = store.acceptReceipt({ observationSourceUid: source.observationSourceUid, idempotencyKey: "r1", providerSessionRef: "claude-session", evidenceKind: ObservationEvidenceKind.INPUT_SUBMITTED, reportedLaunchClassification: ReportedLaunchClassification.INTERACTIVE_SURFACE });
      expect(replay.replay).toBe(true);
      expect(replay.receivedAt).toEqual(originalNeedAt!);
      authenticatedSources.clear();
      connection.close();
      connection = authenticate(configuration, values.pair.privateKey).connection;
      const restarted = snapshot(configuration.serverHello.hostUid, connection, uid("req", 901));
      expect(restarted?.observedSessions[0]?.freshness).toBe(ObservationFreshness.UNKNOWN);
      values.authorization.deniedLevels.add(GrantLevelValue.READ);
      connection.close();
      connection = authenticate(configuration, values.pair.privateKey).connection;
      // Denial is checked while the durable observation is still active.
      expect(snapshot(configuration.serverHello.hostUid, connection, uid("req", 902))).toBeUndefined();
      values.authorization.deniedLevels.delete(GrantLevelValue.READ);
      store.revokeSource(source.observationSourceUid);
      connection.close();
      connection = authenticate(configuration, values.pair.privateKey).connection;
      expect(snapshot(configuration.serverHello.hostUid, connection, uid("req", 903))?.observedSessions).toEqual([]);
    } finally {
      connection.close();
      store.close();
      values.repository.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
