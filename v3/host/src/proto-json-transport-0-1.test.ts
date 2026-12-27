import { describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  rmSync,
} from "node:fs";
import {
  tmpdir,
} from "node:os";
import {
  join,
} from "node:path";
import {
  clone,
  create,
  fromJsonString,
} from "@bufbuild/protobuf";
import {
  anyPack,
  anyUnpack,
  DurationSchema,
} from "@bufbuild/protobuf/wkt";
import {
  ContentPartSchema,
  DispatchStatus,
  SpaceLedgerEventSchema,
  TextPartSchema,
  ThreadSchema,
  ThreadUpdatedSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  CancelTurnRequestSchema,
  CancelTurnResponseSchema,
  CreateDispatchRequestSchema,
  CreateDispatchResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  FrameSchema,
} from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  CreateSpaceResponseSchema,
  GetSpaceRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  RequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  StreamRefSchema,
  StreamSelectorSchema,
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import type {
  RequestDispatcher,
} from "./proto-json-transport.ts";
import {
  ProtoJsonHostSession,
} from "./proto-json-transport.ts";
import {
  createTransportTestFixture,
  TRANSPORT_TEST_DATE,
  transportTestTimestamp,
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  DurableHostRouter,
} from "./host-router.ts";
import {
  HostWorkerExecutionCoordinator,
} from "./host-worker-execution-coordinator.ts";
import {
  HostWorkerTurnCancellationController,
} from "./host-worker-turn-cancellation.ts";
import {
  ManualTimers,
  ManualWorkerDeadlineScheduler,
  MemorySocket,
  RecoveryCancellationRelay,
  RunningCancellationRelay,
  authenticate,
  createSpaceRequest,
  encodeFrame,
  flushTasks,
  frameUid,
  inboundFrame,
  issueRunningCancellationLease,
  registry,
  requestUid,
  sessionHarness,
} from "./proto-json-transport-helpers.ts";

