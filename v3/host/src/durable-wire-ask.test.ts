import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { create, equals } from "@bufbuild/protobuf";
import type { MessageInitShape } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AnswerCommitMode,
  AskExpiryBehavior,
  AskKind,
  AskOptionSchema,
  AskState,
  ThreadSchema,
  ThreadStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
  CancelAskRequestSchema,
  RaiseAskRequestSchema,
  RaiseAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  DurableAskAlreadyResolvedError,
  DurableAskCapacityError,
  DurableSpaceLedgerRepository,
  type DurableWireAskActor,
} from "./durable-space-ledger.ts";
import { transportTestUid } from "./transport-test-fixture.ts";
import {
  DurableWireAskController,
  type WireAskDeadlineScheduler,
} from "./durable-wire-ask-controller.ts";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function timestamp(at: Date) {
  return create(TimestampSchema, {
    seconds: BigInt(Math.floor(at.getTime() / 1_000)),
    nanos: (at.getTime() % 1_000) * 1_000_000,
  });
}

function fixture(options: {
  readonly askStorageLimits?: {
    readonly maxPendingAsksPerSpace: number;
    readonly maxPendingAsksHostWide: number;
    readonly maxAskPageSize: number;
  };
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-wire-ask-"));
  directories.push(directory);
  const path = join(directory, "ledger.sqlite3");
  let now = new Date("2026-07-20T12:00:00.000Z");
  const repository = new DurableSpaceLedgerRepository(
    path,
    () => new Date(now.getTime()),
    options,
  );
  const owner = create(ParticipantSchema, {
    participantUid: transportTestUid("prt", 1),
    kind: ParticipantKind.HUMAN,
    displayName: "Owner",
    principalUid: transportTestUid("pri", 1),
    createdAt: timestamp(now),
  });
  const answerer = create(ParticipantSchema, {
    participantUid: transportTestUid("prt", 2),
    kind: ParticipantKind.HUMAN,
    displayName: "Answerer",
    principalUid: transportTestUid("pri", 2),
    createdAt: timestamp(now),
  });
  const spaceUid = transportTestUid("spc", 1);
  const threadUid = transportTestUid("thr", 1);
  repository.createSpace({
    space: create(SpaceSchema, {
      spaceUid,
      name: "Wire Ask",
      status: SpaceStatus.ACTIVE,
      defaultThreadUid: threadUid,
      createdByParticipantUid: owner.participantUid,
      createdAt: timestamp(now),
      updatedAt: timestamp(now),
    }),
    defaultThread: create(ThreadSchema, {
      threadUid,
      spaceUid,
      title: "Main",
      status: ThreadStatus.ACTIVE,
      createdByParticipantUid: owner.participantUid,
      createdAt: timestamp(now),
      updatedAt: timestamp(now),
    }),
    creator: owner,
    emittedAt: now,
  });
  repository.admitParticipant(spaceUid, answerer);
  const ownerActor: DurableWireAskActor = {
    principalUid: owner.principalUid!,
    participantUid: owner.participantUid,
    sessionUid: transportTestUid("ses", 1),
    clientUid: transportTestUid("clt", 1),
  };
  const answererActor: DurableWireAskActor = {
    principalUid: answerer.principalUid!,
    participantUid: answerer.participantUid,
    sessionUid: transportTestUid("ses", 2),
    clientUid: transportTestUid("clt", 2),
  };
  const raise = (
    idempotencyKey: string,
    overrides: MessageInitShape<typeof RaiseAskRequestSchema> = {},
  ) =>
    create(RaiseAskRequestSchema, {
      spaceUid,
      threadUid,
      kind: AskKind.CONFIRMATION,
      prompt: "Continue?",
      options: [
        create(AskOptionSchema, {
          optionKey: "continue",
          label: "Continue",
        }),
      ],
      allowsFreeText: false,
      expiryBehavior: AskExpiryBehavior.FAIL,
      commitMode: AnswerCommitMode.FORK_RESUME,
      idempotencyKey,
      ...overrides,
    });
  return {
    answerer,
    answererActor,
    owner,
    ownerActor,
    path,
    raise,
    repository,
    setNow(value: Date) {
      now = new Date(value.getTime());
    },
    spaceUid,
    threadUid,
  };
}

test("raises, answers, and exactly replays one durable FORK_RESUME wire Ask", () => {
  const value = fixture();
  const commits: bigint[] = [];
  const attention: bigint[] = [];
  value.repository.observeCommits((commit) => commits.push(commit.lastSequence));
  value.repository.observeAttentionChanges((sequence) => attention.push(sequence));
  const askUid = transportTestUid("ask", 1);
  const request = value.raise("raise-1");

  const raised = value.repository.raiseWireAskIdempotent(
    request,
    () => askUid,
    value.ownerActor,
  );
  expect(raised.replayed).toBe(false);
  expect(raised.response.ask).toMatchObject({
    askUid,
    askingParticipantUid: value.owner.participantUid,
    state: AskState.PENDING,
    commitMode: AnswerCommitMode.FORK_RESUME,
    raisedSeq: 2n,
  });
  expect(value.repository.wireAskOwner(askUid)).toMatchObject({
    principalUid: value.owner.principalUid!,
    participantUid: value.owner.participantUid,
    sessionUid: value.ownerActor.sessionUid,
    clientUid: value.ownerActor.clientUid!,
  });

  const replay = value.repository.raiseWireAskIdempotent(
    request,
    () => transportTestUid("ask", 2),
    {
      ...value.ownerActor,
      sessionUid: transportTestUid("ses", 3),
    },
  );
  expect(replay.replayed).toBe(true);
  expect(
    equals(
      RaiseAskResponseSchema,
      replay.response,
      raised.response,
    ),
  ).toBe(true);
  expect(commits).toHaveLength(1);
  expect(attention).toHaveLength(1);

  const answerRequest = create(AnswerAskRequestSchema, {
    askUid,
    selectedOptionKey: "continue",
    idempotencyKey: "answer-1",
  });
  const answered = value.repository.answerWireAskIdempotent(
    answerRequest,
    value.answererActor,
  );
  expect(answered.response.ask).toMatchObject({
    askUid,
    state: AskState.ANSWERED,
  });
  expect(
    answered.response.ask?.resolution?.outcome.case === "answer"
      ? answered.response.ask.resolution.outcome.value
      : undefined,
  ).toMatchObject({
    answeringParticipantUid: value.answerer.participantUid,
    answeringClientUid: value.answererActor.clientUid,
    committedMode: AnswerCommitMode.FORK_RESUME,
  });
  const answerReplay = value.repository.answerWireAskIdempotent(
    answerRequest,
    {
      ...value.answererActor,
      sessionUid: transportTestUid("ses", 4),
    },
  );
  expect(answerReplay.replayed).toBe(true);
  expect(
    equals(
      AnswerAskResponseSchema,
      answerReplay.response,
      answered.response,
    ),
  ).toBe(true);
  expect(commits).toHaveLength(2);
  expect(attention).toHaveLength(2);

  value.repository.close();
  const restarted = new DurableSpaceLedgerRepository(value.path);
  expect(restarted.findAsk(askUid)?.state).toBe(AskState.ANSWERED);
  expect(restarted.wireAskOwner(askUid)?.sessionUid)
    .toBe(value.ownerActor.sessionUid);
  restarted.close();
});

test("isolates wire ownership, controller shapes, capacity, and supersession", () => {
  const value = fixture({
    askStorageLimits: {
      maxPendingAsksPerSpace: 2,
      maxPendingAsksHostWide: 2,
      maxAskPageSize: 100,
    },
  });
  const firstUid = transportTestUid("ask", 10);
  const secondUid = transportTestUid("ask", 11);
  expect(() => value.repository.raiseWireAskIdempotent(
    value.raise("in-place", {
      commitMode: AnswerCommitMode.IN_PLACE,
    }),
    () => firstUid,
    value.ownerActor,
  )).toThrow("requires FORK_RESUME");
  expect(() => value.repository.raiseWireAskIdempotent(
    value.raise("owned-kind", { kind: AskKind.BUDGET }),
    () => firstUid,
    value.ownerActor,
  )).toThrow("kind is not externally ownable");

  value.repository.raiseWireAskIdempotent(
    value.raise("first"),
    () => firstUid,
    value.ownerActor,
  );
  value.repository.raiseWireAskIdempotent(
    value.raise("second"),
    () => secondUid,
    value.ownerActor,
  );
  expect(() => value.repository.raiseWireAskIdempotent(
    value.raise("over-cap"),
    () => transportTestUid("ask", 12),
    value.ownerActor,
  )).toThrow(DurableAskCapacityError);
  expect(value.repository.wireAskOwner(transportTestUid("ask", 12)))
    .toBeUndefined();

  expect(() => value.repository.cancelWireAskIdempotent(
    create(CancelAskRequestSchema, {
      askUid: firstUid,
      reason: "withdrawn",
      idempotencyKey: "foreign-cancel",
    }),
    value.answererActor,
  )).toThrow("exact raising participant");
  const cancelRequest = create(CancelAskRequestSchema, {
    askUid: firstUid,
    reason: "superseded",
    supersededByAskUid: secondUid,
    idempotencyKey: "cancel-first",
  });
  const cancelled = value.repository.cancelWireAskIdempotent(
    cancelRequest,
    value.ownerActor,
  );
  expect(cancelled.response.ask).toMatchObject({
    askUid: firstUid,
    state: AskState.CANCELLED,
  });
  expect(
    value.repository.cancelWireAskIdempotent(
      cancelRequest,
      value.ownerActor,
    ).replayed,
  ).toBe(true);
  expect(() => value.repository.cancelWireAskIdempotent(
    create(CancelAskRequestSchema, {
      ...cancelRequest,
      reason: "changed",
    }),
    value.ownerActor,
  )).toThrow("different request");
  expect(() => value.repository.answerWireAskIdempotent(
    create(AnswerAskRequestSchema, {
      askUid: firstUid,
      selectedOptionKey: "continue",
      idempotencyKey: "late-answer",
    }),
    value.answererActor,
  )).toThrow(DurableAskAlreadyResolvedError);
  value.repository.close();
});

test("materializes wire Ask expiry at equality before restart exposure", () => {
  const value = fixture();
  const askUid = transportTestUid("ask", 20);
  value.repository.raiseWireAskIdempotent(
    value.raise("timed", {
      timeoutMs: 1_000n,
      expiryBehavior: AskExpiryBehavior.RESOLVE_DEFAULT,
      defaultOptionKey: "continue",
    }),
    () => askUid,
    value.ownerActor,
  );
  value.setNow(new Date("2026-07-20T12:00:01.000Z"));
  value.repository.close();

  const restarted = new DurableSpaceLedgerRepository(
    value.path,
    () => new Date("2026-07-20T12:00:01.000Z"),
  );
  const expired = restarted.findAsk(askUid);
  expect(expired).toMatchObject({
    state: AskState.EXPIRED,
  });
  expect(
    expired?.resolution?.outcome.case === "expiry"
      ? expired.resolution.outcome.value
      : undefined,
  ).toMatchObject({
    appliedDefaultOptionKey: "continue",
    reason: "timeout",
  });
  expect(() => restarted.answerWireAskIdempotent(
    create(AnswerAskRequestSchema, {
      askUid,
      selectedOptionKey: "continue",
      idempotencyKey: "too-late",
    }),
    value.answererActor,
  )).toThrow(DurableAskAlreadyResolvedError);
  restarted.close();
});

test("recovers and fires one live wire Ask deadline without another mutation", async () => {
  const value = fixture();
  const waiters: Array<{
    readonly deadline: Date;
    readonly signal: AbortSignal;
    readonly resolve: () => void;
  }> = [];
  const scheduler: WireAskDeadlineScheduler = {
    waitUntil(deadline, signal) {
      return new Promise<void>((resolve) => {
        waiters.push({ deadline, signal, resolve });
      });
    },
  };
  const askUid = transportTestUid("ask", 25);
  value.repository.raiseWireAskIdempotent(
    value.raise("live-timer", {
      timeoutMs: 1_000n,
      expiryBehavior: AskExpiryBehavior.FAIL,
    }),
    () => askUid,
    value.ownerActor,
  );
  const controller = new DurableWireAskController(
    value.repository,
    scheduler,
  );
  expect(controller.recoverPendingDeadlines()).toBe(1);
  expect(waiters).toHaveLength(1);
  expect(waiters[0]!.deadline.toISOString())
    .toBe("2026-07-20T12:00:01.000Z");
  value.setNow(new Date("2026-07-20T12:00:01.000Z"));
  waiters[0]!.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(value.repository.findAsk(askUid)?.state).toBe(AskState.EXPIRED);
  value.repository.close();
});

test("fails restart closed when the wire owner journal loses immutability", () => {
  const value = fixture();
  value.repository.raiseWireAskIdempotent(
    value.raise("tamper"),
    () => transportTestUid("ask", 30),
    value.ownerActor,
  );
  value.repository.close();

  const database = new Database(value.path);
  database.exec("DROP TRIGGER wire_ask_owners_update");
  database.close();
  expect(() => new DurableSpaceLedgerRepository(value.path))
    .toThrow("wire Ask owner trigger is invalid");
});
