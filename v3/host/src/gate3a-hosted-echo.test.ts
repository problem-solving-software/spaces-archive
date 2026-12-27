import { afterEach, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  ContentPartSchema,
  DispatchCreatedSchema,
  DispatchSchema,
  DispatchStatus,
  DispatchTargetSchema,
  SpaceLedgerEventSchema,
  TextPartSchema,
  ThreadSchema,
  ThreadStatus,
  TurnSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { AgentProviderSessionPersistence } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { AskState } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { AnswerAskRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import { Gate3AAskAnswerRegistry } from "./gate3a-ask-answer-registry.ts";
import {
  GATE3A_ECHO_PROFILE,
  GATE3A_SECOND_ECHO_PROFILE,
  installGate3AHostedAgent,
  installGate3AHostedEcho,
} from "./gate3a-hosted-echo.ts";
import {
  createTransportTestFixture,
  transportTestTimestamp,
  transportTestUid,
} from "./transport-test-fixture.ts";

const fixtures: ReturnType<typeof createTransportTestFixture>[] = [];
const tempDirectories: string[] = [];
afterEach(() => {
  fixtures.splice(0).forEach((fixture) => fixture.cleanup());
  tempDirectories.splice(0).forEach((directory) => {
    rmSync(directory, { recursive: true, force: true });
  });
});

test("hosted echo admits active spaces that predate installation", () => {
  const fixture = createTransportTestFixture();
  fixtures.push(fixture);
  const spaceUid = transportTestUid("spc", 7_490);
  const threadUid = transportTestUid("thr", 7_490);
  const owner = create(ParticipantSchema, {
    participantUid: transportTestUid("prt", 7_490),
    kind: ParticipantKind.HUMAN,
    displayName: "Owner",
    principalUid: transportTestUid("pri", 7_490),
    createdAt: transportTestTimestamp(),
  });
  fixture.repository.createSpace({
    space: create(SpaceSchema, {
      spaceUid,
      name: "Existing Echo Space",
      status: SpaceStatus.ACTIVE,
      defaultThreadUid: threadUid,
      createdByParticipantUid: owner.participantUid,
      createdAt: transportTestTimestamp(),
      updatedAt: transportTestTimestamp(),
    }),
    defaultThread: create(ThreadSchema, {
      threadUid,
      spaceUid,
      title: "Main",
      status: ThreadStatus.ACTIVE,
      createdByParticipantUid: owner.participantUid,
      createdAt: transportTestTimestamp(),
      updatedAt: transportTestTimestamp(),
    }),
    creator: owner,
    emittedAt: new Date("2026-07-14T18:00:00.000Z"),
  });

  const echo = installGate3AHostedEcho(fixture);

  const admittedEcho = fixture.repository.participantInSpace(spaceUid, echo.participantUid);
  expect(admittedEcho?.kind).toBe(ParticipantKind.HOSTED_AGENT);
  expect(admittedEcho?.principalUid?.startsWith("pri_")).toBeTrue();
  echo.stop();
});

test("hosted echo runs through the real Worker lease stream", async () => {
  const fixture = createTransportTestFixture();
  fixtures.push(fixture);
  const echo = installGate3AHostedEcho(fixture);
  const spaceUid = transportTestUid("spc", 7_500);
  const threadUid = transportTestUid("thr", 7_500);
  const inputTurnUid = transportTestUid("trn", 7_501);
  const targetTurnUid = transportTestUid("trn", 7_502);
  const dispatchUid = transportTestUid("dsp", 7_500);
  const owner = create(ParticipantSchema, {
    participantUid: transportTestUid("prt", 7_500),
    kind: ParticipantKind.HUMAN,
    displayName: "Owner",
    principalUid: transportTestUid("pri", 7_500),
    createdAt: transportTestTimestamp(),
  });
  fixture.repository.createSpace({
    space: create(SpaceSchema, {
      spaceUid,
      name: "Echo",
      status: SpaceStatus.ACTIVE,
      defaultThreadUid: threadUid,
      createdByParticipantUid: owner.participantUid,
      createdAt: transportTestTimestamp(),
      updatedAt: transportTestTimestamp(),
    }),
    defaultThread: create(ThreadSchema, {
      threadUid,
      spaceUid,
      title: "Main",
      status: ThreadStatus.ACTIVE,
      createdByParticipantUid: owner.participantUid,
      createdAt: transportTestTimestamp(),
      updatedAt: transportTestTimestamp(),
    }),
    creator: owner,
    emittedAt: new Date("2026-07-14T18:00:00.000Z"),
  });
  expect(fixture.repository.participantInSpace(spaceUid, echo.participantUid)?.kind)
    .toBe(ParticipantKind.HOSTED_AGENT);

  const input = create(TurnSchema, {
    turnUid: inputTurnUid,
    spaceUid,
    threadUid,
    participantUid: owner.participantUid,
    dispatchUid,
    rootTurnUid: inputTurnUid,
    status: TurnStatus.COMPLETED,
    parts: [create(ContentPartSchema, {
      part: { case: "text", value: create(TextPartSchema, { text: "Hello Echo" }) },
    })],
    createdAt: transportTestTimestamp(1n),
    completedAt: transportTestTimestamp(1n),
  });
  const target = create(TurnSchema, {
    turnUid: targetTurnUid,
    spaceUid,
    threadUid,
    participantUid: echo.participantUid,
    dispatchUid,
    rootTurnUid: inputTurnUid,
    replyToTurnUid: inputTurnUid,
    status: TurnStatus.QUEUED,
    createdAt: transportTestTimestamp(1n),
  });
  const dispatch = create(DispatchSchema, {
    dispatchUid,
    spaceUid,
    threadUid,
    inputTurnUid,
    status: DispatchStatus.RUNNING,
    targets: [create(DispatchTargetSchema, {
      participantUid: echo.participantUid,
      turnUid: targetTurnUid,
      turnStatus: TurnStatus.QUEUED,
    })],
    createdAt: transportTestTimestamp(1n),
  });
  fixture.repository.append(spaceUid, {
    participantUid: owner.participantUid,
    event: create(SpaceLedgerEventSchema, {
      event: {
        case: "dispatchCreated",
        value: create(DispatchCreatedSchema, { dispatch, inputTurn: input, targetTurns: [target] }),
      },
    }),
  });

  await waitFor(() => fixture.repository.findTurnView(targetTurnUid)?.turn?.status === TurnStatus.COMPLETED);
  const completed = fixture.repository.findTurnView(targetTurnUid)?.turn;
  expect(completed?.parts[0]?.part.case).toBe("text");
  if (completed?.parts[0]?.part.case === "text") {
    expect(completed.parts[0].part.value.text).toBe("Connected through SpacesKit. I received: Hello Echo");
  }
  expect(fixture.repository.snapshot(spaceUid).dispatches[0]?.status)
    .toBe(DispatchStatus.COMPLETED);
  echo.stop();
});

test("hosted echo survives Host restart with durable execution identities", async () => {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-gate3a-restart-"));
  tempDirectories.push(directory);
  const databasePath = join(directory, "host.sqlite3");
  const firstFixture = createTransportTestFixture({ databasePath });
  fixtures.push(firstFixture);
  const firstEcho = installGate3AHostedEcho(firstFixture);
  const spaceUid = transportTestUid("spc", 7_700);
  const threadUid = transportTestUid("thr", 7_700);
  const owner = createEchoSpace(firstFixture, spaceUid, threadUid);

  const first = appendEchoDispatch(firstFixture, {
    dispatchValue: 7_700,
    inputValue: 7_701,
    targetValue: 7_702,
    spaceUid,
    threadUid,
    ownerParticipantUid: owner.participantUid,
    echoParticipantUid: firstEcho.participantUid,
    text: "restart echo one",
  });
  await waitFor(() => firstFixture.repository.findTurnView(first.targetTurnUid)?.turn?.status === TurnStatus.COMPLETED);
  const firstExecution = firstFixture.repository.findAgentTurnExecution(first.targetTurnUid);
  const firstLease = firstExecution?.currentExecutionLease?.lease;
  expect(firstLease).toBeDefined();
  expect(firstFixture.repository.findAgentSession(firstLease!.agentSessionUid!)?.providerSessionPersistence)
    .toBe(AgentProviderSessionPersistence.EPHEMERAL);
  const firstSnapshot = firstFixture.repository.snapshot(spaceUid);
  const firstTurnBeforeRestart = firstFixture.repository.findTurnView(first.targetTurnUid)?.turn;
  const firstSessionBeforeRestart = firstFixture.repository.findAgentSession(firstLease!.agentSessionUid!);
  expect(firstTurnBeforeRestart?.status).toBe(TurnStatus.COMPLETED);
  expect(firstSessionBeforeRestart).toBeDefined();
  firstEcho.stop();
  firstFixture.cleanup();
  fixtures.splice(fixtures.indexOf(firstFixture), 1);

  const secondFixture = createTransportTestFixture({ databasePath });
  fixtures.push(secondFixture);
  const secondEcho = installGate3AHostedEcho(secondFixture);
  const reopenedSnapshot = secondFixture.repository.snapshot(spaceUid);
  const firstTurnAfterRestart = secondFixture.repository.findTurnView(first.targetTurnUid)?.turn;
  const firstSessionAfterRestart = secondFixture.repository.findAgentSession(firstLease!.agentSessionUid!);
  expect(reopenedSnapshot.dispatches).toHaveLength(firstSnapshot.dispatches.length);
  expect(reopenedSnapshot.turns).toHaveLength(firstSnapshot.turns.length);
  expect(firstTurnAfterRestart?.status).toBe(firstTurnBeforeRestart?.status);
  expect(firstTurnAfterRestart?.parts[0]?.part).toEqual(firstTurnBeforeRestart?.parts[0]?.part);
  expect(firstSessionAfterRestart?.agentSessionUid).toBe(firstSessionBeforeRestart?.agentSessionUid);
  expect(firstSessionAfterRestart?.state).toBe(firstSessionBeforeRestart?.state);
  const second = appendEchoDispatch(secondFixture, {
    dispatchValue: 7_710,
    inputValue: 7_711,
    targetValue: 7_712,
    spaceUid,
    threadUid,
    ownerParticipantUid: owner.participantUid,
    echoParticipantUid: secondEcho.participantUid,
    text: "restart echo two",
  });
  await waitFor(() => secondFixture.repository.findTurnView(second.targetTurnUid)?.turn?.status === TurnStatus.COMPLETED);
  const secondExecution = secondFixture.repository.findAgentTurnExecution(second.targetTurnUid);
  const secondLease = secondExecution?.currentExecutionLease?.lease;
  expect(secondLease).toBeDefined();
  expect(secondFixture.repository.findAgentSession(secondLease!.agentSessionUid!)?.providerSessionPersistence)
    .toBe(AgentProviderSessionPersistence.EPHEMERAL);
  expect(secondLease!.agentSessionUid).not.toBe(firstLease!.agentSessionUid);
  expect(secondLease!.executionLeaseUid).not.toBe(firstLease!.executionLeaseUid);
  expect(secondFixture.repository.snapshot(spaceUid).dispatches.at(-1)?.status)
    .toBe(DispatchStatus.COMPLETED);
  secondEcho.stop();
});

function createEchoSpace(
  fixture: ReturnType<typeof createTransportTestFixture>,
  spaceUid: string,
  threadUid: string,
) {
  const owner = create(ParticipantSchema, {
    participantUid: transportTestUid("prt", 7_700),
    kind: ParticipantKind.HUMAN,
    displayName: "Restart Owner",
    principalUid: transportTestUid("pri", 7_700),
    createdAt: transportTestTimestamp(),
  });
  fixture.repository.createSpace({
    space: create(SpaceSchema, {
      spaceUid,
      name: "Restart Echo",
      status: SpaceStatus.ACTIVE,
      defaultThreadUid: threadUid,
      createdByParticipantUid: owner.participantUid,
      createdAt: transportTestTimestamp(),
      updatedAt: transportTestTimestamp(),
    }),
    defaultThread: create(ThreadSchema, {
      threadUid,
      spaceUid,
      title: "Main",
      status: ThreadStatus.ACTIVE,
      createdByParticipantUid: owner.participantUid,
      createdAt: transportTestTimestamp(),
      updatedAt: transportTestTimestamp(),
    }),
    creator: owner,
    emittedAt: new Date("2026-07-14T18:00:00.000Z"),
  });
  return owner;
}

function appendEchoDispatch(
  fixture: ReturnType<typeof createTransportTestFixture>,
  input: {
    readonly dispatchValue: number;
    readonly inputValue: number;
    readonly targetValue: number;
    readonly spaceUid: string;
    readonly threadUid: string;
    readonly ownerParticipantUid: string;
    readonly echoParticipantUid: string;
    readonly text: string;
  },
): { readonly dispatchUid: string; readonly targetTurnUid: string } {
  const inputTurnUid = transportTestUid("trn", input.inputValue);
  const targetTurnUid = transportTestUid("trn", input.targetValue);
  const dispatchUid = transportTestUid("dsp", input.dispatchValue);
  const inputTurn = create(TurnSchema, {
    turnUid: inputTurnUid,
    spaceUid: input.spaceUid,
    threadUid: input.threadUid,
    participantUid: input.ownerParticipantUid,
    dispatchUid,
    rootTurnUid: inputTurnUid,
    status: TurnStatus.COMPLETED,
    parts: [create(ContentPartSchema, {
      part: { case: "text", value: create(TextPartSchema, { text: input.text }) },
    })],
    createdAt: transportTestTimestamp(1n),
    completedAt: transportTestTimestamp(1n),
  });
  const targetTurn = create(TurnSchema, {
    turnUid: targetTurnUid,
    spaceUid: input.spaceUid,
    threadUid: input.threadUid,
    participantUid: input.echoParticipantUid,
    dispatchUid,
    rootTurnUid: inputTurnUid,
    replyToTurnUid: inputTurnUid,
    status: TurnStatus.QUEUED,
    createdAt: transportTestTimestamp(1n),
  });
  const dispatch = create(DispatchSchema, {
    dispatchUid,
    spaceUid: input.spaceUid,
    threadUid: input.threadUid,
    inputTurnUid,
    status: DispatchStatus.RUNNING,
    targets: [create(DispatchTargetSchema, {
      participantUid: input.echoParticipantUid,
      turnUid: targetTurnUid,
      turnStatus: TurnStatus.QUEUED,
    })],
    createdAt: transportTestTimestamp(1n),
  });
  fixture.repository.append(input.spaceUid, {
    participantUid: input.ownerParticipantUid,
    event: create(SpaceLedgerEventSchema, {
      event: {
        case: "dispatchCreated",
        value: create(DispatchCreatedSchema, {
          dispatch,
          inputTurn,
          targetTurns: [targetTurn],
        }),
      },
    }),
  });
  return { dispatchUid, targetTurnUid };
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("hosted echo did not complete");
}

test("two hosted agents in one dispatch keep distinct execution identities", async () => {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-gate3a-pair-"));
  tempDirectories.push(directory);
  const databasePath = join(directory, "host.sqlite3");
  const firstFixture = createTransportTestFixture({ databasePath });
  fixtures.push(firstFixture);
  const echoOne = installGate3AHostedAgent(firstFixture, GATE3A_ECHO_PROFILE);
  const echoTwo = installGate3AHostedAgent(firstFixture, GATE3A_SECOND_ECHO_PROFILE);
  expect(echoOne.participantUid).not.toBe(echoTwo.participantUid);

  const spaceUid = transportTestUid("spc", 7_800);
  const threadUid = transportTestUid("thr", 7_800);
  const owner = createEchoSpace(firstFixture, spaceUid, threadUid);
  expect(firstFixture.repository.participantInSpace(spaceUid, echoOne.participantUid)?.principalUid)
    .not.toBe(firstFixture.repository.participantInSpace(spaceUid, echoTwo.participantUid)?.principalUid);

  const pair = appendPairedEchoDispatch(firstFixture, {
    dispatchValue: 7_800,
    inputValue: 7_801,
    firstTargetValue: 7_802,
    secondTargetValue: 7_803,
    spaceUid,
    threadUid,
    ownerParticipantUid: owner.participantUid,
    firstEchoParticipantUid: echoOne.participantUid,
    secondEchoParticipantUid: echoTwo.participantUid,
    text: "pair echo",
  });

  await waitFor(() =>
    firstFixture.repository.findTurnView(pair.firstTargetTurnUid)?.turn?.status === TurnStatus.COMPLETED &&
    firstFixture.repository.findTurnView(pair.secondTargetTurnUid)?.turn?.status === TurnStatus.COMPLETED);

  const leaseOne = firstFixture.repository.findAgentTurnExecution(pair.firstTargetTurnUid)
    ?.currentExecutionLease?.lease;
  const leaseTwo = firstFixture.repository.findAgentTurnExecution(pair.secondTargetTurnUid)
    ?.currentExecutionLease?.lease;
  expect(leaseOne).toBeDefined();
  expect(leaseTwo).toBeDefined();
  expect(leaseOne!.agentSessionUid).not.toBe(leaseTwo!.agentSessionUid);
  expect(leaseOne!.executionLeaseUid).not.toBe(leaseTwo!.executionLeaseUid);
  expect(leaseOne!.participantUid).toBe(echoOne.participantUid);
  expect(leaseTwo!.participantUid).toBe(echoTwo.participantUid);
  expect(leaseOne!.principalUid).not.toBe(leaseTwo!.principalUid);
  expect(Array.from(leaseOne!.nonce)).not.toEqual(Array.from(leaseTwo!.nonce));
  expect(Array.from(leaseOne!.nonce)).toEqual(Array.from(sha256(
    new TextEncoder().encode(`${pair.dispatchUid}/${pair.firstTargetTurnUid}`),
  )));
  expect(Array.from(leaseTwo!.nonce)).toEqual(Array.from(sha256(
    new TextEncoder().encode(`${pair.dispatchUid}/${pair.secondTargetTurnUid}`),
  )));

  const turnOne = firstFixture.repository.findTurnView(pair.firstTargetTurnUid)?.turn;
  const turnTwo = firstFixture.repository.findTurnView(pair.secondTargetTurnUid)?.turn;
  expect(turnOne?.participantUid).toBe(echoOne.participantUid);
  expect(turnTwo?.participantUid).toBe(echoTwo.participantUid);
  expect(turnOne?.parts[0]?.part.case).toBe("text");
  expect(turnTwo?.parts[0]?.part.case).toBe("text");
  if (turnOne?.parts[0]?.part.case === "text") {
    expect(turnOne.parts[0].part.value.text).toBe(`${GATE3A_ECHO_PROFILE.replyPrefix}pair echo`);
  }
  if (turnTwo?.parts[0]?.part.case === "text") {
    expect(turnTwo.parts[0].part.value.text).toBe(`${GATE3A_SECOND_ECHO_PROFILE.replyPrefix}pair echo`);
  }
  const sessionOne = firstFixture.repository.findAgentSession(leaseOne!.agentSessionUid!);
  const sessionTwo = firstFixture.repository.findAgentSession(leaseTwo!.agentSessionUid!);
  expect(sessionOne?.agentUid).toBe(GATE3A_ECHO_PROFILE.agentUid);
  expect(sessionTwo?.agentUid).toBe(GATE3A_SECOND_ECHO_PROFILE.agentUid);
  expect(sessionOne?.providerRef).toBe("spaces.gate3a.echo");
  expect(sessionTwo?.providerRef).toBe("spaces.gate3a.echo");
  expect(sessionOne?.modelRef).toBe("echo-v1");
  expect(sessionTwo?.modelRef).toBe("echo-v1");
  expect(sessionOne?.participantUid).toBe(turnOne?.participantUid);
  expect(sessionTwo?.participantUid).toBe(turnTwo?.participantUid);
  expect(firstFixture.repository.snapshot(spaceUid).dispatches.at(-1)?.status)
    .toBe(DispatchStatus.COMPLETED);

  echoOne.stop();
  echoTwo.stop();
  firstFixture.cleanup();
  fixtures.splice(fixtures.indexOf(firstFixture), 1);

  const secondFixture = createTransportTestFixture({ databasePath });
  fixtures.push(secondFixture);
  const restartedOne = installGate3AHostedAgent(secondFixture, GATE3A_ECHO_PROFILE);
  const restartedTwo = installGate3AHostedAgent(secondFixture, GATE3A_SECOND_ECHO_PROFILE);
  const restartPair = appendPairedEchoDispatch(secondFixture, {
    dispatchValue: 7_810,
    inputValue: 7_811,
    firstTargetValue: 7_812,
    secondTargetValue: 7_813,
    spaceUid,
    threadUid,
    ownerParticipantUid: owner.participantUid,
    firstEchoParticipantUid: restartedOne.participantUid,
    secondEchoParticipantUid: restartedTwo.participantUid,
    text: "pair echo restart",
  });
  await waitFor(() =>
    secondFixture.repository.findTurnView(restartPair.firstTargetTurnUid)?.turn?.status === TurnStatus.COMPLETED &&
    secondFixture.repository.findTurnView(restartPair.secondTargetTurnUid)?.turn?.status === TurnStatus.COMPLETED);

  const restartLeaseOne = secondFixture.repository.findAgentTurnExecution(restartPair.firstTargetTurnUid)
    ?.currentExecutionLease?.lease;
  const restartLeaseTwo = secondFixture.repository.findAgentTurnExecution(restartPair.secondTargetTurnUid)
    ?.currentExecutionLease?.lease;
  expect(restartLeaseOne!.agentSessionUid).not.toBe(restartLeaseTwo!.agentSessionUid);
  expect(restartLeaseOne!.executionLeaseUid).not.toBe(restartLeaseTwo!.executionLeaseUid);
  expect(restartLeaseOne!.agentSessionUid).not.toBe(leaseOne!.agentSessionUid);
  expect(restartLeaseTwo!.agentSessionUid).not.toBe(leaseTwo!.agentSessionUid);
  expect(restartLeaseOne!.executionLeaseUid).not.toBe(leaseOne!.executionLeaseUid);
  expect(restartLeaseTwo!.executionLeaseUid).not.toBe(leaseTwo!.executionLeaseUid);
  expect(secondFixture.repository.findTurnView(pair.firstTargetTurnUid)?.turn?.participantUid)
    .toBe(echoOne.participantUid);
  expect(secondFixture.repository.findTurnView(pair.secondTargetTurnUid)?.turn?.participantUid)
    .toBe(echoTwo.participantUid);

  restartedOne.stop();
  restartedTwo.stop();
});

function appendPairedEchoDispatch(
  fixture: ReturnType<typeof createTransportTestFixture>,
  input: {
    readonly dispatchValue: number;
    readonly inputValue: number;
    readonly firstTargetValue: number;
    readonly secondTargetValue: number;
    readonly spaceUid: string;
    readonly threadUid: string;
    readonly ownerParticipantUid: string;
    readonly firstEchoParticipantUid: string;
    readonly secondEchoParticipantUid: string;
    readonly text: string;
  },
): {
  readonly dispatchUid: string;
  readonly firstTargetTurnUid: string;
  readonly secondTargetTurnUid: string;
} {
  const inputTurnUid = transportTestUid("trn", input.inputValue);
  const firstTargetTurnUid = transportTestUid("trn", input.firstTargetValue);
  const secondTargetTurnUid = transportTestUid("trn", input.secondTargetValue);
  const dispatchUid = transportTestUid("dsp", input.dispatchValue);
  const inputTurn = create(TurnSchema, {
    turnUid: inputTurnUid,
    spaceUid: input.spaceUid,
    threadUid: input.threadUid,
    participantUid: input.ownerParticipantUid,
    dispatchUid,
    rootTurnUid: inputTurnUid,
    status: TurnStatus.COMPLETED,
    parts: [create(ContentPartSchema, {
      part: { case: "text", value: create(TextPartSchema, { text: input.text }) },
    })],
    createdAt: transportTestTimestamp(1n),
    completedAt: transportTestTimestamp(1n),
  });
  const targetTurn = (turnUid: string, participantUid: string) => create(TurnSchema, {
    turnUid,
    spaceUid: input.spaceUid,
    threadUid: input.threadUid,
    participantUid,
    dispatchUid,
    rootTurnUid: inputTurnUid,
    replyToTurnUid: inputTurnUid,
    status: TurnStatus.QUEUED,
    createdAt: transportTestTimestamp(1n),
  });
  const targetTurns = [
    targetTurn(firstTargetTurnUid, input.firstEchoParticipantUid),
    targetTurn(secondTargetTurnUid, input.secondEchoParticipantUid),
  ];
  const dispatch = create(DispatchSchema, {
    dispatchUid,
    spaceUid: input.spaceUid,
    threadUid: input.threadUid,
    inputTurnUid,
    status: DispatchStatus.RUNNING,
    targets: targetTurns.map((turn) => create(DispatchTargetSchema, {
      participantUid: turn.participantUid,
      turnUid: turn.turnUid,
      turnStatus: TurnStatus.QUEUED,
    })),
    createdAt: transportTestTimestamp(1n),
  });
  fixture.repository.append(input.spaceUid, {
    participantUid: input.ownerParticipantUid,
    event: create(SpaceLedgerEventSchema, {
      event: {
        case: "dispatchCreated",
        value: create(DispatchCreatedSchema, { dispatch, inputTurn, targetTurns }),
      },
    }),
  });
  return { dispatchUid, firstTargetTurnUid, secondTargetTurnUid };
}

function sha256(bytes: Uint8Array): Uint8Array {
  return createHash("sha256").update(bytes).digest();
}

test("a hosted agent Ask blocks its Turn until the registry routes an answer", async () => {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-gate3a-ask-"));
  tempDirectories.push(directory);
  const askAnswerRegistry = new Gate3AAskAnswerRegistry();
  const fixture = createTransportTestFixture({
    databasePath: join(directory, "host.sqlite3"),
    enableIncompleteAskRuntime: true,
    askAnswerController: askAnswerRegistry,
  });
  fixtures.push(fixture);
  const echo = installGate3AHostedAgent(fixture, GATE3A_ECHO_PROFILE, {
    raiseAsk: true,
    askAnswerRegistry,
  });
  const spaceUid = transportTestUid("spc", 7_900);
  const threadUid = transportTestUid("thr", 7_900);
  const owner = createEchoSpace(fixture, spaceUid, threadUid);
  const ownerPrincipalUid = owner.principalUid;
  if (ownerPrincipalUid === undefined) throw new Error("owner has no Principal");

  const first = appendEchoDispatch(fixture, {
    dispatchValue: 7_900,
    inputValue: 7_901,
    targetValue: 7_902,
    spaceUid,
    threadUid,
    ownerParticipantUid: owner.participantUid,
    echoParticipantUid: echo.participantUid,
    text: "ask echo",
  });

  // The Ask becomes durably PENDING and the Turn stays unfinished: nothing in
  // the hosted agent answers its own Ask.
  await waitFor(() => fixture.repository.snapshot(spaceUid).asks.length === 1);
  const pending = fixture.repository.snapshot(spaceUid).asks[0]!;
  expect(pending.state).toBe(AskState.PENDING);
  expect(pending.askingParticipantUid).toBe(GATE3A_ECHO_PROFILE.participantUid);
  expect(pending.turnUid).toBe(first.targetTurnUid);
  for (let settle = 0; settle < 25; settle += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  expect(fixture.repository.findTurnView(first.targetTurnUid)?.turn?.status)
    .not.toBe(TurnStatus.COMPLETED);
  expect(fixture.repository.findAsk(pending.askUid)?.state).toBe(AskState.PENDING);

  // The live coordinator is reachable through the Router's public answer slot.
  const answered = await askAnswerRegistry.answerAsk(
    create(AnswerAskRequestSchema, {
      askUid: pending.askUid,
      selectedOptionKey: "cold_snapshot",
      idempotencyKey: "registry-routed-answer",
    }),
    {
      sessionUid: transportTestUid("ses", 7_903),
      principalUid: ownerPrincipalUid,
      participantUid: owner.participantUid,
    },
    new AbortController().signal,
  );
  expect(answered.ask?.askUid).toBe(pending.askUid);
  expect(answered.ask?.state).toBe(AskState.ANSWERED);
  // Attribution is the real answering human, not the asking agent.
  expect(answered.ask?.resolution?.outcome.case).toBe("answer");
  const outcome = answered.ask?.resolution?.outcome;
  if (outcome?.case !== "answer") throw new Error("expected an answer outcome");
  expect(outcome.value.answeringParticipantUid).toBe(owner.participantUid);

  await waitFor(() =>
    fixture.repository.findTurnView(first.targetTurnUid)?.turn?.status ===
      TurnStatus.COMPLETED);
  echo.stop();
});

test("a finished hosted agent execution leaves no coordinator in the answer slot", async () => {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-gate3a-ask-release-"));
  tempDirectories.push(directory);
  const askAnswerRegistry = new Gate3AAskAnswerRegistry();
  const fixture = createTransportTestFixture({
    databasePath: join(directory, "host.sqlite3"),
    enableIncompleteAskRuntime: true,
    askAnswerController: askAnswerRegistry,
  });
  fixtures.push(fixture);
  // No Ask is raised, so this execution completes on its own and must
  // deregister rather than linger and claim some later Ask.
  const echo = installGate3AHostedAgent(fixture, GATE3A_ECHO_PROFILE, {
    askAnswerRegistry,
  });
  const spaceUid = transportTestUid("spc", 7_910);
  const threadUid = transportTestUid("thr", 7_910);
  const owner = createEchoSpace(fixture, spaceUid, threadUid);
  const ownerPrincipalUid = owner.principalUid;
  if (ownerPrincipalUid === undefined) throw new Error("owner has no Principal");
  const served = appendEchoDispatch(fixture, {
    dispatchValue: 7_910,
    inputValue: 7_911,
    targetValue: 7_912,
    spaceUid,
    threadUid,
    ownerParticipantUid: owner.participantUid,
    echoParticipantUid: echo.participantUid,
    text: "no ask echo",
  });
  await waitFor(() =>
    fixture.repository.findTurnView(served.targetTurnUid)?.turn?.status ===
      TurnStatus.COMPLETED);

  await expect(
    askAnswerRegistry.answerAsk(
      create(AnswerAskRequestSchema, {
        askUid: transportTestUid("ask", 7_913),
        idempotencyKey: "released-slot",
      }),
      {
        sessionUid: transportTestUid("ses", 7_913),
        principalUid: ownerPrincipalUid,
        participantUid: owner.participantUid,
      },
      new AbortController().signal,
    ),
  ).rejects.toThrow("AGENT_TURN_ASK_EXECUTION_UNAVAILABLE");
  echo.stop();
});
