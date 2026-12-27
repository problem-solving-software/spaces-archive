import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { anyPack, anyUnpack } from "@bufbuild/protobuf/wkt";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  ContentPartSchema,
  TextPartSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateDispatchRequestSchema,
  CreateDispatchResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  CreateSpaceRequestSchema,
  CreateSpaceResponseSchema,
  ListParticipantsRequestSchema,
  ListParticipantsResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import { ParticipantKind } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { AskState } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  StreamRefSchema,
  StreamSelectorSchema,
  SubscribeRequestSchema,
  SubscribeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import { StreamKind } from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import { close, connect, request } from "./gate3a-client.ts";
import {
  GATE3A_ECHO_PROFILE,
  GATE3A_SECOND_ECHO_PROFILE,
} from "./gate3a-hosted-echo.ts";

interface RunningListener {
  readonly url: string;
  readonly stop: () => Promise<void>;
}

/**
 * Boots the real Gate 3A listener the way acceptance does, so the flag surface
 * under proof is the one the walkthrough actually runs.
 */
async function startListener(
  databasePath: string,
  flags: readonly string[],
): Promise<RunningListener> {
  const child = Bun.spawn([
    process.execPath,
    join(import.meta.dir, "gate3a-listener.ts"),
    "--database",
    databasePath,
    "--port",
    "0",
    ...flags,
  ], { stdout: "pipe", stderr: "inherit" });
  const reader = child.stdout.getReader();
  let output = "";
  while (!output.includes("\n")) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error("listener exited before readiness");
    output += new TextDecoder().decode(chunk.value);
  }
  const match = /^READY (\d+)$/m.exec(output);
  if (match === null) throw new Error("listener emitted malformed readiness");
  return {
    url: `ws://127.0.0.1:${match[1]}/`,
    stop: async () => {
      child.kill("SIGTERM");
      const code = await child.exited;
      if (code !== 0) throw new Error(`listener exited with ${code}`);
    },
  };
}

async function withListener(
  flags: readonly string[],
  body: (listener: RunningListener) => Promise<void>,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-gate3a-listener-"));
  const listener = await startListener(join(directory, "host.sqlite3"), flags);
  try {
    await body(listener);
  } finally {
    await listener.stop();
    rmSync(directory, { recursive: true, force: true });
  }
}

test("--enable-hosted-echo admits both development hosted agents", async () => {
  await withListener(["--enable-hosted-echo"], async (listener) => {
    const session = await connect(listener.url);
    const created = anyUnpack(await request(
      session.socket,
      session.inbox,
      "spaces.v1.SpaceService.CreateSpace",
      anyPack(CreateSpaceRequestSchema, create(CreateSpaceRequestSchema, {
        name: "Two Agent Space",
        idempotencyKey: "listener-two-agent-space",
      })),
    ), CreateSpaceResponseSchema);
    const spaceUid = created?.space?.spaceUid;
    if (spaceUid === undefined) throw new Error("CreateSpace omitted Space");

    const participants = anyUnpack(await request(
      session.socket,
      session.inbox,
      "spaces.v1.SpaceService.ListParticipants",
      anyPack(ListParticipantsRequestSchema, create(ListParticipantsRequestSchema, {
        spaceUid,
        limit: 100,
      })),
    ), ListParticipantsResponseSchema);
    const hosted = (participants?.participants ?? [])
      .filter((participant) => participant.kind === ParticipantKind.HOSTED_AGENT)
      .map((participant) => participant.participantUid);
    expect(hosted).toContain(GATE3A_ECHO_PROFILE.participantUid);
    expect(hosted).toContain(GATE3A_SECOND_ECHO_PROFILE.participantUid);
    await close(session.socket);
  });
}, 30_000);

