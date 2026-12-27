import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { create } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import {
  AnswerCommitMode,
  AskKind,
  AskOptionSchema,
  AskExpiryBehavior,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerAskRequestSchema,
  RaiseAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  completeIntelligenceBudgetScenario,
  intelligenceBudgetScenario,
  startIntelligenceBudgetScenario,
} from "./durable-intelligence-turn-budget-helpers.ts";
import { NOW } from "./durable-budget-admission-helpers.ts";
import {
  databasePath,
  createTypedWorkFoundation,
  memoryEntry,
  memoryIdempotency,
  timestamp,
} from "./durable-space-ledger-2-0-helpers.ts";
import { transportTestUid } from "./transport-test-fixture.ts";

function digest(path: string, callbacks: readonly string[]): string {
  const database = new Database(path, { strict: true });
  try {
    const names = new Set((database.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(({ name }) => name));
    const tables = ["space_ledger", "board_events", "memory_events", "grant_audit", "idempotency_results", "stream_heads"];
    const rows = tables.filter((table) => names.has(table)).map((table) => ({ table, rows: database.query(`SELECT * FROM ${table}`).all().map((row) => Object.fromEntries(Object.entries(row as Record<string, unknown>).map(([key, value]) => [key, value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value]))) }));
    const attention = names.has("attention_state") ? database.query("SELECT * FROM attention_state").all() : [];
    return createHash("sha256").update(JSON.stringify({ callbacks, rows, attention })).digest("hex");
  } finally { database.close(false); }
}

test("golden fixed-clock replay keeps publication and durable projections pinned", () => {
  const path = databasePath();
  const scenario = intelligenceBudgetScenario({
    key: "golden",
    databasePath: path,
    budgetCap: 100n,
    aggregateCap: 50n,
  });
  const repository = scenario.value;
  const callbacks: string[] = [];
  repository.observeCommits((commit) => callbacks.push(`conversation:${commit.spaceUid}:${commit.firstSequence}:${commit.lastSequence}`));
  repository.observeBoardCommits((commit) => callbacks.push(`board:${commit.spaceUid}:${commit.firstSequence}:${commit.lastSequence}`));
  repository.observeMemoryCommits((commit) => callbacks.push(`memory:${commit.spaceUid}:${commit.firstSequence}:${commit.lastSequence}`));
  repository.observeGrantAuditCommits((commit) => callbacks.push(`grant:${commit.hostUid}:${commit.firstSequence}:${commit.lastSequence}`));
  repository.observeAttentionChanges((sequence) => callbacks.push(`attention:${sequence}`));
  const askFoundation = createTypedWorkFoundation(repository, 9_000);
  const answerer = create(ParticipantSchema, {
    participantUid: transportTestUid("prt", 9_007),
    kind: ParticipantKind.HUMAN,
    displayName: "Golden Answerer",
    principalUid: transportTestUid("pri", 9_007),
    createdAt: timestamp(),
  });
  repository.admitParticipant(askFoundation.spaceUid, answerer);
  const askUid = transportTestUid("ask", 9_001);
  repository.raiseWireAskIdempotent(
    create(RaiseAskRequestSchema, {
      spaceUid: askFoundation.spaceUid,
      threadUid: askFoundation.threadUid,
      kind: AskKind.CONFIRMATION,
      prompt: "Continue the golden replay?",
      options: [create(AskOptionSchema, { optionKey: "yes", label: "Yes" })],
      expiryBehavior: AskExpiryBehavior.FAIL,
      commitMode: AnswerCommitMode.FORK_RESUME,
      idempotencyKey: "golden-ask-raise",
    }),
    () => askUid,
    {
      principalUid: askFoundation.principalUid,
      participantUid: askFoundation.participantUid,
      sessionUid: transportTestUid("ses", 9_001),
      clientUid: transportTestUid("clt", 9_001),
    },
  );
  repository.answerWireAskIdempotent(
    create(AnswerAskRequestSchema, {
      askUid,
      selectedOptionKey: "yes",
      idempotencyKey: "golden-ask-answer",
    }),
    {
      principalUid: answerer.principalUid!,
      participantUid: answerer.participantUid,
      sessionUid: transportTestUid("ses", 9_002),
      clientUid: transportTestUid("clt", 9_002),
    },
  );
  repository.writeMemoryEntryIdempotent(memoryEntry("mem_golden"), memoryIdempotency("golden"));
  startIntelligenceBudgetScenario(scenario, 1n, NOW);
  completeIntelligenceBudgetScenario(scenario, create(TurnUsageSchema, {
    promptTokenCount: 3n,
    completionTokenCount: 5n,
  }));
  repository.close();
  expect(digest(path, callbacks)).toBe("b4b94bd33048cf262b8ee45e90c3557d9b52e6f17f668045e784fa3136f95e6e");
});
