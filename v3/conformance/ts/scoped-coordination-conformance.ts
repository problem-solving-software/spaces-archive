import { create, equals } from "@bufbuild/protobuf";
import {
  CancelAskRequestSchema,
  CancelAskResponseSchema,
  GetAskRequestSchema,
  GetAskResponseSchema,
  ListAsksRequestSchema,
  ListAsksResponseSchema,
  RaiseAskRequestSchema,
  RaiseAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  AnswerCommitMode,
  AskKind,
  AskOptionSchema,
  AskSchema,
  AskState,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  CreateSpaceRequestSchema,
  CreateSpaceResponseSchema,
  ListParticipantsRequestSchema,
  ListParticipantsResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  BudgetDraftSchema,
  CreateBudgetRequestSchema,
  CreateBudgetResponseSchema,
  ListBudgetsRequestSchema,
  ListBudgetsResponseSchema,
  PreflightBudgetRequestSchema,
  PreflightBudgetResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  BudgetScopeSchema,
  BudgetWindowKind,
  BudgetWindowSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import { UsageCapsSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ConformanceRpcError,
  type ConformanceRpcEndpoint,
  rpc,
} from "./coordination-surface-conformance.ts";

export type EndpointCaseStatus = "pass" | "finding";

export interface EndpointCaseResult {
  readonly status: EndpointCaseStatus;
  readonly finding?: string;
}

export interface ScopedCoordinationCase {
  readonly checklistId: string;
  readonly name: string;
  run(endpoint: ConformanceRpcEndpoint): Promise<EndpointCaseResult>;
}

type EndpointSequence = (endpoint: ConformanceRpcEndpoint) => Promise<void>;

let sequenceNumber = 0;

function invariant(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function createSpace(endpoint: ConformanceRpcEndpoint, label: string) {
  sequenceNumber += 1;
  const suffix = `${label}-${sequenceNumber}`;
  const response = await rpc(endpoint,
    "spaces.v1.SpaceService.CreateSpace",
    CreateSpaceRequestSchema, CreateSpaceResponseSchema,
    create(CreateSpaceRequestSchema, {
      name: `Scoped conformance ${suffix}`,
      idempotencyKey: `scoped/${suffix}/space`,
    }));
  invariant(response.space !== undefined, "CreateSpace omitted its Space");
  return { space: response.space, suffix };
}

function askInput(
  space: Awaited<ReturnType<typeof createSpace>>["space"],
  key: string,
) {
  return create(RaiseAskRequestSchema, {
    spaceUid: space.spaceUid,
    threadUid: space.defaultThreadUid,
    kind: AskKind.QUESTION,
    prompt: "Choose",
    options: [
      create(AskOptionSchema, { optionKey: "yes", label: "Yes" }),
      create(AskOptionSchema, { optionKey: "no", label: "No" }),
    ],
    commitMode: AnswerCommitMode.FORK_RESUME,
    idempotencyKey: key,
  });
}

async function raiseAsk(
  endpoint: ConformanceRpcEndpoint,
  space: Awaited<ReturnType<typeof createSpace>>["space"],
  key: string,
) {
  const response = await rpc(endpoint, "spaces.v1.AskService.RaiseAsk",
    RaiseAskRequestSchema, RaiseAskResponseSchema, askInput(space, key));
  invariant(response.ask !== undefined, "RaiseAsk omitted its Ask");
  return response.ask;
}

async function caseC7(endpoint: ConformanceRpcEndpoint): Promise<void> {
  const { space, suffix } = await createSpace(endpoint, "c7");
  const oldKey = `scoped/${suffix}/old`;
  const old = await raiseAsk(endpoint, space, oldKey);
  const changedRaise = askInput(space, oldKey);
  changedRaise.prompt = "Choose differently";
  let raiseConflict: unknown;
  try {
    await rpc(endpoint, "spaces.v1.AskService.RaiseAsk",
      RaiseAskRequestSchema, RaiseAskResponseSchema, changedRaise);
  } catch (error) {
    raiseConflict = error;
  }
  invariant(raiseConflict instanceof ConformanceRpcError &&
    raiseConflict.code === ErrorCode.INVALID_ARGUMENT,
  "changed-payload RaiseAsk key reuse did not fail with INVALID_ARGUMENT");
  const replacement = await raiseAsk(endpoint, space, `scoped/${suffix}/replacement`);
  const cancelRequest = create(CancelAskRequestSchema, {
    askUid: old.askUid,
    reason: "superseded",
    supersededByAskUid: replacement.askUid,
    idempotencyKey: `scoped/${suffix}/cancel`,
  });
  const cancelled = await rpc(endpoint, "spaces.v1.AskService.CancelAsk",
    CancelAskRequestSchema, CancelAskResponseSchema,
    cancelRequest);
  invariant(cancelled.ask?.state === AskState.CANCELLED &&
    cancelled.ask.resolution?.outcome.case === "cancellation" &&
    cancelled.ask.resolution.outcome.value.supersededByAskUid === replacement.askUid,
  "CancelAsk lost the supersession link");
  const replay = await rpc(endpoint, "spaces.v1.AskService.CancelAsk",
    CancelAskRequestSchema, CancelAskResponseSchema, cancelRequest);
  invariant(equals(CancelAskResponseSchema, replay, cancelled),
    "same-key CancelAsk retry did not replay the original response");
  let cancelConflict: unknown;
  try {
    await rpc(endpoint, "spaces.v1.AskService.CancelAsk",
      CancelAskRequestSchema, CancelAskResponseSchema,
      create(CancelAskRequestSchema, {
        ...cancelRequest,
        reason: "turn_cancelled",
      }));
  } catch (error) {
    cancelConflict = error;
  }
  invariant(cancelConflict instanceof ConformanceRpcError &&
    cancelConflict.code === ErrorCode.INVALID_ARGUMENT,
  "changed-payload CancelAsk key reuse did not fail with INVALID_ARGUMENT");
  const raiseReplay = await rpc(endpoint, "spaces.v1.AskService.RaiseAsk",
    RaiseAskRequestSchema, RaiseAskResponseSchema, askInput(space, oldKey));
  invariant(raiseReplay.ask !== undefined && equals(AskSchema, raiseReplay.ask, old),
    "RaiseAsk replay did not preserve its original pre-cancellation response");
  const pending = await rpc(endpoint, "spaces.v1.AskService.GetAsk",
    GetAskRequestSchema, GetAskResponseSchema,
    create(GetAskRequestSchema, { askUid: replacement.askUid }));
  invariant(pending.ask?.state === AskState.PENDING,
    "cancelling the superseded Ask changed its replacement");
  const terminal = await rpc(endpoint, "spaces.v1.AskService.CancelAsk",
    CancelAskRequestSchema, CancelAskResponseSchema,
    create(CancelAskRequestSchema, {
      askUid: replacement.askUid,
      reason: "turn_cancelled",
      idempotencyKey: `scoped/${suffix}/turn-cancel`,
    }));
  invariant(terminal.ask?.state === AskState.CANCELLED &&
    terminal.ask.resolution?.outcome.case === "cancellation" &&
    terminal.ask.resolution.outcome.value.reason === "turn_cancelled",
  "turn cancellation did not retain its terminal reason");
}

async function caseC14(endpoint: ConformanceRpcEndpoint): Promise<void> {
  const { space, suffix } = await createSpace(endpoint, "c14");
  const accepted = [];
  for (let index = 0; index < 100; index += 1) {
    accepted.push(await raiseAsk(endpoint, space, `scoped/${suffix}/raise-${index}`));
  }
  let exhausted: unknown;
  try {
    await raiseAsk(endpoint, space, `scoped/${suffix}/overflow`);
  } catch (error) {
    exhausted = error;
  }
  invariant(exhausted instanceof ConformanceRpcError &&
    exhausted.code === ErrorCode.RESOURCE_EXHAUSTED,
  "pending Ask cap did not reject atomically with RESOURCE_EXHAUSTED");
  const listed = await rpc(endpoint, "spaces.v1.AskService.ListAsks",
    ListAsksRequestSchema, ListAsksResponseSchema,
    create(ListAsksRequestSchema, { spaceUids: [space.spaceUid], limit: 100 }));
  invariant(listed.asks.length === 100,
    "pending Ask cap rejection changed the accepted set");
  for (const [index, ask] of accepted.entries()) {
    await rpc(endpoint, "spaces.v1.AskService.CancelAsk",
      CancelAskRequestSchema, CancelAskResponseSchema,
      create(CancelAskRequestSchema, {
        askUid: ask.askUid,
        reason: "turn_cancelled",
        idempotencyKey: `scoped/${suffix}/cleanup-${index}`,
      }));
  }
  throw new Error(
    "FINDING: pending-cap behavior passed, but C14 also requires attention omission counts exposed only by the snapshot stream",
  );
}

function budgetDraft(spaceUid: string, name: string, maximumTokenCount: bigint) {
  return create(BudgetDraftSchema, {
    displayName: name,
    scope: create(BudgetScopeSchema, {
      container: { case: "spaceUid", value: spaceUid },
    }),
    window: create(BudgetWindowSchema, { kind: BudgetWindowKind.LIFETIME }),
    caps: create(UsageCapsSchema, { maximumTokenCount }),
  });
}

async function createBudget(
  endpoint: ConformanceRpcEndpoint,
  spaceUid: string,
  name: string,
  maximumTokenCount: bigint,
  key: string,
) {
  const response = await rpc(endpoint, "spaces.v1.BudgetService.CreateBudget",
    CreateBudgetRequestSchema, CreateBudgetResponseSchema,
    create(CreateBudgetRequestSchema, {
      budget: budgetDraft(spaceUid, name, maximumTokenCount),
      idempotencyKey: key,
    }));
  invariant(response.budget?.budget !== undefined, "CreateBudget omitted its Budget");
  return response.budget.budget;
}

async function caseU2(endpoint: ConformanceRpcEndpoint): Promise<void> {
  const { space, suffix } = await createSpace(endpoint, "u2");
  const roster = await rpc(endpoint, "spaces.v1.SpaceService.ListParticipants",
    ListParticipantsRequestSchema, ListParticipantsResponseSchema,
    create(ListParticipantsRequestSchema, { spaceUid: space.spaceUid }));
  invariant(roster.participants.length === 1,
    "new Space did not expose exactly its creator participant");
  const broad = await createBudget(endpoint, space.spaceUid, "Broad", 100n,
    `scoped/${suffix}/broad`);
  const tight = await createBudget(endpoint, space.spaceUid, "Tight", 60n,
    `scoped/${suffix}/tight`);
  const preflight = await rpc(endpoint, "spaces.v1.BudgetService.PreflightBudget",
    PreflightBudgetRequestSchema, PreflightBudgetResponseSchema,
    create(PreflightBudgetRequestSchema, {
      spaceUid: space.spaceUid,
      participantUid: roster.participants[0]!.participantUid,
      requestedCaps: create(UsageCapsSchema, { maximumTokenCount: 80n }),
    }));
  invariant(preflight.allowed === false,
    "overlapping Budgets did not enforce their strict intersection");
  invariant(new Set(preflight.applicableBudgetUids).size === 2 &&
    preflight.applicableBudgetUids.includes(broad.budgetUid) &&
    preflight.applicableBudgetUids.includes(tight.budgetUid),
  "PreflightBudget omitted an applicable overlapping Budget");
  invariant(preflight.exceeded?.violations.some((violation) =>
    violation.budgetUid === tight.budgetUid) === true,
  "PreflightBudget omitted the tighter Budget violation");
  throw new Error(
    "FINDING: overlapping token-cap behavior passed, but public frames cannot admit an alternate participant needed to exercise every AND selector",
  );
}

async function caseU14(endpoint: ConformanceRpcEndpoint): Promise<void> {
  const { space, suffix } = await createSpace(endpoint, "u14");
  const original = [];
  for (const [index, name] of ["A", "B", "C"].entries()) {
    original.push((await createBudget(endpoint, space.spaceUid, name,
      BigInt(100 + index), `scoped/${suffix}/${name}`)).budgetUid);
  }
  let createConflict: unknown;
  try {
    await createBudget(endpoint, space.spaceUid, "Changed A", 100n,
      `scoped/${suffix}/A`);
  } catch (error) {
    createConflict = error;
  }
  invariant(createConflict instanceof ConformanceRpcError &&
    createConflict.code === ErrorCode.INVALID_ARGUMENT,
  "changed-payload CreateBudget key reuse did not fail with INVALID_ARGUMENT");
  const first = await rpc(endpoint, "spaces.v1.BudgetService.ListBudgets",
    ListBudgetsRequestSchema, ListBudgetsResponseSchema,
    create(ListBudgetsRequestSchema, { spaceUid: space.spaceUid, limit: 2 }));
  invariant(first.budgets.length === 2 && first.nextCursor !== undefined,
    "first Budget snapshot page did not return a continuation cursor");
  const later = await createBudget(endpoint, space.spaceUid, "Later", 200n,
    `scoped/${suffix}/later`);
  const second = await rpc(endpoint, "spaces.v1.BudgetService.ListBudgets",
    ListBudgetsRequestSchema, ListBudgetsResponseSchema,
    create(ListBudgetsRequestSchema, {
      spaceUid: space.spaceUid,
      limit: 2,
      cursor: first.nextCursor,
    }));
  const observed = [...first.budgets, ...second.budgets]
    .map((view) => view.budget?.budgetUid);
  invariant(observed.length === 3 && new Set(observed).size === 3 &&
    original.every((uid) => observed.includes(uid)) && !observed.includes(later.budgetUid),
  "Budget snapshot pagination duplicated, omitted, or admitted a later write");
}

async function caseU16(endpoint: ConformanceRpcEndpoint): Promise<void> {
  const { space } = await createSpace(endpoint, "u16");
  let invalid: unknown;
  try {
    await rpc(endpoint, "spaces.v1.BudgetService.ListBudgets",
      ListBudgetsRequestSchema, ListBudgetsResponseSchema,
      create(ListBudgetsRequestSchema, { spaceUid: space.spaceUid, limit: 1_000_000 }));
  } catch (error) {
    invalid = error;
  }
  invariant(invalid instanceof ConformanceRpcError &&
    invalid.code === ErrorCode.INVALID_ARGUMENT,
  "oversize Budget page was truncated instead of rejected");
  throw new Error(
    "FINDING: oversize-page rejection passed, but one configured endpoint cannot also exercise the checklist's capability-absence branch",
  );
}

function endpointCase(
  checklistId: string,
  name: string,
  sequence: EndpointSequence,
): ScopedCoordinationCase {
  return {
    checklistId,
    name,
    async run(endpoint) {
      try {
        await sequence(endpoint);
        return { status: "pass" };
      } catch (error) {
        return {
          status: "finding",
          finding: error instanceof ConformanceRpcError
            ? `${ErrorCode[error.code]}: ${error.message}`
            : error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}

function findingCase(
  checklistId: string,
  name: string,
  reason: string,
): ScopedCoordinationCase {
  return {
    checklistId,
    name,
    async run() {
      return { status: "finding", finding: reason };
    },
  };
}

const unreachable = {
  d9: "FINDING: public frames cannot create/admit the hosted-agent target needed to drive a budget-blocked Dispatch and deny its Ask",
  askLedger: "FINDING: Request/Response frames expose Ask state but not lossless Space-ledger event order; this assertion requires a stream subscription",
  askClock: "FINDING: public frames cannot control the Host clock or trigger the expiry sweep",
  attention: "FINDING: attention is a snapshot stream and has no Request/Response read method",
  distinctHuman: "FINDING: AnswerAsk requires a different admitted human participant, but SpaceService exposes a read-only roster and public frames cannot perform that setup",
  connection: "FINDING: this Request/Response endpoint cannot close/restart a session while retaining the same durable state",
  schema: "FINDING: this is a generated-schema/client contract assertion and causes no endpoint behavior",
  push: "FINDING: push delivery and notification suppression are not reachable through Host Request/Response methods",
  visibility: "FINDING: one endpoint session cannot construct a second principal with different Space visibility through public frames",
  secure: "FINDING: public frames cannot mint the user-presence proof or secure approval context required by this case",
  work: "FINDING: SpaceService exposes a read-only roster; public frames cannot admit the hosted-agent participant required to create executable Work",
  workInternal: "FINDING: scheduler, Worker lease, effect, bridge-delivery, and crash controls are Host/Worker internals not reachable through public client Request/Response frames",
  budgetAdmission: "FINDING: public frames cannot admit a hosted-agent target, so they cannot create the Dispatch/lease/usage state required by this case",
  budgetClock: "FINDING: public frames cannot control the trusted Host clock used to prove exact Budget window boundaries",
  budgetWorker: "FINDING: ReportUsage requires a Host-minted Worker ExecutionLease that public client frames cannot create",
  budgetAuth: "FINDING: one endpoint session cannot vary principal visibility/authorization, and cannot mint a Worker settlement lease, through public frames",
  budgetRecovery: "FINDING: public frames cannot crash/restart the Host or inspect/recover reservation holds",
} as const;

const askDefinitions: ReadonlyArray<readonly [number, string, EndpointSequence | string]> = [
  [1, "raise preserves causal ledger order and complete linkage", unreachable.askLedger],
  [2, "raise and answer validation are write-free", unreachable.distinctHuman],
  [3, "answer resolves in one attributed round trip", unreachable.distinctHuman],
  [4, "concurrent answer CAS has one winner and durable final truth", unreachable.distinctHuman],
  [5, "winner replay returns the identical resolution", unreachable.distinctHuman],
  [6, "expiry applies default without human attribution and emits resolution", unreachable.askClock],
  [7, "cancel retry replays exactly and terminal links remain intact", caseC7],
  [8, "pending listing snapshot splices with later ledger events", unreachable.askLedger],
  [9, "pending and resolution atomically update multi-session attention", unreachable.attention],
  [10, "personalized bounded snapshots expose exact omission counts", unreachable.attention],
  [11, "human presence is stale/connection bounded and advisory", unreachable.connection],
  [12, "schemas contain no option index, sentinel, or zero-forever field", unreachable.schema],
  [13, "push is opaque and seen cursor suppresses notifications", unreachable.push],
  [14, "pending caps reject atomically", caseC14],
  [15, "restart expires dead in-place before preserving fork-resume", unreachable.connection],
  [16, "invisible Space activity and asks never leak", unreachable.visibility],
  [17, "mission approval requires matching secure autonomy detail", unreachable.secure],
  [18, "lock-screen step-up is non-authoritative and handoff preserves identity", unreachable.secure],
];

const workNames = [
  "atomically commits WorkItem, Schedule ownership, and one board event",
  "binds idempotency to principal, method, key, and canonical input",
  "accepts only the closed cron grammar and matches calendar vectors",
  "coalesces downtime and applies the sole grace rule",
  "racing schedulers claim one occurrence and at most one Dispatch",
  "Worker precheck failures are typed and never create a Dispatch",
  "Worker rejects replayed and purpose-widened leases",
  "each WorkAttempt uses one stable attempt-derived Dispatch key",
  "verification classifies without rewriting its Dispatch",
  "overlapping triggers are skipped and never queue",
  "autonomy stop wins before a concurrently due effect",
  "subscribe-first snapshot splice reduces each state exactly once",
  "ambiguous acknowledgement repeats canonical body and identity",
  "failures retain cursor and apply bounded backoff",
  "filtered events advance locally and unknown selectors reject",
  "rejects unsupported sources and SSRF-capable destinations",
  "authority is re-evaluated between events",
  "lossless gap degrades Bridge without cursor jump",
  "pagination cursors bind query and snapshot",
  "schemas contain no forbidden queue entities",
] as const;

const budgetDefinitions: ReadonlyArray<readonly [number, string, EndpointSequence | string]> = [
  [1, "identity and schema law remains typed and fixed-point", unreachable.schema],
  [2, "scope selectors are ANDed and overlapping budgets strictly intersect", caseU2],
  [3, "fixed, rolling, and UTC windows use the trusted clock", unreachable.budgetClock],
  [4, "atomic admission race never oversubscribes one remainder", unreachable.budgetAdmission],
  [5, "blocked admission persists Dispatch truth and starts no effect", unreachable.budgetAdmission],
  [6, "one-Dispatch override resumes only its named Dispatch", unreachable.budgetAdmission],
  [7, "reports are idempotent, regression-safe, serialized, and contiguous", unreachable.budgetWorker],
  [8, "final report and terminal transition commit atomically", unreachable.budgetWorker],
  [9, "provider reconciliation adjusts the original window once", unreachable.budgetWorker],
  [10, "unpriced cost never becomes a zero estimate", unreachable.budgetAdmission],
  [11, "threshold markers are deduplicated and never re-arm", unreachable.budgetWorker],
  [12, "lease caps are narrowest and over-cap reports require stop", unreachable.budgetWorker],
  [13, "autonomy approval remains a non-expanding cap snapshot", unreachable.secure],
  [14, "snapshot pagination is stable under later writes", caseU14],
  [15, "authorization and privacy failures are write-free", unreachable.budgetAuth],
  [16, "capability limits reject rather than truncate", caseU16],
  [17, "crash recovery releases orphan holds once", unreachable.budgetRecovery],
];

export const scopedCoordinationCases: readonly ScopedCoordinationCase[] = [
  findingCase("04-D9", "budget refusal keeps Dispatch truth", unreachable.d9),
  ...askDefinitions.map(([number, name, sequence]) =>
    typeof sequence === "string"
      ? findingCase(`06-C${number}`, name, sequence)
      : endpointCase(`06-C${number}`, name, sequence)),
  ...workNames.map((name, index) => findingCase(
    `08-W${index + 1}`,
    name,
    index === 1 || index === 18
      ? unreachable.work
      : (index === 2 || index === 19 ? unreachable.schema : unreachable.workInternal),
  )),
  ...budgetDefinitions.map(([number, name, sequence]) =>
    typeof sequence === "string"
      ? findingCase(`10-U${number}`, name, sequence)
      : endpointCase(`10-U${number}`, name, sequence)),
];

export async function runScopedCoordinationCases(
  endpoint: ConformanceRpcEndpoint,
): Promise<ReadonlyMap<string, EndpointCaseResult>> {
  const results = new Map<string, EndpointCaseResult>();
  const capCase = scopedCoordinationCases.find((item) => item.checklistId === "06-C14")!;
  const ordered = [capCase, ...scopedCoordinationCases.filter((item) => item !== capCase)];
  for (const conformanceCase of ordered) {
    results.set(conformanceCase.checklistId, await conformanceCase.run(endpoint));
  }
  return results;
}
