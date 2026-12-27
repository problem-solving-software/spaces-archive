/**
 * Ledger operations extracted from DurableSpaceLedgerRepository. Readonly
 * constructor fields are threaded as explicit parameters. Behaviour unchanged.
 */

import {
  Database,
} from "bun:sqlite";
import {
  clone,
  equals,
  fromBinary,
  toBinary,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import type {
  SpaceLedgerEvent,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnnotationKind,
  AnnotationSchema,
  AskSchema,
  AskState,
  DispatchStatus,
  DispatchTargetSchema,
  DispatchSchema,
  ThreadSchema,
  TurnSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  ParticipantKind,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";

import {
  optionalMessageEquals,
  requireMessage,
  requireSpace,
  terminal,
  terminalDispatch,
  validateAnnotationInput,
  validateAskBounds,
  validateAskResolution,
  validateThread,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
  DurableAskCapacityError,
} from "./durable-space-ledger-errors.ts";
import {
  readOptional,
  readRequired,
  requireParticipant,
} from "./durable-space-ledger-kernel.ts";
import {
  mutableTurn,
  requireEntitySpace,
  insertEntity,
  updateEntity,
  insertThreadVersion,
  closeThreadVersion,
} from "./durable-space-ledger-validators.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  AskStorageLimits,
} from "./durable-space-ledger.ts";

import {
  applyTerminalDispatchSnapshot,
} from "./dlo-dispatch.ts";
import {
  writeTurn,
} from "./dlo-misc-group3.ts";

export function applyProjection(
  database: Database,
  askStorageLimits: AskStorageLimits,
  spaceUid: string,
  ledger: SpaceLedgerEvent,
  sequence: bigint,
  actorParticipantUid: string | undefined,
  bundleRestoration = false): void {
  const event = ledger.event;
  switch (event.case) {
    case "threadCreated": {
      const thread = requireMessage(event.value.thread, "ThreadCreated.thread");
      validateThread(thread);
      requireSpace(thread.spaceUid, spaceUid, "Thread");
      requireParticipant(database, spaceUid, thread.createdByParticipantUid);
      if (
        !bundleRestoration &&
        (actorParticipantUid === undefined ||
          actorParticipantUid !== thread.createdByParticipantUid)
      ) {
        throw new DurableLedgerInvariantError(
          "Thread creator attribution must match the envelope participant");
      }
      if (thread.originTurnUid !== undefined) {
        const origin = readRequired(database, 
          "turns",
          "turn_uid",
          thread.originTurnUid,
          TurnSchema);
        requireSpace(origin.spaceUid, spaceUid, "origin Turn");
      }
      insertEntity(database, 
        "threads",
        "thread_uid",
        thread.threadUid,
        spaceUid,
        ThreadSchema,
        thread);
      insertThreadVersion(database, thread, sequence);
      return;
    }
    case "threadUpdated": {
      const thread = requireMessage(event.value.thread, "ThreadUpdated.thread");
      validateThread(thread);
      requireSpace(thread.spaceUid, spaceUid, "Thread");
      requireParticipant(database, spaceUid, thread.createdByParticipantUid);
      const existing = readRequired(database, 
        "threads",
        "thread_uid",
        thread.threadUid,
        ThreadSchema);
      requireSpace(existing.spaceUid, spaceUid, "stored Thread");
      if (
        existing.createdByParticipantUid !== thread.createdByParticipantUid ||
        existing.originTurnUid !== thread.originTurnUid ||
        !optionalMessageEquals(
          TimestampSchema,
          existing.createdAt,
          thread.createdAt)
      ) {
        throw new DurableLedgerInvariantError(
          "ThreadUpdated cannot change immutable Thread provenance");
      }
      updateEntity(database, 
        "threads",
        "thread_uid",
        thread.threadUid,
        ThreadSchema,
        thread);
      closeThreadVersion(database, thread.threadUid, sequence);
      insertThreadVersion(database, thread, sequence);
      return;
    }
    case "dispatchCreated": {
      const dispatch = requireMessage(
        event.value.dispatch,
        "DispatchCreated.dispatch");
      const inputTurn = requireMessage(
        event.value.inputTurn,
        "DispatchCreated.input_turn");
      const { targetTurns } = event.value;
      requireSpace(dispatch.spaceUid, spaceUid, "Dispatch");
      requireEntitySpace(database, 
        "threads",
        "thread_uid",
        dispatch.threadUid,
        spaceUid);
      if (inputTurn.turnUid !== dispatch.inputTurnUid) {
        throw new DurableLedgerInvariantError(
          "Dispatch input_turn_uid does not match its input Turn");
      }
      const existingInputTurn = readOptional(database, 
        "turns",
        "turn_uid",
        inputTurn.turnUid,
        TurnSchema);
      if (actorParticipantUid === undefined && !bundleRestoration) {
        throw new DurableLedgerInvariantError(
          "DispatchCreated requires envelope Participant attribution");
      }
      if (
        !bundleRestoration && existingInputTurn === undefined &&
        inputTurn.participantUid !== actorParticipantUid
      ) {
        throw new DurableLedgerInvariantError(
          "Dispatch input Turn attribution must match the envelope participant");
      }
      if (inputTurn.replyToTurnUid === undefined) {
        if (inputTurn.rootTurnUid !== inputTurn.turnUid) {
          throw new DurableLedgerInvariantError(
            "root Dispatch input Turn must name itself as root");
        }
      } else {
        const reply = readRequired(database, 
          "turns",
          "turn_uid",
          inputTurn.replyToTurnUid,
          TurnSchema);
        requireSpace(reply.spaceUid, spaceUid, "reply Turn");
        if (
          reply.threadUid !== dispatch.threadUid ||
          inputTurn.rootTurnUid !== reply.rootTurnUid
        ) {
          throw new DurableLedgerInvariantError(
            "Dispatch reply must remain in one Thread and reply tree");
        }
      }
      if (dispatch.targets.length !== targetTurns.length) {
        throw new DurableLedgerInvariantError(
          "Dispatch target records and target Turns differ");
      }
      const targetTurnUids = new Set(dispatch.targets.map((target) =>
        target.turnUid
      ));
      const targetParticipantUids = new Set(dispatch.targets.map((target) =>
        target.participantUid
      ));
      if (
        targetTurnUids.size !== dispatch.targets.length ||
        targetParticipantUids.size !== dispatch.targets.length
      ) {
        throw new DurableLedgerInvariantError(
          "Dispatch targets must be unique by Turn and Participant");
      }
      insertEntity(database, 
        "dispatches",
        "dispatch_uid",
        dispatch.dispatchUid,
        spaceUid,
        DispatchSchema,
        dispatch);
      for (const turn of [inputTurn, ...targetTurns]) {
        requireSpace(turn.spaceUid, spaceUid, "Turn");
        const participant = requireParticipant(database, 
          spaceUid,
          turn.participantUid);
        if (turn.threadUid !== dispatch.threadUid) {
          throw new DurableLedgerInvariantError("Dispatch Turn belongs to another Thread");
        }
        if (turn === inputTurn) {
          if (existingInputTurn !== undefined) {
            requireSpace(existingInputTurn.spaceUid, spaceUid, "input Turn");
            if (!equals(TurnSchema, existingInputTurn, inputTurn)) {
              throw new DurableLedgerInvariantError(
                "regenerated Dispatch must reuse the immutable input Turn exactly");
            }
            if (existingInputTurn.dispatchUid === undefined) {
              throw new DurableLedgerInvariantError(
                "regenerated input Turn must retain its creating Dispatch");
            }
            const creator = readRequired(database, 
              "dispatches",
              "dispatch_uid",
              existingInputTurn.dispatchUid,
              DispatchSchema);
            if (creator.inputTurnUid !== existingInputTurn.turnUid) {
              throw new DurableLedgerInvariantError(
                "regenerated input Turn must be an original Dispatch input");
            }
            continue;
          }
          if (
            inputTurn.status !== TurnStatus.COMPLETED ||
            inputTurn.dispatchUid !== dispatch.dispatchUid ||
            inputTurn.completedAt === undefined ||
            inputTurn.providerRef !== undefined ||
            inputTurn.modelRef !== undefined ||
            inputTurn.usage !== undefined ||
            inputTurn.error !== undefined ||
            inputTurn.guardrail !== undefined ||
            inputTurn.startedAt !== undefined ||
            inputTurn.durationMs !== undefined
          ) {
            throw new DurableLedgerInvariantError(
              "new Dispatch input Turn must be a zero-cost completed input and reference its Dispatch");
          }
        } else {
          if (turn.dispatchUid !== dispatch.dispatchUid) {
            throw new DurableLedgerInvariantError(
              "target Turn does not reference its Dispatch");
          }
          if (
            turn.status !== TurnStatus.QUEUED ||
            participant.kind !== ParticipantKind.HOSTED_AGENT ||
            participant.deactivatedAt !== undefined ||
            turn.parts.length !== 0 ||
            turn.providerRef !== undefined ||
            turn.modelRef !== undefined ||
            turn.usage !== undefined ||
            turn.error !== undefined ||
            turn.guardrail !== undefined ||
            turn.startedAt !== undefined ||
            turn.completedAt !== undefined ||
            turn.durationMs !== undefined
          ) {
            throw new DurableLedgerInvariantError(
              "Dispatch target must be a queued hosted-agent Turn");
          }
          if (
            turn.replyToTurnUid !== inputTurn.turnUid ||
            turn.rootTurnUid !== inputTurn.rootTurnUid
          ) {
            throw new DurableLedgerInvariantError(
              "Dispatch target Turn must reply to its input Turn");
          }
          const target = dispatch.targets.find((value) =>
            value.turnUid === turn.turnUid
          );
          if (
            target === undefined ||
            target.participantUid !== turn.participantUid ||
            target.turnStatus !== turn.status
          ) {
            throw new DurableLedgerInvariantError(
              "Dispatch target metadata does not match its Turn");
          }
        }
        insertEntity(database, 
          "turns",
          "turn_uid",
          turn.turnUid,
          spaceUid,
          TurnSchema,
          turn);
      }
      return;
    }
    case "dispatchStatusChanged": {
      const dispatch = readRequired(database, 
        "dispatches",
        "dispatch_uid",
        event.value.dispatchUid,
        DispatchSchema);
      requireSpace(dispatch.spaceUid, spaceUid, "Dispatch");
      if (terminalDispatch(dispatch.status)) {
        throw new DurableLedgerInvariantError(
          "terminal Dispatch aggregate is immutable");
      }
      if (
        dispatch.targets.length !== event.value.targets.length ||
        dispatch.targets.some((target) =>
          !event.value.targets.some((next) =>
            next.turnUid === target.turnUid &&
            next.participantUid === target.participantUid
          )
        )
      ) {
        throw new DurableLedgerInvariantError(
          "DispatchStatusChanged cannot replace Dispatch target identities");
      }
      for (const target of event.value.targets) {
        const turn = readRequired(database, 
          "turns",
          "turn_uid",
          target.turnUid,
          TurnSchema);
        requireSpace(turn.spaceUid, spaceUid, "Dispatch target Turn");
        if (
          turn.dispatchUid !== dispatch.dispatchUid ||
          turn.participantUid !== target.participantUid ||
          turn.status !== target.turnStatus
        ) {
          throw new DurableLedgerInvariantError(
            "DispatchStatusChanged target snapshot does not match its Turn");
        }
      }
      const isBlocked = event.value.status === DispatchStatus.BLOCKED;
      if (isBlocked !== (event.value.askUid !== undefined)) {
        throw new DurableLedgerInvariantError(
          "only a blocked Dispatch may reference an Ask");
      }
      dispatch.status = event.value.status;
      dispatch.targets = event.value.targets.map((target) =>
        clone(DispatchTargetSchema, target)
      );
      dispatch.askUid = event.value.askUid;
      dispatch.completedAt = event.value.completedAt;
      updateEntity(database, 
        "dispatches",
        "dispatch_uid",
        dispatch.dispatchUid,
        DispatchSchema,
        dispatch);
      return;
    }
    case "turnStarted": {
      const turn = requireMessage(event.value.turn, "TurnStarted.turn");
      requireSpace(turn.spaceUid, spaceUid, "Turn");
      requireParticipant(database, spaceUid, turn.participantUid);
      requireEntitySpace(database, 
        "threads",
        "thread_uid",
        turn.threadUid,
        spaceUid);
      const existing = readRequired(database, 
        "turns",
        "turn_uid",
        turn.turnUid,
        TurnSchema);
      if (
        existing.status !== TurnStatus.QUEUED ||
        turn.status !== TurnStatus.RUNNING ||
        turn.startedAt === undefined ||
        turn.parts.length !== 0 ||
        turn.usage !== undefined ||
        turn.error !== undefined ||
        turn.guardrail !== undefined ||
        turn.completedAt !== undefined ||
        turn.durationMs !== undefined
      ) {
        throw new DurableLedgerInvariantError(
          "TurnStarted requires a queued-to-running transition");
      }
      if (
        existing.spaceUid !== turn.spaceUid ||
        existing.threadUid !== turn.threadUid ||
        existing.participantUid !== turn.participantUid ||
        existing.dispatchUid !== turn.dispatchUid ||
        existing.rootTurnUid !== turn.rootTurnUid ||
        existing.replyToTurnUid !== turn.replyToTurnUid ||
        !optionalMessageEquals(TimestampSchema, existing.createdAt, turn.createdAt)
      ) {
        throw new DurableLedgerInvariantError(
          "TurnStarted cannot change immutable Turn attribution");
      }
      updateEntity(database, 
        "turns",
        "turn_uid",
        turn.turnUid,
        TurnSchema,
        turn);
      if (turn.dispatchUid === undefined) {
        throw new DurableLedgerInvariantError(
          "TurnStarted Turn must reference its Dispatch");
      }
      const dispatch = readRequired(database, 
        "dispatches",
        "dispatch_uid",
        turn.dispatchUid,
        DispatchSchema);
      requireSpace(dispatch.spaceUid, spaceUid, "TurnStarted Dispatch");
      const target = dispatch.targets.find((candidate) =>
        candidate.turnUid === turn.turnUid
      );
      if (target === undefined) {
        throw new DurableLedgerInvariantError(
          "TurnStarted Turn is not a Dispatch target");
      }
      target.turnStatus = turn.status;
      updateEntity(database, 
        "dispatches",
        "dispatch_uid",
        dispatch.dispatchUid,
        DispatchSchema,
        dispatch);
      return;
    }
    case "partAdded": {
      const turn = mutableTurn(database, spaceUid, event.value.turnUid);
      if (event.value.partIndex !== turn.parts.length) {
        throw new DurableLedgerInvariantError("TurnPartAdded index is not contiguous");
      }
      turn.parts.push(requireMessage(event.value.part, "TurnPartAdded.part"));
      writeTurn(database, turn);
      return;
    }
    case "partDelta": {
      const turn = mutableTurn(database, spaceUid, event.value.turnUid);
      const part = turn.parts[event.value.partIndex];
      if (part === undefined) {
        throw new DurableLedgerInvariantError("TurnPartDelta index does not exist");
      }
      switch (part.part.case) {
        case "text":
          part.part.value.text += event.value.appendText;
          break;
        case "markdown":
          part.part.value.markdown += event.value.appendText;
          break;
        case "code":
          part.part.value.code += event.value.appendText;
          break;
        case "reasoning":
          part.part.value.text += event.value.appendText;
          break;
        default:
          throw new DurableLedgerInvariantError(
            "TurnPartDelta requires a text-like part");
      }
      writeTurn(database, turn);
      return;
    }
    case "partUpdated": {
      const turn = mutableTurn(database, spaceUid, event.value.turnUid);
      const current = turn.parts[event.value.partIndex];
      if (current === undefined) {
        throw new DurableLedgerInvariantError("TurnPartUpdated index does not exist");
      }
      const replacement = requireMessage(
        event.value.part,
        "TurnPartUpdated.part");
      const allowed = ["toolUse", "image", "file"];
      if (
        current.part.case !== replacement.part.case ||
        !allowed.includes(current.part.case ?? "")
      ) {
        throw new DurableLedgerInvariantError(
          "TurnPartUpdated requires the same tool/image/file kind");
      }
      turn.parts[event.value.partIndex] = replacement;
      writeTurn(database, turn);
      return;
    }
    case "turnCompleted": {
      const turn = mutableTurn(database, spaceUid, event.value.turnUid);
      if (turn.status !== TurnStatus.RUNNING) {
        throw new DurableLedgerInvariantError(
          "TurnCompleted requires a RUNNING Turn");
      }
      turn.status = TurnStatus.COMPLETED;
      turn.usage = event.value.usage;
      turn.guardrail = event.value.guardrail;
      turn.completedAt = requireMessage(
        event.value.completedAt,
        "TurnCompleted.completed_at");
      turn.durationMs = event.value.durationMs;
      writeTurn(database, turn);
      applyTerminalDispatchSnapshot(database, 
        spaceUid,
        turn,
        event.value.dispatchStatusChanged);
      return;
    }
    case "turnFailed": {
      const turn = mutableTurn(database, spaceUid, event.value.turnUid);
      if (turn.status !== TurnStatus.RUNNING) {
        throw new DurableLedgerInvariantError(
          "TurnFailed requires a RUNNING Turn");
      }
      turn.status = TurnStatus.FAILED;
      turn.error = requireMessage(event.value.error, "TurnFailed.error");
      turn.usage = event.value.usage;
      turn.completedAt = requireMessage(
        event.value.completedAt,
        "TurnFailed.completed_at");
      turn.durationMs = event.value.durationMs;
      writeTurn(database, turn);
      applyTerminalDispatchSnapshot(database, 
        spaceUid,
        turn,
        event.value.dispatchStatusChanged);
      return;
    }
    case "turnCancelled": {
      const turn = mutableTurn(database, spaceUid, event.value.turnUid);
      if (
        turn.status === TurnStatus.QUEUED &&
        (event.value.usage !== undefined || event.value.durationMs !== undefined)
      ) {
        throw new DurableLedgerInvariantError(
          "queued Turn cancellation must remain pristine");
      }
      turn.status = TurnStatus.CANCELLED;
      turn.error = event.value.error;
      turn.usage = event.value.usage;
      turn.completedAt = requireMessage(
        event.value.completedAt,
        "TurnCancelled.completed_at");
      turn.durationMs = event.value.durationMs;
      writeTurn(database, turn);
      applyTerminalDispatchSnapshot(database, 
        spaceUid,
        turn,
        event.value.dispatchStatusChanged);
      return;
    }
    case "turnRejected": {
      const turn = mutableTurn(database, spaceUid, event.value.turnUid);
      if (
        turn.status !== TurnStatus.QUEUED ||
        turn.parts.length !== 0 ||
        turn.providerRef !== undefined ||
        turn.modelRef !== undefined ||
        turn.usage !== undefined ||
        turn.error !== undefined ||
        turn.guardrail !== undefined ||
        turn.startedAt !== undefined ||
        turn.completedAt !== undefined ||
        turn.durationMs !== undefined
      ) {
        throw new DurableLedgerInvariantError(
          "TurnRejected requires a pristine queued Turn");
      }
      turn.status = TurnStatus.REJECTED;
      turn.error = requireMessage(event.value.error, "TurnRejected.error");
      turn.completedAt = requireMessage(
        event.value.completedAt,
        "TurnRejected.completed_at");
      writeTurn(database, turn);
      applyTerminalDispatchSnapshot(database, 
        spaceUid,
        turn,
        requireMessage(
          event.value.dispatchStatusChanged,
          "TurnRejected.dispatch_status_changed"));
      return;
    }
    case "turnRetrying":
      mutableTurn(database, spaceUid, event.value.turnUid);
      return;
    case "guardrailRaised": {
      const turn = mutableTurn(database, spaceUid, event.value.turnUid);
      turn.guardrail = event.value.guardrail;
      writeTurn(database, turn);
      return;
    }
    case "annotationChanged": {
      const annotation = requireMessage(
        event.value.annotation,
        "AnnotationChanged.annotation");
      requireEntitySpace(database, 
        "turns",
        "turn_uid",
        annotation.turnUid,
        spaceUid);
      requireParticipant(database, spaceUid, annotation.participantUid);
      const isPin = annotation.kind === AnnotationKind.PIN;
      if (
        annotation.kind !== AnnotationKind.PIN &&
        annotation.kind !== AnnotationKind.REACTION
      ) {
        throw new DurableLedgerInvariantError("Annotation kind is invalid");
      }
      validateAnnotationInput(annotation.kind, annotation.reaction);
      if (actorParticipantUid === undefined && !bundleRestoration) {
        throw new DurableLedgerInvariantError(
          "AnnotationChanged requires envelope Participant attribution");
      }
      if (
        !bundleRestoration && (event.value.active || !isPin) &&
        actorParticipantUid !== annotation.participantUid
      ) {
        throw new DurableLedgerInvariantError(
          "Annotation set attribution must match the envelope participant");
      }
      const participantKey = isPin ? "" : annotation.participantUid;
      const reactionKey = isPin ? "" : `\u0001${annotation.reaction!}`;
      const existingRow = database
        .query(
          "SELECT message FROM annotations WHERE turn_uid = ? AND kind = ? AND participant_uid = ? AND reaction_key = ?")
        .get(
          annotation.turnUid,
          annotation.kind,
          participantKey,
          reactionKey) as { message: SQLiteBlob } | null;
      const existingAnnotation = existingRow === null
        ? undefined
        : fromBinary(AnnotationSchema, existingRow.message);
      if (event.value.active) {
        if (existingAnnotation !== undefined) {
          throw new DurableLedgerInvariantError(
            "AnnotationChanged cannot encode an idempotent set");
        }
        database
          .query(
            "INSERT INTO annotations(turn_uid, kind, participant_uid, reaction_key, message) VALUES (?, ?, ?, ?, ?)")
          .run(
            annotation.turnUid,
            annotation.kind,
            participantKey,
            reactionKey,
            toBinary(AnnotationSchema, annotation));
      } else {
        if (
          existingAnnotation === undefined ||
          !equals(AnnotationSchema, existingAnnotation, annotation)
        ) {
          throw new DurableLedgerInvariantError(
            "AnnotationChanged clear must carry the retained Annotation exactly");
        }
        database
          .query(
            "DELETE FROM annotations WHERE turn_uid = ? AND kind = ? AND participant_uid = ? AND reaction_key = ?")
          .run(
            annotation.turnUid,
            annotation.kind,
            participantKey,
            reactionKey);
      }
      return;
    }
    case "budgetThresholdReached":
      requireSpace(event.value.spaceUid, spaceUid, "Budget threshold");
      return;
    case "askRaised": {
      const ask = requireMessage(event.value.ask, "AskRaisedEvent.ask");
      requireSpace(ask.spaceUid, spaceUid, "Ask");
      requireParticipant(database, spaceUid, ask.askingParticipantUid);
      if (ask.raisedSeq !== sequence) {
        throw new DurableLedgerInvariantError(
          "Ask.raised_seq must equal its ledger sequence");
      }
      validateAskBounds(ask);
      requireEntitySpace(database, 
        "threads",
        "thread_uid",
        ask.threadUid,
        spaceUid);
      if (ask.turnUid !== undefined) {
        const turn = readRequired(database, 
          "turns",
          "turn_uid",
          ask.turnUid,
          TurnSchema);
        requireSpace(turn.spaceUid, spaceUid, "Ask Turn");
        if (turn.threadUid !== ask.threadUid || terminal(turn.status)) {
          throw new DurableLedgerInvariantError(
            "Ask Turn must be nonterminal in the Ask Thread");
        }
      }
      if (ask.dispatchUid !== undefined) {
        const dispatch = readRequired(database, 
          "dispatches",
          "dispatch_uid",
          ask.dispatchUid,
          DispatchSchema);
        requireSpace(dispatch.spaceUid, spaceUid, "Ask Dispatch");
        if (
          dispatch.threadUid !== ask.threadUid ||
          terminalDispatch(dispatch.status)
        ) {
          throw new DurableLedgerInvariantError(
            "Ask Dispatch must be nonterminal in the Ask Thread");
        }
      }
      insertEntity(database, 
        "asks",
        "ask_uid",
        ask.askUid,
        spaceUid,
        AskSchema,
        ask);
      database.query(
        `INSERT INTO pending_ask_capacity(ask_uid, space_uid)
         VALUES (?, ?)`).run(ask.askUid, spaceUid);
      const hostPending = (
        database.query(
          "SELECT COUNT(*) AS count FROM pending_ask_capacity").get() as { count: number }
      ).count;
      if (hostPending > askStorageLimits.maxPendingAsksHostWide) {
        throw new DurableAskCapacityError(
          "max_pending_asks_host_wide",
          askStorageLimits.maxPendingAsksHostWide);
      }
      const spacePending = (
        database.query(
          `SELECT COUNT(*) AS count
           FROM pending_ask_capacity WHERE space_uid = ?`).get(spaceUid) as { count: number }
      ).count;
      if (spacePending > askStorageLimits.maxPendingAsksPerSpace) {
        throw new DurableAskCapacityError(
          "max_pending_asks_per_space",
          askStorageLimits.maxPendingAsksPerSpace,
          spaceUid);
      }
      return;
    }
    case "askResolved": {
      const ask = readRequired(database, 
        "asks",
        "ask_uid",
        event.value.askUid,
        AskSchema);
      requireSpace(ask.spaceUid, spaceUid, "Ask");
      if (
        ask.state !== AskState.PENDING ||
        event.value.state === AskState.UNSPECIFIED ||
        event.value.state === AskState.PENDING
      ) {
        throw new DurableLedgerInvariantError(
          "Ask resolution requires one pending-to-terminal transition");
      }
      validateAskResolution(ask, event.value.state, event.value.resolution);
      if (
        event.value.resolution?.outcome.case === "answer"
      ) {
        const answerer = event.value.resolution.outcome.value
          .answeringParticipantUid;
        const participant = requireParticipant(database, spaceUid, answerer);
        if (
          participant.kind !== ParticipantKind.HUMAN ||
          answerer === ask.askingParticipantUid
        ) {
          throw new DurableLedgerInvariantError(
            "Ask answerer must be a human participant other than the asker");
        }
        if (
          actorParticipantUid === undefined ||
          actorParticipantUid !== answerer
        ) {
          throw new DurableLedgerInvariantError(
            "Ask answer attribution must match the envelope participant");
        }
      }
      ask.state = event.value.state;
      ask.resolution = event.value.resolution;
      updateEntity(database, "asks", "ask_uid", ask.askUid, AskSchema, ask);
      const removed = database.query(
        "DELETE FROM pending_ask_capacity WHERE ask_uid = ?").run(ask.askUid);
      if (removed.changes !== 1) {
        throw new DurableLedgerInvariantError(
          "pending Ask capacity row is unavailable");
      }
      return;
    }
    case undefined:
      throw new DurableLedgerInvariantError("SpaceLedgerEvent event must be set");
  }
}