describe("ProtoJsonHostSession lossless delivery", () => {
test("cancels a consumed running Turn through the authenticated default transport", async () => {
    const fixture = createTransportTestFixture();
    const relay = new RunningCancellationRelay();
    const coordinator = new HostWorkerExecutionCoordinator(
      fixture.repository,
      relay,
    );
    const cancellation = new HostWorkerTurnCancellationController(
      fixture.repository,
      coordinator,
    );
    const router = new DurableHostRouter({
      ...fixture.configuration,
      executionCancellation: cancellation,
    });
    const socket = new MemorySocket();
    let outbound = 6_100;
    const session = new ProtoJsonHostSession({
      router,
      origin: "loopback",
      socket,
      frameUid: () => frameUid(outbound++),
      clock: () => TRANSPORT_TEST_DATE,
      reconciliationIntervalMilliseconds: 60_000,
    });
    const harness = { fixture, socket, session };
    try {
      authenticate(harness);
      session.receiveText(createSpaceRequest(20, 20, "Running cancellation"));
      await flushTasks();
      const createFrame = socket.frames().find((frame) =>
        frame.kind.case === "response" &&
        frame.kind.value.requestUid === requestUid(20));
      if (
        createFrame?.kind.case !== "response" ||
        createFrame.kind.value.result.case !== "payload"
      ) throw new Error("missing CreateSpace response");
      const space = anyUnpack(
        createFrame.kind.value.result.value,
        CreateSpaceResponseSchema,
      )!.space!;
      const agent = create(ParticipantSchema, {
        participantUid: transportTestUid("prt", 610),
        kind: ParticipantKind.HOSTED_AGENT,
        displayName: "Running Cancellation Agent",
        principalUid: transportTestUid("pri", 611),
        agentUid: transportTestUid("agt", 612),
        createdAt: transportTestTimestamp(),
      });
      fixture.repository.admitParticipant(space.spaceUid, agent);
      session.receiveText(inboundFrame(21, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: requestUid(21),
          method: "spaces.v1.ConversationService.CreateDispatch",
          payload: anyPack(CreateDispatchRequestSchema, create(CreateDispatchRequestSchema, {
            spaceUid: space.spaceUid,
            threadUid: space.defaultThreadUid,
            parts: [create(ContentPartSchema, {
              part: {
                case: "text",
                value: create(TextPartSchema, { text: "run then cancel" }),
              },
            })],
            targetParticipantUids: [agent.participantUid],
            idempotencyKey: "running-cancel-transport",
          })),
        }),
      }));
      await flushTasks();
      const dispatchFrame = socket.frames().find((frame) =>
        frame.kind.case === "response" &&
        frame.kind.value.requestUid === requestUid(21));
      if (
        dispatchFrame?.kind.case !== "response" ||
        dispatchFrame.kind.value.result.case !== "payload"
      ) throw new Error("missing CreateDispatch response");
      const dispatch = anyUnpack(
        dispatchFrame.kind.value.result.value,
        CreateDispatchResponseSchema,
      )!.dispatch!;
      const turnUid = dispatch.targets[0]!.turnUid;
      const lease = issueRunningCancellationLease(fixture, agent, dispatch);
      relay.install(lease);
      const execution = coordinator.execute(
        canonicalProtoBytes(ExecutionLeaseSchema, lease),
      );
      await relay.running;
      expect(fixture.repository.findExecutionLease(lease.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.CONSUMED);
      expect(fixture.repository.findTurnView(turnUid)?.turn).toMatchObject({
        status: TurnStatus.RUNNING,
        parts: [{
          part: {
            case: "text",
            value: { text: "retained prefix" },
          },
        }],
      });

      const stream = create(StreamRefSchema, {
        kind: StreamKind.SPACE_LEDGER,
        scopeUid: space.spaceUid,
      });
      session.receiveText(inboundFrame(22, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: requestUid(22),
          method: "spaces.v1.StreamControlService.Subscribe",
          payload: anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
            streams: [create(StreamSelectorSchema, {
              stream,
              start: { case: "fromNow", value: true },
            })],
          })),
        }),
      }));
      await flushTasks();

      session.receiveText(inboundFrame(23, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: requestUid(23),
          method: "spaces.v1.ConversationService.CancelTurn",
          payload: anyPack(CancelTurnRequestSchema, create(CancelTurnRequestSchema, {
            turnUid,
          })),
        }),
      }));
      const executionResult = await execution;
      await flushTasks();
      expect(executionResult).toMatchObject({
        outcome: "interrupted",
        generation: 1n,
        workerAcknowledged: true,
      });
      expect(relay.interruptions).toBe(1);
      expect(relay.forcedCleanups).toBe(0);
      const ordered = socket.frames().filter((frame) =>
        frame.kind.case === "response" &&
          frame.kind.value.requestUid === requestUid(23) ||
        frame.kind.case === "streamEvent");
      expect(ordered.map((frame) => frame.kind.case)).toEqual([
        "response",
        "streamEvent",
      ]);
      const responseFrame = ordered[0];
      if (
        responseFrame?.kind.case !== "response" ||
        responseFrame.kind.value.result.case !== "payload"
      ) throw new Error("missing running CancelTurn response");
      const response = anyUnpack(
        responseFrame.kind.value.result.value,
        CancelTurnResponseSchema,
      );
      expect(response?.turn).toMatchObject({
        status: TurnStatus.CANCELLED,
        parts: [{
          part: {
            case: "text",
            value: { text: "retained prefix" },
          },
        }],
      });
      expect(fixture.repository.findExecutionLease(lease.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.REVOKED);
      expect(
        fixture.repository.findExecutionLeaseInterruption(lease.executionLeaseUid)
          ?.requestingParticipantUid,
      ).toBe(transportTestUid("prt", 2));
      expect(fixture.repository.findDispatch(dispatch.dispatchUid)?.status)
        .toBe(DispatchStatus.FAILED);

      const terminalHead = fixture.repository.lastSequence(space.spaceUid);
      session.receiveText(inboundFrame(24, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: requestUid(24),
          method: "spaces.v1.ConversationService.CancelTurn",
          payload: anyPack(CancelTurnRequestSchema, create(CancelTurnRequestSchema, {
            turnUid,
          })),
        }),
      }));
      await flushTasks();
      const replayFrame = socket.frames().find((frame) =>
        frame.kind.case === "response" &&
        frame.kind.value.requestUid === requestUid(24));
      expect(replayFrame?.kind.case).toBe("response");
      expect(relay.interruptions).toBe(1);
      expect(fixture.repository.lastSequence(space.spaceUid)).toBe(terminalHead);
    } finally {
      session.socketClosed();
      fixture.cleanup();
    }
  });

