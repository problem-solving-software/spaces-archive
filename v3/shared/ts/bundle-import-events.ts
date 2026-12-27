import { clone, create, type MessageShape } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";

import {
  AnnotationChangedSchema,
  DispatchCreatedSchema,
  DispatchSchema,
  DispatchStatus,
  DispatchStatusChangedSchema,
  DispatchTargetSchema,
  GuardrailRaisedSchema,
  SpaceLedgerEventSchema,
  ThreadCreatedSchema,
  TurnCancelledSchema,
  TurnCompletedSchema,
  TurnFailedSchema,
  TurnPartAddedSchema,
  TurnRejectedSchema,
  TurnSchema,
  TurnStartedSchema,
  TurnStatus,
  type Dispatch,
  type SpaceLedgerEvent,
  type Thread,
  type Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ArtifactContentEvictedSchema,
  ArtifactSchema,
  ArtifactArchivedSchema,
  ArtifactVersionSchema,
  MemoryEntryArchived_ArchiveReason,
  MemoryEntryArchivedSchema,
  MemoryEntrySchema,
  MemoryEventSchema,
  type MemoryEvent,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  type CanonicalBundleBodyRecord,
  type ValidatedCanonicalBundleRecordSources,
  validateCanonicalBundleRecords,
} from "./bundle-record-contract.ts";

type Timestamp = MessageShape<typeof TimestampSchema>;

export type RestorationEvent<T> = {
  event: T;
  emittedAt: Timestamp;
};

export type BundleRestorationEvents = {
  conversation: RestorationEvent<SpaceLedgerEvent>[];
  memory: RestorationEvent<MemoryEvent>[];
};

type GraphNode =
  | { key: string; kind: "thread"; value: Thread; dependencies: Set<string> }
  | { key: string; kind: "dispatch"; value: Dispatch; dependencies: Set<string> };

const terminalTurns = new Set([
  TurnStatus.COMPLETED,
  TurnStatus.FAILED,
  TurnStatus.CANCELLED,
  TurnStatus.REJECTED,
]);
const terminalDispatches = new Set([
  DispatchStatus.COMPLETED,
  DispatchStatus.PARTIAL,
  DispatchStatus.FAILED,
]);

function fail(code: string): never {
  throw new Error(`FAILED_PRECONDITION:${code}`);
}

function required<T>(value: T | undefined, code: string): T {
  if (value === undefined) fail(code);
  return value;
}

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

function compareTimestamp(left: Timestamp, right: Timestamp): number {
  return left.seconds < right.seconds
    ? -1
    : left.seconds > right.seconds
      ? 1
      : left.nanos - right.nanos;
}

function aggregate(statuses: readonly TurnStatus[]): DispatchStatus {
  if (statuses.length === 0) return DispatchStatus.COMPLETED;
  if (statuses.some((status) => !terminalTurns.has(status))) {
    return DispatchStatus.RUNNING;
  }
  const completed = statuses.filter((status) => status === TurnStatus.COMPLETED).length;
  if (completed === statuses.length) return DispatchStatus.COMPLETED;
  return completed > 0 ? DispatchStatus.PARTIAL : DispatchStatus.FAILED;
}

function normalizedQueuedTurn(turn: Turn): Turn {
  const normalized = clone(TurnSchema, turn);
  normalized.status = TurnStatus.QUEUED;
  normalized.parts = [];
  normalized.providerRef = undefined;
  normalized.modelRef = undefined;
  normalized.usage = undefined;
  normalized.error = undefined;
  normalized.guardrail = undefined;
  normalized.startedAt = undefined;
  normalized.completedAt = undefined;
  normalized.durationMs = undefined;
  return normalized;
}

function normalizedRunningTurn(turn: Turn): Turn {
  const normalized = clone(TurnSchema, turn);
  normalized.status = TurnStatus.RUNNING;
  normalized.parts = [];
  normalized.usage = undefined;
  normalized.error = undefined;
  normalized.guardrail = undefined;
  normalized.completedAt = undefined;
  normalized.durationMs = undefined;
  return normalized;
}

