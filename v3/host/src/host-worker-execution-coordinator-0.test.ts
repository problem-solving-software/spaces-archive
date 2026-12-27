import { describe, expect, test } from "bun:test";
import {
  AgentProviderSessionPersistence,
  AgentSessionState,
  AgentTurnHeartbeatSchema,
  AgentTurnProgressSchema,
  CODEX_PERSISTENT_PROVIDER_STATE_REF,
  ContentPartSchema,
  DispatchStatus,
  DurableSpaceLedgerRepository,
  ErrorCode,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  ExecutionProfile,
  HarnessFailureDetailSchema,
  HostWorkerExecutionCoordinator,
  InProcessWorkerRelay,
  InvalidRelay,
  NOW,
  PERSISTENT_CODEX_FIXTURE_EXECUTABLE_REF,
  TEST_INSTALLED_CODEX_SEAL,
  TEST_INSTALLED_CODEX_SEAL_SHA256,
  TextPartSchema,
  TurnPartAddedSchema,
  TurnStatus,
  TurnUsageSchema,
  WorkerLaunchProfile,
  appendFourthAgentDispatch,
  appendSecondAgentDispatch,
  appendThirdAgentDispatch,
  canonicalProtoBytes,
  codexFixtureProcessCount,
  create,
  createPersistentCodexFixtureHarness,
  createRestrictedCodexHarness,
  databasePath,
  directories,
  fourthMaterializedContext,
  fourthTurnLease,
  fromBinary,
  isolatedCodexEnvironment,
  join,
  materializedContext,
  mkdirSync,
  mkdtempSync,
  openPrepared,
  prepare,
  projection,
  realpathSync,
  requireCompletedResult,
  secondMaterializedContext,
  secondTurnLease,
  session,
  signedLease,
  signedUsageLease,
  thirdMaterializedContext,
  thirdTurnLease,
  tmpdir,
} from "./host-worker-execution-test-support.ts";
import { CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/installed-claude-code-profile.ts";
import {
  bundledFixture,
} from "./host-worker-execution-coordinator-helpers.ts";

describe("Host Worker execution exchange", () => {
test("runs the restricted Codex fixture through durable bind, progress, and completion", async () => {
    const repository = openPrepared();
    const home = realpathSync(mkdtempSync(join(tmpdir(), "spaces-codex-coordinator.")));
    directories.push(home);
    try {
      const fixture = new URL(
        "../../worker/fixtures/codex-execution-fixture.ts",
        import.meta.url,
      ).pathname;
      const command = [process.execPath, fixture, "normal"];
      const environment = isolatedCodexEnvironment(home);
      const token = signedLease(ExecutionProfile.RESTRICTED, { home, command, environment });
      const codexSession = session();
      codexSession.harnessRef = "openai.codex-app-server";
      codexSession.providerRef = "fixture-provider";
      codexSession.modelRef = "fixture-model";
      repository.issueAgentTurnExecutionLease(token, codexSession, materializedContext());
      const relay = new InProcessWorkerRelay(createRestrictedCodexHarness({
        executablePath: process.execPath,
        fixturePath: fixture,
        fixtureMode: "normal",
        cwd: home,
        environment,
      }));
      const result = await new HostWorkerExecutionCoordinator(repository, relay).execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token),
      );
      requireCompletedResult(result);

      expect(result.completion.finalProgressSeq).toBe(1n);
      expect(repository.findAgentSession("ags_one")).toMatchObject({
        state: AgentSessionState.READY,
        providerSessionRef: "codex-thread-fixture",
      });
      expect(projection(repository)).toMatchObject({
        turnStatus: TurnStatus.COMPLETED,
        dispatchStatus: DispatchStatus.COMPLETED,
        text: "fixture output",
        sequence: 5n,
      });
      expect(relay.active).toBe(false);
      expect(relay.launchProfiles).toEqual([WorkerLaunchProfile.NONE]);
    } finally {
      repository.close();
    }
  });

test("routes pinned Codex usage through durable Host accounting before completion", async () => {
    const repository = openPrepared();
    const home = realpathSync(mkdtempSync(join(tmpdir(), "spaces-codex-usage.")));
    directories.push(home);
    try {
      const fixture = new URL(
        "../../worker/fixtures/codex-execution-fixture.ts",
        import.meta.url,
      ).pathname;
      const command = [process.execPath, fixture, "usage"];
      const environment = isolatedCodexEnvironment(home);
      const token = signedUsageLease(
        200n,
        ExecutionProfile.RESTRICTED,
        { home, command, environment },
      );
      const codexSession = session();
      codexSession.harnessRef = "openai.codex-app-server";
      codexSession.providerRef = "fixture-provider";
      codexSession.modelRef = "fixture-model";
      repository.issueAgentTurnExecutionLease(
        token,
        codexSession,
        materializedContext(),
      );
      const relay = new InProcessWorkerRelay(createRestrictedCodexHarness({
        executablePath: process.execPath,
        fixturePath: fixture,
        fixtureMode: "usage",
        cwd: home,
        environment,
      }));

      const result = await new HostWorkerExecutionCoordinator(repository, relay)
        .execute(canonicalProtoBytes(ExecutionLeaseSchema, token));
      requireCompletedResult(result);

      const expectedUsage = create(TurnUsageSchema, {
        promptTokenCount: 70n,
        completionTokenCount: 30n,
        cachedPromptTokenCount: 20n,
      });
      expect(result.completion.finalLeaseCumulativeUsage).toEqual(expectedUsage);
      expect(repository.snapshot("spc_alpha").turns.find(
        ({ turnUid }) => turnUid === "trn_agent",
      )?.usage).toEqual(expectedUsage);
      expect(repository.findExecutionLeaseCompletion(token.executionLeaseUid))
        .toMatchObject({
          request: {
            finalLeaseCumulativeUsage: {
              promptTokenCount: 70n,
              completionTokenCount: 30n,
              cachedPromptTokenCount: 20n,
            },
          },
        });
      expect(projection(repository)).toMatchObject({
        turnStatus: TurnStatus.COMPLETED,
        dispatchStatus: DispatchStatus.COMPLETED,
        text: "fixture output",
        leaseState: ExecutionLeaseState.COMPLETED,
        sessionState: AgentSessionState.READY,
      });
      expect(relay.active).toBe(false);
    } finally {
      repository.close();
    }
  });

test("commits a credential-free pre-effect Codex failure with a reusable session", async () => {
    const repository = openPrepared();
    const home = realpathSync(mkdtempSync(join(tmpdir(), "spaces-codex-failure.")));
    directories.push(home);
    try {
      const fixture = new URL(
        "../../worker/fixtures/codex-execution-fixture.ts",
        import.meta.url,
      ).pathname;
      const command = [process.execPath, fixture, "version-unsupported"];
      const environment = isolatedCodexEnvironment(home);
      const token = signedLease(ExecutionProfile.RESTRICTED, {
        home,
        command,
        environment,
      });
      const codexSession = session();
      codexSession.harnessRef = "openai.codex-app-server";
      codexSession.providerRef = "fixture-provider";
      codexSession.modelRef = "fixture-model";
      repository.issueAgentTurnExecutionLease(
        token,
        codexSession,
        materializedContext(),
      );
      const relay = new InProcessWorkerRelay(createRestrictedCodexHarness({
        executablePath: process.execPath,
        fixturePath: fixture,
        fixtureMode: "version-unsupported",
        cwd: home,
        environment,
      }));

      const result = await new HostWorkerExecutionCoordinator(repository, relay)
        .execute(canonicalProtoBytes(ExecutionLeaseSchema, token));
      requireCompletedResult(result);

      expect(result.completion).toMatchObject({
        finalProgressSeq: 0n,
        finalLeaseCumulativeUsage: {
          promptTokenCount: 0n,
          completionTokenCount: 0n,
        },
        agentTurn: {
          terminalStatus: TurnStatus.FAILED,
          finalParts: [],
          error: {
            code: ErrorCode.UNSUPPORTED_VERSION,
            message: "Codex version is unsupported",
            retryable: false,
          },
        },
      });
      const snapshot = repository.snapshot("spc_alpha");
      const failedTurn = snapshot.turns.find(({ turnUid }) =>
        turnUid === token.turnUid
      );
      expect(failedTurn).toMatchObject({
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
      });
      const readySession = repository.findAgentSession(token.agentSessionUid!);
      expect(readySession?.state).toBe(AgentSessionState.READY);
      expect(readySession?.lastError).toBeUndefined();
      expect(readySession?.providerSessionRef).toBeUndefined();
      expect(projection(repository)).toMatchObject({
        turnStatus: TurnStatus.FAILED,
        dispatchStatus: DispatchStatus.FAILED,
        leaseState: ExecutionLeaseState.COMPLETED,
        sessionState: AgentSessionState.READY,
        sequence: 4n,
      });
      expect(relay.active).toBe(false);
    } finally {
      repository.close();
    }
  });

test("persists a fresh non-ephemeral Codex binding exactly across Host restart", async () => {
    const path = databasePath();
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    prepare(repository);
    const root = realpathSync(mkdtempSync(join(tmpdir(), "spaces-codex-persistent-host.")));
    directories.push(root);
    const workspace = join(root, "workspace");
    const providerHome = join(root, "provider");
    mkdirSync(workspace, { mode: 0o700 });
    mkdirSync(providerHome, { mode: 0o700 });
    mkdirSync(join(providerHome, ".codex"), { mode: 0o700 });
    mkdirSync(join(providerHome, "tmp"), { mode: 0o700 });
    const fixture = new URL(
      "../../worker/fixtures/codex-execution-fixture.ts",
      import.meta.url,
    ).pathname;
    const command = [process.execPath, fixture, "persistent-normal"];
    const environment = {
      HOME: providerHome,
      CODEX_HOME: join(providerHome, ".codex"),
      PATH: "/usr/bin:/bin",
      TMPDIR: join(providerHome, "tmp"),
      LANG: "C",
      LC_ALL: "C",
      NO_COLOR: "1",
    };
    const token = signedLease(ExecutionProfile.RESTRICTED, {
      home: workspace,
      command,
      environment,
      executableRef: PERSISTENT_CODEX_FIXTURE_EXECUTABLE_REF,
    });
    const codexSession = session(AgentProviderSessionPersistence.PERSISTENT);
    codexSession.harnessRef = "openai.codex-app-server";
    codexSession.providerRef = "openai";
    codexSession.modelRef = "fixture-model";
    codexSession.providerStateRef = CODEX_PERSISTENT_PROVIDER_STATE_REF;
    repository.issueAgentTurnExecutionLease(
      token,
      codexSession,
      materializedContext(),
    );
    const unavailable = new InvalidRelay(new Uint8Array([1]));
    await expect(new HostWorkerExecutionCoordinator(
      repository,
      unavailable,
    ).execute(canonicalProtoBytes(ExecutionLeaseSchema, token))).rejects.toThrow(
      "WORKER_CODEX_PREFLIGHT_UNAVAILABLE",
    );
    expect(unavailable.generations).toEqual([]);
    expect(repository.findExecutionLeaseWorkerGeneration(
      token.executionLeaseUid,
    )).toBeUndefined();
    const relay = new InProcessWorkerRelay(createPersistentCodexFixtureHarness({
      executablePath: process.execPath,
      fixturePath: fixture,
      fixtureMode: "persistent-normal",
      cwd: workspace,
      providerHome,
      environment,
    }));

    const result = await new HostWorkerExecutionCoordinator(repository, relay).execute(
      canonicalProtoBytes(ExecutionLeaseSchema, token),
    );
    requireCompletedResult(result);
    expect(result).toMatchObject({
      generation: 1n,
      replayed: false,
      workerAcknowledged: true,
    });
    expect(result.completion.finalProgressSeq).toBe(1n);
    expect(relay.launchProfiles).toEqual([
      WorkerLaunchProfile.CODEX_PERSISTENT_DEFAULT_V1,
    ]);
    expect(relay.launchSealSha256).toEqual([
      TEST_INSTALLED_CODEX_SEAL_SHA256,
    ]);
    expect(repository.findExecutionLeaseWorkerGenerationSeal(
      token.executionLeaseUid,
    )).toEqual({
      workerGeneration: 1n,
      seal: TEST_INSTALLED_CODEX_SEAL,
      sealSha256: TEST_INSTALLED_CODEX_SEAL_SHA256,
    });
    expect(repository.findAgentSession("ags_one")).toMatchObject({
      state: AgentSessionState.READY,
      providerSessionRef: "codex-thread-fixture",
      providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
      providerStateRef: CODEX_PERSISTENT_PROVIDER_STATE_REF,
    });
    expect(repository.findAgentTurnProviderBinding("trn_agent")).toMatchObject({
      providerSessionRef: "codex-thread-fixture",
      providerTurnRef: "codex-turn-fixture",
      providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
      providerStateRef: CODEX_PERSISTENT_PROVIDER_STATE_REF,
      establishingExecutionLeaseUid: token.executionLeaseUid,
    });
    expect(repository.findExecutionLeaseCompletion(token.executionLeaseUid)).toMatchObject({
      request: { finalProgressSeq: 1n },
      response: {
        agentSession: {
          state: AgentSessionState.READY,
          providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
          providerStateRef: CODEX_PERSISTENT_PROVIDER_STATE_REF,
        },
      },
    });
    expect(projection(repository)).toMatchObject({
      turnStatus: TurnStatus.COMPLETED,
      dispatchStatus: DispatchStatus.COMPLETED,
      text: "fixture output",
      sessionState: AgentSessionState.READY,
      sequence: 5n,
    });
    expect(relay.active).toBe(false);
    expect(codexFixtureProcessCount(fixture)).toBe(0);

    repository.close();
    repository = new DurableSpaceLedgerRepository(path, () => NOW);
    try {
      expect(repository.findAgentSession("ags_one")).toMatchObject({
        state: AgentSessionState.READY,
        providerSessionRef: "codex-thread-fixture",
        providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
        providerStateRef: CODEX_PERSISTENT_PROVIDER_STATE_REF,
      });
      expect(repository.findAgentTurnProviderBinding("trn_agent")).toMatchObject({
        providerSessionRef: "codex-thread-fixture",
        providerTurnRef: "codex-turn-fixture",
        providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
        providerStateRef: CODEX_PERSISTENT_PROVIDER_STATE_REF,
      });
      const replay = await new HostWorkerExecutionCoordinator(repository, relay).execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token),
      );
      requireCompletedResult(replay);
      expect(replay).toMatchObject({ generation: 0n, replayed: true });
      expect(relay.generations).toEqual([1n]);
      expect(codexFixtureProcessCount(fixture)).toBe(0);
    } finally {
      repository.close();
    }
  });

