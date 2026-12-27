import { describe, expect, test } from "bun:test";
import {
  recoveredAskOwners,
} from "./host-router-0-0-helpers.ts";
import {
  create,
} from "@bufbuild/protobuf";
import {
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  AskState,
  ContentPartSchema,
  DispatchUsageCapsSchema,
  DispatchStatus,
  UsageCapsSchema,
  TargetUsageCapsSchema,
  TextPartSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateDispatchRequestSchema,
  CreateDispatchResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  ArchiveBudgetRequestSchema,
  ArchiveBudgetResponseSchema,
  BudgetDraftSchema,
  CreateBudgetRequestSchema,
  CreateBudgetResponseSchema,
  GetBudgetRequestSchema,
  GetBudgetResponseSchema,
  ListBudgetsRequestSchema,
  ListBudgetsResponseSchema,
  PreflightBudgetRequestSchema,
  PreflightBudgetResponseSchema,
  UpdateBudgetRequestSchema,
  UpdateBudgetResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  BudgetScopeSchema,
  BudgetState,
  BudgetWindowKind,
  BudgetWindowSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import {
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  CapabilitySchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import type {
  HostRouterConfiguration,
  HostTrustStore,
} from "./host-router.ts";
import type {
  HostBundleCoordinator,
} from "./host-bundle-coordinator.ts";
import {
  createRecoveredHostRouter,
  DurableHostRouter,
} from "./host-router.ts";
import {
  FIXED_DATE,
  admitHostedAgent,
  authenticate,
  completeAskRuntime,
  createDispatchRequest,
  createSpaceRequest,
  databasePath,
  enableAskCapability,
  enableBudgetCapability,
  fixture,
  request,
  successPayload,
  uid,
} from "./host-router-helpers.ts";

describe("BudgetService", () => {
test("rejects absent, dependent, and mismatched Budget capability offers", () => {
    const absent = fixture();
    try {
      const { connection } = authenticate(
        absent.configuration,
        absent.pair.privateKey,
      );
      const result = connection.handleRequest(request(
        uid("req", 180),
        "spaces.v1.BudgetService.GetBudget",
        GetBudgetRequestSchema,
        create(GetBudgetRequestSchema, { budgetUid: uid("bgt", 180) }),
      ));
      expect(
        result.response.result.case === "error" &&
          result.response.result.value.code,
      ).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
      const askResult = connection.handleRequest(request(
        uid("req", 201),
        "spaces.v1.AskService.AnswerAsk",
        AnswerAskRequestSchema,
        create(AnswerAskRequestSchema, {
          askUid: uid("ask", 201),
          selectedOptionKey: "deny",
          idempotencyKey: "absent-asks",
        }),
      ));
      expect(
        askResult.response.result.case === "error" &&
          askResult.response.result.value.code,
      ).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
    } finally {
      absent.repository.close();
    }

    const dependency = fixture(undefined, 1, () => FIXED_DATE, true);
    try {
      enableBudgetCapability(dependency);
      dependency.configuration.serverHello.capabilities.splice(
        dependency.configuration.serverHello.capabilities.findIndex(
          (capability) => capability.name === "profile.usage",
        ),
        1,
      );
      expect(() => new DurableHostRouter(dependency.configuration))
        .toThrow("core.budgets/1 requires profile.usage/1");
    } finally {
      dependency.repository.close();
    }

    const policy = fixture();
    try {
      enableBudgetCapability(policy);
      expect(() => new DurableHostRouter(policy.configuration))
        .toThrow("trusted admission policy");
    } finally {
      policy.repository.close();
    }

    const mismatch = fixture(undefined, 1, () => FIXED_DATE, true);
    try {
      enableBudgetCapability(mismatch);
      const capability = mismatch.configuration.serverHello.capabilities
        .find((candidate) => candidate.name === "core.budgets")!;
      capability.limits.max_budget_page_size! += 1n;
      expect(() => new DurableHostRouter(mismatch.configuration))
        .toThrow("exact enforced Budget limits");
    } finally {
      mismatch.repository.close();
    }

    const extra = fixture(undefined, 1, () => FIXED_DATE, true);
    try {
      enableBudgetCapability(extra);
      const capability = extra.configuration.serverHello.capabilities
        .find((candidate) => candidate.name === "core.budgets")!;
      capability.limits.max_usage_page_size = 100n;
      expect(() => new DurableHostRouter(extra.configuration))
        .toThrow("exact enforced Budget limits");
    } finally {
      extra.repository.close();
    }

    const missingUpdateController = fixture(
      undefined,
      1,
      () => FIXED_DATE,
      true,
    );
    try {
      enableBudgetCapability(missingUpdateController);
      const {
        budgetUpdateController: _budgetUpdateController,
        ...configuration
      } = missingUpdateController.configuration;
      expect(() => new DurableHostRouter(configuration))
        .toThrow("consumed-live Budget update controller");
    } finally {
      missingUpdateController.repository.close();
    }

    const asks = fixture();
    try {
      asks.configuration.serverHello.capabilities.push(
        create(CapabilitySchema, {
          name: "core.asks",
          version: 1,
          limits: { max_pending_asks_per_space: 100n },
        }),
      );
      expect(() => new DurableHostRouter(asks.configuration))
        .toThrow("core.asks/1 metadata is invalid");
    } finally {
      asks.repository.close();
    }
  });

test("advertises core.asks only with every recovered production owner", () => {
    const values = fixture(undefined, 1, () => FIXED_DATE, true);
    enableBudgetCapability(values);
    enableAskCapability(values);
    const complete = {
      ...values.configuration,
      ...recoveredAskOwners(values.configuration),
    } satisfies HostRouterConfiguration;
    try {
      expect(() => new DurableHostRouter(complete))
        .toThrow("core.asks/1 requires recovered Host construction");
      expect(() => createRecoveredHostRouter(complete)).not.toThrow();
      expect(() => createRecoveredHostRouter({
        ...complete,
        repository: {} as DurableSpaceLedgerRepository,
      })).toThrow("repository-owned durable production owners");
      expect(() => createRecoveredHostRouter({
        ...complete,
        trustStore: {} as HostTrustStore,
      })).toThrow("repository-owned durable production owners");
      expect(() => createRecoveredHostRouter({
        ...complete,
        executionCancellation: {} as NonNullable<
          HostRouterConfiguration["executionCancellation"]
        >,
      })).toThrow("repository-owned durable production owners");
      expect(() => createRecoveredHostRouter({
        ...complete,
        bundleCoordinator: {} as HostBundleCoordinator,
      })).toThrow("repository-owned durable production owners");
      const recoveredOwnerSlots = [
        "askMutationController",
        "askAnswerController",
        "budgetUpdateController",
        "grantAskAnswerController",
        "grantCreationController",
        "grantExpiryController",
        "grantRevocationController",
        "autonomySessionRevocationController",
        "principalReadController",
      ] as const;
      for (const owner of recoveredOwnerSlots) {
        expect(() => createRecoveredHostRouter({
          ...complete,
          [owner]: { coordinatesRepository: () => false },
        })).toThrow("repository-owned durable production owners");

        const { [owner]: _missing, ...incomplete } = complete;
        expect(() => createRecoveredHostRouter(incomplete))
          .toThrow("core.asks/1 requires repository-owned durable production owners");
      }
    } finally {
      values.repository.close();
    }
  });

test("routes six scoped methods with confidential snapshots and pure preflight", () => {
    const values = fixture(undefined, 1, () => FIXED_DATE, true);
    enableBudgetCapability(values);
    try {
      const { connection } = authenticate(
        values.configuration,
        values.pair.privateKey,
      );
      const alpha = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 181), "budget-alpha"),
      )), CreateSpaceResponseSchema)!.space!;
      const beta = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 182), "budget-beta"),
      )), CreateSpaceResponseSchema)!.space!;
      const budgetDraft = (
        displayName: string,
        maximumTokenCount: bigint,
        spaceUid = alpha.spaceUid,
      ) => create(BudgetDraftSchema, {
        displayName,
        scope: create(BudgetScopeSchema, {
          container: { case: "spaceUid", value: spaceUid },
          participantUid: values.participant.participantUid,
          providerRef: "provider.test",
          modelRef: "model.test",
        }),
        window: create(BudgetWindowSchema, {
          kind: BudgetWindowKind.LIFETIME,
        }),
        caps: create(UsageCapsSchema, { maximumTokenCount }),
      });
      const createFirst = create(CreateBudgetRequestSchema, {
        budget: budgetDraft("First", 50n),
        idempotencyKey: "budget-first",
      });
      const first = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 183),
        "spaces.v1.BudgetService.CreateBudget",
        CreateBudgetRequestSchema,
        createFirst,
      ))), CreateBudgetResponseSchema)!.budget!;
      const firstUid = first.budget!.budgetUid;
      expect(firstUid.startsWith("bgt_")).toBe(true);

      const exact = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 184),
        "spaces.v1.BudgetService.GetBudget",
        GetBudgetRequestSchema,
        create(GetBudgetRequestSchema, { budgetUid: firstUid }),
      ))), GetBudgetResponseSchema)!.budget!;
      expect(exact.budget?.displayName).toBe("First");

      const beforePreflight = values.repository.findBudget(firstUid);
      const preflight = anyUnpack(successPayload(connection.handleRequest(
        request(
          uid("req", 185),
          "spaces.v1.BudgetService.PreflightBudget",
          PreflightBudgetRequestSchema,
          create(PreflightBudgetRequestSchema, {
            spaceUid: alpha.spaceUid,
            participantUid: values.participant.participantUid,
            providerRef: "provider.test",
            modelRef: "model.test",
            requestedCaps: create(UsageCapsSchema, {
              maximumTokenCount: 80n,
            }),
          }),
        ),
      )), PreflightBudgetResponseSchema)!;
      expect(preflight.allowed).toBe(false);
      expect(preflight.applicableBudgetUids).toEqual([firstUid]);
      expect(preflight.exceeded?.violations[0]?.budgetUid).toBe(firstUid);
      expect(values.repository.findBudget(firstUid)).toEqual(beforePreflight);

      const second = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 186),
        "spaces.v1.BudgetService.CreateBudget",
        CreateBudgetRequestSchema,
        create(CreateBudgetRequestSchema, {
          budget: budgetDraft("Second", 200n),
          idempotencyKey: "budget-second",
        }),
      ))), CreateBudgetResponseSchema)!.budget!;
      const listRequest = create(ListBudgetsRequestSchema, {
        spaceUid: alpha.spaceUid,
        limit: 1,
      });
      const pageOne = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 187),
        "spaces.v1.BudgetService.ListBudgets",
        ListBudgetsRequestSchema,
        listRequest,
      ))), ListBudgetsResponseSchema)!;
      const pageOneAgain = anyUnpack(successPayload(
        connection.handleRequest(request(
          uid("req", 188),
          "spaces.v1.BudgetService.ListBudgets",
          ListBudgetsRequestSchema,
          listRequest,
        )),
      ), ListBudgetsResponseSchema)!;
      expect(pageOne.budgets).toHaveLength(1);
      expect(pageOne.nextCursor).toBeDefined();
      expect(pageOneAgain.nextCursor).toBeDefined();
      expect(pageOneAgain.nextCursor).not.toBe(pageOne.nextCursor);
      expect(pageOne.nextCursor).not.toContain(firstUid);
      const third = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 197),
        "spaces.v1.BudgetService.CreateBudget",
        CreateBudgetRequestSchema,
        create(CreateBudgetRequestSchema, {
          budget: budgetDraft("Third", 300n),
          idempotencyKey: "budget-third",
        }),
      ))), CreateBudgetResponseSchema)!.budget!;
      const pageTwo = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 189),
        "spaces.v1.BudgetService.ListBudgets",
        ListBudgetsRequestSchema,
        create(ListBudgetsRequestSchema, {
          ...listRequest,
          cursor: pageOne.nextCursor,
        }),
      ))), ListBudgetsResponseSchema)!;
      expect(pageTwo.budgets).toHaveLength(1);
      expect(new Set([
        pageOne.budgets[0]!.budget!.budgetUid,
        pageTwo.budgets[0]!.budget!.budgetUid,
      ])).toEqual(new Set([firstUid, second.budget!.budgetUid]));
      const changedFilter = connection.handleRequest(request(
        uid("req", 198),
        "spaces.v1.BudgetService.ListBudgets",
        ListBudgetsRequestSchema,
        create(ListBudgetsRequestSchema, {
          spaceUid: alpha.spaceUid,
          states: [BudgetState.ARCHIVED],
          limit: 1,
          cursor: pageOne.nextCursor,
        }),
      ));
      expect(
        changedFilter.response.result.case === "error" &&
          changedFilter.response.result.value.code,
      ).toBe(ErrorCode.INVALID_ARGUMENT);
      const tamperedCursor = `${pageOne.nextCursor!.slice(0, -1)}${
        pageOne.nextCursor!.endsWith("A") ? "B" : "A"
      }`;
      const tampered = connection.handleRequest(request(
        uid("req", 199),
        "spaces.v1.BudgetService.ListBudgets",
        ListBudgetsRequestSchema,
        create(ListBudgetsRequestSchema, {
          spaceUid: alpha.spaceUid,
          limit: 1,
          cursor: tamperedCursor,
        }),
      ));
      expect(
        tampered.response.result.case === "error" &&
          tampered.response.result.value.code,
      ).toBe(ErrorCode.INVALID_ARGUMENT);

      const move = create(UpdateBudgetRequestSchema, {
        budgetUid: firstUid,
        budget: budgetDraft("Moved", 60n, beta.spaceUid),
        expectedRevisionCount: 1,
        idempotencyKey: "budget-move",
      });
      values.authorization.deniedSpaceUids.add(beta.spaceUid);
      const deniedMove = connection.handleRequest(request(
        uid("req", 190),
        "spaces.v1.BudgetService.UpdateBudget",
        UpdateBudgetRequestSchema,
        move,
      ));
      expect(
        deniedMove.response.result.case === "error" &&
          deniedMove.response.result.value.code,
      ).toBe(ErrorCode.PERMISSION_DENIED);
      expect(values.repository.findBudget(firstUid)?.budget?.revisionCount)
        .toBe(1);
      values.authorization.deniedSpaceUids.delete(beta.spaceUid);

      const update = create(UpdateBudgetRequestSchema, {
        budgetUid: firstUid,
        budget: budgetDraft("Updated", 60n),
        expectedRevisionCount: 1,
        idempotencyKey: "budget-update",
      });
      const updated = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 191),
        "spaces.v1.BudgetService.UpdateBudget",
        UpdateBudgetRequestSchema,
        update,
      ))), UpdateBudgetResponseSchema)!.budget!;
      expect(updated.budget?.revisionCount).toBe(2);

      const archive = create(ArchiveBudgetRequestSchema, {
        budgetUid: firstUid,
        expectedRevisionCount: 2,
        idempotencyKey: "budget-archive",
      });
      const archived = anyUnpack(successPayload(connection.handleRequest(
        request(
          uid("req", 192),
          "spaces.v1.BudgetService.ArchiveBudget",
          ArchiveBudgetRequestSchema,
          archive,
        ),
      )), ArchiveBudgetResponseSchema)!.budget!;
      expect(archived.budget?.state).toBe(BudgetState.ARCHIVED);
      const archiveReplay = anyUnpack(successPayload(connection.handleRequest(
        request(
          uid("req", 193),
          "spaces.v1.BudgetService.ArchiveBudget",
          ArchiveBudgetRequestSchema,
          archive,
        ),
      )), ArchiveBudgetResponseSchema)!.budget!;
      expect(archiveReplay).toEqual(archived);

      const active = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 194),
        "spaces.v1.BudgetService.ListBudgets",
        ListBudgetsRequestSchema,
        create(ListBudgetsRequestSchema, { spaceUid: alpha.spaceUid }),
      ))), ListBudgetsResponseSchema)!;
      expect(active.budgets.map((view) => view.budget?.budgetUid))
        .toEqual([second.budget!.budgetUid, third.budget!.budgetUid]);
      const archivedOnly = anyUnpack(successPayload(
        connection.handleRequest(request(
          uid("req", 195),
          "spaces.v1.BudgetService.ListBudgets",
          ListBudgetsRequestSchema,
          create(ListBudgetsRequestSchema, {
            spaceUid: alpha.spaceUid,
            states: [BudgetState.ARCHIVED],
          }),
        )),
      ), ListBudgetsResponseSchema)!;
      expect(archivedOnly.budgets.map((view) => view.budget?.budgetUid))
        .toEqual([firstUid]);
      const global = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 200),
        "spaces.v1.BudgetService.ListBudgets",
        ListBudgetsRequestSchema,
        create(ListBudgetsRequestSchema),
      ))), ListBudgetsResponseSchema)!;
      expect(global.budgets).toHaveLength(2);
      expect(values.authorization.requests.at(-1)?.scope)
        .toEqual({ hostWide: true });

      values.authorization.deniedSpaceUids.add(alpha.spaceUid);
      const hidden = connection.handleRequest(request(
        uid("req", 196),
        "spaces.v1.BudgetService.GetBudget",
        GetBudgetRequestSchema,
        create(GetBudgetRequestSchema, { budgetUid: firstUid }),
      ));
      expect(
        hidden.response.result.case === "error" &&
          hidden.response.result.value.code,
      ).toBe(ErrorCode.NOT_FOUND);
      expect(values.authorization.requests.at(-1)?.participantUid)
        .toBe(values.participant.participantUid);
    } finally {
      values.repository.close();
    }
  });

