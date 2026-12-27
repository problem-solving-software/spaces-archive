import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";

import { AnswerAskRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import { Gate3AAskAnswerRegistry } from "./gate3a-ask-answer-registry.ts";
import { transportTestUid } from "./transport-test-fixture.ts";

const ACTOR = {
  sessionUid: transportTestUid("ses", 7_620),
  principalUid: transportTestUid("pri", 7_620),
  participantUid: transportTestUid("prt", 7_620),
};

function answerRequest(askUid: string) {
  return create(AnswerAskRequestSchema, {
    askUid,
    selectedOptionKey: "cold_snapshot",
    idempotencyKey: `answer:${askUid}`,
  });
}

test("an empty registry reports no Agent-Turn Ask runtime", async () => {
  const registry = new Gate3AAskAnswerRegistry();
  await expect(
    registry.answerAsk(
      answerRequest(transportTestUid("ask", 1)),
      ACTOR,
      new AbortController().signal,
    ),
  ).rejects.toThrow("AGENT_TURN_ASK_EXECUTION_UNAVAILABLE");
});

test("the registry routes an answer to the coordinator that owns the Ask", async () => {
  const registry = new Gate3AAskAnswerRegistry();
  const askUid = transportTestUid("ask", 2);
  const foreignAskUid = transportTestUid("ask", 3);
  const calls: string[] = [];
  const owning = {
    ownsAgentTurnAsk: (candidate: string) => candidate === askUid,
    answerAsk: (request: ReturnType<typeof answerRequest>) => {
      calls.push(`owning:${request.askUid}`);
      return { ask: { askUid: request.askUid } } as never;
    },
  };
  const other = {
    ownsAgentTurnAsk: (candidate: string) => candidate === foreignAskUid,
    answerAsk: (request: ReturnType<typeof answerRequest>) => {
      calls.push(`other:${request.askUid}`);
      return { ask: { askUid: request.askUid } } as never;
    },
  };
  const releaseOwning = registry.register(owning);
  registry.register(other);

  await registry.answerAsk(
    answerRequest(askUid),
    ACTOR,
    new AbortController().signal,
  );
  // Only the coordinator holding this Ask's live execution slot is asked.
  expect(calls).toEqual([`owning:${askUid}`]);

  await registry.answerAsk(
    answerRequest(foreignAskUid),
    ACTOR,
    new AbortController().signal,
  );
  expect(calls).toEqual([`owning:${askUid}`, `other:${foreignAskUid}`]);

  // A released coordinator must never receive later answers.
  releaseOwning();
  await expect(
    registry.answerAsk(
      answerRequest(askUid),
      ACTOR,
      new AbortController().signal,
    ),
  ).rejects.toThrow("AGENT_TURN_ASK_EXECUTION_UNAVAILABLE");
  expect(calls).toEqual([`owning:${askUid}`, `other:${foreignAskUid}`]);
});

test("an Ask owned by no live coordinator fails closed", async () => {
  const registry = new Gate3AAskAnswerRegistry();
  registry.register({
    ownsAgentTurnAsk: () => false,
    answerAsk: () => {
      throw new Error("must not be called");
    },
  });
  await expect(
    registry.answerAsk(
      answerRequest(transportTestUid("ask", 4)),
      ACTOR,
      new AbortController().signal,
    ),
  ).rejects.toThrow("AGENT_TURN_ASK_EXECUTION_UNAVAILABLE");
});

test("replays a finalized Ask from the durable repository after live release", async () => {
  const registry = new Gate3AAskAnswerRegistry();
  const askUid = transportTestUid("ask", 5);
  const request = answerRequest(askUid);
  let calls = 0;
  registry.bindRepository({
    findAsk: () => ({ askUid, turnUid: transportTestUid("trn", 5), state: 2 } as never),
    prepareAgentTurnAskAnswer: () => {
      calls += 1;
      return {
        case: "completed",
        replayed: true,
        response: { ask: { askUid } },
      } as never;
    },
  } as never, () => new Date("2026-07-16T06:00:00.000Z"));

  const liveRelease = registry.register({
    ownsAgentTurnAsk: () => true,
    answerAsk: () => ({ ask: { askUid } }) as never,
  });
  liveRelease();

  await expect(registry.answerAsk(request, ACTOR, new AbortController().signal))
    .resolves.toMatchObject({ ask: { askUid } });
  expect(calls).toBe(1);
});

test("same finalized Ask replay survives registry and repository reopen", async () => {
  const askUid = transportTestUid("ask", 6);
  const request = answerRequest(askUid);
  const repository = {
    findAsk: () => ({ askUid, turnUid: transportTestUid("trn", 6), state: 2 } as never),
    prepareAgentTurnAskAnswer: (candidate: typeof request) => candidate.idempotencyKey === request.idempotencyKey
      ? ({
      case: "completed",
      replayed: true,
      response: { ask: { askUid } },
    }) as never
      : (() => { throw new Error("idempotency conflict"); })(),
  };
  const first = new Gate3AAskAnswerRegistry();
  first.bindRepository(repository as never, () => new Date("2026-07-16T06:00:00.000Z"));
  await expect(first.answerAsk(request, ACTOR, new AbortController().signal))
    .resolves.toMatchObject({ ask: { askUid } });

  const reopened = new Gate3AAskAnswerRegistry();
  reopened.bindRepository(repository as never, () => new Date("2026-07-16T06:00:00.000Z"));
  await expect(reopened.answerAsk(request, ACTOR, new AbortController().signal))
    .resolves.toMatchObject({ ask: { askUid } });
  await expect(reopened.answerAsk(
    { ...request, idempotencyKey: `${request.idempotencyKey}:different` },
    ACTOR,
    new AbortController().signal,
  )).rejects.toThrow("AGENT_TURN_ASK_FINAL_REPLAY_INCONSISTENT");
});