function stableGraphOrder(
  threads: readonly Thread[],
  dispatches: readonly Dispatch[],
  turnByUid: ReadonlyMap<string, Turn>,
): GraphNode[] {
  const owningDispatch = new Map<string, string>();
  for (const turn of turnByUid.values()) {
    if (turn.dispatchUid !== undefined) {
      owningDispatch.set(turn.turnUid, turn.dispatchUid);
    }
  }
  const nodes = new Map<string, GraphNode>();
  for (const thread of threads) {
    const dependencies = new Set<string>();
    if (thread.originTurnUid !== undefined) {
      const dependency = owningDispatch.get(thread.originTurnUid);
      if (dependency !== undefined) dependencies.add(`dispatch:${dependency}`);
    }
    const key = `thread:${thread.threadUid}`;
    nodes.set(key, { key, kind: "thread", value: thread, dependencies });
  }
  for (const dispatch of dispatches) {
    const dependencies = new Set<string>([`thread:${dispatch.threadUid}`]);
    const input = required(turnByUid.get(dispatch.inputTurnUid), "DISPATCH_INPUT");
    if (input.dispatchUid !== dispatch.dispatchUid) {
      dependencies.add(`dispatch:${required(input.dispatchUid, "DISPATCH_INPUT_CREATOR")}`);
    }
    for (const turnUid of [input.turnUid, input.rootTurnUid, input.replyToTurnUid]) {
      if (turnUid === undefined) continue;
      const dependency = owningDispatch.get(turnUid);
      if (dependency !== undefined && dependency !== dispatch.dispatchUid) {
        dependencies.add(`dispatch:${dependency}`);
      }
    }
    const key = `dispatch:${dispatch.dispatchUid}`;
    nodes.set(key, { key, kind: "dispatch", value: dispatch, dependencies });
  }

  const ordered: GraphNode[] = [];
  const emitted = new Set<string>();
  while (ordered.length < nodes.size) {
    const ready = [...nodes.values()]
      .filter((node) => !emitted.has(node.key))
      .filter((node) => [...node.dependencies].every((key) => emitted.has(key)))
      .sort((left, right) => {
        const leftAt = required(left.value.createdAt, "GRAPH_CREATED_AT");
        const rightAt = required(right.value.createdAt, "GRAPH_CREATED_AT");
        return compareTimestamp(leftAt, rightAt) || compareUtf8(left.key, right.key);
      });
    const next = ready[0];
    if (next === undefined) fail("RESTORATION_GRAPH_CYCLE");
    emitted.add(next.key);
    ordered.push(next);
  }
  return ordered;
}

/** Executable oracle for Spec 11 section 5.5.4 deterministic restoration. */
export function synthesizeBundleRestorationEvents(
  manifestBytes: Uint8Array,
  records: readonly CanonicalBundleBodyRecord[],
  importCommitAt: Timestamp,
): BundleRestorationEvents {
  const bundle = validateCanonicalBundleRecords(manifestBytes, records);
  return synthesizeBundleRestorationEventsFromValidated(bundle, importCommitAt);
}