test("a dispatch targeting both hosted agents raises no second human asker", async () => {
  await withListener(["--enable-hosted-echo"], async (listener) => {
    const session = await connect(listener.url);
    const created = anyUnpack(await request(
      session.socket,
      session.inbox,
      "spaces.v1.SpaceService.CreateSpace",
      anyPack(CreateSpaceRequestSchema, create(CreateSpaceRequestSchema, {
        name: "Two Agent Ask Space",
        idempotencyKey: "listener-two-agent-ask",
      })),
    ), CreateSpaceResponseSchema);
    const space = created?.space;
    if (space === undefined) throw new Error("CreateSpace omitted Space");

    const dispatched = anyUnpack(await request(
      session.socket,
      session.inbox,
      "spaces.v1.ConversationService.CreateDispatch",
      anyPack(CreateDispatchRequestSchema, create(CreateDispatchRequestSchema, {
        spaceUid: space.spaceUid,
        threadUid: space.defaultThreadUid,
        targetParticipantUids: [
          GATE3A_ECHO_PROFILE.participantUid,
          GATE3A_SECOND_ECHO_PROFILE.participantUid,
        ],
        parts: [create(ContentPartSchema, {
          part: { case: "text", value: create(TextPartSchema, { text: "two agent fanout" }) },
        })],
        idempotencyKey: "listener-two-agent-dispatch",
      })),
    ), CreateDispatchResponseSchema);
    expect(dispatched?.dispatch?.targets).toHaveLength(2);

    const participants = anyUnpack(await request(
      session.socket,
      session.inbox,
      "spaces.v1.SpaceService.ListParticipants",
      anyPack(ListParticipantsRequestSchema, create(ListParticipantsRequestSchema, {
        spaceUid: space.spaceUid,
        limit: 100,
      })),
    ), ListParticipantsResponseSchema);
    const humans = (participants?.participants ?? [])
      .filter((participant) => participant.kind === ParticipantKind.HUMAN);
    // Exactly the owner human: the synthetic asker must not be admitted when
    // the Dispatch is served by hosted agents.
    expect(humans).toHaveLength(1);
    await close(session.socket);
  });
}, 30_000);

