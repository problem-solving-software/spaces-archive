import { create, fromBinary } from "@bufbuild/protobuf";

import type {
  CreateWorkItemRequest,
  CreateWorkItemResponse,
  ListWorkAttemptsRequest,
  ListWorkAttemptsResponse,
  ListWorkItemsRequest,
  ListWorkItemsResponse,
  ListWorkSnapshotRequest,
  ListWorkSnapshotResponse,
  StartWorkItemRequest,
  StartWorkItemResponse,
  UpdateWorkItemRequest,
  UpdateWorkItemResponse,
  PauseWorkItemRequest,
  PauseWorkItemResponse,
  ResumeWorkItemRequest,
  ResumeWorkItemResponse,
  CancelWorkItemRequest,
  CancelWorkItemResponse,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  GetWorkAttemptResponseSchema,
  GetWorkItemResponseSchema,
  StartWorkItemResponseSchema,
  WorkEffectInvocationSchema,
  WorkEffectPhase,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  AutonomyState,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  WorkAttempt,
  WorkItem,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import { WorkAttemptState } from
  "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  type ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  Error as ProtocolError,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  DurableLedgerInvariantError,
  DurableSpaceLedgerRepository,
  type DurableScheduledWorkEligibility,
  type DurableWorkActor,
} from "./durable-space-ledger.ts";
import {
  PrivateWorkReadService,
  type PrivateWorkReadSession,
} from "./private-work-read-service.ts";
import { workEffectOperationInputSha256 } from "./work-effect-kernel.ts";

export interface WorkServiceUidAllocator {
  (prefix: "wrk" | "run" | "job" | "dsp" | "trn" | "ask"): string;
}

export interface WorkEffectLeaseIssuer {
  issue(
    invocation: NonNullable<Parameters<typeof workEffectOperationInputSha256>[0]>,
    operationInputSha256: Uint8Array,
    subject: {
      readonly workItem: WorkItem;
      readonly workAttempt: WorkAttempt;
      readonly purpose: ExecutionLeasePurpose.WORK_PRECHECK |
        ExecutionLeasePurpose.WORK_VERIFICATION;
    },
  ): ExecutionLease;
}

export interface WorkEffectLeaseExecutor {
  executeLease(executionLeaseFrame: Uint8Array, signal: AbortSignal): Promise<void>;
}

export interface WorkEffectRuntime {
  readonly leaseIssuer: WorkEffectLeaseIssuer;
  readonly executor: WorkEffectLeaseExecutor;
}

export class WorkServicePromptedError extends Error {
  constructor(
    readonly error: ProtocolError,
    readonly askUid: string,
  ) {
    super("Work Start requires a Grant Ask answer");
    this.name = "WorkServicePromptedError";
  }
}

export class WorkServiceDeniedError extends Error {
  constructor(readonly error: ProtocolError) {
    super("Work Start was denied");
    this.name = "WorkServiceDeniedError";
  }
}

export class WorkEffectRuntimeUnavailableError extends Error {
  constructor() {
    super(
      "precheck and verification effects require the Worker lease runtime",
    );
    this.name = "WorkEffectRuntimeUnavailableError";
  }
}

/**
 * Public Work profile coordinator.
 *
 * The repository owns every durable mutation. This class only resolves the
 * fixed execution identity, drives the existing Grant prompt path, and binds
 * eligible attempts to the ordinary Dispatch transaction. Command-bearing
 * work stops at the explicit Worker-lease seam in this slice.
 */
