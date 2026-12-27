import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { create } from "@bufbuild/protobuf";
import {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  AgentSessionState,
  MaterializedContentPartSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { ContentPartSchema, DispatchStatus, TurnStatus, TurnUsageSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { UsageAccountingSource } from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { HostWorkerTurnCancellationController } from "./host-worker-turn-cancellation.ts";
import { HostedIntelligenceTurnRunner } from "./hosted-intelligence-turn-runner.ts";
import { ErrorCode, ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { FIXED_DATE, admitAgent, createFoundation, databasePath, dispatchCreated } from "./durable-space-ledger-helpers.ts";

function setup(path = databasePath(), options?: ConstructorParameters<typeof DurableSpaceLedgerRepository>[2]): { repository: DurableSpaceLedgerRepository; context: ReturnType<typeof create<typeof MaterializedExecutionContextSchema>>; path: string } {
  const repository = new DurableSpaceLedgerRepository(path, () => FIXED_DATE, options);
  createFoundation(repository);
  admitAgent(repository);
  repository.append("spc_alpha", { event: dispatchCreated(), participantUid: "prt_owner", emittedAt: FIXED_DATE });
  const context = create(MaterializedExecutionContextSchema, {
    inputTurnUid: "turn_input",
    turns: [create(MaterializedTurnSchema, {
      turnUid: "turn_input", participantUid: "prt_owner", threadUid: "thr_main", spaceUid: "spc_alpha",
      contentParts: [create(MaterializedContentPartSchema, { partIndex: 0, part: create(ContentPartSchema, { part: { case: "text", value: { text: "hello" } } }) })],
    })],
  });
  return { repository, context, path };
}

function spaceEventCase(envelope: ReturnType<DurableSpaceLedgerRepository["replay"]>[number]): string | undefined {
  return envelope.event.case === "ledger" ? envelope.event.value?.event.case : undefined;
}

describe("durable Foundation Models Turn lifecycle", () => {
  function session(agentSessionUid: string) {
    return create(AgentSessionSchema, {
      agentSessionUid, agentUid: "agt_one", participantUid: "prt_agent", spaceUid: "spc_alpha", threadUid: "thr_main",
      harnessRef: "apple.foundation-models", providerRef: "apple", modelRef: "apple.default",
      providerSessionPersistence: AgentProviderSessionPersistence.EPHEMERAL,
      createdAt: { seconds: 1_752_494_400n, nanos: 0 }, updatedAt: { seconds: 1_752_494_400n, nanos: 0 },
    });
  }

  test("starts and completes without a lease", () => {
    const { repository, context } = setup();
    try {
      const session = create(AgentSessionSchema, {
        agentSessionUid: "ags_fm",
        agentUid: "agt_one",
        participantUid: "prt_agent",
        spaceUid: "spc_alpha",
        threadUid: "thr_main",
        harnessRef: "apple.foundation-models",
        providerRef: "apple",
        modelRef: "apple.default",
        providerSessionPersistence: AgentProviderSessionPersistence.EPHEMERAL,
        createdAt: { seconds: BigInt(Math.floor(FIXED_DATE.getTime() / 1000)), nanos: 0 },
        updatedAt: { seconds: BigInt(Math.floor(FIXED_DATE.getTime() / 1000)), nanos: 0 },
      });
      const started = repository.startIntelligenceAgentTurn(session, "turn_agent", context, 1n, FIXED_DATE);
      expect(started.envelopes).toHaveLength(1);
      const completed = repository.completeIntelligenceAgentTurn("turn_agent", 1n, create(ContentPartSchema, { part: { case: "text", value: { text: "answer" } } }), undefined, FIXED_DATE);
      expect(completed.envelopes).toHaveLength(2);
      expect(repository.findExecutionLease("exl_missing")).toBeUndefined();
      expect(repository.findAgentSession("ags_fm")?.state).toBe(AgentSessionState.COMPLETED);
      expect(repository.snapshot("spc_alpha").turns.find((turn) => turn.turnUid === "turn_agent")?.status).toBe(TurnStatus.COMPLETED);
    } finally { repository.close(); }
  });

  test("completes an Intelligence turn with reported usage", () => {
    const { repository, context, path } = setup();
    try {
      const session = create(AgentSessionSchema, {
        agentSessionUid: "ags_usage", agentUid: "agt_one", participantUid: "prt_agent", spaceUid: "spc_alpha", threadUid: "thr_main",
        harnessRef: "apple.foundation-models", providerRef: "apple", modelRef: "apple.default",
        providerSessionPersistence: AgentProviderSessionPersistence.EPHEMERAL,
        createdAt: { seconds: BigInt(Math.floor(FIXED_DATE.getTime() / 1000)), nanos: 0 }, updatedAt: { seconds: BigInt(Math.floor(FIXED_DATE.getTime() / 1000)), nanos: 0 },
      });
      repository.startIntelligenceAgentTurn(session, "turn_agent", context, 1n, FIXED_DATE);
      const usage = create(TurnUsageSchema, { promptTokenCount: 3n, completionTokenCount: 5n });
      const completed = repository.completeIntelligenceAgentTurn("turn_agent", 1n, create(ContentPartSchema, { part: { case: "text", value: { text: "answer" } } }), usage, FIXED_DATE);
      expect(repository.replay("spc_alpha").slice(-3).map(spaceEventCase)).toEqual(["turnStarted", "partAdded", "turnCompleted"]);
      expect(completed.turn.usage).toEqual(usage);
      const database = new Database(path, { readonly: true });
      try {
        expect(database.query("SELECT execution_lease_uid, token_source FROM usage_attribution_revisions WHERE turn_uid = 'turn_agent'").all()).toEqual([{ execution_lease_uid: null, token_source: UsageAccountingSource.PROVIDER_REPORTED }]);
        expect(database.query("SELECT COUNT(*) AS count FROM usage_accounting_entries WHERE turn_uid = 'turn_agent'").get()).toEqual({ count: 1 });
        expect(database.query("SELECT COUNT(*) AS count FROM budget_reservations WHERE turn_uid = 'turn_agent'").get()).toEqual({ count: 0 });
      } finally { database.close(false); }
      expect(repository.findAgentSession("ags_usage")?.state).toBe(AgentSessionState.COMPLETED);
      expect(repository.snapshot("spc_alpha").dispatches[0]?.status).toBe(DispatchStatus.COMPLETED);
    } finally { repository.close(); }
  });

  test("fails stale Intelligence turns exactly once on restart and keeps going past an unreconcilable row", () => {
    const diagnostics: unknown[] = [];
    const { repository, context, path } = setup(databasePath(), { diagnosticSink: (record) => diagnostics.push(record) });
    try {
      const session = create(AgentSessionSchema, { agentSessionUid: "ags_restart", agentUid: "agt_one", participantUid: "prt_agent", spaceUid: "spc_alpha", threadUid: "thr_main", harnessRef: "apple.foundation-models", providerRef: "apple", modelRef: "apple.default", providerSessionPersistence: AgentProviderSessionPersistence.EPHEMERAL, createdAt: { seconds: 1_752_494_400n, nanos: 0 }, updatedAt: { seconds: 1_752_494_400n, nanos: 0 } });
      repository.startIntelligenceAgentTurn(session, "turn_agent", context, 1n, FIXED_DATE);
      const database = new Database(path);
      try {
        database.exec("PRAGMA foreign_keys = OFF");
        const row = database.query("SELECT agent_session_uid, host_generation, materialized_context_sha256, materialized_context, started_at FROM intelligence_turn_executions WHERE turn_uid = 'turn_agent'").get() as { agent_session_uid: string; host_generation: Uint8Array; materialized_context_sha256: Uint8Array; materialized_context: Uint8Array; started_at: Uint8Array };
        database.query("INSERT INTO intelligence_turn_executions(turn_uid, agent_session_uid, host_generation, materialized_context_sha256, materialized_context, started_at, state) VALUES (?, ?, ?, ?, ?, ?, 1)").run("turn_broken", row.agent_session_uid, row.host_generation, row.materialized_context_sha256, row.materialized_context, row.started_at);
      } finally { database.close(false); }
      const before = repository.lastSequence("spc_alpha");
      const result = repository.failStaleIntelligenceAgentTurnsOnRestart(2n, FIXED_DATE);
      expect(result.reconciled).toHaveLength(1);
      expect(result.reconciled[0]?.turn.error?.code).toBe(10);
      expect(result.failedTurnUids).toEqual(["turn_broken"]);
      const quarantined = new Database(path, { readonly: true });
      try { expect(quarantined.query("SELECT state FROM intelligence_turn_executions WHERE turn_uid = 'turn_broken'").get()).toEqual({ state: 3 }); } finally { quarantined.close(false); }
      expect(diagnostics).toHaveLength(1);
      expect(repository.snapshot("spc_alpha").turns.find((turn) => turn.turnUid === "turn_agent")?.status).toBe(TurnStatus.FAILED);
      expect(repository.replay("spc_alpha").map(spaceEventCase)).toContain("turnFailed");
      expect(repository.failStaleIntelligenceAgentTurnsOnRestart(2n, FIXED_DATE)).toEqual({ reconciled: [], failedTurnUids: [] });
      expect(() => repository.completeIntelligenceAgentTurn("turn_agent", 1n, create(ContentPartSchema, { part: { case: "text", value: { text: "late" } } }), undefined, FIXED_DATE)).toThrow();
      expect(repository.lastSequence("spc_alpha")).toBe(before + 1n);
    } finally { repository.close(); }
  });

  test("cancels a running Intelligence runner and ignores its late completion", async () => {
    const { repository, context } = setup();
    try {
      const session = create(AgentSessionSchema, { agentSessionUid: "ags_cancel", agentUid: "agt_one", participantUid: "prt_agent", spaceUid: "spc_alpha", threadUid: "thr_main", harnessRef: "apple.foundation-models", providerRef: "apple", modelRef: "apple.default", providerSessionPersistence: AgentProviderSessionPersistence.EPHEMERAL, createdAt: { seconds: 1_752_494_400n, nanos: 0 }, updatedAt: { seconds: 1_752_494_400n, nanos: 0 } });
      repository.startIntelligenceAgentTurn(session, "turn_agent", context, 1n, FIXED_DATE);
      let resolvePrompt!: (response: { outcome: "COMPLETED"; text: string }) => void;
      const runningTurns = new Map<string, HostedIntelligenceTurnRunner>();
      const runner = new HostedIntelligenceTurnRunner({
        bridge: { prompt: () => new Promise((resolve) => { resolvePrompt = resolve as typeof resolvePrompt; }) },
        ledger: {
          started: () => {}, part: () => {}, completed: () => {},
          failed: (reason) => repository.failIntelligenceAgentTurn("turn_agent", 1n, create(ErrorSchema, { code: reason === "interrupted" ? ErrorCode.CANCELLED : ErrorCode.INTERNAL, message: reason }), reason === "interrupted" ? TurnStatus.CANCELLED : TurnStatus.FAILED, FIXED_DATE),
        },
      });
      runningTurns.set("turn_agent", runner);
      const running = runner.run({ turnUid: "turn_agent", modelRef: "apple.default", prompt: "hello" });
      await new HostWorkerTurnCancellationController(repository, {} as never, runningTurns).cancelTurn("turn_agent", "prt_owner", new AbortController().signal);
      expect(repository.snapshot("spc_alpha").turns.find((turn) => turn.turnUid === "turn_agent")?.status).toBe(TurnStatus.CANCELLED);
      expect(repository.replay("spc_alpha").map(spaceEventCase).filter((event) => event === "turnCancelled")).toHaveLength(1);
      resolvePrompt({ outcome: "COMPLETED", text: "late" });
      await running;
      expect(repository.replay("spc_alpha").map(spaceEventCase).filter((event) => event === "turnCompleted" || event === "partAdded")).toHaveLength(0);
    } finally { repository.close(); }
  });

  test("quarantines the execution but fails a present Turn when its session is broken", () => {
    const diagnostics: unknown[] = [];
    const { repository, context, path } = setup(databasePath(), { diagnosticSink: (record) => diagnostics.push(record) });
    try {
      const session = create(AgentSessionSchema, { agentSessionUid: "ags_broken_session", agentUid: "agt_one", participantUid: "prt_agent", spaceUid: "spc_alpha", threadUid: "thr_main", harnessRef: "apple.foundation-models", providerRef: "apple", modelRef: "apple.default", providerSessionPersistence: AgentProviderSessionPersistence.EPHEMERAL, createdAt: { seconds: 1_752_494_400n, nanos: 0 }, updatedAt: { seconds: 1_752_494_400n, nanos: 0 } });
      repository.startIntelligenceAgentTurn(session, "turn_agent", context, 1n, FIXED_DATE);
      const database = new Database(path);
      try { database.exec("PRAGMA foreign_keys = OFF; DELETE FROM agent_sessions WHERE agent_session_uid = 'ags_broken_session';"); } finally { database.close(false); }
      const result = repository.failStaleIntelligenceAgentTurnsOnRestart(2n, FIXED_DATE);
      expect(result.failedTurnUids).toEqual(["turn_agent"]);
      expect(repository.snapshot("spc_alpha").turns.find((turn) => turn.turnUid === "turn_agent")?.status).toBe(TurnStatus.FAILED);
      expect(repository.snapshot("spc_alpha").turns.find((turn) => turn.turnUid === "turn_agent")?.error?.code).toBe(ErrorCode.INTERNAL);
      expect(repository.replay("spc_alpha").map(spaceEventCase)).toContain("turnFailed");
      expect(diagnostics).toHaveLength(1);
    } finally { repository.close(); }
  });

  test("completes a response of exactly 262,144 ASCII bytes", () => {
    const { repository, context } = setup();
    try {
      repository.startIntelligenceAgentTurn(session("ags_ascii_limit"), "turn_agent", context, 1n, FIXED_DATE);
      const part = create(ContentPartSchema, { part: { case: "text", value: { text: "a".repeat(262_144) } } });
      expect(repository.completeIntelligenceAgentTurn("turn_agent", 1n, part, undefined, FIXED_DATE).turn.status).toBe(TurnStatus.COMPLETED);
    } finally { repository.close(); }
  });

  test("rejects a response of 262,145 ASCII bytes", () => {
    const { repository, context } = setup();
    try {
      repository.startIntelligenceAgentTurn(session("ags_ascii_over"), "turn_agent", context, 1n, FIXED_DATE);
      const part = create(ContentPartSchema, { part: { case: "text", value: { text: "a".repeat(262_145) } } });
      expect(() => repository.completeIntelligenceAgentTurn("turn_agent", 1n, part, undefined, FIXED_DATE)).toThrow("output exceeds maximum");
      expect(repository.snapshot("spc_alpha").turns.find((turn) => turn.turnUid === "turn_agent")?.status).toBe(TurnStatus.RUNNING);
    } finally { repository.close(); }
  });

  test("measures multibyte response text in UTF-8 bytes", () => {
    const { repository, context } = setup();
    try {
      repository.startIntelligenceAgentTurn(session("ags_utf8_limit"), "turn_agent", context, 1n, FIXED_DATE);
      const part = create(ContentPartSchema, { part: { case: "text", value: { text: "é".repeat(131_072) } } });
      expect(repository.completeIntelligenceAgentTurn("turn_agent", 1n, part, undefined, FIXED_DATE).turn.status).toBe(TurnStatus.COMPLETED);
    } finally { repository.close(); }
  });
});
