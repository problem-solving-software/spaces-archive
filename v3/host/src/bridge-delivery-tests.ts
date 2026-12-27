import { create, fromBinary } from "@bufbuild/protobuf";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DeleteBridgeRequestSchema,
  UpdateBridgeRequestSchema,
  BridgeDeliveryResultSchema,
  ReportBridgeDeliveryResultRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  BridgeDestinationSchema,
  BridgeFilterSchema,
  BridgeState,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import { StreamKind } from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import { StreamRefSchema } from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  BridgeDeliveryCoordinator,
  BridgeValidationError,
  DurableBridgeService,
} from "./bridge-service.ts";
import { BridgeWorkerExecutionCoordinator } from "./bridge-worker-execution-coordinator.ts";
import {
  DurableLedgerBridgeEventSource,
  DurableLedgerBridgeLifecycleEventSink,
} from "./durable-ledger-bridge-source.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import {
  actor,
  Authority,
  boardEvent,
  type BoundBridgeExecutor,
  bridgeFixture,
  cleanup,
  CompletingBridgeRelay,
  createLedgerSpace,
  createRequest,
  event,
  loopbackReceiver,
  testLeaseIssuer,
  TestClock,
  timestampMillis,
  uid,
  Worker,
} from "./bridge-service-test-support.ts";

