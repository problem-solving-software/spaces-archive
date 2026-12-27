import { create } from "@bufbuild/protobuf";
import { describe, expect, test } from "bun:test";
import {
  DeleteBridgeRequestSchema,
  ListBridgesRequestSchema,
  PauseBridgeRequestSchema,
  ResumeBridgeRequestSchema,
  UpdateBridgeRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  BridgeDestinationSchema,
  BridgeFilterSchema,
  BridgeState,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import { StreamKind } from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import { StreamRefSchema } from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  BridgeGrantDeniedError,
  BridgeTransitionError,
  BridgeValidationError,
} from "./bridge-service.ts";
import {
  actor,
  autonomyUid,
  boardEvent,
  bridgeConfiguration,
  bridgeFixture,
  createRequest,
  event,
  execution,
  reduceBridgeConfigurations,
  spaceUid,
  successorAutonomyUid,
  successorExecution,
  uid,
} from "./bridge-service-test-support.ts";

describe("P5 durable outbound event bridge configuration", () => {
  test("CRUD is exact-idempotent, source-authorized, durable, paginated, and tombstoned", () => {
    const fixture = bridgeFixture();
    const created = fixture.service.createBridge(actor, createRequest("create-1"));
    expect(created.bridge?.state).toBe(BridgeState.ACTIVE);
    expect(created.bridge?.acknowledgedSeq).toBeUndefined();
    expect(created.bridge?.executionPrincipalUid).toBe(execution.principalUid);
    expect(fixture.service.createBridge(actor, createRequest("create-1"))).toEqual(created);

    expect(fixture.service.getBridge(actor, created.bridge!.bridgeUid)).toEqual(created.bridge!);
    const listed = fixture.service.listBridges(actor, create(ListBridgesRequestSchema, {
      spaceUid,
      limit: 1,
    }));
    expect(listed.bridges).toEqual([created.bridge!]);

    const updated = fixture.service.updateBridge(actor, create(UpdateBridgeRequestSchema, {
      bridgeUid: created.bridge!.bridgeUid,
      bridge: createRequest("unused", "renamed").bridge,
      idempotencyKey: "update-1",
      expectedRevisionCount: 1n,
    })).bridge!;
    expect(updated.name).toBe("renamed");
    expect(updated.revisionCount).toBe(2n);

    const paused = fixture.service.pauseBridge(actor, create(PauseBridgeRequestSchema, {
      bridgeUid: updated.bridgeUid,
      idempotencyKey: "pause-1",
      expectedRevisionCount: 2n,
    })).bridge!;
    expect(paused.state).toBe(BridgeState.PAUSED);
    const resumed = fixture.service.resumeBridge(actor, create(ResumeBridgeRequestSchema, {
      bridgeUid: paused.bridgeUid,
      idempotencyKey: "resume-1",
      expectedRevisionCount: 3n,
    })).bridge!;
    expect(resumed.state).toBe(BridgeState.ACTIVE);

    fixture.reopen();
    expect(fixture.service.getBridge(actor, resumed.bridgeUid)).toEqual(resumed);
    const deleted = fixture.service.deleteBridge(actor, create(DeleteBridgeRequestSchema, {
      bridgeUid: resumed.bridgeUid,
      idempotencyKey: "delete-1",
      expectedRevisionCount: 4n,
    })).bridge!;
    expect(deleted.state).toBe(BridgeState.TOMBSTONED);
    expect(fixture.service.listDeliverableBridges()).toEqual([]);
    expect(fixture.lifecycle.events.map((envelope) => boardEvent(envelope).case)).toEqual([
      "bridgeCreated",
      "bridgeUpdated",
      "bridgeUpdated",
      "bridgeUpdated",
      "bridgeUpdated",
    ]);
  });

  test("create replay returns the committed response after autonomy revocation", () => {
    const fixture = bridgeFixture();
    const request = createRequest("create-replay-after-revocation");
    const created = fixture.service.createBridge(actor, request);
    const authorizationCount = fixture.authority.authorizations.length;
    const sourceValidationCount = fixture.source.principals.length;

    fixture.authority.revokedAutonomyUids.add(autonomyUid);

    expect(fixture.service.createBridge(actor, request)).toEqual(created);
    expect(fixture.authority.authorizations).toHaveLength(authorizationCount);
    expect(fixture.source.principals).toHaveLength(sourceValidationCount);
  });

  test("update replay returns the committed response after autonomy revocation", () => {
    const fixture = bridgeFixture();
    const created = fixture.service.createBridge(
      actor,
      createRequest("update-replay-create"),
    ).bridge!;
    const request = create(UpdateBridgeRequestSchema, {
      bridgeUid: created.bridgeUid,
      bridge: createRequest("unused", "updated-before-revocation").bridge,
      idempotencyKey: "update-replay-after-revocation",
      expectedRevisionCount: created.revisionCount,
    });
    const updated = fixture.service.updateBridge(actor, request);
    const authorizationCount = fixture.authority.authorizations.length;
    const sourceValidationCount = fixture.source.principals.length;

    fixture.authority.revokedAutonomyUids.add(autonomyUid);

    expect(fixture.service.updateBridge(actor, request)).toEqual(updated);
    expect(fixture.authority.authorizations).toHaveLength(authorizationCount);
    expect(fixture.source.principals).toHaveLength(sourceValidationCount);
  });

  test("an autonomy successor records history and deliveries use its execution identity", async () => {
    const fixture = bridgeFixture();
    const created = fixture.service.createBridge(actor, createRequest("create-successor")).bridge!;
    const replacement = createRequest("unused", "successor").bridge!;
    replacement.autonomySessionUid = successorAutonomyUid;
    const updated = fixture.service.updateBridge(actor, create(UpdateBridgeRequestSchema, {
      bridgeUid: created.bridgeUid,
      bridge: replacement,
      idempotencyKey: "update-successor",
      expectedRevisionCount: created.revisionCount,
    })).bridge!;

    expect(updated.autonomySessionUid).toBe(successorAutonomyUid);
    expect(updated.executionPrincipalUid).toBe(successorExecution.principalUid);
    expect(updated.executionParticipantUid).toBe(successorExecution.participantUid);
    expect(updated.priorAutonomySessionUids).toEqual([autonomyUid]);

    fixture.source.append(event(1n));
    const coordinator = fixture.coordinator();
    coordinator.start();
    await coordinator.runOnce();
    await coordinator.stop();

    expect(fixture.source.principals).toContain(successorExecution.principalUid);
    expect(fixture.authority.authorizations).toContainEqual({
      action: "execute",
      principalUid: successorExecution.principalUid,
      participantUid: successorExecution.participantUid,
    });
    expect(fixture.service.getBridge(actor, created.bridgeUid).acknowledgedSeq).toBe(1n);

    const returnDraft = createRequest("unused", "returned").bridge!;
    const returned = fixture.service.updateBridge(actor, create(UpdateBridgeRequestSchema, {
      bridgeUid: created.bridgeUid,
      bridge: returnDraft,
      idempotencyKey: "update-return",
      expectedRevisionCount: updated.revisionCount,
    })).bridge!;
    expect(returned.executionPrincipalUid).toBe(execution.principalUid);
    expect(returned.executionParticipantUid).toBe(execution.participantUid);
    expect(returned.priorAutonomySessionUids).toEqual([autonomyUid, successorAutonomyUid]);
  });

  test("rejects an update draft that changes the immutable controlling Space", () => {
    const fixture = bridgeFixture();
    const created = fixture.service.createBridge(actor, createRequest("create-scope")).bridge!;
    const replacement = createRequest("unused").bridge!;
    replacement.spaceUid = uid("spc", 2);
    expect(() => fixture.service.updateBridge(actor, create(UpdateBridgeRequestSchema, {
      bridgeUid: created.bridgeUid,
      bridge: replacement,
      idempotencyKey: "update-scope",
      expectedRevisionCount: created.revisionCount,
    }))).toThrow(BridgeTransitionError);
  });

  test("board replay agrees with ListBridges and includes failure and gap lifecycle facts", async () => {
    const fixture = bridgeFixture({ workerStatuses: [503] });
    const created = fixture.service.createBridge(actor, createRequest("events-create")).bridge!;
    const updated = fixture.service.updateBridge(actor, create(UpdateBridgeRequestSchema, {
      bridgeUid: created.bridgeUid,
      bridge: createRequest("unused", "audited-events").bridge,
      idempotencyKey: "events-update",
      expectedRevisionCount: created.revisionCount,
    })).bridge!;
    fixture.source.append(event(1n));
    let coordinator = fixture.coordinator();
    coordinator.start();
    await coordinator.runOnce();
    await coordinator.stop();
    fixture.clock.advance(100);
    fixture.source.floor = 2n;
    coordinator = fixture.coordinator();
    coordinator.start();
    await coordinator.runOnce();
    await coordinator.stop();

    fixture.reopen();
    const listed = fixture.service.listBridges(actor, create(ListBridgesRequestSchema, {
      spaceUid,
      limit: 10,
    })).bridges;
    const replayed = reduceBridgeConfigurations(fixture.lifecycle.events);
    expect([...replayed.values()]).toEqual(listed.map(bridgeConfiguration));
    const deliveryEvents = fixture.lifecycle.events
      .map(boardEvent)
      .filter((event) => event.case === "bridgeDeliveryStateChanged");
    expect(deliveryEvents).toHaveLength(2);
    expect(deliveryEvents[0]!.value.resultRef).toBe("delivery_failed");
    expect(deliveryEvents[1]!.value.resultRef).toBe("source_gap");
    expect(updated.name).toBe("audited-events");
  });

  test("durable outbox publishes an interrupted lifecycle append after restart", () => {
    const fixture = bridgeFixture();
    fixture.lifecycle.failNext = true;
    const created = fixture.service.createBridge(actor, createRequest("outbox-recovery")).bridge!;
    expect(fixture.lifecycle.events).toEqual([]);
    expect(fixture.service.getBridge(actor, created.bridgeUid)).toEqual(created);

    fixture.reopen();
    expect(fixture.lifecycle.events).toHaveLength(1);
    expect(boardEvent(fixture.lifecycle.events[0]!).case).toBe("bridgeCreated");
  });

  test("denies creation without subscriber read authority and rechecks grants before effects", async () => {
    const fixture = bridgeFixture();
    fixture.authority.allowed.delete("sourceRead");
    expect(() => fixture.service.createBridge(actor, createRequest("denied")))
      .toThrow(BridgeGrantDeniedError);
    fixture.authority.allowed.add("sourceRead");
    const bridge = fixture.service.createBridge(actor, createRequest("allowed")).bridge!;
    fixture.source.append(event(1n));
    fixture.authority.allowed.delete("execute");

    const coordinator = fixture.coordinator();
    coordinator.start();
    await coordinator.drain();
    await coordinator.stop();
    expect(fixture.worker.invocations).toHaveLength(0);
    expect(fixture.service.getBridge(actor, bridge.bridgeUid).acknowledgedSeq).toBeUndefined();
    expect(coordinator.activeDeliveryCount).toBe(0);
  });

  test("rejects unsupported stream classes, HTTP destinations, and unknown selector arms", () => {
    const fixture = bridgeFixture();
    const lossy = createRequest("lossy");
    lossy.bridge!.source = create(StreamRefSchema, {
      scopeUid: uid("trm", 1),
      kind: StreamKind.TERMINAL_OUTPUT,
    });
    expect(() => fixture.service.createBridge(actor, lossy)).toThrow(BridgeValidationError);

    const insecure = createRequest("http");
    insecure.bridge!.destination = create(BridgeDestinationSchema, {
      destination: {
        case: "webhook",
        value: { httpsUrl: "http://127.0.0.1/events" },
      },
    });
    expect(() => fixture.service.createBridge(actor, insecure)).toThrow(BridgeValidationError);

    const unknown = createRequest("selector");
    unknown.bridge!.filter = create(BridgeFilterSchema, {
      eventSelectors: [{ envelopeArmNumber: 88 }],
    });
    expect(() => fixture.service.createBridge(actor, unknown)).toThrow(BridgeValidationError);
  });

  test.each([
    [StreamKind.SPACE_LEDGER, uid("spc", 91)],
    [StreamKind.BOARD_EVENTS, uid("spc", 92)],
    [StreamKind.MEMORY_EVENTS, uid("spc", 93)],
    [StreamKind.GRANT_AUDIT, uid("host", 94)],
    [StreamKind.TRANSFER, uid("trf", 95)],
  ])("rejects an unaddressable lossless source kind %s before persistence", (kind, scopeUid) => {
    const fixture = bridgeFixture();
    fixture.source.unavailable.add(`${kind}:${scopeUid}`);
    const request = createRequest(`unavailable-${kind}`);
    request.bridge!.source = create(StreamRefSchema, { scopeUid, kind });

    let failure: unknown;
    try { fixture.service.createBridge(actor, request); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(BridgeValidationError);
    expect((failure as BridgeValidationError).reason).toBe("BridgeSourceUnsupported");
    expect(fixture.service.listBridges(actor, create(ListBridgesRequestSchema, {
      spaceUid,
      limit: 10,
    })).bridges).toEqual([]);
  });

});
