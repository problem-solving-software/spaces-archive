import {
  fromBinary,
  type Message,
} from "@bufbuild/protobuf";

import {
  AnnotationKind,
  DispatchStatus,
  ThreadStatus,
  TurnStatus,
  type Annotation,
  type Dispatch,
  type Thread,
  type Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ParticipantKind,
  SpaceStatus,
  type Participant,
  type Space,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  BundleManifestSchema,
  BundleRecordDigest_BundleRecordKind as Kind,
  ArtifactKind,
  MemoryEntryKind,
  type BundleArtifactRecord,
  type MemoryEntry,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  canonicalProtoBytes,
} from "./canonical-proto.ts";

import {
  DEFAULT_MAX_STRUCTURED_RECORD_BYTES,
  assertPristineUnstartedTurn,
  assertSortedUnique,
  assertTimestampUidOrder,
  compareBytes,
  compareTimestamp,
  compareTuple,
  equal,
  fail,
  hashRecordSource,
  optionalTimestamp,
  parseCanonical,
  requireSpace,
  requireTimestamp,
  requireUid,
  safeRecordLength,
  type ParsedRecord,
  uniqueSet,
  validateContentArtifactRefs,
} from "./x-bundle-record-contract-group1.ts";

export type CanonicalBundleBodyRecord = {
  kind: Kind;
  bytes: Uint8Array;
};

export type CanonicalBundleRecordSource = {
  kind: Kind;
  sizeBytes: bigint;
  read(offset: bigint, length: number): Uint8Array;
};

export type ValidatedBundleContentBlob = {
  sizeBytes: bigint;
  sha256: Uint8Array;
  read(offset: bigint, length: number): Uint8Array;
};

export type ValidatedCanonicalBundleRecords = {
  space: Space;
  threads: Thread[];
  participants: Participant[];
  dispatches: Dispatch[];
  turns: Turn[];
  annotations: Annotation[];
  memories: MemoryEntry[];
  artifacts: BundleArtifactRecord[];
  contentBlobs: Uint8Array[];
};

export type ValidatedCanonicalBundleRecordSources = Omit<
  ValidatedCanonicalBundleRecords,
  "contentBlobs"
> & {
  contentBlobs: ValidatedBundleContentBlob[];
};

export function validateCanonicalBundleRecords(
  manifestBytes: Uint8Array,
  records: readonly CanonicalBundleBodyRecord[],
): ValidatedCanonicalBundleRecords {
  const sources = records.map((record): CanonicalBundleRecordSource => ({
    kind: record.kind,
    sizeBytes: BigInt(record.bytes.byteLength),
    read(offset, length) {
      if (offset < 0n || offset > BigInt(Number.MAX_SAFE_INTEGER)) fail("RECORD_RANGE");
      const start = Number(offset);
      if (!Number.isSafeInteger(length) || length < 0 || start + length > record.bytes.byteLength) {
        fail("RECORD_RANGE");
      }
      return record.bytes.subarray(start, start + length);
    },
  }));
  const validated = validateCanonicalBundleRecordSources(manifestBytes, sources);
  return {
    ...validated,
    contentBlobs: validated.contentBlobs.map((blob) =>
      blob.read(0n, safeRecordLength(blob.sizeBytes, "CONTENT_BLOB_SIZE"))
    ),
  };
}

