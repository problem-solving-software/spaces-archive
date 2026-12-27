import { describe, expect, test } from "bun:test";
import { clone, create, equals, fromBinary, toBinary } from "@bufbuild/protobuf";
import { AnySchema, TimestampSchema } from "@bufbuild/protobuf/wkt";
import { createHash, createPublicKey, verify } from "node:crypto";

import {
  type CanonicalBundleBodyRecord,
  validateCanonicalBundleRecords,
} from "../../../shared/ts/bundle-record-contract.ts";
import { synthesizeBundleRestorationEvents } from "../../../shared/ts/bundle-import-events.ts";
import { canonicalProtoBytes } from "../../../shared/ts/canonical-proto.ts";
import {
  AnnotationKind,
  AnnotationSchema,
  DispatchStatus,
  DispatchSchema,
  SpaceLedgerEventSchema,
  ThreadSchema,
  TurnSchema,
  TurnStatus,
} from "../src/gen/spaces/v1/conversation_types_pb.ts";
import { ErrorCode, ErrorSchema } from "../src/gen/spaces/v1/error_pb.ts";
import {
  PublicSigningKeySchema,
} from "../src/gen/spaces/v1/session_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../src/gen/spaces/v1/identity_pb.ts";
import {
  ArtifactKind,
  ArtifactSchema,
  ArtifactVersionSchema,
  type BundleArtifactRecord,
  BundleArtifactRecordSchema,
  BundleManifestSchema,
  BundleRecordDigestSchema,
  BundleRecordDigest_BundleRecordKind as Kind,
  MemoryEntrySchema,
  MemoryEntryKind,
  MemoryEventSchema,
  type MemoryEntry,
} from "../src/gen/spaces/v1/storage_types_pb.ts";

type RestorationVector = {
  event_case: string;
  emitted_at_hex: string;
  canonical_hex: string;
};

type FixtureRecord = {
  kind: number;
  name: string;
  canonical_hex: string;
  sha256_hex: string;
  size_bytes: number;
};
type Fixture = {
  encoding: string;
  fixture_usage: string;
  manifest_space_uid: string;
  public_key_hex: string;
  public_signing_key_canonical_hex: string;
  records: FixtureRecord[];
  manifest_canonical_hex: string;
  signed_prefix_through_body_hex: string;
  signed_prefix_through_body_sha256_hex: string;
  signing_payload_hex: string;
  signature_hex: string;
  restoration_import_commit_at_hex: string;
  restoration_conversation_events: RestorationVector[];
  restoration_memory_events: RestorationVector[];
  restoration_rejected_event: RestorationVector;
};

const fixtureUrl = new URL(
  "../../../conformance/fixtures/v1/storage-bundle-records.json",
  import.meta.url,
);
const fixture = (await Bun.file(fixtureUrl).json()) as Fixture;
const bytes = (value: string): Uint8Array => Uint8Array.fromHex(value);
const hex = (value: Uint8Array): string => Buffer.from(value).toString("hex");
const sha256 = (value: Uint8Array): Uint8Array =>
  createHash("sha256").update(value).digest();
const records = (): CanonicalBundleBodyRecord[] =>
  fixture.records.map((record) => ({
    kind: record.kind as Kind,
    bytes: bytes(record.canonical_hex),
  }));