test("resumes one AgentSession across Host and Worker-generation restart with a durable usage baseline", async () => {
    const path = databasePath();
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    prepare(repository);
    const root = realpathSync(mkdtempSync(join(tmpdir(), "spaces-codex-resumed-host.")));
    directories.push(root);
    const workspace = join(root, "workspace");
    const providerHome = join(root, "provider");
    mkdirSync(workspace, { mode: 0o700 });
    mkdirSync(providerHome, { mode: 0o700 });
    mkdirSync(join(providerHome, ".codex"), { mode: 0o700 });
    mkdirSync(join(providerHome, "tmp"), { mode: 0o700 });
    const fixtureSource = new URL(
      "../../worker/fixtures/codex-execution-fixture.ts",
      import.meta.url,
    ).pathname;
    const fixture = await bundledFixture(root, fixtureSource);
    const environment = {
      HOME: providerHome,
      CODEX_HOME: join(providerHome, ".codex"),
      PATH: "/usr/bin:/bin",
      TMPDIR: join(providerHome, "tmp"),
      LANG: "C",
      LC_ALL: "C",
      NO_COLOR: "1",
    };
    const freshCommand = [process.execPath, fixture, "persistent-usage"];
    const first = signedUsageLease(1_000n, ExecutionProfile.RESTRICTED, {
      home: workspace,
      command: freshCommand,
      environment,
      executableRef: PERSISTENT_CODEX_FIXTURE_EXECUTABLE_REF,
    });
    const codexSession = session(AgentProviderSessionPersistence.PERSISTENT);
    codexSession.harnessRef = "openai.codex-app-server";
    codexSession.providerRef = "openai";
    codexSession.modelRef = "fixture-model";
    codexSession.providerStateRef = CODEX_PERSISTENT_PROVIDER_STATE_REF;
    repository.issueAgentTurnExecutionLease(first, codexSession, materializedContext());
    const freshRelay = new InProcessWorkerRelay(createPersistentCodexFixtureHarness({
      executablePath: process.execPath,
      fixturePath: fixture,
      fixtureMode: "persistent-usage",
      cwd: workspace,
      providerHome,
      environment,
    }));
    requireCompletedResult(await new HostWorkerExecutionCoordinator(
      repository,
      freshRelay,
    ).execute(canonicalProtoBytes(ExecutionLeaseSchema, first)));
    expect(repository.snapshot("spc_alpha").turns.find(({ turnUid }) =>
      turnUid === "trn_agent"
    )?.usage).toMatchObject({
      promptTokenCount: 70n,
      completionTokenCount: 30n,
      cachedPromptTokenCount: 20n,
    });
    expect(freshRelay.generations).toEqual([1n]);

    appendSecondAgentDispatch(repository);
    repository.close();
    repository = new DurableSpaceLedgerRepository(path, () => NOW);
    try {
      const durableSession = repository.findAgentSession("ags_one");
      if (durableSession === undefined) throw new Error("durable AgentSession is missing");
      expect(durableSession.providerSessionRef).toBe("codex-thread-fixture");
      const resumedCommand = [process.execPath, fixture, "persistent-resume-usage"];
      const second = secondTurnLease(signedUsageLease(
        1_000n,
        ExecutionProfile.RESTRICTED,
        {
          home: workspace,
          command: resumedCommand,
          environment,
          executableRef: PERSISTENT_CODEX_FIXTURE_EXECUTABLE_REF,
        },
      ));
      const secondContext = secondMaterializedContext();
      repository.issueAgentTurnExecutionLease(second, durableSession, secondContext);
      const resumedRelay = new InProcessWorkerRelay(createPersistentCodexFixtureHarness({
        executablePath: process.execPath,
        fixturePath: fixture,
        fixtureMode: "persistent-resume-usage",
        cwd: workspace,
        providerHome,
        environment,
      }));

      const result = await new HostWorkerExecutionCoordinator(repository, resumedRelay).execute(
        canonicalProtoBytes(ExecutionLeaseSchema, second),
      );
      requireCompletedResult(result);
      expect(result.generation).toBe(2n);
      expect(resumedRelay.generations).toEqual([2n]);
      expect(repository.findAgentSession("ags_one")).toMatchObject({
        state: AgentSessionState.READY,
        providerSessionRef: "codex-thread-fixture",
        providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
      });
      expect(repository.findAgentTurnProviderBinding("trn_agent_two")).toMatchObject({
        providerSessionRef: "codex-thread-fixture",
        providerTurnRef: "codex-turn-resumed-fixture",
        establishingExecutionLeaseUid: "exl_two_turn",
      });
      expect(repository.snapshot("spc_alpha").turns.find(({ turnUid }) =>
        turnUid === "trn_agent_two"
      )?.usage).toMatchObject({
        promptTokenCount: 20n,
        completionTokenCount: 15n,
        cachedPromptTokenCount: 10n,
      });

      appendThirdAgentDispatch(repository);
      const failureCommand = [
        process.execPath,
        fixture,
        "persistent-resume-thread-not-found",
      ];
      const third = thirdTurnLease(signedLease(ExecutionProfile.RESTRICTED, {
        home: workspace,
        command: failureCommand,
        environment,
        executableRef: PERSISTENT_CODEX_FIXTURE_EXECUTABLE_REF,
      }));
      const reusableSession = repository.findAgentSession("ags_one");
      if (reusableSession === undefined) throw new Error("reusable AgentSession is missing");
      repository.issueAgentTurnExecutionLease(
        third,
        reusableSession,
        thirdMaterializedContext(),
      );
      const failureRelay = new InProcessWorkerRelay(createPersistentCodexFixtureHarness({
        executablePath: process.execPath,
        fixturePath: fixture,
        fixtureMode: "persistent-resume-thread-not-found",
        cwd: workspace,
        providerHome,
        environment,
      }));
      const failed = await new HostWorkerExecutionCoordinator(repository, failureRelay).execute(
        canonicalProtoBytes(ExecutionLeaseSchema, third),
      );
      requireCompletedResult(failed);
      expect(failed.generation).toBe(3n);
      expect(failed.completion.agentTurn?.error).toMatchObject({
        code: ErrorCode.NOT_FOUND,
        message: "Provider session was not found",
        retryable: false,
      });
      const failureDetail = failed.completion.agentTurn?.error?.details[0];
      expect(fromBinary(HarnessFailureDetailSchema, failureDetail!.value)).toMatchObject({
        failureReasonRef: "provider_session_not_found",
        executionPhaseRef: "session",
        agentSessionUid: "ags_one",
      });
      expect(repository.findAgentSession("ags_one")).toMatchObject({
        state: AgentSessionState.READY,
        providerSessionRef: "codex-thread-fixture",
      });

      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      const replay = await new HostWorkerExecutionCoordinator(repository, failureRelay).execute(
        canonicalProtoBytes(ExecutionLeaseSchema, third),
      );
      requireCompletedResult(replay);
      expect(replay).toMatchObject({ generation: 0n, replayed: true });
      expect(failureRelay.generations).toEqual([3n]);

      appendFourthAgentDispatch(repository);
      const rejectedCommand = [
        process.execPath,
        fixture,
        "persistent-resume-rejected",
      ];
      const fourth = fourthTurnLease(signedLease(ExecutionProfile.RESTRICTED, {
        home: workspace,
        command: rejectedCommand,
        environment,
        executableRef: PERSISTENT_CODEX_FIXTURE_EXECUTABLE_REF,
      }));
      const stillReusableSession = repository.findAgentSession("ags_one");
      if (stillReusableSession === undefined) {
        throw new Error("resume-rejected AgentSession is missing");
      }
      repository.issueAgentTurnExecutionLease(
        fourth,
        stillReusableSession,
        fourthMaterializedContext(),
      );
      const rejectedRelay = new InProcessWorkerRelay(createPersistentCodexFixtureHarness({
        executablePath: process.execPath,
        fixturePath: fixture,
        fixtureMode: "persistent-resume-rejected",
        cwd: workspace,
        providerHome,
        environment,
      }));
      const rejected = await new HostWorkerExecutionCoordinator(
        repository,
        rejectedRelay,
      ).execute(canonicalProtoBytes(ExecutionLeaseSchema, fourth));
      requireCompletedResult(rejected);
      expect(rejected.generation).toBe(4n);
      expect(rejected.completion.agentTurn?.error).toMatchObject({
        code: ErrorCode.FAILED_PRECONDITION,
        message: "Provider session could not be resumed",
        retryable: false,
      });
      const rejectedDetail = rejected.completion.agentTurn?.error?.details[0];
      expect(fromBinary(HarnessFailureDetailSchema, rejectedDetail!.value)).toMatchObject({
        failureReasonRef: "provider_session_resume_rejected",
        executionPhaseRef: "session",
        agentSessionUid: "ags_one",
      });
      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      const rejectedReplay = await new HostWorkerExecutionCoordinator(
        repository,
        rejectedRelay,
      ).execute(canonicalProtoBytes(ExecutionLeaseSchema, fourth));
      requireCompletedResult(rejectedReplay);
      expect(rejectedReplay).toMatchObject({ generation: 0n, replayed: true });
      expect(rejectedRelay.generations).toEqual([4n]);
      expect(codexFixtureProcessCount(fixture)).toBe(0);
    } finally {
      repository.close();
    }
  });