test("keeps a timed-out running cancellation cutoff recoverable across Host restart", async () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-cancel-restart-"));
    const databasePath = join(directory, "host.sqlite3");
    const fixture = createTransportTestFixture({ databasePath });
    const workerScheduler = new ManualWorkerDeadlineScheduler(TRANSPORT_TEST_DATE);
    const relay = new RunningCancellationRelay(true);
    const coordinator = new HostWorkerExecutionCoordinator(
      fixture.repository,
      relay,
      { scheduler: workerScheduler, interruptionGraceMs: 100 },
    );
    const router = new DurableHostRouter({
      ...fixture.configuration,
      executionCancellation: new HostWorkerTurnCancellationController(
        fixture.repository,
        coordinator,
      ),
    });
    const timers = new ManualTimers();
    const socket = new MemorySocket();
    let outbound = 6_200;
    const session = new ProtoJsonHostSession({
      router,
      origin: "loopback",
      socket,
      frameUid: () => frameUid(outbound++),
      clock: () => TRANSPORT_TEST_DATE,
      timers,
      reconciliationIntervalMilliseconds: 60_000,
    });
    let reopened: DurableSpaceLedgerRepository | undefined;
    let replacementSession: ProtoJsonHostSession | undefined;
    try {
      authenticate({ fixture, socket, session });
      session.receiveText(createSpaceRequest(30, 30, "Cancellation restart"));
      await flushTasks();
      const createFrame = socket.frames().find((frame) =>
        frame.kind.case === "response" &&
        frame.kind.value.requestUid === requestUid(30));
      if (
        createFrame?.kind.case !== "response" ||
        createFrame.kind.value.result.case !== "payload"
      ) throw new Error("missing CreateSpace response");
      const space = anyUnpack(
        createFrame.kind.value.result.value,
        CreateSpaceResponseSchema,
      )!.space!;
      const agent = create(ParticipantSchema, {
        participantUid: transportTestUid("prt", 620),
        kind: ParticipantKind.HOSTED_AGENT,
        displayName: "Restart Cancellation Agent",
        principalUid: transportTestUid("pri", 621),
        agentUid: transportTestUid("agt", 622),
        createdAt: transportTestTimestamp(),
      });
      fixture.repository.admitParticipant(space.spaceUid, agent);
      session.receiveText(inboundFrame(31, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: requestUid(31),
          method: "spaces.v1.ConversationService.CreateDispatch",
          payload: anyPack(CreateDispatchRequestSchema, create(CreateDispatchRequestSchema, {
            spaceUid: space.spaceUid,
            threadUid: space.defaultThreadUid,
            parts: [create(ContentPartSchema, {
              part: {
                case: "text",
                value: create(TextPartSchema, { text: "survive request timeout" }),
              },
            })],
            targetParticipantUids: [agent.participantUid],
            idempotencyKey: "running-cancel-restart",
          })),
        }),
      }));
      await flushTasks();
      const dispatchFrame = socket.frames().find((frame) =>
        frame.kind.case === "response" &&
        frame.kind.value.requestUid === requestUid(31));
      if (
        dispatchFrame?.kind.case !== "response" ||
        dispatchFrame.kind.value.result.case !== "payload"
      ) throw new Error("missing CreateDispatch response");
      const dispatch = anyUnpack(
        dispatchFrame.kind.value.result.value,
        CreateDispatchResponseSchema,
      )!.dispatch!;
      const turnUid = dispatch.targets[0]!.turnUid;
      const lease = issueRunningCancellationLease(fixture, agent, dispatch);
      relay.install(lease);
      const execution = coordinator.execute(
        canonicalProtoBytes(ExecutionLeaseSchema, lease),
      );
      void execution.catch(() => {});
      await relay.running;
      const beforeCutoff = fixture.repository.lastSequence(space.spaceUid);

      const cancelFrame = fromJsonString(FrameSchema, inboundFrame(32, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: requestUid(32),
          method: "spaces.v1.ConversationService.CancelTurn",
          payload: anyPack(CancelTurnRequestSchema, create(CancelTurnRequestSchema, {
            turnUid,
          })),
        }),
      }), { registry });
      if (cancelFrame.kind.case !== "request") throw new Error("missing CancelTurn request");
      cancelFrame.kind.value.deadline = create(DurationSchema, { nanos: 1_000_000 });
      session.receiveText(encodeFrame(cancelFrame));
      await relay.interrupting;
      const pending = fixture.repository.findExecutionLeaseInterruption(
        lease.executionLeaseUid,
      );
      expect(pending).toMatchObject({
        requestingParticipantUid: transportTestUid("prt", 2),
        interruption: {
          state: ExecutionLeaseState.REVOKED,
          workerGeneration: 1n,
        },
      });
      expect(fixture.repository.findTurnView(turnUid)?.turn?.status)
        .toBe(TurnStatus.RUNNING);
      expect(fixture.repository.lastSequence(space.spaceUid)).toBe(beforeCutoff);

      timers.fireTimeout();
      await flushTasks();
      const deadlineResponses = socket.frames().filter((frame) =>
        frame.kind.case === "response" &&
        frame.kind.value.requestUid === requestUid(32)
      );
      expect(deadlineResponses).toHaveLength(1);
      expect(
        deadlineResponses[0]?.kind.case === "response" &&
          deadlineResponses[0].kind.value.result.case === "error"
          ? deadlineResponses[0].kind.value.result.value.code
          : undefined,
      ).toBe(ErrorCode.DEADLINE_EXCEEDED);

      session.socketClosed();
      fixture.repository.close();
      reopened = new DurableSpaceLedgerRepository(
        databasePath,
        () => workerScheduler.now(),
      );
      const recoveryRelay = new RecoveryCancellationRelay();
      const recovery = new HostWorkerExecutionCoordinator(
        reopened,
        recoveryRelay,
        { scheduler: workerScheduler },
      );
      expect(recovery.recoverPendingInterruptions()).toBe(1);
      expect(recovery.recoverPendingInterruptions()).toBe(0);
      workerScheduler.advanceTo(
        new Date(TRANSPORT_TEST_DATE.getTime() + 100),
      );
      await flushTasks();
      await flushTasks();
      expect(recoveryRelay.attempts).toHaveLength(1);
      expect(reopened.findTurnView(turnUid)?.turn?.status)
        .toBe(TurnStatus.CANCELLED);
      expect(reopened.findDispatch(dispatch.dispatchUid)?.status)
        .toBe(DispatchStatus.FAILED);
      expect(
        reopened.findExecutionLeaseInterruptionFinalization(
          lease.executionLeaseUid,
        )?.turn?.status,
      ).toBe(TurnStatus.CANCELLED);

      const terminalHead = reopened.lastSequence(space.spaceUid);
      const replacementRouter = new DurableHostRouter({
        ...fixture.configuration,
        repository: reopened,
        executionCancellation: new HostWorkerTurnCancellationController(
          reopened,
          recovery,
        ),
      });
      const replacementSocket = new MemorySocket();
      replacementSession = new ProtoJsonHostSession({
        router: replacementRouter,
        origin: "loopback",
        socket: replacementSocket,
        frameUid: () => frameUid(outbound++),
        clock: () => TRANSPORT_TEST_DATE,
        reconciliationIntervalMilliseconds: 60_000,
      });
      authenticate({
        fixture,
        socket: replacementSocket,
        session: replacementSession,
      });
      replacementSession.receiveText(inboundFrame(33, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: requestUid(33),
          method: "spaces.v1.ConversationService.CancelTurn",
          payload: anyPack(CancelTurnRequestSchema, create(CancelTurnRequestSchema, {
            turnUid,
          })),
        }),
      }));
      await flushTasks();
      const replayFrame = replacementSocket.frames().find((frame) =>
        frame.kind.case === "response" &&
        frame.kind.value.requestUid === requestUid(33));
      if (
        replayFrame?.kind.case !== "response" ||
        replayFrame.kind.value.result.case !== "payload"
      ) throw new Error("missing recovered CancelTurn response");
      expect(anyUnpack(
        replayFrame.kind.value.result.value,
        CancelTurnResponseSchema,
      )?.turn?.status).toBe(TurnStatus.CANCELLED);
      expect(reopened.lastSequence(space.spaceUid)).toBe(terminalHead);
      expect(recoveryRelay.attempts).toHaveLength(1);
    } finally {
      replacementSession?.socketClosed();
      session.socketClosed();
      try {
        reopened?.close();
      } catch {}
      try {
        fixture.repository.close();
      } catch {}
      rmSync(directory, { recursive: true, force: true });
    }
  });