/** Builds restoration events from the already verified stage-backed record graph. */
export function synthesizeBundleRestorationEventsFromValidated(
  bundle: Omit<ValidatedCanonicalBundleRecordSources, "contentBlobs">,
  importCommitAt: Timestamp,
): BundleRestorationEvents {
  if (bundle.turns.some((turn) => !terminalTurns.has(turn.status))) fail("TURN_NOT_QUIESCENT");
  if (bundle.dispatches.some((dispatch) => !terminalDispatches.has(dispatch.status))) {
    fail("DISPATCH_NOT_QUIESCENT");
  }
  if (bundle.dispatches.some((dispatch) => dispatch.askUid !== undefined)) {
    fail("DISPATCH_RETAINS_ASK");
  }

  const turnByUid = new Map(bundle.turns.map((turn) => [turn.turnUid, turn]));
  const conversation: RestorationEvent<SpaceLedgerEvent>[] = [];
  const emitConversation = (
    event: SpaceLedgerEvent["event"],
    emittedAt: Timestamp | undefined,
  ): void => {
    conversation.push({
      event: create(SpaceLedgerEventSchema, { event }),
      emittedAt: clone(TimestampSchema, emittedAt ?? importCommitAt),
    });
  };

  for (const node of stableGraphOrder(bundle.threads, bundle.dispatches, turnByUid)) {
    if (node.kind === "thread") {
      emitConversation(
        { case: "threadCreated", value: create(ThreadCreatedSchema, { thread: node.value }) },
        node.value.createdAt,
      );
      continue;
    }

    const finalDispatch = node.value;
    const inputTurn = required(turnByUid.get(finalDispatch.inputTurnUid), "DISPATCH_INPUT");
    const targetTurns = finalDispatch.targets.map((target) =>
      required(turnByUid.get(target.turnUid), "DISPATCH_TARGET")
    );
    const createdDispatch = clone(DispatchSchema, finalDispatch);
    createdDispatch.askUid = undefined;
    if (finalDispatch.targets.length === 0) {
      createdDispatch.status = DispatchStatus.COMPLETED;
    } else {
      createdDispatch.completedAt = undefined;
      createdDispatch.status = DispatchStatus.RUNNING;
    }
    createdDispatch.targets = finalDispatch.targets.map((target) =>
      create(DispatchTargetSchema, {
        participantUid: target.participantUid,
        turnUid: target.turnUid,
        turnStatus: TurnStatus.QUEUED,
      })
    );
    emitConversation(
      {
        case: "dispatchCreated",
        value: create(DispatchCreatedSchema, {
          dispatch: createdDispatch,
          inputTurn,
          targetTurns: targetTurns.map(normalizedQueuedTurn),
        }),
      },
      finalDispatch.createdAt,
    );

    const currentTargets = createdDispatch.targets.map((target) =>
      clone(DispatchTargetSchema, target)
    );
    for (const finalTarget of finalDispatch.targets) {
      const finalTurn = required(turnByUid.get(finalTarget.turnUid), "DISPATCH_TARGET");
      if (finalTurn.startedAt !== undefined) {
        const startedAt = finalTurn.startedAt;
        emitConversation(
          {
            case: "turnStarted",
            value: create(TurnStartedSchema, { turn: normalizedRunningTurn(finalTurn) }),
          },
          startedAt,
        );
        for (const [partIndex, part] of finalTurn.parts.entries()) {
          emitConversation(
            {
              case: "partAdded",
              value: create(TurnPartAddedSchema, {
                turnUid: finalTurn.turnUid,
                partIndex,
                part,
              }),
            },
            importCommitAt,
          );
        }
        if (finalTurn.status === TurnStatus.FAILED && finalTurn.guardrail !== undefined) {
          emitConversation(
            {
              case: "guardrailRaised",
              value: create(GuardrailRaisedSchema, {
                turnUid: finalTurn.turnUid,
                guardrail: finalTurn.guardrail,
              }),
            },
            finalTurn.completedAt,
          );
        }
      } else if (
        finalTurn.status !== TurnStatus.CANCELLED &&
        finalTurn.status !== TurnStatus.REJECTED
      ) {
        fail("UNSTARTED_TURN_STATUS");
      } else if (
        finalTurn.parts.length !== 0 ||
        finalTurn.providerRef !== undefined || finalTurn.modelRef !== undefined ||
        finalTurn.usage !== undefined || finalTurn.guardrail !== undefined ||
        finalTurn.durationMs !== undefined
      ) {
        fail("UNSTARTED_TURN_NOT_PRISTINE");
      }

      const targetIndex = currentTargets.findIndex((target) => target.turnUid === finalTurn.turnUid);
      currentTargets[targetIndex] = create(DispatchTargetSchema, {
        participantUid: finalTurn.participantUid,
        turnUid: finalTurn.turnUid,
        turnStatus: finalTurn.status,
      });
      const status = aggregate(currentTargets.map((target) => target.turnStatus));
      const closing = status === DispatchStatus.RUNNING ? undefined : finalDispatch.completedAt;
      const snapshot = create(DispatchStatusChangedSchema, {
        dispatchUid: finalDispatch.dispatchUid,
        status,
        targets: currentTargets,
        ...(closing === undefined ? {} : { completedAt: closing }),
      });
      const completedAt = required(finalTurn.completedAt, "TERMINAL_TURN_COMPLETED_AT");
      switch (finalTurn.status) {
        case TurnStatus.COMPLETED:
          emitConversation({
            case: "turnCompleted",
            value: create(TurnCompletedSchema, {
              turnUid: finalTurn.turnUid,
              usage: finalTurn.usage,
              guardrail: finalTurn.guardrail,
              completedAt,
              durationMs: finalTurn.durationMs,
              dispatchStatusChanged: snapshot,
            }),
          }, completedAt);
          break;
        case TurnStatus.FAILED:
          emitConversation({
            case: "turnFailed",
            value: create(TurnFailedSchema, {
              turnUid: finalTurn.turnUid,
              error: required(finalTurn.error, "FAILED_TURN_ERROR"),
              usage: finalTurn.usage,
              completedAt,
              durationMs: finalTurn.durationMs,
              dispatchStatusChanged: snapshot,
            }),
          }, completedAt);
          break;
        case TurnStatus.CANCELLED:
          emitConversation({
            case: "turnCancelled",
            value: create(TurnCancelledSchema, {
              turnUid: finalTurn.turnUid,
              usage: finalTurn.usage,
              completedAt,
              durationMs: finalTurn.durationMs,
              dispatchStatusChanged: snapshot,
            }),
          }, completedAt);
          break;
        case TurnStatus.REJECTED:
          emitConversation({
            case: "turnRejected",
            value: create(TurnRejectedSchema, {
              turnUid: finalTurn.turnUid,
              error: required(finalTurn.error, "REJECTED_TURN_ERROR"),
              completedAt,
              dispatchStatusChanged: snapshot,
            }),
          }, completedAt);
          break;
        default:
          fail("TURN_NOT_TERMINAL");
      }
    }
    const projectedStatus = aggregate(currentTargets.map((target) => target.turnStatus));
    if (projectedStatus !== finalDispatch.status) fail("DISPATCH_AGGREGATE");
  }

  for (const annotation of bundle.annotations) {
    emitConversation({
      case: "annotationChanged",
      value: create(AnnotationChangedSchema, { annotation, active: true }),
    }, annotation.createdAt);
  }

  const memory: RestorationEvent<MemoryEvent>[] = [];
  const emitMemory = (event: MemoryEvent["event"], emittedAt: Timestamp | undefined): void => {
    memory.push({
      event: create(MemoryEventSchema, { event }),
      emittedAt: clone(TimestampSchema, emittedAt ?? importCommitAt),
    });
  };
  const remaining = new Map(bundle.memories.map((entry) => [entry.memoryEntryUid, entry]));
  const emittedMemory = new Set<string>();
  while (remaining.size > 0) {
    const ready = [...remaining.values()]
      .filter((entry) =>
        entry.supersedesMemoryEntryUid === undefined ||
        emittedMemory.has(entry.supersedesMemoryEntryUid)
      )
      .sort((left, right) =>
        compareTimestamp(
          required(left.createdAt, "MEMORY_CREATED_AT"),
          required(right.createdAt, "MEMORY_CREATED_AT"),
        ) || compareUtf8(left.memoryEntryUid, right.memoryEntryUid)
      );
    const entry = ready[0];
    if (entry === undefined) fail("MEMORY_SUPERSESSION_CYCLE");
    const created = clone(MemoryEntrySchema, entry);
    created.archivedAt = undefined;
    created.supersededByMemoryEntryUid = undefined;
    emitMemory({ case: "entryCreated", value: created }, created.createdAt);
    emittedMemory.add(entry.memoryEntryUid);
    remaining.delete(entry.memoryEntryUid);
  }
  for (const entry of bundle.memories
    .filter((value) => value.archivedAt !== undefined)
    .sort((left, right) =>
      compareTimestamp(left.archivedAt!, right.archivedAt!) ||
      compareUtf8(left.memoryEntryUid, right.memoryEntryUid)
    )) {
    emitMemory({
      case: "entryArchived",
      value: create(MemoryEntryArchivedSchema, {
        memoryEntryUid: entry.memoryEntryUid,
        reason: MemoryEntryArchived_ArchiveReason.IMPORTED,
      }),
    }, entry.archivedAt);
  }

  for (const record of bundle.artifacts) {
    const finalArtifact = required(record.artifact, "ARTIFACT_REQUIRED");
    const created = clone(ArtifactSchema, finalArtifact);
    created.latestVersion = 0;
    created.archivedAt = undefined;
    emitMemory({ case: "artifactCreated", value: created }, created.createdAt);
    for (const finalVersion of record.versions) {
      const version = clone(ArtifactVersionSchema, finalVersion);
      version.contentEvicted = false;
      emitMemory({ case: "artifactVersionAdded", value: version }, version.createdAt);
    }
    for (const version of record.versions.filter((value) => value.contentEvicted)) {
      emitMemory({
        case: "artifactContentEvicted",
        value: create(ArtifactContentEvictedSchema, {
          artifactUid: version.artifactUid,
          version: version.version,
        }),
      }, importCommitAt);
    }
    if (finalArtifact.archivedAt !== undefined) {
      emitMemory({
        case: "artifactArchived",
        value: create(ArtifactArchivedSchema, { artifactUid: finalArtifact.artifactUid }),
      }, finalArtifact.archivedAt);
    }
  }

  return { conversation, memory };
}