test("runs generated bind and ordered progress rounds before terminal completion", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const ordering: string[] = [];
      const relay = new InProcessWorkerRelay(async (context) => {
        ordering.push("thread-start");
        await context.bindAgentSessionProvider(
          "foreign-thread-test-only",
          "bind-one",
          AgentProviderSessionPersistence.EPHEMERAL,
        );
        ordering.push("bind-acked");
        await context.reportProgress(create(AgentTurnProgressSchema, {
          progress: { case: "heartbeat", value: create(AgentTurnHeartbeatSchema) },
        }));
        ordering.push("heartbeat-acked");
        const part = create(ContentPartSchema, {
          part: { case: "text", value: create(TextPartSchema, { text: "streamed" }) },
        });
        await context.reportProgress(create(AgentTurnProgressSchema, {
          progress: {
            case: "partAdded",
            value: create(TurnPartAddedSchema, {
              turnUid: "trn_agent",
              partIndex: 0,
              part,
            }),
          },
        }));
        ordering.push("part-acked");
        return { text: "streamed" };
      });
      const result = await new HostWorkerExecutionCoordinator(repository, relay).execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token),
      );
      requireCompletedResult(result);

      expect(ordering).toEqual([
        "thread-start",
        "bind-acked",
        "heartbeat-acked",
        "part-acked",
      ]);
      expect(result.completion.finalProgressSeq).toBe(2n);
      expect(repository.findAgentSession("ags_one")).toMatchObject({
        state: AgentSessionState.READY,
        providerSessionRef: "foreign-thread-test-only",
      });
      expect(projection(repository)).toMatchObject({
        text: "streamed",
        sessionState: AgentSessionState.READY,
        sequence: 5n,
      });
    } finally {
      repository.close();
    }
  });
});

test("rejects a persistent Claude lease before allocating a generation when preflight is unavailable", async () => {
    const repository = openPrepared();
    const token = signedLease(ExecutionProfile.RESTRICTED, {
      home: realpathSync(mkdtempSync(join(tmpdir(), "spaces-claude-preflight."))),
      command: [process.execPath, "/fixture/claude"],
      environment: { PATH: "/usr/bin:/bin" },
    });
    const claudeSession = session(AgentProviderSessionPersistence.PERSISTENT);
    claudeSession.harnessRef = "anthropic.claude-code";
    claudeSession.providerRef = "anthropic";
    claudeSession.modelRef = "fixture-model";
    claudeSession.providerStateRef = CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF;
    repository.issueAgentTurnExecutionLease(token, claudeSession, materializedContext());
    const relay = new InvalidRelay(new Uint8Array([1]));
    try {
      await expect(new HostWorkerExecutionCoordinator(repository, relay).execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token),
      )).rejects.toThrow("WORKER_CLAUDE_CODE_PREFLIGHT_UNAVAILABLE");
      expect(relay.generations).toEqual([]);
      expect(repository.findExecutionLeaseWorkerGeneration(token.executionLeaseUid)).toBeUndefined();
    } finally {
      repository.close();
    }
  });