test("admits public Dispatches atomically and blocks an exhausted Budget with exact replay", () => {
    const path = databasePath();
    const values = fixture(path, 1, () => FIXED_DATE, true);
    enableBudgetCapability(values);
    enableAskCapability(values);
    const productionConfiguration = completeAskRuntime(values.configuration);
    try {
      const { connection } = authenticate(
        productionConfiguration,
        values.pair.privateKey,
      );
      const space = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 216), "public-budget-admission"),
      )), CreateSpaceResponseSchema)!.space!;
      const target = admitHostedAgent(values.repository, space.spaceUid, 216);
      const beforeController = values.repository.lastSequence(space.spaceUid);
      const missingController = connection.handleRequest(createDispatchRequest(
        uid("req", 226),
        space.spaceUid,
        space.defaultThreadUid,
        [target.participantUid],
        "missing-budget-controller",
      ));
      expect(
        missingController.response.result.case === "error" &&
          missingController.response.result.value.code,
      ).toBe(ErrorCode.FAILED_PRECONDITION);
      expect(values.repository.lastSequence(space.spaceUid))
        .toBe(beforeController);
      const controller = admitHostedAgent(values.repository, space.spaceUid, 900);
      expect(values.configuration.budgetControllerParticipantUid).toBeDefined();
      expect(controller.participantUid)
        .toBe(values.configuration.budgetControllerParticipantUid!);

      anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 217),
        "spaces.v1.BudgetService.CreateBudget",
        CreateBudgetRequestSchema,
        create(CreateBudgetRequestSchema, {
          budget: create(BudgetDraftSchema, {
            displayName: "Public Dispatch budget",
            scope: create(BudgetScopeSchema, {
              container: { case: "spaceUid", value: space.spaceUid },
              participantUid: target.participantUid,
              providerRef: "provider.test",
              modelRef: "model.test",
            }),
            window: create(BudgetWindowSchema, {
              kind: BudgetWindowKind.LIFETIME,
            }),
            caps: create(UsageCapsSchema, { maximumTokenCount: 100n }),
          }),
          idempotencyKey: "public-dispatch-budget",
        }),
      ))), CreateBudgetResponseSchema);

      const usageCaps = create(DispatchUsageCapsSchema, {
        targetCaps: [create(TargetUsageCapsSchema, {
          participantUid: target.participantUid,
          caps: create(UsageCapsSchema, { maximumTokenCount: 80n }),
        })],
      });
      const dispatchRequest = (
        requestUid: string,
        idempotencyKey: string,
        text: string,
      ) => request(
        requestUid,
        "spaces.v1.ConversationService.CreateDispatch",
        CreateDispatchRequestSchema,
        create(CreateDispatchRequestSchema, {
          spaceUid: space.spaceUid,
          threadUid: space.defaultThreadUid,
          parts: [create(ContentPartSchema, {
            part: { case: "text", value: create(TextPartSchema, { text }) },
          })],
          targetParticipantUids: [target.participantUid],
          usageCaps,
          idempotencyKey,
        }),
      );

      const before = values.repository.lastSequence(space.spaceUid);
      const admitted = anyUnpack(successPayload(connection.handleRequest(
        dispatchRequest(uid("req", 218), "public-admitted", "first"),
      )), CreateDispatchResponseSchema)!.dispatch!;
      expect(admitted.status).toBe(DispatchStatus.RUNNING);
      expect(admitted.requestedUsageCaps).toEqual(usageCaps);
      expect(
        admitted.effectiveUsageCaps?.targetCaps[0]?.caps?.maximumTokenCount,
      ).toBe(80n);

      const blockedRequest = dispatchRequest(
        uid("req", 219),
        "public-blocked",
        "second",
      );
      const blocked = anyUnpack(successPayload(connection.handleRequest(
        blockedRequest,
      )), CreateDispatchResponseSchema)!.dispatch!;
      expect(blocked.status).toBe(DispatchStatus.BLOCKED);
      expect(blocked.askUid?.startsWith("ask_")).toBe(true);
      expect(blocked.targets.map((targetState) => targetState.turnStatus))
        .toEqual([TurnStatus.QUEUED]);
      expect(
        values.repository.replay(space.spaceUid, before + 2n)
          .map((envelope) =>
            envelope.event.case === "ledger"
              ? envelope.event.value.event.case
              : envelope.event.case
          ),
      ).toEqual(["dispatchCreated", "askRaised", "dispatchStatusChanged"]);

      const head = values.repository.lastSequence(space.spaceUid);
      const replay = anyUnpack(successPayload(connection.handleRequest(
        dispatchRequest(uid("req", 220), "public-blocked", "second"),
      )), CreateDispatchResponseSchema)!.dispatch!;
      expect(replay).toEqual(blocked);
      expect(values.repository.lastSequence(space.spaceUid)).toBe(head);

      const changed = connection.handleRequest(
        dispatchRequest(uid("req", 221), "public-blocked", "changed"),
      );
      expect(
        changed.response.result.case === "error" &&
          changed.response.result.value.code,
      ).toBe(ErrorCode.INVALID_ARGUMENT);
      expect(values.repository.lastSequence(space.spaceUid)).toBe(head);

      const downgraded = fixture(path, 1, () => FIXED_DATE, true);
      try {
        downgraded.configuration.serverHello.capabilities.splice(
          downgraded.configuration.serverHello.capabilities.findIndex(
            (capability) => capability.name === "profile.usage",
          ),
          1,
        );
        const downgradedConnection = authenticate(
          downgraded.configuration,
          downgraded.pair.privateKey,
        ).connection;
        const replayAfterDowngrade = anyUnpack(successPayload(
          downgradedConnection.handleRequest(dispatchRequest(
            uid("req", 227),
            "public-blocked",
            "second",
          )),
        ), CreateDispatchResponseSchema)!.dispatch!;
        expect(replayAfterDowngrade).toEqual(blocked);
        expect(downgraded.repository.lastSequence(space.spaceUid)).toBe(head);
      } finally {
        downgraded.repository.close();
      }

      const budgetAsk = values.repository.snapshot(space.spaceUid).asks.find(
        (ask) => ask.askUid === blocked.askUid,
      )!;
      if (budgetAsk.detail.case !== "budget") {
        throw new Error("blocked public Dispatch lost its Budget Ask detail");
      }
      const approvalOption = budgetAsk.detail.value.variants[0]!.optionKey;
      const answer = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 228),
        "spaces.v1.AskService.AnswerAsk",
        AnswerAskRequestSchema,
        create(AnswerAskRequestSchema, {
          askUid: budgetAsk.askUid,
          selectedOptionKey: approvalOption,
          idempotencyKey: "public-budget-approval",
        }),
      ))), AnswerAskResponseSchema)!.ask!;
      expect(answer.state).toBe(AskState.ANSWERED);
      expect(values.repository.findDispatch(blocked.dispatchUid)?.status)
        .toBe(DispatchStatus.RUNNING);
    } finally {
      values.repository.close();
    }
  });
});