export class WorkRpcService {
  readonly #repository: DurableSpaceLedgerRepository;
  readonly #reads: PrivateWorkReadService;
  readonly #uid: WorkServiceUidAllocator;
  readonly #clock: () => Date;
  readonly #challengeNonce: () => Uint8Array;
  readonly #budgetControllerParticipantUid: string | undefined;
  readonly #workEffectRuntime: WorkEffectRuntime | undefined;
  readonly #activeEffects = new Map<string, {
    readonly controller: AbortController;
    readonly executionLeaseUid: string;
  }>();
  readonly #stopObservingBoard: () => void;
  #scanGeneration = 0;
  #scanQueued = false;

  constructor(input: {
    readonly repository: DurableSpaceLedgerRepository;
    readonly cursorKey: Uint8Array;
    readonly maximumFrameBytes: number;
    readonly uid: WorkServiceUidAllocator;
    readonly clock?: () => Date;
    readonly challengeNonce?: () => Uint8Array;
    readonly budgetControllerParticipantUid?: string;
    readonly workEffectRuntime?: WorkEffectRuntime;
  }) {
    this.#repository = input.repository;
    this.#reads = new PrivateWorkReadService(
      input.repository,
      input.cursorKey,
      input.maximumFrameBytes,
    );
    this.#uid = input.uid;
    this.#clock = input.clock ?? (() => new Date());
    this.#challengeNonce = input.challengeNonce ?? (() => crypto.getRandomValues(
      new Uint8Array(32),
    ));
    this.#budgetControllerParticipantUid =
      input.budgetControllerParticipantUid;
    this.#workEffectRuntime = input.workEffectRuntime;
    this.#stopObservingBoard = input.workEffectRuntime === undefined
      ? () => {}
      : input.repository.observeBoardCommits(() => {
        this.#scanRunnableEffects();
      });
    if (
      input.repository.budgetAdmissionRuntimeAvailable() &&
      this.#budgetControllerParticipantUid === undefined
    ) {
      throw new DurableLedgerInvariantError(
        "Work service Budget admission requires a controller Participant",
      );
    }
  }

  coordinatesRepository(repository: DurableSpaceLedgerRepository): boolean {
    return repository === this.#repository;
  }

  close(): void {
    this.#scanGeneration += 1;
    this.#stopObservingBoard();
    for (const active of this.#activeEffects.values()) {
      try {
        this.#repository.recordWorkEffectExecutionFailure(
          active.executionLeaseUid,
          "host_shutdown",
        );
      } finally {
        active.controller.abort(new Error("Host shutdown"));
      }
    }
    this.#activeEffects.clear();
  }

  createWorkItem(
    request: CreateWorkItemRequest,
    actor: DurableWorkActor,
  ): CreateWorkItemResponse {
    const draft = request.workItem;
    if (draft === undefined) {
      throw new DurableLedgerInvariantError("WorkItem draft is required");
    }
    const execution = draft.autonomySessionUid === undefined
      ? {
        principalUid: actor.principalUid,
        participantUid: actor.participantUid,
      }
      : this.#executionIdentity(draft.autonomySessionUid);
    return this.#repository.createWorkItemFoundationIdempotent(
      request,
      this.#uid("wrk"),
      actor,
      execution,
      this.#clock(),
      draft.schedule === undefined ? undefined : this.#uid("job"),
    ).response;
  }

  updateWorkItem(
    request: UpdateWorkItemRequest,
    actor: DurableWorkActor,
  ): UpdateWorkItemResponse {
    const current = this.#repository.findWorkItem(request.workItemUid);
    return this.#repository.updateWorkItemFoundationIdempotent(
      request,
      actor,
      this.#clock(),
      current?.schedule === undefined && request.workItem?.schedule !== undefined
        ? this.#uid("job")
        : undefined,
    ).response;
  }

  startWorkItem(
    request: StartWorkItemRequest,
    actor: DurableWorkActor,
  ): StartWorkItemResponse {
    const current = this.#repository.findWorkItem(request.workItemUid);
    if (current === undefined) {
      throw new DurableLedgerInvariantError("WorkItem does not exist");
    }
    if (
      (current.precheck !== undefined || current.verification !== undefined) &&
      this.#workEffectRuntime === undefined
    ) {
      throw new WorkEffectRuntimeUnavailableError();
    }
    const outcome = this.#repository.beginPromptableManualWorkAttemptIdempotent(
      request,
      this.#uid("run"),
      this.#uid("ask"),
      this.#challengeNonce(),
      actor,
    );
    if (outcome.case === "denied") {
      throw new WorkServiceDeniedError(outcome.error);
    }
    if (outcome.case === "prompted") {
      throw new WorkServicePromptedError(outcome.error, outcome.ask.askUid);
    }
    const attempt = outcome.result.response.workAttempt;
    if (attempt === undefined) {
      throw new DurableLedgerInvariantError(
        "Work Start did not persist its attempt",
      );
    }
    this.#advanceAttempt(attempt.workAttemptUid);
    return create(StartWorkItemResponseSchema, {
      workAttempt: this.#repository.findWorkAttempt(attempt.workAttemptUid),
    });
  }

  pauseWorkItem(
    request: PauseWorkItemRequest,
    actor: DurableWorkActor,
  ): PauseWorkItemResponse {
    return this.#repository.pauseWorkItemFoundationIdempotent(
      request,
      actor,
      this.#clock(),
    ).response;
  }

  resumeWorkItem(
    request: ResumeWorkItemRequest,
    actor: DurableWorkActor,
  ): ResumeWorkItemResponse {
    return this.#repository.resumeWorkItemFoundationIdempotent(
      request,
      actor,
      this.#clock(),
    ).response;
  }

  cancelWorkItem(
    request: CancelWorkItemRequest,
    actor: DurableWorkActor,
  ): CancelWorkItemResponse {
    const result = this.#repository.cancelWorkItemFoundationIdempotent(
      request,
      actor,
      this.#clock(),
    );
    const workAttemptUid = result.workAttempt?.workAttemptUid;
    if (workAttemptUid !== undefined) {
      this.#activeEffects.get(workAttemptUid)?.controller.abort(
        new DOMException("WorkItem cancelled", "AbortError"),
      );
    }
    return result.response;
  }

  getWorkItem(workItemUid: string) {
    const workItem = this.#repository.findWorkItem(workItemUid);
    return workItem === undefined
      ? undefined
      : create(GetWorkItemResponseSchema, { workItem });
  }

  getWorkAttempt(workAttemptUid: string) {
    const workAttempt = this.#repository.findWorkAttempt(workAttemptUid);
    return workAttempt === undefined
      ? undefined
      : create(GetWorkAttemptResponseSchema, { workAttempt });
  }

  listWorkItems(
    session: PrivateWorkReadSession,
    request: ListWorkItemsRequest,
  ): ListWorkItemsResponse {
    return this.#reads.listWorkItems(session, request);
  }

  listWorkAttempts(
    session: PrivateWorkReadSession,
    request: ListWorkAttemptsRequest,
  ): ListWorkAttemptsResponse {
    return this.#reads.listWorkAttempts(session, request);
  }

  listWorkSnapshot(
    session: PrivateWorkReadSession,
    request: ListWorkSnapshotRequest,
  ): ListWorkSnapshotResponse {
    return this.#reads.listWorkSnapshot(session, request);
  }

  evaluateSchedules(
    eligibility: (workItem: WorkItem) => DurableScheduledWorkEligibility,
    at: Date = this.#clock(),
  ): readonly WorkAttempt[] {
    const evaluated = this.#repository.evaluateDueWorkSchedules(
      at,
      () => this.#uid("run"),
      (workItem) => {
        if (
          (workItem.precheck !== undefined || workItem.verification !== undefined) &&
          this.#workEffectRuntime === undefined
        ) {
          return "worker_unavailable";
        }
        if (workItem.autonomySessionUid !== undefined) {
          const session = this.#repository.findAutonomySession(
            workItem.autonomySessionUid,
          );
          if (session?.state !== AutonomyState.ACTIVE) {
            return "autonomy_inactive";
          }
        }
        return eligibility(workItem);
      },
    );
    for (const workAttemptUid of evaluated.dispatchableAttemptUids) {
      this.#advanceAttempt(workAttemptUid);
    }
    return evaluated.attempts.map((attempt) =>
      this.#repository.findWorkAttempt(attempt.workAttemptUid) ?? attempt
    );
  }

  recoverPendingDispatches(): number {
    let recovered = 0;
    for (const space of this.#repository.listSpaces()) {
      let afterWorkAttemptUid: string | undefined;
      do {
        const page = this.#repository.listWorkAttemptPage({
          spaceUid: space.spaceUid,
          limit: this.#repository.workStorageLimits().maxPageSize,
          ...(afterWorkAttemptUid === undefined
            ? {}
            : { afterWorkAttemptUid }),
        });
        for (const workAttempt of page.workAttempts) {
          if (
            workAttempt.state !== WorkAttemptState.PENDING &&
            workAttempt.state !== WorkAttemptState.PRECHECKING &&
            workAttempt.state !== WorkAttemptState.VERIFYING
          ) continue;
          this.#advanceAttempt(workAttempt.workAttemptUid);
          recovered += 1;
        }
        afterWorkAttemptUid = page.nextWorkAttemptUid;
      } while (afterWorkAttemptUid !== undefined);
    }
    return recovered;
  }

  #executionIdentity(autonomySessionUid: string) {
    const session = this.#repository.findAutonomySession(autonomySessionUid);
    if (session?.state !== AutonomyState.ACTIVE) {
      throw new DurableLedgerInvariantError("AutonomySession is inactive");
    }
    return {
      principalUid: session.delegatePrincipalUid,
      participantUid: session.delegateParticipantUid,
    };
  }

  #dispatchAttempt(workAttemptUid: string): void {
    const attempt = this.#repository.findWorkAttempt(workAttemptUid);
    const workItem = attempt === undefined
      ? undefined
      : this.#repository.findWorkItem(attempt.workItemUid);
    if (attempt === undefined || workItem === undefined) {
      throw new DurableLedgerInvariantError(
        "Work Dispatch ownership is missing",
      );
    }
    this.#repository.bindPendingWorkAttemptDispatchIdempotent(
      workAttemptUid,
      {
        dispatchUid: this.#uid("dsp"),
        inputTurnUid: this.#uid("trn"),
        targetTurnUids: workItem.targetParticipantUids.map(() =>
          this.#uid("trn")
        ),
        ...(this.#repository.budgetAdmissionRuntimeAvailable()
          ? {
            budgetAskUid: this.#uid("ask"),
            budgetControllerParticipantUid:
              this.#budgetControllerParticipantUid!,
          }
          : {}),
      },
      {
        principalUid: workItem.executionPrincipalUid,
        participantUid: workItem.executionParticipantUid,
      },
    );
  }

  #advanceAttempt(workAttemptUid: string): void {
    const attempt = this.#repository.findWorkAttempt(workAttemptUid);
    const item = attempt === undefined
      ? undefined
      : this.#repository.findWorkItem(attempt.workItemUid);
    if (attempt === undefined || item === undefined) return;
    if (attempt.state === WorkAttemptState.PENDING) {
      if (item.precheck === undefined || attempt.precheckResult !== undefined) {
        this.#dispatchAttempt(workAttemptUid);
        return;
      }
      this.#issueAndExecuteEffect(item, attempt, WorkEffectPhase.PRECHECK, 0);
      return;
    }
    if (attempt.state === WorkAttemptState.PRECHECKING) {
      const live = this.#repository.findLiveWorkEffectLeaseForAttempt(workAttemptUid);
      if (live !== undefined) this.#executeEffect(workAttemptUid, live);
      return;
    }
    if (attempt.state !== WorkAttemptState.VERIFYING || item.verification === undefined) return;
    const index = attempt.verificationResult?.commandResults.length ?? 0;
    if (index >= item.verification.commands.length) return;
    const live = this.#repository.findLiveWorkEffectLeaseForAttempt(workAttemptUid);
    if (live !== undefined) {
      this.#executeEffect(workAttemptUid, live);
      return;
    }
    this.#issueAndExecuteEffect(item, attempt, WorkEffectPhase.VERIFICATION, index);
  }

  #issueAndExecuteEffect(
    item: WorkItem,
    attempt: WorkAttempt,
    phase: WorkEffectPhase.PRECHECK | WorkEffectPhase.VERIFICATION,
    index: number,
  ): void {
    const runtime = this.#workEffectRuntime;
    if (runtime === undefined) throw new WorkEffectRuntimeUnavailableError();
    const command = phase === WorkEffectPhase.PRECHECK
      ? item.precheck
      : item.verification?.commands[index];
    if (command === undefined) {
      throw new DurableLedgerInvariantError("Work effect command is missing");
    }
    const invocation = create(WorkEffectInvocationSchema, {
      phase,
      command,
      ...(phase === WorkEffectPhase.VERIFICATION
        ? { verificationCommandIndex: index }
        : {}),
    });
    const operationInputSha256 = workEffectOperationInputSha256(
      invocation,
      this.#repository.workStorageLimits(),
    );
    const purpose = phase === WorkEffectPhase.PRECHECK
      ? ExecutionLeasePurpose.WORK_PRECHECK
      : ExecutionLeasePurpose.WORK_VERIFICATION;
    const lease = runtime.leaseIssuer.issue(invocation, operationInputSha256, {
      workItem: item,
      workAttempt: attempt,
      purpose,
    });
    const frame = this.#repository.issueWorkEffectExecutionLease(lease, invocation);
    this.#executeEffect(attempt.workAttemptUid, frame);
  }

  #executeEffect(workAttemptUid: string, frame: Uint8Array): void {
    const runtime = this.#workEffectRuntime;
    if (runtime === undefined || this.#activeEffects.has(workAttemptUid)) return;
    const controller = new AbortController();
    const executionLeaseUid = fromBinary(
      ExecutionLeaseSchema,
      frame,
    ).executionLeaseUid;
    const active = { controller, executionLeaseUid };
    this.#activeEffects.set(workAttemptUid, active);
    void runtime.executor.executeLease(frame, controller.signal).then(
      () => {
        if (this.#activeEffects.get(workAttemptUid) !== active) return;
        this.#activeEffects.delete(workAttemptUid);
        this.#advanceAttempt(workAttemptUid);
      },
      (error) => {
        if (this.#activeEffects.get(workAttemptUid) === active) {
          this.#activeEffects.delete(workAttemptUid);
          if (!controller.signal.aborted) {
            this.#repository.recordWorkEffectExecutionFailure(
              executionLeaseUid,
              error instanceof Error ? error.name : "worker_failure",
            );
          }
        }
      },
    );
  }

  #scanRunnableEffects(): void {
    if (this.#scanQueued) return;
    this.#scanQueued = true;
    const generation = this.#scanGeneration;
    queueMicrotask(() => {
      if (generation !== this.#scanGeneration) return;
      this.#scanQueued = false;
      this.recoverPendingDispatches();
    });
  }
}
