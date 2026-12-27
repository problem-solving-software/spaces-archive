/**
 * Support functions extracted from durable-space-ledger.ts (Task 1).
 *
 * Pure move: these were already free functions outside the repository class.
 * No behaviour change. Immutable split provenance: 60a32ef.
 */

import {
  clone,
  create,
  equals,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import type {
  Annotation,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  TurnViewSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  AnnotationSchema,
  AskResolutionSchema,
  AskSchema,
  AskState,
  ContentPartSchema,
  DispatchTargetSchema,
  DispatchSchema,
  TurnSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import type {
  Artifact,
  MemoryEntry,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  ArtifactSchema,
  MemoryEntrySchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";

import {
  DurableArtifactProjection,
  DurableConversationProjection,
  DurableLedgerInvariantError,
  DurableMemoryProjection,
  HistoricalAsk,
} from "./durable-space-ledger.ts";
import {
  validateAskBounds,
  validateAskResolution,
} from "./durable-ledger-support-ask.ts";
import {
  ProjectedDispatch,
  applyHistoricalTerminalDispatch,
} from "./durable-ledger-support-dispatch.ts";

import {
  ProjectedTurn,
  requireMessage,
} from "./dls-misc-group1.ts";
import {
  annotationProjectionKey,
  compareAnnotationOrder,
  compareText,
  historicalTurn,
  optionalMessageEquals,
} from "./dls-misc-group2.ts";

export function projectConversation(
  envelopes: readonly EventEnvelope[],
  asOfSequence: bigint,
): DurableConversationProjection {
  const turns = new Map<string, ProjectedTurn>();
  const dispatches = new Map<string, ProjectedDispatch>();
  const annotations = new Map<string, Annotation>();
  const asks = new Map<string, HistoricalAsk>();

  for (const envelope of envelopes) {
    if (envelope.seq > asOfSequence || envelope.event.case !== "ledger") continue;
    const event = envelope.event.value.event;
    switch (event.case) {
      case "dispatchCreated": {
        const dispatch = requireMessage(
          event.value.dispatch,
          "DispatchCreated.dispatch",
        );
        const inputTurn = requireMessage(
          event.value.inputTurn,
          "DispatchCreated.input_turn",
        );
        dispatches.set(dispatch.dispatchUid, {
          createdSequence: envelope.seq,
          dispatch: clone(DispatchSchema, dispatch),
        });
        [inputTurn, ...event.value.targetTurns].forEach((turn, ordinal) => {
          const existing = turns.get(turn.turnUid);
          if (existing !== undefined) {
            if (!equals(TurnSchema, existing.turn, turn)) {
              throw new DurableLedgerInvariantError(
                "historical regenerated Dispatch changed its input Turn",
              );
            }
            return;
          }
          turns.set(turn.turnUid, {
            createdSequence: envelope.seq,
            createdOrdinal: ordinal,
            turn: clone(TurnSchema, turn),
          });
        });
        break;
      }
      case "dispatchStatusChanged": {
        const projected = dispatches.get(event.value.dispatchUid);
        if (projected === undefined) {
          throw new DurableLedgerInvariantError(
            "historical Dispatch status has no creation event",
          );
        }
        projected.dispatch.status = event.value.status;
        projected.dispatch.targets = event.value.targets.map((target) =>
          clone(DispatchTargetSchema, target)
        );
        projected.dispatch.askUid = event.value.askUid;
        projected.dispatch.completedAt = event.value.completedAt;
        break;
      }
      case "turnStarted": {
        const turn = requireMessage(event.value.turn, "TurnStarted.turn");
        const projected = turns.get(turn.turnUid);
        if (projected === undefined) {
          throw new DurableLedgerInvariantError(
            "historical Turn start has no creation event",
          );
        }
        const existing = projected.turn;
        if (
          existing.status !== TurnStatus.QUEUED ||
          turn.status !== TurnStatus.RUNNING ||
          turn.startedAt === undefined ||
          turn.parts.length !== 0 ||
          turn.usage !== undefined ||
          turn.error !== undefined ||
          turn.guardrail !== undefined ||
          turn.completedAt !== undefined ||
          turn.durationMs !== undefined ||
          existing.spaceUid !== turn.spaceUid ||
          existing.threadUid !== turn.threadUid ||
          existing.participantUid !== turn.participantUid ||
          existing.dispatchUid !== turn.dispatchUid ||
          existing.rootTurnUid !== turn.rootTurnUid ||
          existing.replyToTurnUid !== turn.replyToTurnUid ||
          !optionalMessageEquals(TimestampSchema, existing.createdAt, turn.createdAt)
        ) {
          throw new DurableLedgerInvariantError(
            "historical TurnStarted requires an attributed queued-to-running transition",
          );
        }
        projected.turn = clone(TurnSchema, turn);
        if (turn.dispatchUid === undefined) {
          throw new DurableLedgerInvariantError(
            "historical Turn start must reference its Dispatch",
          );
        }
        const dispatch = dispatches.get(turn.dispatchUid);
        const target = dispatch?.dispatch.targets.find((candidate) =>
          candidate.turnUid === turn.turnUid
        );
        if (target === undefined) {
          throw new DurableLedgerInvariantError(
            "historical Turn start is not a Dispatch target",
          );
        }
        target.turnStatus = turn.status;
        break;
      }
      case "partAdded": {
        const turn = historicalTurn(turns, event.value.turnUid);
        turn.parts[event.value.partIndex] = clone(
          ContentPartSchema,
          requireMessage(event.value.part, "TurnPartAdded.part"),
        );
        break;
      }
      case "partDelta": {
        const turn = historicalTurn(turns, event.value.turnUid);
        const part = turn.parts[event.value.partIndex];
        if (part === undefined) {
          throw new DurableLedgerInvariantError(
            "historical TurnPartDelta index does not exist",
          );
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
              "historical TurnPartDelta requires a text-like part",
            );
        }
        break;
      }
      case "partUpdated": {
        const turn = historicalTurn(turns, event.value.turnUid);
        turn.parts[event.value.partIndex] = clone(
          ContentPartSchema,
          requireMessage(event.value.part, "TurnPartUpdated.part"),
        );
        break;
      }
      case "turnCompleted": {
        const turn = historicalTurn(turns, event.value.turnUid);
        if (turn.status !== TurnStatus.RUNNING) {
          throw new DurableLedgerInvariantError(
            "historical TurnCompleted requires a RUNNING Turn",
          );
        }
        if (
          turn.startedAt === undefined ||
          turn.usage !== undefined ||
          turn.error !== undefined ||
          turn.guardrail !== undefined ||
          turn.completedAt !== undefined ||
          turn.durationMs !== undefined
        ) {
          throw new DurableLedgerInvariantError(
            "historical TurnCompleted requires clean nonterminal fields",
          );
        }
        turn.status = TurnStatus.COMPLETED;
        turn.usage = event.value.usage;
        turn.guardrail = event.value.guardrail;
        turn.completedAt = requireMessage(
          event.value.completedAt,
          "historical TurnCompleted.completed_at",
        );
        turn.durationMs = event.value.durationMs;
        applyHistoricalTerminalDispatch(
          dispatches,
          turn,
          event.value.dispatchStatusChanged,
        );
        break;
      }
      case "turnFailed": {
        const turn = historicalTurn(turns, event.value.turnUid);
        if (turn.status !== TurnStatus.RUNNING) {
          throw new DurableLedgerInvariantError(
            "historical TurnFailed requires a RUNNING Turn",
          );
        }
        turn.status = TurnStatus.FAILED;
        turn.error = requireMessage(event.value.error, "historical TurnFailed.error");
        turn.usage = event.value.usage;
        turn.completedAt = requireMessage(
          event.value.completedAt,
          "historical TurnFailed.completed_at",
        );
        turn.durationMs = event.value.durationMs;
        applyHistoricalTerminalDispatch(
          dispatches,
          turn,
          event.value.dispatchStatusChanged,
        );
        break;
      }
      case "turnCancelled": {
        const turn = historicalTurn(turns, event.value.turnUid);
        if (
          turn.status === TurnStatus.QUEUED &&
          (event.value.usage !== undefined || event.value.durationMs !== undefined)
        ) {
          throw new DurableLedgerInvariantError(
            "historical queued Turn cancellation must remain pristine",
          );
        }
        turn.status = TurnStatus.CANCELLED;
        turn.error = event.value.error;
        turn.usage = event.value.usage;
        turn.completedAt = requireMessage(
          event.value.completedAt,
          "historical TurnCancelled.completed_at",
        );
        turn.durationMs = event.value.durationMs;
        applyHistoricalTerminalDispatch(
          dispatches,
          turn,
          event.value.dispatchStatusChanged,
        );
        break;
      }
      case "turnRejected": {
        const turn = historicalTurn(turns, event.value.turnUid);
        turn.status = TurnStatus.REJECTED;
        turn.error = event.value.error;
        turn.completedAt = event.value.completedAt;
        applyHistoricalTerminalDispatch(
          dispatches,
          turn,
          event.value.dispatchStatusChanged,
        );
        break;
      }
      case "guardrailRaised":
        historicalTurn(turns, event.value.turnUid).guardrail = event.value.guardrail;
        break;
      case "annotationChanged": {
        const annotation = requireMessage(
          event.value.annotation,
          "AnnotationChanged.annotation",
        );
        const key = annotationProjectionKey(annotation);
        if (event.value.active) {
          annotations.set(key, clone(AnnotationSchema, annotation));
        } else {
          annotations.delete(key);
        }
        break;
      }
      case "askRaised": {
        const ask = requireMessage(
          event.value.ask,
          "AskRaisedEvent.ask",
        );
        if (
          asks.has(ask.askUid) ||
          ask.spaceUid !== envelope.stream?.scopeUid ||
          ask.raisedSeq !== envelope.seq ||
          ask.state !== AskState.PENDING
        ) {
          throw new DurableLedgerInvariantError(
            "historical Ask raise is inconsistent",
          );
        }
        validateAskBounds(ask);
        asks.set(ask.askUid, {
          ask: clone(AskSchema, ask),
          raisedSequence: envelope.seq,
        });
        break;
      }
      case "askResolved": {
        const projected = asks.get(event.value.askUid);
        if (
          projected === undefined ||
          projected.ask.state !== AskState.PENDING ||
          event.value.state === AskState.PENDING ||
          event.value.state === AskState.UNSPECIFIED ||
          event.value.resolution === undefined
        ) {
          throw new DurableLedgerInvariantError(
            "historical Ask resolution has no pending raise",
          );
        }
        projected.ask.state = event.value.state;
        projected.ask.resolution = clone(
          AskResolutionSchema,
          event.value.resolution,
        );
        validateAskResolution(
          projected.ask,
          event.value.state,
          event.value.resolution,
        );
        break;
      }
      case "threadCreated":
      case "threadUpdated":
      case "turnRetrying":
      case "budgetThresholdReached":
        break;
      case undefined:
        throw new DurableLedgerInvariantError(
          "historical ledger event has no recognized event arm",
        );
    }
  }

  const annotationValues = [...annotations.values()].sort(compareAnnotationOrder);
  return {
    turns: [...turns.values()]
      .sort((left, right) =>
        left.createdSequence < right.createdSequence
          ? -1
          : left.createdSequence > right.createdSequence
          ? 1
          : left.createdOrdinal - right.createdOrdinal
      )
      .map(({ turn, createdSequence, createdOrdinal }) => ({
        view: create(TurnViewSchema, {
          turn,
          annotations: annotationValues
            .filter((annotation) => annotation.turnUid === turn.turnUid)
            .map((annotation) => clone(AnnotationSchema, annotation)),
        }),
        createdSequence,
        createdOrdinal,
      })),
    dispatches: [...dispatches.values()]
      .sort((left, right) =>
        left.createdSequence < right.createdSequence
          ? -1
          : left.createdSequence > right.createdSequence
          ? 1
          : compareText(left.dispatch.dispatchUid, right.dispatch.dispatchUid)
      )
      .map(({ dispatch, createdSequence }) => ({ dispatch, createdSequence })),
    annotations: annotationValues,
    asks: [...asks.values()].sort((left, right) =>
      left.raisedSequence < right.raisedSequence
        ? -1
        : left.raisedSequence > right.raisedSequence
        ? 1
        : compareText(left.ask.askUid, right.ask.askUid)
    ),
    asOfSequence,
  };
}

export function projectArtifacts(
  envelopes: readonly EventEnvelope[],
  asOfSequence: bigint,
): DurableArtifactProjection {
  const artifacts = new Map<string, Artifact>();
  for (const envelope of envelopes) {
    if (envelope.seq > asOfSequence || envelope.event.case !== "memory") continue;
    const event = envelope.event.value.event;
    if (event.case === "artifactCreated") {
      artifacts.set(event.value.artifactUid, clone(ArtifactSchema, event.value));
    } else if (event.case === "artifactVersionAdded") {
      const artifact = artifacts.get(event.value.artifactUid);
      if (artifact === undefined || event.value.version !== artifact.latestVersion + 1) {
        throw new DurableLedgerInvariantError("historical ArtifactVersion is not contiguous");
      }
      artifact.latestVersion = event.value.version;
    } else if (event.case === "artifactArchived") {
      const artifact = artifacts.get(event.value.artifactUid);
      if (artifact === undefined || artifact.archivedAt !== undefined) {
        throw new DurableLedgerInvariantError("historical Artifact archive is invalid");
      }
      artifact.archivedAt = clone(
        TimestampSchema,
        requireMessage(envelope.emittedAt, "Artifact archive emitted_at"),
      );
    }
  }
  return {
    artifacts: [...artifacts.values()].map((artifact) => clone(ArtifactSchema, artifact)),
    asOfSequence,
  };
}

export function projectMemory(
  envelopes: readonly EventEnvelope[],
  asOfSequence: bigint,
): DurableMemoryProjection {
  const entries = new Map<string, MemoryEntry>();
  for (const envelope of envelopes) {
    if (envelope.seq > asOfSequence || envelope.event.case === "end") continue;
    if (envelope.event.case !== "memory") {
      throw new DurableLedgerInvariantError(
        "memory event log contains a non-memory envelope",
      );
    }
    const event = envelope.event.value.event;
    switch (event.case) {
      case "entryCreated": {
        const entry = clone(MemoryEntrySchema, event.value);
        if (entries.has(entry.memoryEntryUid)) {
          throw new DurableLedgerInvariantError(
            `historical MemoryEntry is duplicated: ${entry.memoryEntryUid}`,
          );
        }
        if (entry.supersedesMemoryEntryUid !== undefined) {
          const predecessor = entries.get(entry.supersedesMemoryEntryUid);
          if (predecessor === undefined) {
            throw new DurableLedgerInvariantError(
              "historical MemoryEntry predecessor is missing",
            );
          }
          if (
            predecessor.archivedAt !== undefined ||
            predecessor.supersededByMemoryEntryUid !== undefined
          ) {
            throw new DurableLedgerInvariantError(
              "historical MemoryEntry predecessor is not current",
            );
          }
          predecessor.supersededByMemoryEntryUid = entry.memoryEntryUid;
        }
        entries.set(entry.memoryEntryUid, entry);
        break;
      }
      case "entryArchived": {
        const entry = entries.get(event.value.memoryEntryUid);
        if (entry === undefined || entry.archivedAt !== undefined) {
          throw new DurableLedgerInvariantError(
            "historical MemoryEntry archive has no current entry",
          );
        }
        entry.archivedAt = clone(
          TimestampSchema,
          requireMessage(envelope.emittedAt, "MemoryEntry archive emitted_at"),
        );
        break;
      }
      case "artifactCreated":
      case "artifactVersionAdded":
      case "artifactArchived":
      case "artifactContentEvicted":
        break;
      case undefined:
        throw new DurableLedgerInvariantError(
          "historical MemoryEvent has no recognized event arm",
        );
    }
  }
  return {
    entries: [...entries.values()].map((entry) =>
      clone(MemoryEntrySchema, entry)
    ),
    asOfSequence,
  };
}