export function validateCanonicalBundleRecordSources(
  manifestBytes: Uint8Array,
  records: readonly CanonicalBundleRecordSource[],
  maxStructuredRecordBytes = DEFAULT_MAX_STRUCTURED_RECORD_BYTES,
): ValidatedCanonicalBundleRecordSources {
  if (!Number.isSafeInteger(maxStructuredRecordBytes) || maxStructuredRecordBytes < 1) {
    throw new Error("RESOURCE_EXHAUSTED:STRUCTURED_RECORD_LIMIT");
  }
  let manifest;
  try {
    manifest = fromBinary(BundleManifestSchema, manifestBytes, {
      readUnknownFields: true,
    });
  } catch {
    fail("MANIFEST_PARSE");
  }
  if (
    !equal(
      manifestBytes,
      canonicalProtoBytes(BundleManifestSchema, manifest),
    )
  ) {
    fail("MANIFEST_NOT_CANONICAL");
  }
  if (manifest.bundleFormatVersion !== 1) {
    throw new Error("UNSUPPORTED_VERSION:BUNDLE_FORMAT_VERSION");
  }
  requireTimestamp(manifest.exportedAt, "MANIFEST_EXPORTED_AT");
  if (manifest.records.length !== records.length) fail("RECORD_CARDINALITY");

  const parsed: ParsedRecord[] = [];
  let previousKind = Kind.UNSPECIFIED;
  for (const [index, record] of records.entries()) {
    if (record.kind < Kind.SPACE || record.kind > Kind.CONTENT_BLOB) {
      fail("RECORD_KIND");
    }
    if (record.kind < previousKind) fail("RECORD_ORDER");
    previousKind = record.kind;
    const digest = manifest.records[index];
    if (digest === undefined || digest.kind !== record.kind) fail("RECORD_KIND");
    if (record.sizeBytes < 0n || digest.sizeBytes !== record.sizeBytes) fail("RECORD_SIZE");
    const hash = hashRecordSource(record);
    if (!equal(digest.sha256, hash)) fail("RECORD_DIGEST");
    let value: Message | undefined;
    if (record.kind !== Kind.CONTENT_BLOB) {
      if (record.sizeBytes > BigInt(maxStructuredRecordBytes)) {
        throw new Error("RESOURCE_EXHAUSTED:STRUCTURED_RECORD_LIMIT");
      }
      value = parseCanonical(
        record.kind,
        record.read(0n, safeRecordLength(record.sizeBytes, "RECORD_SIZE")),
      );
    }
    parsed.push({ kind: record.kind, source: record, sizeBytes: record.sizeBytes, sha256: hash, value });
  }

  const byKind = <T extends Message>(kind: Kind): T[] =>
    parsed
      .filter((record) => record.kind === kind)
      .map((record) => record.value as T);
  const spaces = byKind<Space>(Kind.SPACE);
  if (spaces.length !== 1) fail("SPACE_CARDINALITY");
  const space = spaces[0]!;
  if (space.spaceUid !== manifest.spaceUid) fail("SPACE_UID");
  requireUid(manifest.spaceUid, "spc");
  requireUid(manifest.exportingHostUid, "host");

  const threads = byKind<Thread>(Kind.THREAD);
  const participants = byKind<Participant>(Kind.PARTICIPANT);
  const dispatches = byKind<Dispatch>(Kind.DISPATCH);
  const turns = byKind<Turn>(Kind.TURN);
  const annotations = byKind<Annotation>(Kind.ANNOTATION);
  const memories = byKind<MemoryEntry>(Kind.MEMORY_ENTRY);
  const artifacts = byKind<BundleArtifactRecord>(Kind.ARTIFACT);

  assertSortedUnique(threads, (value) => value.threadUid, "THREAD");
  assertSortedUnique(participants, (value) => value.participantUid, "PARTICIPANT");
  assertTimestampUidOrder(dispatches, (value) => value.createdAt, (value) => value.dispatchUid, "DISPATCH");
  assertTimestampUidOrder(turns, (value) => value.createdAt, (value) => value.turnUid, "TURN");
  assertSortedUnique(memories, (value) => value.memoryEntryUid, "MEMORY_ENTRY");
  assertSortedUnique(
    artifacts,
    (value) => value.artifact?.artifactUid ?? "",
    "ARTIFACT",
  );

  const threadUids = new Set(threads.map((value) => value.threadUid));
  const participantUids = new Set(participants.map((value) => value.participantUid));
  const participantByUid = new Map(
    participants.map((participant) => [participant.participantUid, participant]),
  );
  const dispatchUids = uniqueSet(
    dispatches.map((value) => value.dispatchUid),
    "DISPATCH",
  );
  const turnUids = uniqueSet(turns.map((value) => value.turnUid), "TURN");
  requireUid(space.spaceUid, "spc");
  requireUid(space.defaultThreadUid, "thr");
  requireUid(space.createdByParticipantUid, "prt");
  requireTimestamp(space.createdAt, "SPACE_CREATED_AT");
  requireTimestamp(space.updatedAt, "SPACE_UPDATED_AT");
  optionalTimestamp(space.archivedAt, "SPACE_ARCHIVED_AT");
  if (
    space.name.trim().length === 0 ||
    ![SpaceStatus.ACTIVE, SpaceStatus.ARCHIVED].includes(space.status) ||
    (space.status === SpaceStatus.ACTIVE) !== (space.archivedAt === undefined) ||
    compareTimestamp(space.updatedAt!, space.createdAt!) < 0
  ) fail("SPACE_SHAPE");
  if (!threadUids.has(space.defaultThreadUid)) fail("DEFAULT_THREAD_REF");
  if (!participantUids.has(space.createdByParticipantUid)) fail("SPACE_PARTICIPANT_REF");

  for (const thread of threads) {
    requireUid(thread.threadUid, "thr");
    requireUid(thread.spaceUid, "spc");
    requireUid(thread.createdByParticipantUid, "prt");
    requireSpace(thread.spaceUid, manifest.spaceUid);
    requireTimestamp(thread.createdAt, "THREAD_CREATED_AT");
    requireTimestamp(thread.updatedAt, "THREAD_UPDATED_AT");
    if (
      thread.title.trim().length === 0 ||
      ![ThreadStatus.ACTIVE, ThreadStatus.RESOLVED, ThreadStatus.ARCHIVED].includes(thread.status) ||
      compareTimestamp(thread.updatedAt!, thread.createdAt!) < 0
    ) fail("THREAD_SHAPE");
    if (!participantUids.has(thread.createdByParticipantUid)) fail("THREAD_PARTICIPANT_REF");
    if (thread.originTurnUid !== undefined && !turnUids.has(thread.originTurnUid)) {
      fail("THREAD_TURN_REF");
    }
  }
  for (const participant of participants) {
    requireUid(participant.participantUid, "prt");
    if (participant.agentUid !== undefined) requireUid(participant.agentUid, "agt");
    if (participant.principalUid !== undefined) requireUid(participant.principalUid, "pri");
    requireTimestamp(participant.createdAt, "PARTICIPANT_CREATED_AT");
    optionalTimestamp(participant.deactivatedAt, "PARTICIPANT_DEACTIVATED_AT");
    if (
      ![
        ParticipantKind.HUMAN,
        ParticipantKind.HOSTED_AGENT,
        ParticipantKind.EXTERNAL_AGENT,
      ].includes(participant.kind) ||
      participant.displayName.length === 0 ||
      (participant.kind === ParticipantKind.HOSTED_AGENT) !==
        (participant.agentUid !== undefined)
    ) {
      fail("PARTICIPANT_SHAPE");
    }
  }
  const turnByUid = new Map(turns.map((turn) => [turn.turnUid, turn]));
  const dispatchByUid = new Map(dispatches.map((dispatch) => [dispatch.dispatchUid, dispatch]));
  const dispatchTargetTurns = new Map<string, Set<string>>();
  for (const dispatch of dispatches) {
    requireUid(dispatch.dispatchUid, "dsp");
    requireUid(dispatch.spaceUid, "spc");
    requireUid(dispatch.threadUid, "thr");
    requireUid(dispatch.inputTurnUid, "trn");
    if (dispatch.askUid !== undefined) requireUid(dispatch.askUid, "ask");
    if (dispatch.autonomySessionUid !== undefined) {
      requireUid(dispatch.autonomySessionUid, "aut");
    }
    requireSpace(dispatch.spaceUid, manifest.spaceUid);
    requireTimestamp(dispatch.createdAt, "DISPATCH_CREATED_AT");
    optionalTimestamp(dispatch.completedAt, "DISPATCH_COMPLETED_AT");
    if (!threadUids.has(dispatch.threadUid)) fail("DISPATCH_THREAD_REF");
    if (!turnUids.has(dispatch.inputTurnUid)) fail("DISPATCH_INPUT_REF");
    const input = turnByUid.get(dispatch.inputTurnUid)!;
    if (input.spaceUid !== dispatch.spaceUid || input.threadUid !== dispatch.threadUid) {
      fail("DISPATCH_INPUT_TOPOLOGY");
    }
    if (input.status !== TurnStatus.COMPLETED || input.completedAt === undefined) {
      fail("DISPATCH_INPUT_SHAPE");
    }
    if (
      input.dispatchUid === undefined ||
      input.providerRef !== undefined ||
      input.modelRef !== undefined ||
      input.usage !== undefined ||
      input.error !== undefined ||
      input.guardrail !== undefined ||
      input.startedAt !== undefined ||
      input.durationMs !== undefined
    ) {
      fail("DISPATCH_INPUT_SHAPE");
    }
    const inputCreator = dispatchByUid.get(input.dispatchUid);
    if (inputCreator === undefined || inputCreator.inputTurnUid !== input.turnUid) {
      fail("DISPATCH_INPUT_PROVENANCE");
    }
    const targetParticipants = new Set<string>();
    const targetTurns = new Set<string>();
    for (const target of dispatch.targets) {
      requireUid(target.participantUid, "prt");
      requireUid(target.turnUid, "trn");
      if (!participantUids.has(target.participantUid) || !turnUids.has(target.turnUid)) {
        fail("DISPATCH_TARGET_REF");
      }
      const targetParticipant = participantByUid.get(target.participantUid)!;
      if (targetParticipant.kind !== ParticipantKind.HOSTED_AGENT) {
        fail("DISPATCH_TARGET_PARTICIPANT");
      }
      if (targetParticipants.has(target.participantUid) || targetTurns.has(target.turnUid)) {
        fail("DISPATCH_TARGET_DUPLICATE");
      }
      targetParticipants.add(target.participantUid);
      targetTurns.add(target.turnUid);
      const turn = turnByUid.get(target.turnUid)!;
      if (
        turn.spaceUid !== dispatch.spaceUid ||
        turn.threadUid !== dispatch.threadUid ||
        turn.dispatchUid !== dispatch.dispatchUid ||
        turn.participantUid !== target.participantUid ||
        turn.status !== target.turnStatus
      ) {
        fail("DISPATCH_TARGET_TOPOLOGY");
      }
    }
    const expectedStatus = bundleAggregateStatus(
      dispatch.targets.map((target) => target.turnStatus),
    );
    if (
      dispatch.status !== expectedStatus ||
      !bundleTerminalDispatch(dispatch.status) ||
      dispatch.completedAt === undefined ||
      dispatch.askUid !== undefined
    ) {
      fail("DISPATCH_TERMINAL_SHAPE");
    }
    dispatchTargetTurns.set(dispatch.dispatchUid, targetTurns);
  }
  for (const turn of turns) {
    requireUid(turn.turnUid, "trn");
    requireUid(turn.spaceUid, "spc");
    requireUid(turn.threadUid, "thr");
    requireUid(turn.participantUid, "prt");
    requireUid(turn.rootTurnUid, "trn");
    requireSpace(turn.spaceUid, manifest.spaceUid);
    requireTimestamp(turn.createdAt, "TURN_CREATED_AT");
    optionalTimestamp(turn.startedAt, "TURN_STARTED_AT");
    optionalTimestamp(turn.completedAt, "TURN_COMPLETED_AT");
    if (!threadUids.has(turn.threadUid)) fail("TURN_THREAD_REF");
    if (!participantUids.has(turn.participantUid)) fail("TURN_PARTICIPANT_REF");
    if (turn.dispatchUid !== undefined && !dispatchUids.has(turn.dispatchUid)) {
      fail("TURN_DISPATCH_REF");
    }
    if (!turnUids.has(turn.rootTurnUid)) fail("TURN_ROOT_REF");
    const root = turnByUid.get(turn.rootTurnUid)!;
    if (
      root.spaceUid !== turn.spaceUid ||
      root.threadUid !== turn.threadUid ||
      root.rootTurnUid !== root.turnUid
    ) {
      fail("TURN_ROOT_TOPOLOGY");
    }
    if (turn.replyToTurnUid !== undefined && !turnUids.has(turn.replyToTurnUid)) {
      fail("TURN_REPLY_REF");
    }
    if (turn.replyToTurnUid !== undefined) {
      requireUid(turn.replyToTurnUid, "trn");
      const reply = turnByUid.get(turn.replyToTurnUid)!;
      if (
        reply.spaceUid !== turn.spaceUid ||
        reply.threadUid !== turn.threadUid ||
        reply.rootTurnUid !== turn.rootTurnUid
      ) {
        fail("TURN_REPLY_TOPOLOGY");
      }
    }
    if (turn.dispatchUid !== undefined) {
      requireUid(turn.dispatchUid, "dsp");
      const dispatch = dispatchByUid.get(turn.dispatchUid)!;
      const isInput = dispatch.inputTurnUid === turn.turnUid;
      const isTarget = dispatchTargetTurns.get(turn.dispatchUid)?.has(turn.turnUid) === true;
      if (!isInput && !isTarget) fail("TURN_DISPATCH_TOPOLOGY");
    }
    if (!bundleTerminalTurn(turn.status) || turn.completedAt === undefined) {
      fail("TURN_TERMINAL_SHAPE");
    }
    const requiresError =
      turn.status === TurnStatus.FAILED || turn.status === TurnStatus.REJECTED;
    if (requiresError !== (turn.error !== undefined)) fail("TURN_ERROR_SHAPE");
    const isTarget = turn.dispatchUid !== undefined &&
      dispatchTargetTurns.get(turn.dispatchUid)?.has(turn.turnUid) === true;
    if (
      isTarget &&
      (turn.status === TurnStatus.COMPLETED || turn.status === TurnStatus.FAILED) &&
      turn.startedAt === undefined
    ) {
      fail("TURN_STARTED_SHAPE");
    }
    if (turn.status === TurnStatus.REJECTED) {
      assertPristineUnstartedTurn(turn, "TURN_REJECTED_SHAPE");
    }
    if (turn.status === TurnStatus.CANCELLED && turn.startedAt === undefined) {
      assertPristineUnstartedTurn(turn, "TURN_CANCELLED_SHAPE");
    }
  }

  let previousAnnotation: string[] | undefined;
  const annotationKeys = new Set<string>();
  for (const annotation of annotations) {
    requireUid(annotation.turnUid, "trn");
    requireUid(annotation.participantUid, "prt");
    if (!turnUids.has(annotation.turnUid)) fail("ANNOTATION_TURN_REF");
    if (!participantUids.has(annotation.participantUid)) fail("ANNOTATION_PARTICIPANT_REF");
    requireTimestamp(annotation.createdAt, "ANNOTATION_CREATED_AT");
    const reaction = annotation.reaction ?? "";
    if (
      ![AnnotationKind.PIN, AnnotationKind.REACTION].includes(annotation.kind) ||
      (annotation.kind === AnnotationKind.PIN && annotation.reaction !== undefined) ||
      (annotation.kind === AnnotationKind.REACTION && reaction.length === 0)
    ) {
      fail("ANNOTATION_SHAPE");
    }
    const tuple = [
      annotation.turnUid,
      String(annotation.kind).padStart(10, "0"),
      annotation.participantUid,
      reaction,
    ];
    const key =
      annotation.kind === AnnotationKind.PIN
        ? `${annotation.turnUid}\0${annotation.kind}`
        : `${annotation.turnUid}\0${annotation.kind}\0${annotation.participantUid}\0${reaction}`;
    if (annotationKeys.has(key)) fail("ANNOTATION_DUPLICATE");
    annotationKeys.add(key);
    if (previousAnnotation !== undefined && compareTuple(previousAnnotation, tuple) >= 0) {
      fail("ANNOTATION_ORDER");
    }
    previousAnnotation = tuple;
  }

  const memoryUids = new Set(memories.map((value) => value.memoryEntryUid));
  const memoryByUid = new Map(memories.map((value) => [value.memoryEntryUid, value]));
  for (const memory of memories) {
    requireUid(memory.memoryEntryUid, "mem");
    requireUid(memory.spaceUid, "spc");
    requireUid(memory.createdByParticipantUid, "prt");
    requireSpace(memory.spaceUid, manifest.spaceUid);
    requireTimestamp(memory.createdAt, "MEMORY_CREATED_AT");
    optionalTimestamp(memory.expiresAt, "MEMORY_EXPIRES_AT");
    optionalTimestamp(memory.archivedAt, "MEMORY_ARCHIVED_AT");
    if (
      ![
        MemoryEntryKind.NOTE,
        MemoryEntryKind.INSTRUCTION,
        MemoryEntryKind.FACT,
        MemoryEntryKind.SUMMARY,
        MemoryEntryKind.REFERENCE,
      ].includes(memory.kind) ||
      memory.key === "" ||
      (memory.expiresAt !== undefined && compareTimestamp(memory.expiresAt, memory.createdAt!) <= 0) ||
      (memory.archivedAt !== undefined && compareTimestamp(memory.archivedAt, memory.createdAt!) < 0)
    ) fail("MEMORY_SHAPE");
    if (!participantUids.has(memory.createdByParticipantUid)) fail("MEMORY_PARTICIPANT_REF");
    for (const linked of [
      memory.supersedesMemoryEntryUid,
      memory.supersededByMemoryEntryUid,
    ]) {
      if (linked !== undefined && !memoryUids.has(linked)) fail("MEMORY_SUPERSESSION_REF");
    }
    if (memory.supersedesMemoryEntryUid !== undefined) {
      const predecessor = memoryByUid.get(memory.supersedesMemoryEntryUid)!;
      if (predecessor.supersededByMemoryEntryUid !== memory.memoryEntryUid) {
        fail("MEMORY_SUPERSESSION_CHAIN");
      }
    }
    if (memory.supersededByMemoryEntryUid !== undefined) {
      const successor = memoryByUid.get(memory.supersededByMemoryEntryUid)!;
      if (successor.supersedesMemoryEntryUid !== memory.memoryEntryUid) {
        fail("MEMORY_SUPERSESSION_CHAIN");
      }
    }
  }
  const currentMemoryKeys = new Set<string>();
  for (const memory of memories) {
    if (
      memory.key === undefined ||
      memory.archivedAt !== undefined ||
      memory.supersededByMemoryEntryUid !== undefined
    ) continue;
    if (currentMemoryKeys.has(memory.key)) fail("MEMORY_KEY_DUPLICATE");
    currentMemoryKeys.add(memory.key);
  }
  for (const memory of memories) {
    const visited = new Set<string>();
    let cursor: MemoryEntry | undefined = memory;
    while (cursor?.supersededByMemoryEntryUid !== undefined) {
      if (visited.has(cursor.memoryEntryUid)) fail("MEMORY_SUPERSESSION_CYCLE");
      visited.add(cursor.memoryEntryUid);
      cursor = memoryByUid.get(cursor.supersededByMemoryEntryUid);
    }
  }

  const referencedBlobs = new Set<string>();
  for (const record of artifacts) {
    const artifact = record.artifact;
    if (artifact === undefined || artifact.artifactUid.length === 0) fail("ARTIFACT_REQUIRED");
    requireUid(artifact.artifactUid, "art");
    requireUid(artifact.spaceUid, "spc");
    requireUid(artifact.createdByParticipantUid, "prt");
    requireSpace(artifact.spaceUid, manifest.spaceUid);
    requireTimestamp(artifact.createdAt, "ARTIFACT_CREATED_AT");
    optionalTimestamp(artifact.archivedAt, "ARTIFACT_ARCHIVED_AT");
    if (
      ![
        ArtifactKind.FILE,
        ArtifactKind.DOCUMENT,
        ArtifactKind.IMAGE,
        ArtifactKind.AUDIO,
        ArtifactKind.VIDEO,
        ArtifactKind.DATA,
        ArtifactKind.PATCH,
        ArtifactKind.LOG,
        ArtifactKind.ARCHIVE,
      ].includes(artifact.kind) ||
      artifact.name.trim().length === 0
    ) {
      fail("ARTIFACT_SHAPE");
    }
    if (!participantUids.has(artifact.createdByParticipantUid)) fail("ARTIFACT_PARTICIPANT_REF");
    if (artifact.latestVersion !== record.versions.length) fail("ARTIFACT_LATEST_VERSION");
    for (const [index, version] of record.versions.entries()) {
      requireTimestamp(version.createdAt, "ARTIFACT_VERSION_CREATED_AT");
      if (version.artifactUid !== artifact.artifactUid || version.version !== index + 1) {
        fail("ARTIFACT_VERSION_CHAIN");
      }
      if (version.contentSha256.length !== 32) fail("ARTIFACT_CONTENT_DIGEST");
      requireUid(version.createdByParticipantUid, "prt");
      if (version.originPath !== undefined) fail("ARTIFACT_ORIGIN_PATH");
      if (!participantUids.has(version.createdByParticipantUid)) {
        fail("ARTIFACT_VERSION_PARTICIPANT_REF");
      }
      if (version.turnUid !== undefined && !turnUids.has(version.turnUid)) {
        fail("ARTIFACT_VERSION_TURN_REF");
      }
      if (version.dispatchUid !== undefined && !dispatchUids.has(version.dispatchUid)) {
        fail("ARTIFACT_VERSION_DISPATCH_REF");
      }
      if (version.dispatchUid !== undefined && version.turnUid === undefined) {
        fail("ARTIFACT_VERSION_ORIGIN");
      }
      if (version.turnUid !== undefined) {
        requireUid(version.turnUid, "trn");
        if (turnByUid.get(version.turnUid)!.spaceUid !== artifact.spaceUid) {
          fail("ARTIFACT_VERSION_ORIGIN");
        }
      }
      if (version.dispatchUid !== undefined) {
        requireUid(version.dispatchUid, "dsp");
        if (
          dispatchTargetTurns.get(version.dispatchUid)?.has(version.turnUid!) !== true
        ) {
          fail("ARTIFACT_VERSION_ORIGIN");
        }
      }
      if (!version.contentEvicted) referencedBlobs.add(Buffer.from(version.contentSha256).toString("hex"));
    }
  }

  const artifactVersions = new Map<string, Map<number, { hash: Uint8Array; size: bigint }>>();
  for (const record of artifacts) {
    artifactVersions.set(
      record.artifact!.artifactUid,
      new Map(
        record.versions.map((version) => [
          version.version,
          { hash: version.contentSha256, size: version.sizeBytes },
        ]),
      ),
    );
  }
  for (const turn of turns) validateContentArtifactRefs(turn.parts, artifactVersions);
  for (const memory of memories) validateContentArtifactRefs(memory.parts, artifactVersions);

  const blobs = parsed.filter((record) => record.kind === Kind.CONTENT_BLOB);
  let previousBlob: Uint8Array | undefined;
  const blobHashes = new Set<string>();
  const blobSizes = new Map<string, bigint>();
  for (const blob of blobs) {
    const hash = blob.sha256;
    if (previousBlob !== undefined && compareBytes(previousBlob, hash) >= 0) {
      fail("CONTENT_BLOB_ORDER");
    }
    previousBlob = hash;
    const hex = Buffer.from(hash).toString("hex");
    if (blobHashes.has(hex)) fail("CONTENT_BLOB_DUPLICATE");
    blobHashes.add(hex);
    blobSizes.set(hex, blob.sizeBytes);
  }
  if (
    referencedBlobs.size !== blobHashes.size ||
    [...referencedBlobs].some((hash) => !blobHashes.has(hash))
  ) {
    fail("CONTENT_BLOB_CLOSURE");
  }
  for (const record of artifacts) {
    for (const version of record.versions) {
      if (version.contentEvicted) continue;
      const hash = Buffer.from(version.contentSha256).toString("hex");
      if (blobSizes.get(hash) !== version.sizeBytes) fail("CONTENT_BLOB_SIZE");
    }
  }

  return {
    space,
    threads,
    participants,
    dispatches,
    turns,
    annotations,
    memories,
    artifacts,
    contentBlobs: blobs.map((record) => ({
      sizeBytes: record.sizeBytes,
      sha256: new Uint8Array(record.sha256),
      read: record.source.read,
    })),
  };
}

export function bundleTerminalTurn(status: TurnStatus): boolean {
  return [
    TurnStatus.COMPLETED,
    TurnStatus.FAILED,
    TurnStatus.CANCELLED,
    TurnStatus.REJECTED,
  ].includes(status);
}

export function bundleTerminalDispatch(status: DispatchStatus): boolean {
  return [
    DispatchStatus.COMPLETED,
    DispatchStatus.PARTIAL,
    DispatchStatus.FAILED,
  ].includes(status);
}

export function bundleAggregateStatus(statuses: readonly TurnStatus[]): DispatchStatus {
  if (statuses.length === 0) return DispatchStatus.COMPLETED;
  const completed = statuses.filter((status) => status === TurnStatus.COMPLETED).length;
  if (completed === statuses.length) return DispatchStatus.COMPLETED;
  return completed > 0 ? DispatchStatus.PARTIAL : DispatchStatus.FAILED;
}
