import { clone, create, equals } from "@bufbuild/protobuf";
import type { MessageShape } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { ContentPartSchema, DispatchCreatedSchema, DispatchSchema, DispatchStatus, DispatchTargetSchema,
  SpaceLedgerEventSchema, ThreadSchema, TurnSchema, TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { Dispatch } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import { ParticipantKind } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type { Participant } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { BoardEventSchema, WorkAttemptSchema, WorkAttemptState, WorkAttemptUpdatedSchema, WorkEventActorSchema,
  WorkItemSchema, WorkItemState, WorkItemUpdatedSchema, } from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import type { WorkAttempt, WorkItem, } from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import { CreateDispatchRequestSchema, CreateDispatchResponseSchema, } from
  "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import type { CreateDispatchResponse } from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { canonicalCreateDispatchRequestBytes, createWorkDispatchRequest, workDispatchBindingSha256,
  WORK_DISPATCH_METHOD, } from "./work-dispatch-identity.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import { idempotencyRow, insertIdempotencyResult, readRequired, requireMutableSpace, requireParticipant,
} from "./durable-space-ledger-kernel.ts";
import { appendInsideTransaction, requireFoundationWorkAttemptResponseFrameCapacity,
  requireFoundationWorkItemResponseFrameCapacity, validateDispatchAggregates, } from "./durable-ledger-ops.ts";
import { lg3ConversationAt, lg3TrustedNow, } from "./durable-ledger-ops2.ts";
import type { lg3Ctx } from "./durable-ledger-ops2.ts";
import { appendBoardEventInsideTransaction, insertWorkDispatchStateFloorInsideTransaction,
} from "./durable-space-ledger-board.ts";
import { readWorkItemProjection, updateWorkAttemptProjectionInsideTransaction,
  updateWorkItemProjectionInsideTransaction, workItemAtBoardSequence, } from "./durable-space-ledger-validators.ts";
import { bytesEqual, compareTimestamps, decodeSequence, decodeStoredCanonical, encodeSequence, errorMessage,
  normalizeSQLiteError, requireMessage, requireTypedUID, requireUID, sameCreateDispatchRequest, sha256, timestamp,
  workDispatchBindingRowSha256, } from "./durable-space-ledger-support.ts";
import type { WorkDispatchBindingRow } from "./dls-work-group1.ts";
import type { DurableIdempotencyKey, DurableLedgerAppend, } from "./w-dltypes-group0-group1.ts";
import type { DurableWorkActor, DurableWorkDispatchAllocation, DurableWorkDispatchBindingResult,
} from "./w-dltypes-group0-group0.ts";
interface UsageAdmittedDispatchResult {
  readonly response: { readonly $typeName: string };
  readonly envelopes?: readonly EventEnvelope[];
  readonly replayed: boolean; }
export interface DurableWorkDispatchBindingContext { readonly ledger: lg3Ctx;
  readonly usageAdmittedDispatchIdempotent: ( spaceUid: string, append: DurableLedgerAppend, responseInput: {
      readonly kind: "create";
      readonly response: CreateDispatchResponse; }, idempotency: DurableIdempotencyKey, blockedIdentity: {
      readonly askUid: string;
      readonly controllerParticipantUid: string; }, afterDispatchCreated: (input: {
      readonly dispatch: Dispatch;
      readonly envelope: EventEnvelope;
      readonly finalEnvelope: EventEnvelope;
      readonly admittedAt: MessageShape<typeof TimestampSchema>;
      readonly admittedAtDate: Date;
    }) => readonly EventEnvelope[], ) => UsageAdmittedDispatchResult;
  readonly publishCommit: ( spaceUid: string, envelopes: readonly EventEnvelope[],
    additionalBoardEnvelopes: readonly EventEnvelope[], ) => void; }
interface ConstructedWorkDispatch {
  readonly authorityBindingSha256: Uint8Array;
  readonly committedAt: MessageShape<typeof TimestampSchema>;
  readonly committedAtDate: Date;
  readonly dispatch: Dispatch;
  readonly inputTurn: MessageShape<typeof TurnSchema>;
  readonly targetTurns: MessageShape<typeof TurnSchema>[]; }