test("the public AnswerAsk route resolves a hosted agent Ask with real client attribution", async () => {
  await withListener(["--enable-hosted-echo"], async (listener) => {
    const session = await connect(listener.url);
    const created = anyUnpack(await request(
      session.socket,
      session.inbox,
      "spaces.v1.SpaceService.CreateSpace",
      anyPack(CreateSpaceRequestSchema, create(CreateSpaceRequestSchema, {
        name: "Public AnswerAsk Space",
        idempotencyKey: "listener-public-answer-ask",
      })),
    ), CreateSpaceResponseSchema);
    const space = created?.space;
    if (space === undefined) throw new Error("CreateSpace omitted Space");

    // Subscribe before dispatching so the AskRaised event cannot be missed.
    const subscribed = anyUnpack(await request(
      session.socket,
      session.inbox,
      "spaces.v1.StreamControlService.Subscribe",
      anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
        streams: [create(StreamSelectorSchema, {
          stream: create(StreamRefSchema, {
            scopeUid: space.spaceUid,
            kind: StreamKind.SPACE_LEDGER,
          }),
          start: { case: "fromNow", value: true },
        })],
      })),
    ), SubscribeResponseSchema);
    expect(subscribed?.streams[0]?.accepted).toBe(true);

    // Only the Ask-raising agent is targeted, so the pending Ask is unambiguous.
    const dispatched = anyUnpack(await request(
      session.socket,
      session.inbox,
      "spaces.v1.ConversationService.CreateDispatch",
      anyPack(CreateDispatchRequestSchema, create(CreateDispatchRequestSchema, {
        spaceUid: space.spaceUid,
        threadUid: space.defaultThreadUid,
        targetParticipantUids: [GATE3A_ECHO_PROFILE.participantUid],
        parts: [create(ContentPartSchema, {
          part: { case: "text", value: create(TextPartSchema, { text: "please ask" }) },
        })],
        idempotencyKey: "listener-public-answer-dispatch",
      })),
    ), CreateDispatchResponseSchema);
    const targetTurnUid = dispatched?.dispatch?.targets[0]?.turnUid;
    if (targetTurnUid === undefined) throw new Error("Dispatch omitted its target Turn");

    const raised = await session.inbox.nextMatching(
      (frame) =>
        frame.kind.case === "streamEvent" &&
        frame.kind.value.event.case === "ledger" &&
        frame.kind.value.event.value.event.case === "askRaised",
      "hosted agent AskRaised",
      20_000,
    );
    if (
      raised.kind.case !== "streamEvent" ||
      raised.kind.value.event.case !== "ledger" ||
      raised.kind.value.event.value.event.case !== "askRaised"
    ) throw new Error("AskRaised frame was malformed");
    const ask = raised.kind.value.event.value.event.value.ask;
    if (ask === undefined) throw new Error("AskRaised omitted its Ask");
    expect(ask.askingParticipantUid).toBe(GATE3A_ECHO_PROFILE.participantUid);
    expect(ask.state).toBe(AskState.PENDING);
    expect(ask.turnUid).toBe(targetTurnUid);

    // The authenticated human answers over the public route. This proves the
    // Router reaches the live coordinator through its configured answer slot.
    const answered = anyUnpack(await request(
      session.socket,
      session.inbox,
      "spaces.v1.AskService.AnswerAsk",
      anyPack(AnswerAskRequestSchema, create(AnswerAskRequestSchema, {
        askUid: ask.askUid,
        selectedOptionKey: "cold_snapshot",
        text: "Recover without duplicates",
        idempotencyKey: "listener-public-answer",
      })),
    ), AnswerAskResponseSchema);
    expect(answered?.ask?.askUid).toBe(ask.askUid);
    expect(answered?.ask?.state).toBe(AskState.ANSWERED);

    // Attribution is the real authenticated session, never the asking agent.
    const outcome = answered?.ask?.resolution?.outcome;
    if (outcome?.case !== "answer") throw new Error("expected an answer outcome");
    expect(outcome.value.answeringParticipantUid).not.toBe(
      GATE3A_ECHO_PROFILE.participantUid,
    );
    expect(outcome.value.selectedOptionKey).toBe("cold_snapshot");
    const answeringParticipantUid = outcome.value.answeringParticipantUid;
    // This Gate 3A session authenticates as a Principal without a registered
    // client record, so the Host must not invent a client attribution.
    expect(outcome.value.answeringClientUid ?? "").toBe("");

    const participants = anyUnpack(await request(
      session.socket,
      session.inbox,
      "spaces.v1.SpaceService.ListParticipants",
      anyPack(ListParticipantsRequestSchema, create(ListParticipantsRequestSchema, {
        spaceUid: space.spaceUid,
        limit: 100,
      })),
    ), ListParticipantsResponseSchema);
    const answering = (participants?.participants ?? []).find(
      (participant) => participant.participantUid === answeringParticipantUid,
    );
    // The answerer is an admitted human in this Space, per the Router's rule.
    expect(answering?.kind).toBe(ParticipantKind.HUMAN);
    expect(answering?.deactivatedAt).toBeUndefined();
    // And it is this authenticated session's own participant: the Space was
    // created by this client, so its creator is who the Host must stamp.
    expect(answeringParticipantUid).toBe(space.createdByParticipantUid);

    // Answering releases the Turn the Ask was blocking.
    await session.inbox.nextMatching(
      (frame) =>
        frame.kind.case === "streamEvent" &&
        frame.kind.value.event.case === "ledger" &&
        frame.kind.value.event.value.event.case === "turnCompleted" &&
        frame.kind.value.event.value.event.value.turnUid === targetTurnUid,
      "hosted agent TurnCompleted",
      20_000,
    );
    await close(session.socket);
  });
}, 45_000);