describe("spec 11 canonical bundle body records", () => {
  test("reproduces every record kind, manifest digest, and signature", () => {
    expect(fixture.encoding).toBe("spaces.canonical-proto.v1");
    expect(fixture.fixture_usage).toContain("No private signing key");
    expect(fixture.records.map((record) => record.kind)).toEqual([
      1, 2, 3, 3, 4, 5, 5, 6, 7, 7, 8, 9,
    ]);
    expect(new Set(fixture.records.map((record) => record.kind))).toEqual(
      new Set([1, 2, 3, 4, 5, 6, 7, 8, 9]),
    );
    for (const record of fixture.records) {
      expect(record.canonical_hex).toMatch(/^(?:[0-9a-f]{2})+$/);
      expect(hex(sha256(bytes(record.canonical_hex)))).toBe(record.sha256_hex);
      expect(bytes(record.canonical_hex).length).toBe(record.size_bytes);
    }

    const manifestBytes = bytes(fixture.manifest_canonical_hex);
    const manifest = fromBinary(BundleManifestSchema, manifestBytes, {
      readUnknownFields: true,
    });
    expect(manifest.spaceUid).toBe(fixture.manifest_space_uid);
    expect(Buffer.from(toBinary(BundleManifestSchema, manifest))).toEqual(
      Buffer.from(manifestBytes),
    );
    expect(
      manifest.records.map((record) => ({
        kind: record.kind,
        digest: hex(record.sha256),
        size: Number(record.sizeBytes),
      })),
    ).toEqual(
      fixture.records.map((record) => ({
        kind: record.kind,
        digest: record.sha256_hex,
        size: record.size_bytes,
      })),
    );
    validateCanonicalBundleRecords(manifestBytes, records());

    const publicSigningKeyBytes = toBinary(
      PublicSigningKeySchema,
      manifest.exportingHostKey!,
      { writeUnknownFields: false },
    );
    expect(hex(publicSigningKeyBytes)).toBe(
      fixture.public_signing_key_canonical_hex,
    );
    const signedPrefix = bytes(fixture.signed_prefix_through_body_hex);
    expect(hex(sha256(signedPrefix))).toBe(
      fixture.signed_prefix_through_body_sha256_hex,
    );
    const signingPayload = Buffer.concat([
      Buffer.from("spaces.v1/bundle\0"),
      sha256(signedPrefix),
    ]);
    expect(hex(signingPayload)).toBe(fixture.signing_payload_hex);
    const publicKey = createPublicKey({
      key: Buffer.concat([
        Buffer.from("302a300506032b6570032100", "hex"),
        bytes(fixture.public_key_hex),
      ]),
      format: "der",
      type: "spki",
    });
    expect(
      verify(null, signingPayload, publicKey, bytes(fixture.signature_hex)),
    ).toBe(true);
  });

  test("unsigned fixture material is byte-for-byte reproducible", async () => {
    const process = Bun.spawn([
      processExecPath(),
      new URL("../../../scripts/generate-storage-bundle-records.ts", import.meta.url)
        .pathname,
    ]);
    const generated = await new Response(process.stdout).text();
    expect(await process.exited).toBe(0);
    const generatedFixture = JSON.parse(generated) as Omit<Fixture, "signature_hex">;
    const { signature_hex: _externalSignature, ...expected } = fixture;
    expect(generatedFixture).toEqual(expected);
  });

  test("synthesizes the exact cross-language restoration histories", () => {
    const importCommitAt = fromBinary(
      TimestampSchema,
      bytes(fixture.restoration_import_commit_at_hex),
    );
    const restoration = synthesizeBundleRestorationEvents(
      bytes(fixture.manifest_canonical_hex),
      records(),
      importCommitAt,
    );
    expect(
      restoration.conversation.map<RestorationVector>(({ event, emittedAt }) => ({
        event_case: event.event.case ?? "",
        emitted_at_hex: hex(canonicalProtoBytes(TimestampSchema, emittedAt)),
        canonical_hex: hex(canonicalProtoBytes(SpaceLedgerEventSchema, event)),
      })),
    ).toEqual(fixture.restoration_conversation_events);
    expect(
      restoration.memory.map<RestorationVector>(({ event, emittedAt }) => ({
        event_case: event.event.case ?? "",
        emitted_at_hex: hex(canonicalProtoBytes(TimestampSchema, emittedAt)),
        canonical_hex: hex(canonicalProtoBytes(MemoryEventSchema, event)),
      })),
    ).toEqual(fixture.restoration_memory_events);
    expect(fixture.restoration_conversation_events.map((event) => event.event_case)).toEqual([
      "threadCreated",
      "dispatchCreated",
      "turnStarted",
      "partAdded",
      "partAdded",
      "turnCompleted",
      "annotationChanged",
    ]);
    expect(fixture.restoration_memory_events.map((event) => event.event_case)).toEqual([
      "entryCreated",
      "entryCreated",
      "entryArchived",
      "artifactCreated",
      "artifactVersionAdded",
      "artifactVersionAdded",
      "artifactContentEvicted",
      "artifactArchived",
    ]);

    const sourceDispatch = fromBinary(
      DispatchSchema,
      records().find((record) => record.kind === Kind.DISPATCH)!.bytes,
    );
    const sourceTurns = records()
      .filter((record) => record.kind === Kind.TURN)
      .map((record) => fromBinary(TurnSchema, record.bytes));
    const sourceTarget = sourceTurns.find((turn) => turn.turnUid === sourceDispatch.targets[0]!.turnUid)!;
    const createdEvent = restoration.conversation.find(
      ({ event }) => event.event.case === "dispatchCreated",
    )!.event;
    const startedEvent = restoration.conversation.find(
      ({ event }) => event.event.case === "turnStarted",
    )!.event;
    const completedEvent = restoration.conversation.find(
      ({ event }) => event.event.case === "turnCompleted",
    )!.event;
    if (
      createdEvent.event.case !== "dispatchCreated" ||
      startedEvent.event.case !== "turnStarted" ||
      completedEvent.event.case !== "turnCompleted"
    ) throw new Error("restoration event shape");
    const projectedTarget = clone(TurnSchema, startedEvent.event.value.turn!);
    for (const { event } of restoration.conversation) {
      if (event.event.case === "partAdded") {
        projectedTarget.parts[event.event.value.partIndex] = event.event.value.part!;
      }
    }
    projectedTarget.status = TurnStatus.COMPLETED;
    projectedTarget.usage = completedEvent.event.value.usage;
    projectedTarget.guardrail = completedEvent.event.value.guardrail;
    projectedTarget.completedAt = completedEvent.event.value.completedAt;
    projectedTarget.durationMs = completedEvent.event.value.durationMs;
    expect(equals(TurnSchema, projectedTarget, sourceTarget)).toBe(true);
    const projectedDispatch = clone(
      DispatchSchema,
      createdEvent.event.value.dispatch!,
    );
    const terminalAggregate = completedEvent.event.value.dispatchStatusChanged!;
    projectedDispatch.status = terminalAggregate.status;
    projectedDispatch.targets = terminalAggregate.targets;
    projectedDispatch.askUid = terminalAggregate.askUid;
    projectedDispatch.completedAt = terminalAggregate.completedAt;
    expect(equals(DispatchSchema, projectedDispatch, sourceDispatch)).toBe(true);

    const projectedMemories = new Map<string, MemoryEntry>();
    let projectedArtifact: BundleArtifactRecord | undefined;
    for (const { event, emittedAt } of restoration.memory) {
      switch (event.event.case) {
        case "entryCreated": {
          const entry = clone(MemoryEntrySchema, event.event.value);
          if (entry.supersedesMemoryEntryUid !== undefined) {
            projectedMemories.get(entry.supersedesMemoryEntryUid)!.supersededByMemoryEntryUid =
              entry.memoryEntryUid;
          }
          projectedMemories.set(entry.memoryEntryUid, entry);
          break;
        }
        case "entryArchived":
          projectedMemories.get(event.event.value.memoryEntryUid)!.archivedAt = emittedAt;
          break;
        case "artifactCreated":
          projectedArtifact = create(BundleArtifactRecordSchema, {
            artifact: clone(ArtifactSchema, event.event.value),
          });
          break;
        case "artifactVersionAdded":
          projectedArtifact!.versions.push(clone(ArtifactVersionSchema, event.event.value));
          projectedArtifact!.artifact!.latestVersion = event.event.value.version;
          break;
        case "artifactContentEvicted":
          projectedArtifact!.versions[event.event.value.version - 1]!.contentEvicted = true;
          break;
        case "artifactArchived":
          projectedArtifact!.artifact!.archivedAt = emittedAt;
          break;
      }
    }
    const sourceMemories = records()
      .filter((record) => record.kind === Kind.MEMORY_ENTRY)
      .map((record) => fromBinary(MemoryEntrySchema, record.bytes));
    expect(sourceMemories.every((entry) =>
      equals(MemoryEntrySchema, projectedMemories.get(entry.memoryEntryUid)!, entry)
    )).toBe(true);
    const sourceArtifactRecord = fromBinary(
      BundleArtifactRecordSchema,
      records().find((record) => record.kind === Kind.ARTIFACT)!.bytes,
    );
    expect(equals(BundleArtifactRecordSchema, projectedArtifact!, sourceArtifactRecord)).toBe(true);
  });

  test("synthesizes pristine rejection and rejects non-quiescent exports", () => {
    const rejected = records();
    const dispatchIndex = rejected.findIndex((record) => record.kind === Kind.DISPATCH);
    const targetIndex = rejected.findIndex((record) =>
      record.kind === Kind.TURN &&
      fromBinary(TurnSchema, record.bytes).turnUid.endsWith("8306")
    );
    const dispatch = fromBinary(DispatchSchema, rejected[dispatchIndex]!.bytes);
    const target = fromBinary(TurnSchema, rejected[targetIndex]!.bytes);
    dispatch.status = DispatchStatus.FAILED;
    dispatch.targets[0]!.turnStatus = TurnStatus.REJECTED;
    target.status = TurnStatus.REJECTED;
    target.parts = [];
    target.providerRef = undefined;
    target.modelRef = undefined;
    target.usage = undefined;
    target.guardrail = undefined;
    target.startedAt = undefined;
    target.durationMs = undefined;
    target.error = create(ErrorSchema, {
      code: ErrorCode.PERMISSION_DENIED,
      message: "test-only import rejection",
    });
    rejected[dispatchIndex] = {
      kind: Kind.DISPATCH,
      bytes: canonicalProtoBytes(DispatchSchema, dispatch),
    };
    rejected[targetIndex] = {
      kind: Kind.TURN,
      bytes: canonicalProtoBytes(TurnSchema, target),
    };
    const restored = synthesizeBundleRestorationEvents(
      rebuild(rejected),
      rejected,
      create(TimestampSchema, { seconds: 1_700_000_040n }),
    );
    const rejection = restored.conversation.find(
      ({ event }) => event.event.case === "turnRejected",
    )?.event;
    expect(rejection?.event.case).toBe("turnRejected");
    if (rejection?.event.case !== "turnRejected") throw new Error("missing rejection");
    expect(rejection.event.value.dispatchStatusChanged?.status).toBe(DispatchStatus.FAILED);
    expect(rejection.event.value.dispatchStatusChanged?.targets[0]?.turnStatus).toBe(
      TurnStatus.REJECTED,
    );
    const rejectionVector: RestorationVector = {
      event_case: rejection.event.case,
      emitted_at_hex: fixture.restoration_rejected_event.emitted_at_hex,
      canonical_hex: hex(canonicalProtoBytes(SpaceLedgerEventSchema, rejection)),
    };
    expect(rejectionVector).toEqual(fixture.restoration_rejected_event);

    const live = records();
    const liveDispatchIndex = live.findIndex((record) => record.kind === Kind.DISPATCH);
    const liveTargetIndex = live.findIndex((record) =>
      record.kind === Kind.TURN &&
      fromBinary(TurnSchema, record.bytes).turnUid.endsWith("8306")
    );
    const liveDispatch = fromBinary(DispatchSchema, live[liveDispatchIndex]!.bytes);
    const liveTarget = fromBinary(TurnSchema, live[liveTargetIndex]!.bytes);
    liveDispatch.status = DispatchStatus.RUNNING;
    liveDispatch.completedAt = undefined;
    liveDispatch.targets[0]!.turnStatus = TurnStatus.RUNNING;
    liveTarget.status = TurnStatus.RUNNING;
    liveTarget.completedAt = undefined;
    liveTarget.durationMs = undefined;
    live[liveDispatchIndex] = {
      kind: Kind.DISPATCH,
      bytes: canonicalProtoBytes(DispatchSchema, liveDispatch),
    };
    live[liveTargetIndex] = {
      kind: Kind.TURN,
      bytes: canonicalProtoBytes(TurnSchema, liveTarget),
    };
    expect(() => synthesizeBundleRestorationEvents(
      rebuild(live),
      live,
      create(TimestampSchema, { seconds: 1_700_000_040n }),
    )).toThrow("DISPATCH_TERMINAL_SHAPE");
  });

  test("restores queued cancellation directly and preserves zero-target completion", () => {
    const cancelled = records();
    const dispatchIndex = cancelled.findIndex((record) => record.kind === Kind.DISPATCH);
    const targetIndex = cancelled.findIndex((record) =>
      record.kind === Kind.TURN && fromBinary(TurnSchema, record.bytes).turnUid.endsWith("8306")
    );
    const dispatch = fromBinary(DispatchSchema, cancelled[dispatchIndex]!.bytes);
    const target = fromBinary(TurnSchema, cancelled[targetIndex]!.bytes);
    dispatch.status = DispatchStatus.FAILED;
    dispatch.targets[0]!.turnStatus = TurnStatus.CANCELLED;
    target.status = TurnStatus.CANCELLED;
    target.parts = [];
    target.providerRef = undefined;
    target.modelRef = undefined;
    target.usage = undefined;
    target.error = undefined;
    target.guardrail = undefined;
    target.startedAt = undefined;
    target.durationMs = undefined;
    cancelled[dispatchIndex] = {
      kind: Kind.DISPATCH,
      bytes: canonicalProtoBytes(DispatchSchema, dispatch),
    };
    cancelled[targetIndex] = {
      kind: Kind.TURN,
      bytes: canonicalProtoBytes(TurnSchema, target),
    };
    const cancelledEvents = synthesizeBundleRestorationEvents(
      rebuild(cancelled),
      cancelled,
      create(TimestampSchema, { seconds: 1_700_000_040n }),
    ).conversation.map(({ event }) => event.event.case);
    expect(cancelledEvents).toContain("turnCancelled");
    expect(cancelledEvents).not.toContain("turnStarted");

    const zeroTarget = records()
      .filter((record) => record.kind < Kind.TURN || (
        record.kind === Kind.TURN &&
        fromBinary(TurnSchema, record.bytes).turnUid.endsWith("8305")
      ));
    const zeroDispatchIndex = zeroTarget.findIndex((record) => record.kind === Kind.DISPATCH);
    const zeroDispatch = fromBinary(DispatchSchema, zeroTarget[zeroDispatchIndex]!.bytes);
    zeroDispatch.targets = [];
    zeroTarget[zeroDispatchIndex] = {
      kind: Kind.DISPATCH,
      bytes: canonicalProtoBytes(DispatchSchema, zeroDispatch),
    };
    const zeroEvents = synthesizeBundleRestorationEvents(
      rebuild(zeroTarget),
      zeroTarget,
      create(TimestampSchema, { seconds: 1_700_000_040n }),
    ).conversation;
    const zeroCreated = zeroEvents.find(({ event }) =>
      event.event.case === "dispatchCreated"
    )?.event;
    if (zeroCreated?.event.case !== "dispatchCreated") throw new Error("missing dispatch");
    expect(zeroCreated.event.value.dispatch?.status).toBe(DispatchStatus.COMPLETED);
    expect(zeroCreated.event.value.dispatch?.completedAt).toEqual(zeroDispatch.completedAt);
  });

  test("orders regenerated input and input-origin Thread after the creating Dispatch", () => {
    const body = records();
    const sourceThreadIndex = body.findIndex((record) => record.kind === Kind.THREAD);
    const sourceDispatchIndex = body.findIndex((record) => record.kind === Kind.DISPATCH);
    const sourceTurns = body
      .map((record, index) => ({ record, index }))
      .filter(({ record }) => record.kind === Kind.TURN);
    const sourceThread = fromBinary(ThreadSchema, body[sourceThreadIndex]!.bytes);
    const sourceDispatch = fromBinary(DispatchSchema, body[sourceDispatchIndex]!.bytes);
    const input = fromBinary(TurnSchema, sourceTurns[0]!.record.bytes);
    const sourceTarget = fromBinary(TurnSchema, sourceTurns[1]!.record.bytes);

    const branchThread = clone(ThreadSchema, sourceThread);
    branchThread.threadUid = "thr_018f0e7e2a0b7cc09f3b4d5e6f708300";
    branchThread.title = "Input branch";
    branchThread.originTurnUid = input.turnUid;
    branchThread.createdAt = create(TimestampSchema, { seconds: 1_700_000_022n });
    branchThread.updatedAt = branchThread.createdAt;
    body.splice(sourceThreadIndex, 0, {
      kind: Kind.THREAD,
      bytes: canonicalProtoBytes(ThreadSchema, branchThread),
    });

    const regenerated = clone(DispatchSchema, sourceDispatch);
    regenerated.dispatchUid = "dsp_018f0e7e2a0b7cc09f3b4d5e6f708300";
    regenerated.status = DispatchStatus.FAILED;
    regenerated.targets[0]!.turnUid =
      "trn_018f0e7e2a0b7cc09f3b4d5e6f70830d";
    regenerated.targets[0]!.turnStatus = TurnStatus.CANCELLED;
    regenerated.completedAt = create(TimestampSchema, { seconds: 1_700_000_021n });
    const firstDispatchIndex = body.findIndex((record) => record.kind === Kind.DISPATCH);
    body.splice(firstDispatchIndex, 0, {
      kind: Kind.DISPATCH,
      bytes: canonicalProtoBytes(DispatchSchema, regenerated),
    });

    const regeneratedTarget = clone(TurnSchema, sourceTarget);
    regeneratedTarget.turnUid = regenerated.targets[0]!.turnUid;
    regeneratedTarget.dispatchUid = regenerated.dispatchUid;
    regeneratedTarget.status = TurnStatus.CANCELLED;
    regeneratedTarget.parts = [];
    regeneratedTarget.providerRef = undefined;
    regeneratedTarget.modelRef = undefined;
    regeneratedTarget.usage = undefined;
    regeneratedTarget.error = undefined;
    regeneratedTarget.guardrail = undefined;
    regeneratedTarget.createdAt = create(TimestampSchema, { seconds: 1_700_000_021n });
    regeneratedTarget.startedAt = undefined;
    regeneratedTarget.completedAt = regenerated.completedAt;
    regeneratedTarget.durationMs = undefined;
    const lastTurnIndex = body.findLastIndex((record) => record.kind === Kind.TURN);
    body.splice(lastTurnIndex + 1, 0, {
      kind: Kind.TURN,
      bytes: canonicalProtoBytes(TurnSchema, regeneratedTarget),
    });

    const cases = synthesizeBundleRestorationEvents(
      rebuild(body),
      body,
      create(TimestampSchema, { seconds: 1_700_000_040n }),
    ).conversation.map(({ event }) => {
      if (event.event.case === "dispatchCreated") {
        return `dispatch:${event.event.value.dispatch?.dispatchUid}`;
      }
      if (event.event.case === "threadCreated") {
        return `thread:${event.event.value.thread?.threadUid}`;
      }
      return event.event.case;
    });
    expect(cases.indexOf(`dispatch:${sourceDispatch.dispatchUid}`)).toBeLessThan(
      cases.indexOf(`dispatch:${regenerated.dispatchUid}`),
    );
    expect(cases.indexOf(`dispatch:${sourceDispatch.dispatchUid}`)).toBeLessThan(
      cases.indexOf(`thread:${branchThread.threadUid}`),
    );
  });

  test("explicit canonical writer sorts nested Struct maps", () => {
    const target = fixture.records.find((record) => record.name === "TURN_TARGET")!;
    const turn = fromBinary(TurnSchema, bytes(target.canonical_hex));
    const tool = turn.parts.find((part) => part.part.case === "toolUse")!;
    if (tool.part.case !== "toolUse") throw new Error("fixture tool missing");
    const input = tool.part.value.input!;
    expect(Object.keys(input)).toEqual([
      "a", "empty", "false", "n", "null", "z", "zero",
    ]);
    const { a, empty, false: falseValue, n, null: nullValue, z, zero } = input;
    tool.part.value.input = {
      zero: zero!,
      z: z!,
      null: nullValue!,
      n: n!,
      false: falseValue!,
      empty: empty!,
      a: a!,
    };
    expect(hex(canonicalProtoBytes(TurnSchema, turn))).toBe(target.canonical_hex);
    expect(hex(toBinary(TurnSchema, turn))).not.toBe(target.canonical_hex);
  });

  test("preserves explicit defaults and exact Any value bytes", () => {
    const target = fixture.records.find((record) => record.name === "TURN_TARGET")!;
    const turn = fromBinary(TurnSchema, bytes(target.canonical_hex));
    const tool = turn.parts.find((part) => part.part.case === "toolUse")!;
    if (tool.part.case !== "toolUse") throw new Error("fixture tool missing");
    expect(tool.part.value.input).toMatchObject({
      empty: "",
      false: false,
      null: null,
      zero: 0,
    });

    const exactAny = fromBinary(AnySchema, Uint8Array.fromHex("0a017812021a00"));
    expect(hex(canonicalProtoBytes(AnySchema, exactAny))).toBe("0a017812021a00");
  });

  test("rejects ordering, kind, cardinality, and unknown-field attacks", () => {
    const reordered = records();
    [reordered[1], reordered[2]] = [reordered[2]!, reordered[1]!];
    expect(() => validateCanonicalBundleRecords(rebuild(reordered), reordered)).toThrow(
      "RECORD_ORDER",
    );

    const confused = records();
    confused[1] = { ...confused[1]!, kind: Kind.PARTICIPANT };
    expect(() => validateCanonicalBundleRecords(rebuild(confused), confused)).toThrow();

    const missing = records().filter((record) => record.kind !== Kind.PARTICIPANT);
    expect(() => validateCanonicalBundleRecords(rebuild(missing), missing)).toThrow(
      "PARTICIPANT_REF",
    );

    const unknown = records();
    unknown[1] = {
      ...unknown[1]!,
      bytes: Buffer.concat([unknown[1]!.bytes, Buffer.from([0xa0, 0x06, 0x01])]),
    };
    expect(() => validateCanonicalBundleRecords(rebuild(unknown), unknown)).toThrow(
      "RECORD_NOT_CANONICAL",
    );

    const authority = records();
    authority.push({ kind: 10 as Kind, bytes: Buffer.from("grant") });
    expect(() => validateCanonicalBundleRecords(rebuild(authority), authority)).toThrow(
      "RECORD_KIND",
    );

    const sameKind = records();
    const turnIndexes = sameKind
      .map((record, index) => ({ record, index }))
      .filter(({ record }) => record.kind === Kind.TURN)
      .map(({ index }) => index);
    [sameKind[turnIndexes[0]!], sameKind[turnIndexes[1]!]] = [
      sameKind[turnIndexes[1]!]!,
      sameKind[turnIndexes[0]!]!,
    ];
    expect(() => validateCanonicalBundleRecords(rebuild(sameKind), sameKind)).toThrow(
      "TURN_ORDER",
    );

    const futureManifest = fromBinary(
      BundleManifestSchema,
      bytes(fixture.manifest_canonical_hex),
    );
    futureManifest.bundleFormatVersion = 2;
    expect(() =>
      validateCanonicalBundleRecords(
        canonicalProtoBytes(BundleManifestSchema, futureManifest),
        records(),
      ),
    ).toThrow("UNSUPPORTED_VERSION");
  });

  test("rejects duplicate annotations and broken artifact/blob closure", () => {
    const duplicateAnnotation = records();
    const annotationIndex = duplicateAnnotation.findIndex(
      (record) => record.kind === Kind.ANNOTATION,
    );
    duplicateAnnotation.splice(
      annotationIndex + 1,
      0,
      structuredClone(duplicateAnnotation[annotationIndex]!),
    );
    expect(() =>
      validateCanonicalBundleRecords(rebuild(duplicateAnnotation), duplicateAnnotation),
    ).toThrow("ANNOTATION_DUPLICATE");

    const badVersions = records();
    const artifactIndex = badVersions.findIndex((record) => record.kind === Kind.ARTIFACT);
    const artifact = fromBinary(
      BundleArtifactRecordSchema,
      badVersions[artifactIndex]!.bytes,
    );
    artifact.versions[1]!.version = 3;
    badVersions[artifactIndex] = {
      kind: Kind.ARTIFACT,
      bytes: toBinary(BundleArtifactRecordSchema, artifact, {
        writeUnknownFields: false,
      }),
    };
    expect(() => validateCanonicalBundleRecords(rebuild(badVersions), badVersions)).toThrow(
      "ARTIFACT_VERSION_CHAIN",
    );

    const wrongBlob = records();
    const blobIndex = wrongBlob.findIndex((record) => record.kind === Kind.CONTENT_BLOB);
    wrongBlob[blobIndex] = {
      kind: Kind.CONTENT_BLOB,
      bytes: Buffer.from("different content"),
    };
    expect(() => validateCanonicalBundleRecords(rebuild(wrongBlob), wrongBlob)).toThrow(
      "CONTENT_BLOB_CLOSURE",
    );
  });

  test("rejects final states that ordinary Host storage cannot represent", () => {
    const badSpace = records();
    const space = fromBinary(SpaceSchema, badSpace[0]!.bytes);
    space.status = 99 as SpaceStatus;
    badSpace[0] = { kind: Kind.SPACE, bytes: canonicalProtoBytes(SpaceSchema, space) };
    expect(() => validateCanonicalBundleRecords(rebuild(badSpace), badSpace)).toThrow("SPACE_SHAPE");

    const badMemory = records();
    const memoryIndex = badMemory.findIndex((record) => record.kind === Kind.MEMORY_ENTRY);
    const memory = fromBinary(MemoryEntrySchema, badMemory[memoryIndex]!.bytes);
    memory.kind = 99 as MemoryEntryKind;
    badMemory[memoryIndex] = {
      kind: Kind.MEMORY_ENTRY,
      bytes: canonicalProtoBytes(MemoryEntrySchema, memory),
    };
    expect(() => validateCanonicalBundleRecords(rebuild(badMemory), badMemory)).toThrow("MEMORY_SHAPE");

    const badArtifact = records();
    const artifactIndex = badArtifact.findIndex((record) => record.kind === Kind.ARTIFACT);
    const artifact = fromBinary(BundleArtifactRecordSchema, badArtifact[artifactIndex]!.bytes);
    artifact.artifact!.kind = 99 as ArtifactKind;
    badArtifact[artifactIndex] = {
      kind: Kind.ARTIFACT,
      bytes: canonicalProtoBytes(BundleArtifactRecordSchema, artifact),
    };
    expect(() => validateCanonicalBundleRecords(rebuild(badArtifact), badArtifact))
      .toThrow("ARTIFACT_SHAPE");

    const badParticipant = records();
    const participantIndex = badParticipant.findIndex((record) => record.kind === Kind.PARTICIPANT);
    const participant = fromBinary(ParticipantSchema, badParticipant[participantIndex]!.bytes);
    participant.kind = 99 as ParticipantKind;
    badParticipant[participantIndex] = {
      kind: Kind.PARTICIPANT,
      bytes: canonicalProtoBytes(ParticipantSchema, participant),
    };
    expect(() => validateCanonicalBundleRecords(rebuild(badParticipant), badParticipant))
      .toThrow("PARTICIPANT_SHAPE");

    const badAnnotation = records();
    const annotationIndex = badAnnotation.findIndex((record) => record.kind === Kind.ANNOTATION);
    const annotation = fromBinary(AnnotationSchema, badAnnotation[annotationIndex]!.bytes);
    annotation.kind = 99 as AnnotationKind;
    badAnnotation[annotationIndex] = {
      kind: Kind.ANNOTATION,
      bytes: canonicalProtoBytes(AnnotationSchema, annotation),
    };
    expect(() => validateCanonicalBundleRecords(rebuild(badAnnotation), badAnnotation))
      .toThrow("ANNOTATION_SHAPE");
  });

  test("rejects invalid topology, annotation, memory, uid, and path state", () => {
    const badTarget = records();
    const dispatchIndex = badTarget.findIndex((record) => record.kind === Kind.DISPATCH);
    const dispatch = fromBinary(DispatchSchema, badTarget[dispatchIndex]!.bytes);
    dispatch.targets[0]!.turnStatus = TurnStatus.FAILED;
    badTarget[dispatchIndex] = {
      kind: Kind.DISPATCH,
      bytes: canonicalProtoBytes(DispatchSchema, dispatch),
    };
    expect(() => validateCanonicalBundleRecords(rebuild(badTarget), badTarget)).toThrow(
      "DISPATCH_TARGET_TOPOLOGY",
    );

    const badAnnotation = records();
    const annotationIndex = badAnnotation.findIndex(
      (record) => record.kind === Kind.ANNOTATION,
    );
    const annotation = fromBinary(
      AnnotationSchema,
      badAnnotation[annotationIndex]!.bytes,
    );
    annotation.reaction = "not-legal-on-pin";
    badAnnotation[annotationIndex] = {
      kind: Kind.ANNOTATION,
      bytes: canonicalProtoBytes(AnnotationSchema, annotation),
    };
    expect(() =>
      validateCanonicalBundleRecords(rebuild(badAnnotation), badAnnotation),
    ).toThrow("ANNOTATION_SHAPE");

    const duplicateKey = records();
    const memoryIndex = duplicateKey.findLastIndex(
      (record) => record.kind === Kind.MEMORY_ENTRY,
    );
    const memory = fromBinary(MemoryEntrySchema, duplicateKey[memoryIndex]!.bytes);
    memory.memoryEntryUid = "mem_018f0e7e2a0b7cc09f3b4d5e6f70830c";
    memory.supersedesMemoryEntryUid = undefined;
    duplicateKey.splice(memoryIndex + 1, 0, {
      kind: Kind.MEMORY_ENTRY,
      bytes: canonicalProtoBytes(MemoryEntrySchema, memory),
    });
    expect(() => validateCanonicalBundleRecords(rebuild(duplicateKey), duplicateKey)).toThrow(
      "MEMORY_KEY_DUPLICATE",
    );

    const leakedPath = records();
    const artifactIndex = leakedPath.findIndex((record) => record.kind === Kind.ARTIFACT);
    const artifact = fromBinary(
      BundleArtifactRecordSchema,
      leakedPath[artifactIndex]!.bytes,
    );
    artifact.versions[1]!.originPath = "/Users/example/private";
    leakedPath[artifactIndex] = {
      kind: Kind.ARTIFACT,
      bytes: canonicalProtoBytes(BundleArtifactRecordSchema, artifact),
    };
    expect(() => validateCanonicalBundleRecords(rebuild(leakedPath), leakedPath)).toThrow(
      "ARTIFACT_ORIGIN_PATH",
    );

    const badUid = records();
    const participantIndex = badUid.findIndex(
      (record) => record.kind === Kind.PARTICIPANT,
    );
    const participant = fromBinary(
      ParticipantSchema,
      badUid[participantIndex]!.bytes,
    );
    participant.principalUid = "prn_not-registered";
    badUid[participantIndex] = {
      kind: Kind.PARTICIPANT,
      bytes: canonicalProtoBytes(ParticipantSchema, participant),
    };
    expect(() => validateCanonicalBundleRecords(rebuild(badUid), badUid)).toThrow(
      "TYPED_UID",
    );

    const badDispatchUids = records();
    const dispatchRecordIndex = badDispatchUids.findIndex(
      (record) => record.kind === Kind.DISPATCH,
    );
    const badDispatch = fromBinary(
      DispatchSchema,
      badDispatchUids[dispatchRecordIndex]!.bytes,
    );
    badDispatch.askUid = "ask_not-a-uuid";
    badDispatch.autonomySessionUid = "aut_not-a-uuid";
    badDispatchUids[dispatchRecordIndex] = {
      kind: Kind.DISPATCH,
      bytes: canonicalProtoBytes(DispatchSchema, badDispatch),
    };
    expect(() =>
      validateCanonicalBundleRecords(rebuild(badDispatchUids), badDispatchUids),
    ).toThrow("TYPED_UID");

    const humanTarget = records();
    const agentIndex = humanTarget.findIndex((record) =>
      record.kind === Kind.PARTICIPANT &&
      fromBinary(ParticipantSchema, record.bytes).agentUid !== undefined
    );
    const formerAgent = fromBinary(ParticipantSchema, humanTarget[agentIndex]!.bytes);
    formerAgent.kind = ParticipantKind.HUMAN;
    formerAgent.agentUid = undefined;
    humanTarget[agentIndex] = {
      kind: Kind.PARTICIPANT,
      bytes: canonicalProtoBytes(ParticipantSchema, formerAgent),
    };
    expect(() => validateCanonicalBundleRecords(rebuild(humanTarget), humanTarget)).toThrow(
      "DISPATCH_TARGET_PARTICIPANT",
    );

    const malformedParticipant = records();
    const participantRecordIndex = malformedParticipant.findIndex(
      (record) => record.kind === Kind.PARTICIPANT,
    );
    const malformed = fromBinary(
      ParticipantSchema,
      malformedParticipant[participantRecordIndex]!.bytes,
    );
    malformed.displayName = "";
    malformedParticipant[participantRecordIndex] = {
      kind: Kind.PARTICIPANT,
      bytes: canonicalProtoBytes(ParticipantSchema, malformed),
    };
    expect(() =>
      validateCanonicalBundleRecords(rebuild(malformedParticipant), malformedParticipant)
    ).toThrow("PARTICIPANT_SHAPE");

    const executionInput = records();
    const inputIndex = executionInput.findIndex((record) =>
      record.kind === Kind.TURN &&
      fromBinary(TurnSchema, record.bytes).turnUid.endsWith("8305")
    );
    const malformedInput = fromBinary(TurnSchema, executionInput[inputIndex]!.bytes);
    malformedInput.durationMs = 1n;
    executionInput[inputIndex] = {
      kind: Kind.TURN,
      bytes: canonicalProtoBytes(TurnSchema, malformedInput),
    };
    expect(() => validateCanonicalBundleRecords(rebuild(executionInput), executionInput))
      .toThrow("DISPATCH_INPUT_SHAPE");

    const invalidCompletion = records();
    const completedTargetIndex = invalidCompletion.findIndex((record) =>
      record.kind === Kind.TURN &&
      fromBinary(TurnSchema, record.bytes).turnUid.endsWith("8306")
    );
    const invalidCompletedTurn = fromBinary(
      TurnSchema,
      invalidCompletion[completedTargetIndex]!.bytes,
    );
    invalidCompletedTurn.completedAt!.nanos = 1_000_000_000;
    invalidCompletion[completedTargetIndex] = {
      kind: Kind.TURN,
      bytes: canonicalProtoBytes(TurnSchema, invalidCompletedTurn),
    };
    expect(() => validateCanonicalBundleRecords(rebuild(invalidCompletion), invalidCompletion))
      .toThrow("TURN_COMPLETED_AT");

    const missingTimestamp = records();
    const missingAnnotationIndex = missingTimestamp.findIndex(
      (record) => record.kind === Kind.ANNOTATION,
    );
    const missingAnnotation = fromBinary(
      AnnotationSchema,
      missingTimestamp[missingAnnotationIndex]!.bytes,
    );
    missingAnnotation.createdAt = undefined;
    missingTimestamp[missingAnnotationIndex] = {
      kind: Kind.ANNOTATION,
      bytes: canonicalProtoBytes(AnnotationSchema, missingAnnotation),
    };
    expect(() => validateCanonicalBundleRecords(rebuild(missingTimestamp), missingTimestamp))
      .toThrow("ANNOTATION_CREATED_AT");
  });
});

function rebuild(body: readonly CanonicalBundleBodyRecord[]): Uint8Array {
  const manifest = fromBinary(
    BundleManifestSchema,
    bytes(fixture.manifest_canonical_hex),
    { readUnknownFields: false },
  );
  manifest.records = body.map((record) =>
    create(BundleRecordDigestSchema, {
      kind: record.kind,
      sha256: sha256(record.bytes),
      sizeBytes: BigInt(record.bytes.length),
    }),
  );
  return toBinary(BundleManifestSchema, manifest, { writeUnknownFields: false });
}

function processExecPath(): string {
  return process.execPath;
}
