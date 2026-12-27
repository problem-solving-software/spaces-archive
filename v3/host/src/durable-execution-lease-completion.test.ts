import { describe, expect, test } from "bun:test";
import {
  AgentSessionState,
  AgentTurnCompletionSchema,
  CompleteExecutionLeaseRequestSchema,
  ContentPartSchema,
  Database,
  DispatchStatus,
  DurableSpaceLedgerRepository,
  ErrorCode,
  ErrorSchema,
  ExecutionAuthoritySchema,
  ExecutionLeasePurpose,
  ExecutionLeaseState,
  NOW,
  ResourceAuthoritySchema,
  TextPartSchema,
  TurnStatus,
  canonicalProtoBytes,
  clone,
  completion,
  consume,
  create,
  directories,
  createHash,
  harnessFailureCompletion,
  join,
  lease,
  materializedContext,
  mkdtempSync,
  open,
  preEffectFailureCompletion,
  prepare,
  session,
  tmpdir,
  ts,
} from "./durable-execution-lease-test-helpers.ts";

describe("durable AGENT_TURN execution leases", () => {
  test("commits final parts, terminal Turn/Dispatch, session, and lease atomically", () => {
    const repository = open();
    try {
      prepare(repository);
      repository.issueAgentTurnExecutionLease(lease(), session(), materializedContext());
      repository.consumeExecutionLease(consume());
      const request = completion();
      const bad = clone(CompleteExecutionLeaseRequestSchema, request);
      bad.resultSha256 = new Uint8Array(32);
      expect(() => repository.completeExecutionLease(bad)).toThrow("does not bind");
      expect(repository.lastSequence("spc_alpha")).toBe(3n);

      const response = repository.completeExecutionLease(request);
      expect(response.state).toBe(ExecutionLeaseState.COMPLETED);
      const snapshot = repository.snapshot("spc_alpha");
      const completedTurn = snapshot.turns.find((turn) => turn.turnUid === "turn_agent");
      expect(completedTurn?.parts[0]?.part.value).toMatchObject({ text: "done" });
      expect(completedTurn?.status).toBe(TurnStatus.COMPLETED);
      expect(snapshot.dispatches[0]?.status).toBe(DispatchStatus.COMPLETED);
      expect(repository.findAgentSession("ags_one")?.state).toBe(AgentSessionState.READY);
      expect(repository.findExecutionLease("exl_one")?.state).toBe(ExecutionLeaseState.COMPLETED);
      expect(repository.lastSequence("spc_alpha")).toBe(5n);
      expect(repository.completeExecutionLease(request)).toEqual(response);
      expect(repository.lastSequence("spc_alpha")).toBe(5n);
    } finally {
      repository.close();
    }
  });

  test("commits and replays an exact pre-effect failure without poisoning the session", () => {
    const repository = open();
    try {
      prepare(repository);
      repository.issueAgentTurnExecutionLease(
        lease(),
        session(),
        materializedContext(),
      );
      repository.consumeExecutionLease(consume());
      const request = preEffectFailureCompletion();
      const leaking = clone(CompleteExecutionLeaseRequestSchema, request);
      leaking.agentTurn!.error!.message =
        "raw provider error at /Users/example/.codex with token";
      leaking.resultSha256 = createHash("sha256")
        .update(canonicalProtoBytes(
          AgentTurnCompletionSchema,
          leaking.agentTurn!,
        ))
        .digest();
      expect(() => repository.completeExecutionLease(leaking))
        .toThrow("failure mapping is invalid");
      const fabricated = clone(CompleteExecutionLeaseRequestSchema, request);
      fabricated.agentTurn!.finalParts.push(create(ContentPartSchema, {
        part: { case: "text", value: create(TextPartSchema, { text: "not acknowledged" }) },
      }));
      fabricated.resultSha256 = createHash("sha256")
        .update(canonicalProtoBytes(AgentTurnCompletionSchema, fabricated.agentTurn!))
        .digest();
      expect(() => repository.completeExecutionLease(fabricated))
        .toThrow("cannot append or delete acknowledged parts");
      expect(repository.lastSequence("spc_alpha")).toBe(3n);
      const response = repository.completeExecutionLease(request);

      expect(response).toMatchObject({
        state: ExecutionLeaseState.COMPLETED,
        turn: {
          status: TurnStatus.FAILED,
          parts: [],
          error: {
            code: ErrorCode.UNSUPPORTED_VERSION,
            message: "Codex version is unsupported",
            retryable: false,
          },
          usage: {
            promptTokenCount: 0n,
            completionTokenCount: 0n,
          },
        },
        agentSession: {
          state: AgentSessionState.READY,
          lastError: undefined,
        },
      });
      expect(repository.lastSequence("spc_alpha")).toBe(4n);
      expect(repository.completeExecutionLease(request)).toEqual(response);
      expect(repository.lastSequence("spc_alpha")).toBe(4n);

      const changed = clone(CompleteExecutionLeaseRequestSchema, request);
      changed.agentTurn!.error!.code = ErrorCode.CAPABILITY_UNAVAILABLE;
      changed.agentTurn!.error!.message = "Codex is unavailable";
      changed.resultSha256 = createHash("sha256")
        .update(canonicalProtoBytes(
          AgentTurnCompletionSchema,
          changed.agentTurn!,
        ))
        .digest();
      expect(() => repository.completeExecutionLease(changed))
        .toThrow("failure mapping is invalid");
      expect(repository.lastSequence("spc_alpha")).toBe(4n);
    } finally {
      repository.close();
    }
  });

  test("revalidates the complete failure journal after restart and rejects tampering", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-failed-completion-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    try {
      prepare(repository);
      repository.issueAgentTurnExecutionLease(
        lease(),
        session(),
        materializedContext(),
      );
      repository.consumeExecutionLease(consume());
      const request = preEffectFailureCompletion();
      const response = repository.completeExecutionLease(request);
      repository.close();

      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      expect(repository.findExecutionLeaseCompletion("exl_one")).toEqual({
        request,
        response,
      });
      repository.close();

      const database = new Database(path, { strict: true });
      database.query(
        `UPDATE execution_lease_completions
         SET request_sha256 = ? WHERE execution_lease_uid = ?`,
      ).run(new Uint8Array(32), "exl_one");
      database.close();

      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      expect(() => repository.findExecutionLeaseCompletion("exl_one"))
        .toThrow("stored ExecutionLease completion is inconsistent");
    } finally {
      repository.close();
    }
  });

  test.each([
    ["provider_process_spawn_failed", ErrorCode.UNAVAILABLE,
      "Execution harness process could not start", true, "spawn", undefined, undefined],
    ["provider_process_exited", ErrorCode.UNAVAILABLE,
      "Execution harness process exited", true, "turn", undefined, 17],
    ["provider_protocol_violation", ErrorCode.FAILED_PRECONDITION,
      "Execution harness violated its protocol", false, "turn", undefined, undefined],
    ["harness_compatibility_mismatch", ErrorCode.UNSUPPORTED_VERSION,
      "Codex version is unsupported", false, "discovery", undefined, undefined],
    ["server_request_declined", ErrorCode.CAPABILITY_UNAVAILABLE,
      "Execution harness request was declined", false, "turn", undefined, undefined],
    ["output_limit_exceeded", ErrorCode.RESOURCE_EXHAUSTED,
      "Execution output limit was exceeded", false, "turn", "maximum_output_bytes", undefined],
    ["context_limit_exceeded", ErrorCode.RESOURCE_EXHAUSTED,
      "Execution context limit was exceeded", false, "session", "maximum_context_bytes", undefined],
    ["token_limit_exceeded", ErrorCode.RESOURCE_EXHAUSTED,
      "Execution token limit was reached", false, "turn", "maximum_token_count", undefined],
    ["cleanup_failed", ErrorCode.INTERNAL,
      "Execution harness cleanup failed", false, "cleanup", undefined, undefined],
  ] as const)("retains exact typed %s failure truth across restart", (
    reasonRef,
    code,
    message,
    retryable,
    phaseRef,
    resourceLimitRef,
    childExitCode,
  ) => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-harness-failure-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    try {
      prepare(repository);
      const token = lease();
      if (reasonRef === "output_limit_exceeded") {
        token.authority!.resources!.maximumOutputBytes = 1n;
        token.authoritySha256 = createHash("sha256")
          .update(canonicalProtoBytes(ExecutionAuthoritySchema, token.authority!))
          .digest();
      }
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      repository.consumeExecutionLease(consume(token));
      const request = harnessFailureCompletion(
        reasonRef,
        code,
        message,
        retryable,
        phaseRef,
        resourceLimitRef,
        childExitCode,
      );
      const response = repository.completeExecutionLease(request);
      expect(response.turn?.status).toBe(TurnStatus.FAILED);
      expect(response.turn?.error).toEqual(request.agentTurn?.error);
      expect(response.agentSession?.state).toBe(AgentSessionState.READY);
      repository.close();

      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      const turn = repository.snapshot("spc_alpha").turns.find(
        (candidate) => candidate.turnUid === "turn_agent",
      );
      expect(turn?.error).toEqual(request.agentTurn?.error);
      expect(repository.snapshot("spc_alpha").dispatches[0]?.status)
        .toBe(DispatchStatus.FAILED);
      expect(repository.findExecutionLeaseCompletion("exl_one")).toEqual({
        request,
        response,
      });
    } finally {
      repository.close();
    }
  });

  test("binds issuance to the durable hosted-agent principal and Agent identity", () => {
    const repository = open();
    try {
      prepare(repository);
      const wrongPrincipal = lease();
      wrongPrincipal.principalUid = "pri_00000000000070008000000000000005";
      expect(() => repository.issueAgentTurnExecutionLease(wrongPrincipal, session(), materializedContext()))
        .toThrow("queued Dispatch target");

      const wrongAgent = session();
      wrongAgent.agentUid = "agt_other";
      expect(() => repository.issueAgentTurnExecutionLease(lease(), wrongAgent, materializedContext()))
        .toThrow("queued Dispatch target");
      expect(repository.findExecutionLease("exl_one")).toBeUndefined();
      expect(repository.lastSequence("spc_alpha")).toBe(2n);
    } finally {
      repository.close();
    }
  });

  test("rejects a Worker completion above the signed output cap without durable drift", () => {
    const repository = open();
    try {
      prepare(repository);
      const token = lease();
      token.authority!.resources = create(ResourceAuthoritySchema, {
        maximumOutputBytes: 1n,
        maximumContextBytes: 4096n,
      });
      token.authoritySha256 = createHash("sha256")
        .update(canonicalProtoBytes(ExecutionAuthoritySchema, token.authority!))
        .digest();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      repository.consumeExecutionLease(consume(token));
      expect(() => repository.completeExecutionLease(completion()))
        .toThrow("maximum_output_bytes");
      expect(repository.findExecutionLease("exl_one")?.state)
        .toBe(ExecutionLeaseState.CONSUMED);
      expect(repository.findAgentSession("ags_one")?.state)
        .toBe(AgentSessionState.RUNNING);
      expect(repository.lastSequence("spc_alpha")).toBe(3n);
    } finally {
      repository.close();
    }
  });

  test("reconciles a nonresumable crash to exactly one failed terminal fact", () => {
    const repository = open();
    try {
      prepare(repository);
      repository.issueAgentTurnExecutionLease(lease(), session(), materializedContext());
      repository.consumeExecutionLease(consume());
      const error = create(ErrorSchema, {
        code: ErrorCode.UNAVAILABLE,
        message: "worker exited",
        retryable: true,
      });
      repository.reconcileNonresumableAgentTurnCrash("exl_one", error);
      expect(repository.lastSequence("spc_alpha")).toBe(4n);
      expect(repository.snapshot("spc_alpha").turns.find((turn) =>
        turn.turnUid === "turn_agent"
      )?.status).toBe(TurnStatus.FAILED);
      expect(repository.findAgentSession("ags_one")?.state).toBe(AgentSessionState.FAILED);
      repository.reconcileNonresumableAgentTurnCrash("exl_one", error);
      expect(repository.lastSequence("spc_alpha")).toBe(4n);
    } finally {
      repository.close();
    }
  });

  test("closes purpose fields and terminalizes an expired issued lease before effect", () => {
    let now = NOW;
    const repository = open(() => now);
    try {
      prepare(repository);
      const wrongPurpose = lease();
      wrongPurpose.purpose = ExecutionLeasePurpose.WORK_PRECHECK;
      expect(() => repository.issueAgentTurnExecutionLease(wrongPurpose, session(), materializedContext()))
        .toThrow("purpose-closed");
      const token = lease(ts(60n));
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      now = new Date(NOW.getTime() + 120_000);
      expect(() => repository.consumeExecutionLease(consume(token))).toThrow("expired");
      expect(repository.findExecutionLease("exl_one")?.state).toBe(ExecutionLeaseState.EXPIRED);
      expect(repository.snapshot("spc_alpha").turns.find((turn) =>
        turn.turnUid === "turn_agent"
      )?.status).toBe(TurnStatus.CANCELLED);
      expect(repository.findExecutionLeaseInterruption("exl_one")).toBeUndefined();
      expect(repository.lastSequence("spc_alpha")).toBe(3n);
    } finally {
      repository.close();
    }
  });
});