test("holds live events behind an asynchronously delayed correlated response", async () => {
    let delayedMutation: (() => void) | undefined;
    const dispatch: RequestDispatcher = async (connection, request) => {
      const routed = connection.handleRequest(request);
      if (delayedMutation !== undefined) {
        const mutate = delayedMutation;
        delayedMutation = undefined;
        mutate();
        await Bun.sleep(10);
      }
      return routed;
    };
    const harness = sessionHarness({}, dispatch);
    try {
      authenticate(harness);
      harness.session.receiveText(createSpaceRequest(2, 2));
      await flushTasks();
      const createResponse = harness.socket.frames().find((frame) =>
        frame.kind.case === "response" && frame.kind.value.requestUid === requestUid(2));
      if (createResponse?.kind.case !== "response" || createResponse.kind.value.result.case !== "payload") {
        throw new Error("missing CreateSpace response");
      }
      const space = anyUnpack(
        createResponse.kind.value.result.value,
        CreateSpaceResponseSchema,
      )!.space!;
      const stream = create(StreamRefSchema, {
        kind: StreamKind.SPACE_LEDGER,
        scopeUid: space.spaceUid,
      });
      harness.session.receiveText(inboundFrame(3, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: requestUid(3),
          method: "spaces.v1.StreamControlService.Subscribe",
          payload: anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
            streams: [create(StreamSelectorSchema, {
              stream,
              start: { case: "fromNow", value: true },
            })],
          })),
        }),
      }));
      await flushTasks();

      delayedMutation = () => {
        const thread = harness.fixture.repository.findThread(space.defaultThreadUid)!;
        const updated = clone(ThreadSchema, thread);
        updated.title = "Committed before dispatcher resolves";
        updated.updatedAt = transportTestTimestamp(10n);
        harness.fixture.repository.append(space.spaceUid, {
          event: create(SpaceLedgerEventSchema, {
            event: {
              case: "threadUpdated",
              value: create(ThreadUpdatedSchema, { thread: updated }),
            },
          }),
        });
      };
      harness.session.receiveText(inboundFrame(4, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: requestUid(4),
          method: "spaces.v1.SpaceService.GetSpace",
          payload: anyPack(GetSpaceRequestSchema, create(GetSpaceRequestSchema, {
            spaceUid: space.spaceUid,
          })),
        }),
      }));
      await Bun.sleep(2);
      expect(harness.socket.frames().some((frame) => frame.kind.case === "streamEvent"))
        .toBe(false);
      await Bun.sleep(15);
      const ordered = harness.socket.frames().filter((frame) =>
        frame.kind.case === "response" && frame.kind.value.requestUid === requestUid(4) ||
        frame.kind.case === "streamEvent");
      expect(ordered.map((frame) => frame.kind.case)).toEqual([
        "response",
        "streamEvent",
      ]);
    } finally {
      harness.cleanup();
    }
  });