describe("P5 durable outbound event bridge delivery", () => {
  test("delivers in order, retries the same identity/body, and resumes its cursor after restart", async () => {
    const receiver = loopbackReceiver([503, 204, 204]);
    cleanup.push(() => receiver.stop());
    const fixture = bridgeFixture({ worker: receiver.worker });
    const bridge = fixture.service.createBridge(actor, createRequest("deliver")).bridge!;
    fixture.source.append(event(1n));

    let coordinator = fixture.coordinator();
    coordinator.start();
    await coordinator.runOnce();
    expect(receiver.requests).toHaveLength(1);
    const parked = fixture.service.getBridge(actor, bridge.bridgeUid);
    expect(parked.consecutiveFailureCount).toBe(1);
    expect(parked.acknowledgedSeq).toBeUndefined();

    fixture.clock.advance(100);
    await coordinator.runOnce();
    expect(receiver.requests).toHaveLength(2);
    expect(receiver.requests[1]!.headers.get("idempotency-key"))
      .toBe(receiver.requests[0]!.headers.get("idempotency-key"));
    expect(receiver.requests[1]!.body).toBe(receiver.requests[0]!.body);
    expect(fixture.service.getBridge(actor, bridge.bridgeUid).acknowledgedSeq).toBe(1n);
    await coordinator.stop();

    fixture.reopen();
    fixture.source.append(event(2n));
    coordinator = fixture.coordinator();
    coordinator.start();
    await coordinator.runOnce();
    await coordinator.stop();
    expect(receiver.requests).toHaveLength(3);
    expect(JSON.parse(receiver.requests[2]!.body).seq).toBe("2");
    expect(fixture.service.getBridge(actor, bridge.bridgeUid).acknowledgedSeq).toBe(2n);
    expect(coordinator.activeDeliveryCount).toBe(0);
  });

  test("an unavailable source degrades its Bridge without aborting delivery for other Bridges", async () => {
    const fixture = bridgeFixture();
    const unavailable = fixture.service.createBridge(
      actor,
      createRequest("archive-source"),
    ).bridge!;
    const healthy = fixture.service.createBridge(
      actor,
      createRequest("healthy-source"),
    ).bridge!;
    fixture.source.append(event(1n));
    fixture.source.failNextBoundary = true;

    const coordinator = fixture.coordinator();
    coordinator.start();
    await coordinator.runOnce();
    await coordinator.stop();

    expect(fixture.service.getBridge(actor, unavailable.bridgeUid).state)
      .toBe(BridgeState.DEGRADED);
    expect(fixture.service.getBridge(actor, healthy.bridgeUid).acknowledgedSeq).toBe(1n);
    expect(fixture.worker.invocations).toHaveLength(1);
    const terminalEvent = fixture.lifecycle.events
      .map(boardEvent)
      .find((item) =>
        item.case === "bridgeDeliveryStateChanged" &&
        item.value.bridgeUid === unavailable.bridgeUid
      );
    expect(terminalEvent?.case).toBe("bridgeDeliveryStateChanged");
    if (terminalEvent?.case !== "bridgeDeliveryStateChanged") {
      throw new Error("expected unavailable-source lifecycle event");
    }
    expect(terminalEvent.value.resultRef).toBe("source_gap");
  });

  test.each([
    [StreamKind.SPACE_LEDGER, uid("spc", 301)],
    [StreamKind.BOARD_EVENTS, uid("spc", 302)],
    [StreamKind.MEMORY_EVENTS, uid("spc", 303)],
    [StreamKind.GRANT_AUDIT, uid("host", 304)],
    [StreamKind.TRANSFER, uid("trf", 305)],
  ])("fences runtime unavailability for lossless source kind %s", (kind, scopeUid) => {
    const fixture = bridgeFixture();
    const request = createRequest(`runtime-unavailable-${kind}`);
    request.bridge!.source = create(StreamRefSchema, { scopeUid, kind });
    const bridge = fixture.service.createBridge(actor, request).bridge!;
    fixture.source.failNextBoundary = true;

    const prepared = fixture.service.prepareDelivery(bridge.bridgeUid);
    expect(prepared.case).toBe("gap");
    if (prepared.case !== "gap") throw new Error("expected unavailable source gap");
    expect(fixture.service.degradeForGap(prepared.bridge)).toBe(true);
    expect(fixture.service.getBridge(actor, bridge.bridgeUid).state).toBe(BridgeState.DEGRADED);
  });

  test("archiving a source Space durably fences its Bridge while another Bridge keeps delivering", async () => {
    const directory = mkdtempSync(join(tmpdir(), "spaces-bridge-archive-"));
    const repository = new DurableSpaceLedgerRepository(
      join(directory, "ledger.sqlite"),
      () => new Date("2026-07-22T12:00:00.000Z"),
    );
    const sourceSpaceUid = uid("spc", 201);
    const controllingSpaceUid = uid("spc", 202);
    const sourceParticipantUid = uid("prt", 201);
    createLedgerSpace(
      repository,
      sourceSpaceUid,
      sourceParticipantUid,
      uid("pri", 201),
      uid("thr", 201),
    );
    createLedgerSpace(
      repository,
      controllingSpaceUid,
      actor.participantUid,
      actor.principalUid,
      uid("thr", 202),
    );
    const clock = new TestClock();
    const worker = new Worker([]);
    const service = new DurableBridgeService(join(directory, "bridges.sqlite"), {
      source: new DurableLedgerBridgeEventSource(repository),
      authority: new Authority(),
      clock: () => clock.now(),
      allocateBridgeUid: (() => {
        let value = 210;
        return () => uid("brg", value++);
      })(),
      cursorKey: new Uint8Array(32).fill(7),
      leaseIssuer: testLeaseIssuer(clock),
      lifecycleEvents: new DurableLedgerBridgeLifecycleEventSink(repository),
      limits: {
        maxPageSize: 100,
        maxBridgesPerSpace: 32,
        maxFilterValues: 32,
        maxPayloadBytes: 1_048_576,
        maxCommandTimeoutMs: 60_000,
        backoffInitialMs: 100,
        backoffMaxMs: 400,
      },
    });
    worker.bind(service);
    cleanup.push(() => {
      service.close();
      repository.close();
      rmSync(directory, { recursive: true, force: true });
    });

    const archivedSourceRequest = createRequest("archived-space-source");
    archivedSourceRequest.bridge!.spaceUid = controllingSpaceUid;
    archivedSourceRequest.bridge!.source = create(StreamRefSchema, {
      scopeUid: sourceSpaceUid,
      kind: StreamKind.BOARD_EVENTS,
    });
    const archivedSource = service.createBridge(actor, archivedSourceRequest).bridge!;
    const healthyRequest = createRequest("healthy-space-source");
    healthyRequest.bridge!.spaceUid = controllingSpaceUid;
    healthyRequest.bridge!.source = create(StreamRefSchema, {
      scopeUid: controllingSpaceUid,
      kind: StreamKind.BOARD_EVENTS,
    });
    const healthy = service.createBridge(actor, healthyRequest).bridge!;

    repository.updateSpace(
      sourceSpaceUid,
      { archive: true },
      sourceParticipantUid,
      new Date("2026-07-22T12:01:00.000Z"),
    );
    const coordinator = new BridgeDeliveryCoordinator(service, worker, {
      clock: () => clock.now(),
    });
    coordinator.start();
    await coordinator.runOnce();
    await coordinator.stop();

    expect(service.getBridge(actor, archivedSource.bridgeUid).state).toBe(BridgeState.DEGRADED);
    expect(service.getBridge(actor, healthy.bridgeUid).acknowledgedSeq).toBeGreaterThan(0n);
    expect(worker.invocations.length).toBeGreaterThan(0);
    const lifecycle = repository.replayBoardPage(controllingSpaceUid, 1n, 20)
      .map(boardEvent)
      .find((item) =>
        item.case === "bridgeDeliveryStateChanged" &&
        item.value.bridgeUid === archivedSource.bridgeUid
      );
    expect(lifecycle?.case).toBe("bridgeDeliveryStateChanged");
    if (lifecycle?.case !== "bridgeDeliveryStateChanged") {
      throw new Error("expected archived-source lifecycle event");
    }
    expect(lifecycle.value.resultRef).toBe("source_gap");
  });

  test("only a digest-bound consumed-lease completion advances the cursor and exact replay is inert", () => {
    const fixture = bridgeFixture();
    const bridge = fixture.service.createBridge(actor, createRequest("authenticated-completion")).bridge!;
    fixture.source.append(event(1n));
    const prepared = fixture.service.prepareDelivery(bridge.bridgeUid);
    if (prepared.case !== "delivery") throw new Error("expected delivery");
    const lease = fromBinary(ExecutionLeaseSchema, prepared.executionLeaseFrame);
    const consumed = fixture.service.consumeExecutionLease({
      $typeName: "spaces.v1.ConsumeExecutionLeaseRequest",
      executionLeaseUid: lease.executionLeaseUid,
      workerRef: lease.workerRef,
      nonce: lease.nonce,
      hostSignature: lease.hostSignature,
    });
    const invocation = consumed.bridgeDeliveryInvocation!;
    const result = create(BridgeDeliveryResultSchema, { acknowledged: true, httpStatus: 204 });
    const completion = create(ReportBridgeDeliveryResultRequestSchema, {
      executionLeaseUid: lease.executionLeaseUid,
      bridgeUid: invocation.bridgeUid,
      source: invocation.source,
      seq: invocation.seq,
      result,
      idempotencyKey: `complete:${lease.executionLeaseUid}`,
      resultSha256: createHash("sha256")
        .update(canonicalProtoBytes(BridgeDeliveryResultSchema, result)).digest(),
    });

    expect(() => fixture.service.reportBridgeDeliveryResult(create(
      ReportBridgeDeliveryResultRequestSchema,
      { ...completion, resultSha256: new Uint8Array(32) },
    ))).toThrow(BridgeValidationError);
    expect(fixture.service.getBridge(actor, bridge.bridgeUid).acknowledgedSeq).toBeUndefined();
    expect(fixture.service.findExecutionLease(lease.executionLeaseUid)?.state)
      .toBe(ExecutionLeaseState.CONSUMED);
    expect(() => fixture.service.reportBridgeDeliveryResult(create(
      ReportBridgeDeliveryResultRequestSchema,
      { ...completion, bridgeUid: uid("brg", 999) },
    ))).toThrow(BridgeValidationError);
    expect(() => fixture.service.reportBridgeDeliveryResult(create(
      ReportBridgeDeliveryResultRequestSchema,
      { ...completion, idempotencyKey: "wrong-completion-key" },
    ))).toThrow(BridgeValidationError);
    expect(fixture.service.getBridge(actor, bridge.bridgeUid).acknowledgedSeq).toBeUndefined();

    const committed = fixture.service.reportBridgeDeliveryResult(completion);
    expect(committed.bridge?.acknowledgedSeq).toBe(1n);
    expect(fixture.service.findExecutionLease(lease.executionLeaseUid)?.state)
      .toBe(ExecutionLeaseState.COMPLETED);
    fixture.reopen();
    expect(fixture.service.reportBridgeDeliveryResult(completion)).toEqual(committed);
    expect(fixture.service.getBridge(actor, bridge.bridgeUid).acknowledgedSeq).toBe(1n);

    const changed = create(ReportBridgeDeliveryResultRequestSchema, {
      ...completion,
      result: create(BridgeDeliveryResultSchema, { acknowledged: false, httpStatus: 503 }),
    });
    changed.resultSha256 = createHash("sha256")
      .update(canonicalProtoBytes(BridgeDeliveryResultSchema, changed.result!)).digest();
    expect(() => fixture.service.reportBridgeDeliveryResult(changed))
      .toThrow(BridgeValidationError);
    expect(fixture.service.getBridge(actor, bridge.bridgeUid).acknowledgedSeq).toBe(1n);
  });

  test("restart after consumed-lease loss retries the same delivery identity without skipping", async () => {
    class CrashAfterEffect implements BoundBridgeExecutor {
      service: DurableBridgeService | undefined;
      readonly identities: string[] = [];
      crash = true;
      bind(service: DurableBridgeService) { this.service = service; }
      async executeLease(frame: Uint8Array) {
        const lease = fromBinary(ExecutionLeaseSchema, frame);
        const invocation = this.service!.consumeExecutionLease({
          $typeName: "spaces.v1.ConsumeExecutionLeaseRequest",
          executionLeaseUid: lease.executionLeaseUid,
          workerRef: lease.workerRef,
          nonce: lease.nonce,
          hostSignature: lease.hostSignature,
        }).bridgeDeliveryInvocation!;
        this.identities.push(invocation.idempotencyKey);
        if (this.crash) {
          this.crash = false;
          throw new Error("lost after destination effect");
        }
        const result = create(BridgeDeliveryResultSchema, { acknowledged: true, httpStatus: 204 });
        this.service!.reportBridgeDeliveryResult(create(ReportBridgeDeliveryResultRequestSchema, {
          executionLeaseUid: lease.executionLeaseUid,
          bridgeUid: invocation.bridgeUid,
          source: invocation.source,
          seq: invocation.seq,
          result,
          idempotencyKey: `complete:${lease.executionLeaseUid}`,
          resultSha256: createHash("sha256")
            .update(canonicalProtoBytes(BridgeDeliveryResultSchema, result)).digest(),
        }));
      }
    }
    const worker = new CrashAfterEffect();
    const fixture = bridgeFixture({ worker });
    const bridge = fixture.service.createBridge(actor, createRequest("consumed-restart")).bridge!;
    fixture.source.append(event(1n));
    const prepared = fixture.service.prepareDelivery(bridge.bridgeUid);
    if (prepared.case !== "delivery") throw new Error("expected delivery");
    const firstLease = fromBinary(ExecutionLeaseSchema, prepared.executionLeaseFrame);
    const firstInvocation = fixture.service.consumeExecutionLease({
      $typeName: "spaces.v1.ConsumeExecutionLeaseRequest",
      executionLeaseUid: firstLease.executionLeaseUid,
      workerRef: firstLease.workerRef,
      nonce: firstLease.nonce,
      hostSignature: firstLease.hostSignature,
    }).bridgeDeliveryInvocation!;
    worker.identities.push(firstInvocation.idempotencyKey);
    worker.crash = false;
    expect(fixture.service.getBridge(actor, bridge.bridgeUid).acknowledgedSeq).toBeUndefined();

    fixture.reopen();
    const coordinator = fixture.coordinator();
    coordinator.start();
    await coordinator.runOnce();
    await coordinator.stop();
    expect(worker.identities).toHaveLength(2);
    expect(new Set(worker.identities).size).toBe(1);
    expect(fixture.service.getBridge(actor, bridge.bridgeUid).acknowledgedSeq).toBe(1n);
  });

  test("authenticated WorkerRelay completion survives a lost terminal ack without redelivery", async () => {
    const fixture = bridgeFixture();
    const bridge = fixture.service.createBridge(actor, createRequest("relay-lost-ack")).bridge!;
    fixture.source.append(event(1n));
    const relay = new CompletingBridgeRelay(true);
    let coordinator = new BridgeDeliveryCoordinator(
      fixture.service,
      new BridgeWorkerExecutionCoordinator(fixture.service, relay),
    );
    coordinator.start();
    await coordinator.runOnce();
    await coordinator.stop();
    expect(relay.starts).toBe(1);
    expect(relay.finishes).toBe(1);
    expect(relay.aborts).toBe(1);
    expect(fixture.service.getBridge(actor, bridge.bridgeUid).acknowledgedSeq).toBe(1n);

    fixture.reopen();
    coordinator = new BridgeDeliveryCoordinator(
      fixture.service,
      new BridgeWorkerExecutionCoordinator(fixture.service, new CompletingBridgeRelay(false)),
    );
    coordinator.start();
    await coordinator.runOnce();
    await coordinator.stop();
    expect(fixture.service.getBridge(actor, bridge.bridgeUid).acknowledgedSeq).toBe(1n);
  });

  test("Worker generations are durable and never reused when an issued start is recovered", () => {
    const fixture = bridgeFixture();
    const bridge = fixture.service.createBridge(actor, createRequest("durable-generation")).bridge!;
    fixture.source.append(event(1n));
    const first = fixture.service.prepareDelivery(bridge.bridgeUid);
    if (first.case !== "delivery") throw new Error("expected delivery");
    const firstLease = fromBinary(ExecutionLeaseSchema, first.executionLeaseFrame);
    expect(fixture.service.allocateWorkerGeneration(firstLease.executionLeaseUid)).toBe(1n);

    fixture.reopen();
    const recovered = fixture.service.prepareDelivery(bridge.bridgeUid);
    if (recovered.case !== "delivery") throw new Error("expected recovered delivery");
    const recoveredLease = fromBinary(ExecutionLeaseSchema, recovered.executionLeaseFrame);
    expect(recoveredLease.executionLeaseUid).not.toBe(firstLease.executionLeaseUid);
    expect(fixture.service.findExecutionLease(firstLease.executionLeaseUid)?.state)
      .toBe(ExecutionLeaseState.REVOKED);
    expect(fixture.service.allocateWorkerGeneration(recoveredLease.executionLeaseUid)).toBe(2n);
  });

  test("parks persistent destination failure with capped durable backoff and never drops", async () => {
    const fixture = bridgeFixture({ workerStatuses: [503, 503, 503, 503] });
    const bridge = fixture.service.createBridge(actor, createRequest("parking")).bridge!;
    fixture.source.append(event(1n));
    let coordinator = fixture.coordinator();
    coordinator.start();

    for (const [index, expectedDelay] of [100, 200, 400, 400].entries()) {
      await coordinator.runOnce();
      const parked = fixture.service.getBridge(actor, bridge.bridgeUid);
      expect(parked.acknowledgedSeq).toBeUndefined();
      expect(timestampMillis(parked.retryNotBeforeAt!)).toBe(fixture.clock.now().getTime() + expectedDelay);
      if (index === 0) {
        await coordinator.stop();
        fixture.reopen();
        const recovered = fixture.service.getBridge(actor, bridge.bridgeUid);
        expect(recovered.consecutiveFailureCount).toBe(1);
        expect(recovered.retryNotBeforeAt).toEqual(parked.retryNotBeforeAt);
        coordinator = fixture.coordinator();
        coordinator.start();
      }
      fixture.clock.advance(expectedDelay);
    }
    await coordinator.stop();
    expect(fixture.worker.invocations).toHaveLength(4);
    expect(new Set(fixture.worker.invocations.map((item) => item.idempotencyKey)).size).toBe(1);
  });

  test("a configuration update clears retry state derived from the prior destination", async () => {
    const fixture = bridgeFixture({ workerStatuses: [503] });
    const bridge = fixture.service.createBridge(actor, createRequest("stale-destination")).bridge!;
    fixture.source.append(event(1n));
    const coordinator = fixture.coordinator();
    coordinator.start();
    await coordinator.runOnce();
    await coordinator.stop();
    expect(fixture.service.listDeliverableBridges()).toEqual([]);

    const replacement = createRequest("unused", "replacement-destination").bridge!;
    replacement.destination = create(BridgeDestinationSchema, {
      destination: {
        case: "webhook",
        value: { httpsUrl: "https://replacement.invalid/events" },
      },
    });
    const updated = fixture.service.updateBridge(actor, create(UpdateBridgeRequestSchema, {
      bridgeUid: bridge.bridgeUid,
      bridge: replacement,
      idempotencyKey: "replace-destination",
      expectedRevisionCount: bridge.revisionCount,
    })).bridge!;

    expect(updated.consecutiveFailureCount).toBe(0);
    expect(updated.retryNotBeforeAt).toBeUndefined();
    expect(fixture.service.listDeliverableBridges().map(({ bridgeUid }) => bridgeUid))
      .toEqual([bridge.bridgeUid]);
  });

  test("filtered events advance locally, source gaps degrade, and delete aborts an in-flight Worker", async () => {
    const fixture = bridgeFixture();
    const filteredRequest = createRequest("filtered");
    filteredRequest.bridge!.filter = create(BridgeFilterSchema, {
      participantUids: [uid("prt", 99)],
    });
    const filtered = fixture.service.createBridge(actor, filteredRequest).bridge!;
    fixture.source.append(event(1n));
    let coordinator = fixture.coordinator();
    coordinator.start();
    await coordinator.runOnce();
    await coordinator.stop();
    expect(fixture.worker.invocations).toHaveLength(0);
    expect(fixture.service.getBridge(actor, filtered.bridgeUid).acknowledgedSeq).toBe(1n);

    fixture.source.floor = 3n;
    coordinator = fixture.coordinator();
    coordinator.start();
    await coordinator.runOnce();
    await coordinator.stop();
    expect(fixture.service.getBridge(actor, filtered.bridgeUid).state).toBe(BridgeState.DEGRADED);
    expect(fixture.service.getBridge(actor, filtered.bridgeUid).acknowledgedSeq).toBe(1n);

    const blocking = bridgeFixture({ blockingWorker: true });
    const active = blocking.service.createBridge(actor, createRequest("delete-active")).bridge!;
    blocking.source.append(event(1n));
    const activeCoordinator = blocking.coordinator();
    activeCoordinator.start();
    const delivery = activeCoordinator.runOnce();
    await blocking.worker.started;
    blocking.service.deleteBridge(actor, create(DeleteBridgeRequestSchema, {
      bridgeUid: active.bridgeUid,
      idempotencyKey: "delete-active",
      expectedRevisionCount: 1n,
    }));
    activeCoordinator.wake();
    await delivery;
    await activeCoordinator.stop();
    expect(blocking.worker.aborted).toBe(true);
    expect(activeCoordinator.activeDeliveryCount).toBe(0);
  });
});