const WORK_DISPATCH_BINDING_INSERT_SQL = `INSERT INTO work_dispatch_bindings(
           work_attempt_uid, work_item_uid, space_uid, dispatch_uid,
           method, idempotency_key, work_item, work_item_sha256,
           request, request_sha256,
           authority_policy_revision_sha256, authority_binding_sha256,
           binding_sha256, conversation_seq, board_seq, bound_at, row_sha256
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
function requireWorkDispatchParticipants( ctx: DurableWorkDispatchBindingContext, workItem: WorkItem,
  actor: DurableWorkActor, validateActorUids: boolean, ): readonly Participant[] {
  requireMutableSpace(ctx.ledger.database, workItem.spaceUid);
  const thread = readRequired( ctx.ledger.database, "threads", "thread_uid", workItem.threadUid, ThreadSchema, );
  if (thread.spaceUid !== workItem.spaceUid) {
    throw new DurableLedgerInvariantError( "Work Dispatch Thread belongs to another Space", ); }
  const executionParticipant = requireParticipant( ctx.ledger.database, workItem.spaceUid,
    workItem.executionParticipantUid, );
  if ( executionParticipant.principalUid !== workItem.executionPrincipalUid ||
    executionParticipant.deactivatedAt !== undefined
  ) {
    throw new DurableLedgerInvariantError( "Work Dispatch execution identity is not active and principal-bound", ); }
  if (validateActorUids) {
    requireUID(actor.principalUid, "Work Dispatch actor principal_uid");
    requireUID(actor.participantUid, "Work Dispatch actor participant_uid"); }
  const transitionParticipant = requireParticipant( ctx.ledger.database, workItem.spaceUid, actor.participantUid, );
  if ( transitionParticipant.principalUid !== actor.principalUid ||
    transitionParticipant.deactivatedAt !== undefined
  ) {
    throw new DurableLedgerInvariantError( "Work Dispatch transition actor is not active and principal-bound", ); }
  return workItem.targetParticipantUids.map((participantUid) => {
    const participant = requireParticipant( ctx.ledger.database, workItem.spaceUid, participantUid, );
    if ( participant.kind !== ParticipantKind.HOSTED_AGENT ||
      participant.deactivatedAt !== undefined
    ) {
      throw new DurableLedgerInvariantError( "Work Dispatch target is not an active hosted agent", ); }
    return participant;
  }); }
function constructWorkDispatch( ctx: DurableWorkDispatchBindingContext, allocation: DurableWorkDispatchAllocation,
  attempt: WorkAttempt, workItem: WorkItem, request: ReturnType<typeof createWorkDispatchRequest>,
  targetParticipants: readonly Participant[], committedAtDate: Date, ): ConstructedWorkDispatch {
  const committedAt = timestamp(committedAtDate);
  let authority: { readonly authorityBindingSha256: Uint8Array };
  try {
    authority = ctx.ledger.workDispatchAuthorityPolicy!.authorize({
      request: clone(CreateDispatchRequestSchema, request), workItem: clone(WorkItemSchema, workItem),
      workAttempt: clone(WorkAttemptSchema, attempt), evaluatedAt: clone(TimestampSchema, committedAt), });
  } catch (error) {
    throw new DurableLedgerInvariantError( `Work Dispatch authority evaluation failed: ${errorMessage(error)}`, ); }
  if (authority.authorityBindingSha256.byteLength !== 32) {
    throw new DurableLedgerInvariantError( "Work Dispatch authority binding digest must be 32 bytes", ); }
  const inputTurn = create(TurnSchema, {
    turnUid: allocation.inputTurnUid, spaceUid: workItem.spaceUid, threadUid: workItem.threadUid,
    participantUid: workItem.executionParticipantUid, dispatchUid: allocation.dispatchUid,
    rootTurnUid: allocation.inputTurnUid, status: TurnStatus.COMPLETED,
    parts: request.parts.map((part) => clone(ContentPartSchema, part)),
    createdAt: clone(TimestampSchema, committedAt), completedAt: clone(TimestampSchema, committedAt), });
  const targetTurns = targetParticipants.map((participant, index) =>
    create(TurnSchema, {
      turnUid: allocation.targetTurnUids[index]!, spaceUid: workItem.spaceUid, threadUid: workItem.threadUid,
      participantUid: participant.participantUid, dispatchUid: allocation.dispatchUid,
      rootTurnUid: allocation.inputTurnUid, replyToTurnUid: allocation.inputTurnUid, status: TurnStatus.QUEUED,
      createdAt: clone(TimestampSchema, committedAt), }), );
  const dispatch = create(DispatchSchema, {
    dispatchUid: allocation.dispatchUid, spaceUid: workItem.spaceUid, threadUid: workItem.threadUid,
    inputTurnUid: allocation.inputTurnUid, status: DispatchStatus.RUNNING,
    targets: targetTurns.map((turn) => create(DispatchTargetSchema, {
      participantUid: turn.participantUid, turnUid: turn.turnUid, turnStatus: turn.status, })),
    autonomySessionUid: workItem.autonomySessionUid, createdAt: clone(TimestampSchema, committedAt), });
  return {
    authorityBindingSha256: authority.authorityBindingSha256, committedAt, committedAtDate, dispatch, inputTurn,
    targetTurns, }; }
function insertWorkDispatchBindingInsideTransaction( ctx: DurableWorkDispatchBindingContext, workAttemptUid: string,
  workItem: WorkItem, request: ReturnType<typeof createWorkDispatchRequest>, requestBytes: Uint8Array,
  dispatch: Dispatch, authorityBindingSha256: Uint8Array, conversationSeq: Uint8Array, boardSeq: Uint8Array,
  boundAt: MessageShape<typeof TimestampSchema>, finalConversationSeq: Uint8Array, attemptState: WorkAttemptState,
  itemState: WorkItemState, ): void {
  const bindingSha256 = workDispatchBindingSha256( workAttemptUid, request,
    ctx.ledger.workDispatchAuthorityPolicyRevisionSha256!, authorityBindingSha256, );
  const workItemBytes = canonicalProtoBytes(WorkItemSchema, workItem);
  const boundAtBytes = canonicalProtoBytes(TimestampSchema, boundAt);
  const rowSha256 = workDispatchBindingRowSha256({
    workAttemptUid, workItemUid: workItem.workItemUid, spaceUid: workItem.spaceUid, dispatchUid: dispatch.dispatchUid,
    method: WORK_DISPATCH_METHOD, idempotencyKey: request.idempotencyKey, workItemSha256: sha256(workItemBytes),
    requestSha256: sha256(requestBytes), authorityPolicyRevisionSha256:
      ctx.ledger.workDispatchAuthorityPolicyRevisionSha256!, authorityBindingSha256, bindingSha256, conversationSeq,
    boardSeq, boundAt: boundAtBytes, });
  ctx.ledger.database.query(WORK_DISPATCH_BINDING_INSERT_SQL).run( workAttemptUid, workItem.workItemUid,
    workItem.spaceUid, dispatch.dispatchUid, WORK_DISPATCH_METHOD, request.idempotencyKey, workItemBytes,
    sha256(workItemBytes), requestBytes, sha256(requestBytes), ctx.ledger.workDispatchAuthorityPolicyRevisionSha256!,
    authorityBindingSha256, bindingSha256, conversationSeq, boardSeq, boundAtBytes, rowSha256, );
  insertWorkDispatchStateFloorInsideTransaction( ctx.ledger.database, {
      work_attempt_uid: workAttemptUid, work_item_uid: workItem.workItemUid, space_uid: workItem.spaceUid,
      dispatch_uid: dispatch.dispatchUid, }, finalConversationSeq, dispatch.status, attemptState, itemState, ); }
export function bindPendingWorkAttemptDispatchIdempotent( ctx: DurableWorkDispatchBindingContext,
  workAttemptUid: string, allocation: DurableWorkDispatchAllocation, actor: DurableWorkActor,
): DurableWorkDispatchBindingResult {
  requireTypedUID(workAttemptUid, "run", "work_attempt_uid");
  requireTypedUID(allocation.dispatchUid, "dsp", "dispatch_uid");
  requireTypedUID(allocation.inputTurnUid, "trn", "input_turn_uid");
  for (const targetTurnUid of allocation.targetTurnUids) {
    requireTypedUID(targetTurnUid, "trn", "target_turn_uid"); }
  if ( new Set([allocation.inputTurnUid, ...allocation.targetTurnUids]).size !==
      allocation.targetTurnUids.length + 1
  ) {
    throw new DurableLedgerInvariantError( "Work Dispatch Turn allocations must be unique", ); }
  const existingBinding = ctx.ledger.database.query(
    "SELECT 1 FROM work_dispatch_bindings WHERE work_attempt_uid = ?", ).get(workAttemptUid);
  if ( ctx.ledger.budgetAdmissionRuntimePolicy !== undefined &&
    existingBinding === null
  ) {
    return bindBudgetAdmittedWorkAttemptDispatch( ctx, workAttemptUid, allocation, actor, ); }
  const transaction = ctx.ledger.database.transaction(() => {
    const attempt = readRequired( ctx.ledger.database, "work_attempts", "work_attempt_uid", workAttemptUid,
      WorkAttemptSchema, );
    const binding = ctx.ledger.database.query(
      `SELECT work_item_uid, space_uid, dispatch_uid, method, idempotency_key,
                work_item, work_item_sha256, request, request_sha256,
                authority_policy_revision_sha256,
                authority_binding_sha256, binding_sha256,
                conversation_seq, board_seq, bound_at, row_sha256
         FROM work_dispatch_bindings WHERE work_attempt_uid = ?`).get(workAttemptUid) as WorkDispatchBindingRow | null;
    const workItem = binding === null
      ? readWorkItemProjection(ctx.ledger.database, attempt.workItemUid)
      : decodeStoredCanonical( WorkItemSchema, binding.work_item, "stored Work Dispatch WorkItem snapshot is invalid",
      );
    const request = createWorkDispatchRequest(workItem, workAttemptUid);
    const requestBytes = canonicalCreateDispatchRequestBytes(request);
    const idempotency: DurableIdempotencyKey = {
      principalUid: workItem.executionPrincipalUid, method: WORK_DISPATCH_METHOD, key: request.idempotencyKey,
      requestBytes, };
    if (binding !== null) {
      const existing = idempotencyRow(ctx.ledger.database, idempotency);
      const historicalWorkItem = workItemAtBoardSequence( ctx.ledger.database, binding.space_uid,
        binding.work_item_uid, decodeSequence(binding.board_seq), );
      const expectedRowSha256 = workDispatchBindingRowSha256({
        workAttemptUid, workItemUid: binding.work_item_uid, spaceUid: binding.space_uid,
        dispatchUid: binding.dispatch_uid, method: binding.method, idempotencyKey: binding.idempotency_key,
        workItemSha256: binding.work_item_sha256, requestSha256: binding.request_sha256,
        authorityPolicyRevisionSha256:
          binding.authority_policy_revision_sha256, authorityBindingSha256: binding.authority_binding_sha256,
        bindingSha256: binding.binding_sha256, conversationSeq: binding.conversation_seq, boardSeq: binding.board_seq,
        boundAt: binding.bound_at, });
      if ( attempt.dispatchUid !== binding.dispatch_uid ||
        binding.work_item_uid !== workItem.workItemUid ||
        binding.space_uid !== workItem.spaceUid ||
        historicalWorkItem === undefined ||
        !equals(WorkItemSchema, historicalWorkItem, workItem) ||
        !bytesEqual(binding.work_item_sha256, sha256(binding.work_item)) ||
        binding.method !== WORK_DISPATCH_METHOD ||
        binding.idempotency_key !== request.idempotencyKey ||
        !bytesEqual(binding.request, requestBytes) ||
        !bytesEqual(binding.request_sha256, sha256(requestBytes)) ||
        binding.authority_policy_revision_sha256.byteLength !== 32 ||
        binding.authority_binding_sha256.byteLength !== 32 ||
        !bytesEqual(binding.row_sha256, expectedRowSha256) ||
        !bytesEqual( binding.binding_sha256, workDispatchBindingSha256( workAttemptUid, request,
            binding.authority_policy_revision_sha256, binding.authority_binding_sha256, ), ) ||
        existing === null ||
        !sameCreateDispatchRequest(existing.request, requestBytes) ||
        existing.result_type !== CreateDispatchResponseSchema.typeName
      ) {
        throw new DurableLedgerInvariantError( "stored Work Dispatch binding is invalid", ); }
      const response = decodeStoredCanonical( CreateDispatchResponseSchema, existing.result,
        "stored Work Dispatch response is invalid", );
      const dispatch = requireMessage( response.dispatch, "stored Work Dispatch response.dispatch", );
      readRequired( ctx.ledger.database, "dispatches", "dispatch_uid", binding.dispatch_uid, DispatchSchema, );
      const historicalDispatch = lg3ConversationAt( ctx.ledger, binding.space_uid,
        decodeSequence(binding.conversation_seq), ).dispatches.find((candidate) =>
        candidate.dispatch.dispatchUid === binding.dispatch_uid
      )?.dispatch;
      const responseCreation = clone(DispatchSchema, dispatch);
      if (responseCreation.status === DispatchStatus.BLOCKED) {
        responseCreation.status = DispatchStatus.RUNNING;
        responseCreation.askUid = undefined; }
      if ( dispatch.dispatchUid !== binding.dispatch_uid ||
        historicalDispatch === undefined ||
        !equals(DispatchSchema, responseCreation, historicalDispatch)
      ) {
        throw new DurableLedgerInvariantError( "stored Work Dispatch response differs from its creation history", ); }
      return {
        response, workAttempt: clone(WorkAttemptSchema, attempt), replayed: true as const, }; }
    if (idempotencyRow(ctx.ledger.database, idempotency) !== null) {
      throw new DurableLedgerInvariantError( "ordinary Dispatch idempotency key is not owned by this WorkAttempt", );
    }
    if (ctx.ledger.workDispatchAuthorityPolicy === undefined) {
      throw new DurableLedgerInvariantError( "Work Dispatch authority policy is not configured", ); }
    if (ctx.ledger.budgetAdmissionRuntimePolicy !== undefined) {
      throw new DurableLedgerInvariantError( "Work Dispatch usage and Budget admission is not implemented", ); }
    if ( attempt.state !== WorkAttemptState.PENDING ||
      attempt.dispatchUid !== undefined ||
      attempt.spaceUid !== workItem.spaceUid ||
      workItem.state !== WorkItemState.RUNNING ||
      workItem.lastAttemptUid !== attempt.workAttemptUid ||
      allocation.targetTurnUids.length !== workItem.targetParticipantUids.length
    ) {
      throw new DurableLedgerInvariantError( "WorkAttempt is not the pristine PENDING owner of this Dispatch", ); }
    const targetParticipants = requireWorkDispatchParticipants(ctx, workItem, actor, true);
    const committedAtDate = lg3TrustedNow(ctx.ledger);
    const committedAt = timestamp(committedAtDate);
    if ( compareTimestamps( committedAt, requireMessage(attempt.updatedAt, "WorkAttempt.updated_at"), ) < 0
    ) {
      throw new DurableLedgerInvariantError( "Work Dispatch commit time precedes its attempt", ); }
    const constructed = constructWorkDispatch( ctx, allocation, attempt, workItem, request, targetParticipants,
      committedAtDate, );
    const response = create(CreateDispatchResponseSchema, {
      dispatch: constructed.dispatch, });
    const ledgerEnvelope = appendInsideTransaction( ctx.ledger.database, ctx.ledger.askStorageLimits,
      ctx.ledger.boardEventMaxFrameBytes, ctx.ledger.clock, workItem.spaceUid, {
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "dispatchCreated", value: create(DispatchCreatedSchema, {
              dispatch: constructed.dispatch, inputTurn: constructed.inputTurn, targetTurns: constructed.targetTurns,
            }), }, }), participantUid: workItem.executionParticipantUid, emittedAt: constructed.committedAtDate, }, );
    validateDispatchAggregates(ctx.ledger.database, workItem.spaceUid);
    const dispatchedAttempt = clone(WorkAttemptSchema, attempt);
    dispatchedAttempt.state = WorkAttemptState.DISPATCHED;
    dispatchedAttempt.dispatchUid = constructed.dispatch.dispatchUid;
    dispatchedAttempt.updatedAt = clone(TimestampSchema, constructed.committedAt);
    requireFoundationWorkAttemptResponseFrameCapacity( ctx.ledger.boardEventMaxFrameBytes, dispatchedAttempt, );
    updateWorkAttemptProjectionInsideTransaction( ctx.ledger.database, dispatchedAttempt, WorkAttemptState.PENDING, );
    const boardEnvelope = appendBoardEventInsideTransaction( ctx.ledger.database, ctx.ledger.boardEventMaxFrameBytes,
      workItem.spaceUid, create(BoardEventSchema, {
        event: {
          case: "workAttemptUpdated", value: create(WorkAttemptUpdatedSchema, {
            workAttempt: dispatchedAttempt, actor: create(WorkEventActorSchema, {
              principalUid: actor.principalUid, participantUid: actor.participantUid, clientUid: actor.clientUid, }),
          }), }, }), actor.participantUid, constructed.committedAtDate, );
    insertIdempotencyResult( ctx.ledger.database, idempotency, CreateDispatchResponseSchema.typeName,
      canonicalProtoBytes(CreateDispatchResponseSchema, response), );
    insertWorkDispatchBindingInsideTransaction( ctx, workAttemptUid, workItem, request, requestBytes,
      constructed.dispatch, constructed.authorityBindingSha256, encodeSequence(ledgerEnvelope.seq),
      encodeSequence(boardEnvelope.seq), constructed.committedAt, encodeSequence(ledgerEnvelope.seq),
      WorkAttemptState.DISPATCHED, WorkItemState.RUNNING, );
    return {
      response, workAttempt: dispatchedAttempt, replayed: false as const, ledgerEnvelope, boardEnvelope, };
  });
  try {
    const result = transaction.immediate();
    if (!result.replayed) {
      ctx.publishCommit( result.workAttempt.spaceUid,
        [requireMessage(result.ledgerEnvelope, "Work Dispatch ledger envelope")],
        [requireMessage(result.boardEnvelope, "Work Dispatch Board envelope")], ); }
    return result;
  } catch (error) {
    throw normalizeSQLiteError(error); } }
function bindBudgetAdmittedWorkAttemptDispatch( ctx: DurableWorkDispatchBindingContext, workAttemptUid: string,
  allocation: DurableWorkDispatchAllocation, actor: DurableWorkActor, ): DurableWorkDispatchBindingResult {
  if ( allocation.budgetAskUid === undefined ||
    allocation.budgetControllerParticipantUid === undefined
  ) {
    throw new DurableLedgerInvariantError( "Work Dispatch Budget admission requires Ask and controller identity", ); }
  if (ctx.ledger.workDispatchAuthorityPolicy === undefined) {
    throw new DurableLedgerInvariantError( "Work Dispatch authority policy is not configured", ); }
  const attempt = readRequired( ctx.ledger.database, "work_attempts", "work_attempt_uid", workAttemptUid,
    WorkAttemptSchema, );
  const workItem = readWorkItemProjection( ctx.ledger.database, attempt.workItemUid, );
  if ( attempt.state !== WorkAttemptState.PENDING ||
    attempt.dispatchUid !== undefined ||
    workItem.state !== WorkItemState.RUNNING ||
    workItem.lastAttemptUid !== workAttemptUid ||
    allocation.targetTurnUids.length !== workItem.targetParticipantUids.length
  ) {
    throw new DurableLedgerInvariantError( "WorkAttempt is not the pristine PENDING owner of this Dispatch", ); }
  const targetParticipants = requireWorkDispatchParticipants(ctx, workItem, actor, false);
  const request = createWorkDispatchRequest(workItem, workAttemptUid);
  const requestBytes = canonicalCreateDispatchRequestBytes(request);
  const idempotency: DurableIdempotencyKey = {
    principalUid: workItem.executionPrincipalUid, method: WORK_DISPATCH_METHOD, key: request.idempotencyKey,
    requestBytes, };
  if (idempotencyRow(ctx.ledger.database, idempotency) !== null) {
    throw new DurableLedgerInvariantError( "ordinary Dispatch idempotency key is not owned by this WorkAttempt", ); }
  const constructed = constructWorkDispatch( ctx, allocation, attempt, workItem, request, targetParticipants,
    lg3TrustedNow(ctx.ledger), );
  let bindingBoardEnvelopes: readonly EventEnvelope[] | undefined;
  const result = ctx.usageAdmittedDispatchIdempotent( workItem.spaceUid, {
      event: create(SpaceLedgerEventSchema, {
        event: {
          case: "dispatchCreated", value: create(DispatchCreatedSchema, {
            dispatch: constructed.dispatch, inputTurn: constructed.inputTurn, targetTurns: constructed.targetTurns,
          }), }, }), participantUid: workItem.executionParticipantUid, emittedAt: constructed.committedAtDate, }, {
      kind: "create", response: create(CreateDispatchResponseSchema, {
        dispatch: constructed.dispatch, }), }, idempotency, {
      askUid: allocation.budgetAskUid, controllerParticipantUid: allocation.budgetControllerParticipantUid, },
    ({ dispatch, envelope, finalEnvelope, admittedAt, admittedAtDate }) => {
      const blocked = dispatch.status === DispatchStatus.BLOCKED;
      if (!blocked && dispatch.status !== DispatchStatus.RUNNING) {
        throw new DurableLedgerInvariantError( "Work Dispatch admission returned an invalid final state", ); }
      const dispatchedAttempt = clone(WorkAttemptSchema, attempt);
      dispatchedAttempt.state = blocked
        ? WorkAttemptState.BLOCKED
        : WorkAttemptState.DISPATCHED;
      dispatchedAttempt.dispatchUid = dispatch.dispatchUid;
      dispatchedAttempt.updatedAt = clone(TimestampSchema, admittedAt);
      requireFoundationWorkAttemptResponseFrameCapacity( ctx.ledger.boardEventMaxFrameBytes, dispatchedAttempt, );
      updateWorkAttemptProjectionInsideTransaction( ctx.ledger.database, dispatchedAttempt, WorkAttemptState.PENDING,
      );
      const boardEnvelopes: EventEnvelope[] = [];
      const eventActor = blocked
        ? create(WorkEventActorSchema, { hostSystem: true })
        : create(WorkEventActorSchema, {
          principalUid: actor.principalUid, participantUid: actor.participantUid, clientUid: actor.clientUid, });
      const bindingBoardEnvelope = appendBoardEventInsideTransaction( ctx.ledger.database,
        ctx.ledger.boardEventMaxFrameBytes, workItem.spaceUid, create(BoardEventSchema, {
          event: {
            case: "workAttemptUpdated", value: create(WorkAttemptUpdatedSchema, {
              workAttempt: dispatchedAttempt, actor: eventActor, }), }, }),
        blocked ? undefined : actor.participantUid, admittedAtDate, );
      boardEnvelopes.push(bindingBoardEnvelope);
      if (blocked) {
        const blockedItem = clone(WorkItemSchema, workItem);
        blockedItem.state = WorkItemState.BLOCKED;
        blockedItem.updatedAt = clone(TimestampSchema, admittedAt);
        blockedItem.revisionCount += 1n;
        requireFoundationWorkItemResponseFrameCapacity( ctx.ledger.boardEventMaxFrameBytes, blockedItem, );
        updateWorkItemProjectionInsideTransaction( ctx.ledger.database, blockedItem, );
        boardEnvelopes.push(appendBoardEventInsideTransaction( ctx.ledger.database,
          ctx.ledger.boardEventMaxFrameBytes, workItem.spaceUid, create(BoardEventSchema, {
            event: {
              case: "workItemUpdated", value: create(WorkItemUpdatedSchema, {
                workItem: blockedItem, actor: eventActor, }), }, }), undefined, admittedAtDate, )); }
      bindingBoardEnvelopes = boardEnvelopes;
      insertWorkDispatchBindingInsideTransaction( ctx, workAttemptUid, workItem, request, requestBytes, dispatch,
        constructed.authorityBindingSha256, encodeSequence(envelope.seq), encodeSequence(bindingBoardEnvelope.seq),
        admittedAt, encodeSequence(finalEnvelope.seq), dispatchedAttempt.state,
        blocked ? WorkItemState.BLOCKED : WorkItemState.RUNNING, );
      return boardEnvelopes;
    }, );
  if (result.response.$typeName !== CreateDispatchResponseSchema.typeName) {
    throw new DurableLedgerInvariantError( "Budget-admitted Work Dispatch returned the wrong response type", ); }
  return {
    response: result.response as CreateDispatchResponse, workAttempt: readRequired( ctx.ledger.database,
      "work_attempts", "work_attempt_uid", workAttemptUid, WorkAttemptSchema, ), replayed: false,
    ...(result.envelopes?.[0] === undefined
      ? {}
      : { ledgerEnvelope: result.envelopes[0] }), ...(bindingBoardEnvelopes?.[0] === undefined
      ? {}
      : { boardEnvelope: bindingBoardEnvelopes[0] }), }; }
