import { clone } from "@bufbuild/protobuf";
import { TurnSchema, TurnStatus, SpaceLedgerEventSchema, DispatchStatus } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { anyUnpack } from "@bufbuild/protobuf/wkt";
import { CreateDispatchRequestSchema, CreateDispatchResponseSchema, RegenerateTurnRequestSchema, RegenerateTurnResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import { CreateSpaceResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { admitHostedAgent, authenticate, createSpaceRequest, databasePath, fixture, request, successPayload, uid, timestamp } from "./host-router-helpers.ts";

test("advertised model choice survives durable replay and different choice conflicts", () => {
  const path = databasePath();
  const values = fixture(path);
  let selectedRequest;
  let dispatchUid = "";
  try {
    const configuration = { ...values.configuration, admitDispatchModel: (model: string) => model === "model.selected" };
    const connection = authenticate(configuration, values.pair.privateKey).connection;
    const space = anyUnpack(successPayload(connection.handleRequest(createSpaceRequest(uid("req", 700)))), CreateSpaceResponseSchema)!.space!;
    const target = admitHostedAgent(values.repository, space.spaceUid, 701);
    const input = create(CreateDispatchRequestSchema, {
      spaceUid: space.spaceUid, threadUid: space.defaultThreadUid,
      targetParticipantUids: [target.participantUid], idempotencyKey: "selected",
      parts: [{ part: { case: "text", value: { text: "hello" } } }],
      executionOverrides: { modelRef: "model.selected" },
    });
    selectedRequest = request(uid("req", 702), "spaces.v1.ConversationService.CreateDispatch", CreateDispatchRequestSchema, input);
    const result = anyUnpack(successPayload(connection.handleRequest(selectedRequest)), CreateDispatchResponseSchema)!;
    expect(result.dispatch?.requestedModelRef).toBe("model.selected");
    dispatchUid = result.dispatch!.dispatchUid;
    input.executionOverrides!.modelRef = "model.changed";
    const conflict = connection.handleRequest(request(uid("req", 703), selectedRequest.method, CreateDispatchRequestSchema, input));
    expect(conflict.response.result.case).toBe("error");
    if (conflict.response.result.case === "error") expect(conflict.response.result.value.code).toBe(ErrorCode.INVALID_ARGUMENT);
  } finally { values.repository.close(); }
  const reopened = fixture(path);
  try {
    const connection = authenticate(reopened.configuration, reopened.pair.privateKey).connection;
    const replay = anyUnpack(successPayload(connection.handleRequest(selectedRequest!)), CreateDispatchResponseSchema)!;
    expect(replay.dispatch?.dispatchUid).toBe(dispatchUid);
    expect(reopened.repository.findDispatch(dispatchUid)?.requestedModelRef).toBe("model.selected");
  } finally { reopened.repository.close(); }
});

test("explicit model requires targets and admission; unsupported override fields remain refused", () => {
  const values = fixture(databasePath());
  try {
    const connection = authenticate({ ...values.configuration, admitDispatchModel: (model: string) => model === "model.selected" }, values.pair.privateKey).connection;
    const space = anyUnpack(successPayload(connection.handleRequest(createSpaceRequest(uid("req", 720)))), CreateSpaceResponseSchema)!.space!;
    const target = admitHostedAgent(values.repository, space.spaceUid, 721);
    for (const [index, overrides, targets] of [
      [0, { modelRef: "model.unknown" }, [target.participantUid]],
      [1, { modelRef: "model.selected" }, []],
      [2, { modelRef: "model.selected", harnessRef: "other" }, [target.participantUid]],
      [3, { modelRef: "" }, [target.participantUid]],
      [4, { modelRef: "model.selected", reasoningEffortRef: "high" }, [target.participantUid]],
      [5, { modelRef: "model.selected", executionProfile: 1 }, [target.participantUid]],
    ] as const) {
      const result = connection.handleRequest(request(uid("req", 730 + index), "spaces.v1.ConversationService.CreateDispatch", CreateDispatchRequestSchema,
        create(CreateDispatchRequestSchema, { spaceUid: space.spaceUid, threadUid: space.defaultThreadUid, idempotencyKey: `refused-${index}`, targetParticipantUids: [...targets], executionOverrides: overrides, parts: [{ part: { case: "text", value: { text: "hello" } } }] })));
      expect(result.response.result.case).toBe("error");
    }
    expect(values.repository.snapshot(space.spaceUid).dispatches).toHaveLength(0);
  } finally { values.repository.close(); }
});

test("admitted effort travels through CreateDispatch while an unknown effort is refused", () => {
  const values = fixture(databasePath());
  try {
    const configuration = {
      ...values.configuration,
      admitDispatchModel: (model: string, _targets: readonly unknown[], effort?: string) =>
        model === "model.selected" && (effort === undefined || effort === "high"),
    };
    const connection = authenticate(configuration, values.pair.privateKey).connection;
    const space = anyUnpack(successPayload(connection.handleRequest(createSpaceRequest(uid("req", 740)))), CreateSpaceResponseSchema)!.space!;
    const target = admitHostedAgent(values.repository, space.spaceUid, 741);
    const createRequest = (idempotencyKey: string, effort: string) => connection.handleRequest(request(
      uid("req", idempotencyKey === "admitted" ? 742 : 743),
      "spaces.v1.ConversationService.CreateDispatch",
      CreateDispatchRequestSchema,
      create(CreateDispatchRequestSchema, {
        spaceUid: space.spaceUid, threadUid: space.defaultThreadUid,
        targetParticipantUids: [target.participantUid], idempotencyKey,
        executionOverrides: { modelRef: "model.selected", reasoningEffortRef: effort },
        parts: [{ part: { case: "text", value: { text: "hello" } } }],
      }),
    ));
    const admitted = anyUnpack(successPayload(createRequest("admitted", "high")), CreateDispatchResponseSchema)!;
    expect(admitted.dispatch?.requestedReasoningEffortRef).toBe("high");
    expect(createRequest("unknown", "unknown").response.result.case).toBe("error");
  } finally {
    values.repository.close();
  }
});


test("regeneration inherits selected model and revalidates an explicit replacement", () => {
  const values = fixture(databasePath());
  try {
    const connection = authenticate({ ...values.configuration, admitDispatchModel: (model: string) => ["model.first", "model.next"].includes(model) }, values.pair.privateKey).connection;
    const space = anyUnpack(successPayload(connection.handleRequest(createSpaceRequest(uid("req", 750)))), CreateSpaceResponseSchema)!.space!;
    const target = admitHostedAgent(values.repository, space.spaceUid, 751);
    const created = anyUnpack(successPayload(connection.handleRequest(request(uid("req", 752), "spaces.v1.ConversationService.CreateDispatch", CreateDispatchRequestSchema,
      create(CreateDispatchRequestSchema, { spaceUid: space.spaceUid, threadUid: space.defaultThreadUid, idempotencyKey: "original", targetParticipantUids: [target.participantUid], executionOverrides: { modelRef: "model.first" }, parts: [{ part: { case: "text", value: { text: "hello" } } }] })))), CreateDispatchResponseSchema)!.dispatch!;
    const turn = clone(TurnSchema, values.repository.findTurnView(created.targets[0]!.turnUid)!.turn!);
    turn.status = TurnStatus.RUNNING;
    turn.startedAt = timestamp(10n);
    values.repository.appendBatch(space.spaceUid, [
      { participantUid: target.participantUid, event: create(SpaceLedgerEventSchema, { event: { case: "turnStarted", value: { turn } } }) },
      { participantUid: target.participantUid, event: create(SpaceLedgerEventSchema, { event: { case: "turnCompleted", value: { turnUid: turn.turnUid, completedAt: timestamp(11n), dispatchStatusChanged: { dispatchUid: created.dispatchUid, status: DispatchStatus.COMPLETED, targets: [{ participantUid: target.participantUid, turnUid: turn.turnUid, turnStatus: TurnStatus.COMPLETED }], completedAt: timestamp(11n) } } } }) },
    ]);
    for (const [index, modelRef, expected] of [[0, undefined, "model.first"], [1, "model.next", "model.next"]] as const) {
      const result = anyUnpack(successPayload(connection.handleRequest(request(uid("req", 755 + index), "spaces.v1.ConversationService.RegenerateTurn", RegenerateTurnRequestSchema,
        create(RegenerateTurnRequestSchema, { replyToTurnUid: created.inputTurnUid, idempotencyKey: `regenerate-${index}`, ...(modelRef === undefined ? {} : { executionOverrides: { modelRef } }) })))), RegenerateTurnResponseSchema)!;
      expect(result.dispatch?.requestedModelRef).toBe(expected);
    }
  } finally { values.repository.close(); }
});