test("rewinds queued lossless events on overflow and catches up contiguously after drain", async () => {
    const harness = sessionHarness({ maxQueueEvents: 1 });
    try {
      authenticate(harness);
      harness.session.receiveText(createSpaceRequest(2, 2));
      await flushTasks();
      const result = harness.socket.frames().find((frame) =>
        frame.kind.case === "response" && frame.kind.value.requestUid === requestUid(2));
      if (result?.kind.case !== "response" || result.kind.value.result.case !== "payload") throw new Error("missing result");
      const created = anyUnpack(result.kind.value.result.value, CreateSpaceResponseSchema);
      const spaceUid = created?.space?.spaceUid;
      const threadUid = created?.space?.defaultThreadUid;
      if (spaceUid === undefined || threadUid === undefined) throw new Error("missing Space");
      const thread = harness.fixture.repository.findThread(threadUid)!;
      const updated = clone(ThreadSchema, thread);
      updated.title = "Before subscription";
      updated.updatedAt = transportTestTimestamp(3n);
      harness.fixture.repository.append(spaceUid, {
        event: create(SpaceLedgerEventSchema, {
          event: { case: "threadUpdated", value: create(ThreadUpdatedSchema, { thread: updated }) },
        }),
      });

      harness.socket.nextStatus(-1);
      harness.session.receiveText(inboundFrame(3, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: requestUid(3),
          method: "spaces.v1.StreamControlService.Subscribe",
          payload: anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
            streams: [create(StreamSelectorSchema, {
              stream: create(StreamRefSchema, { kind: StreamKind.SPACE_LEDGER, scopeUid: spaceUid }),
              start: { case: "fromEarliest", value: true },
            })],
          })),
        }),
      }));
      await flushTasks();
      expect(harness.socket.frames().filter((frame) => frame.kind.case === "streamEvent")).toHaveLength(0);
      harness.session.drain();
      await flushTasks();
      const sequences = harness.socket.frames().filter((frame) => frame.kind.case === "streamEvent")
        .map((frame) => frame.kind.case === "streamEvent" ? frame.kind.value.seq : 0n);
      expect(sequences).toEqual([1n, 2n]);
    } finally {
      harness.cleanup();
    }
  });

test("purges queued stream events before an UnsubscribeResponse", async () => {
    const harness = sessionHarness();
    try {
      authenticate(harness);
      harness.session.receiveText(createSpaceRequest(2, 2));
      await flushTasks();
      const result = harness.socket.frames().find((frame) =>
        frame.kind.case === "response" && frame.kind.value.requestUid === requestUid(2));
      if (result?.kind.case !== "response" || result.kind.value.result.case !== "payload") throw new Error("missing result");
      const created = anyUnpack(result.kind.value.result.value, CreateSpaceResponseSchema);
      const spaceUid = created?.space?.spaceUid;
      if (spaceUid === undefined) throw new Error("missing Space");
      const stream = create(StreamRefSchema, {
        kind: StreamKind.SPACE_LEDGER,
        scopeUid: spaceUid,
      });

      harness.socket.nextStatus(-1);
      harness.session.receiveText(inboundFrame(3, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: requestUid(3),
          method: "spaces.v1.StreamControlService.Subscribe",
          payload: anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
            streams: [create(StreamSelectorSchema, {
              stream,
              start: { case: "fromEarliest", value: true },
            })],
          })),
        }),
      }));
      await flushTasks();
      expect(harness.socket.frames().some((frame) => frame.kind.case === "streamEvent"))
        .toBe(false);

      harness.session.receiveText(inboundFrame(4, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: requestUid(4),
          method: "spaces.v1.StreamControlService.Unsubscribe",
          payload: anyPack(UnsubscribeRequestSchema, create(UnsubscribeRequestSchema, {
            streams: [stream],
          })),
        }),
      }));
      await flushTasks();
      harness.session.drain();
      await flushTasks();
      const tail = harness.socket.frames().filter((frame) =>
        frame.kind.case === "streamEvent" ||
        frame.kind.case === "response" && frame.kind.value.requestUid === requestUid(4));
      expect(tail.map((frame) => frame.kind.case)).toEqual(["response"]);
    } finally {
      harness.cleanup();
    }
  });
});
