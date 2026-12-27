import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { createHash } from "node:crypto";

import {
  AnnotationKind,
  AnnotationSchema,
  DispatchStatusChangedSchema,
  DispatchTargetSchema,
  DispatchSchema,
  DispatchStatus,
  SpaceLedgerEventSchema,
  ThreadSchema,
  ThreadStatus,
  TurnSchema,
  TurnRejectedSchema,
  TurnStatus,
} from "../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ErrorCode, ErrorSchema } from "../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  PublicSigningKeySchema,
  SigningAlgorithm,
} from "../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  ArtifactKind,
  BundleArtifactRecordSchema,
  BundleManifestSchema,
  BundleRecordDigest_BundleRecordKind as Kind,
  MemoryEntryKind,
  MemoryEntrySchema,
  MemoryEventSchema,
} from "../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import { canonicalProtoBytes } from "../shared/ts/canonical-proto.ts";
import { synthesizeBundleRestorationEvents } from "../shared/ts/bundle-import-events.ts";

const at = (seconds: number) =>
  create(TimestampSchema, { seconds: BigInt(seconds) });
const hex = (value: Uint8Array): string => Buffer.from(value).toString("hex");
const sha256 = (value: Uint8Array): Uint8Array =>
  createHash("sha256").update(value).digest();
const canonical = canonicalProtoBytes;

const spaceUid = "spc_018f0e7e2a0b7cc09f3b4d5e6f708301";
const threadUid = "thr_018f0e7e2a0b7cc09f3b4d5e6f708302";
const participantUid = "prt_018f0e7e2a0b7cc09f3b4d5e6f708303";
const agentParticipantUid = "prt_018f0e7e2a0b7cc09f3b4d5e6f70830c";
const dispatchUid = "dsp_018f0e7e2a0b7cc09f3b4d5e6f708304";
const inputTurnUid = "trn_018f0e7e2a0b7cc09f3b4d5e6f708305";
const targetTurnUid = "trn_018f0e7e2a0b7cc09f3b4d5e6f708306";
const artifactUid = "art_018f0e7e2a0b7cc09f3b4d5e6f708307";
const currentContent = Buffer.from("portable artifact bytes\n");
const oldContent = Buffer.from("evicted artifact bytes\n");

const entries = [
  {
    kind: Kind.SPACE,
    name: "SPACE",
    bytes: canonical(
      SpaceSchema,
      create(SpaceSchema, {
        spaceUid,
        name: "Portable Contract Fixture",
        status: SpaceStatus.ACTIVE,
        defaultThreadUid: threadUid,
        createdByParticipantUid: participantUid,
        createdAt: at(1_700_000_000),
        updatedAt: at(1_700_000_020),
      }),
    ),
  },
  {
    kind: Kind.THREAD,
    name: "THREAD",
    bytes: canonical(
      ThreadSchema,
      create(ThreadSchema, {
        threadUid,
        spaceUid,
        title: "Main",
        status: ThreadStatus.ACTIVE,
        createdByParticipantUid: participantUid,
        createdAt: at(1_700_000_001),
        updatedAt: at(1_700_000_020),
      }),
    ),
  },
  {
    kind: Kind.PARTICIPANT,
    name: "PARTICIPANT_HUMAN",
    bytes: canonical(
      ParticipantSchema,
      create(ParticipantSchema, {
        participantUid,
        kind: ParticipantKind.HUMAN,
        displayName: "Fixture Human",
        principalUid: "pri_018f0e7e2a0b7cc09f3b4d5e6f70830a",
        createdAt: at(1_700_000_000),
      }),
    ),
  },
  {
    kind: Kind.PARTICIPANT,
    name: "PARTICIPANT_AGENT",
    bytes: canonical(
      ParticipantSchema,
      create(ParticipantSchema, {
        participantUid: agentParticipantUid,
        kind: ParticipantKind.HOSTED_AGENT,
        displayName: "Fixture Agent",
        agentUid: "agt_018f0e7e2a0b7cc09f3b4d5e6f70830d",
        createdAt: at(1_700_000_001),
      }),
    ),
  },
  {
    kind: Kind.DISPATCH,
    name: "DISPATCH",
    bytes: canonical(
      DispatchSchema,
      create(DispatchSchema, {
        dispatchUid,
        spaceUid,
        threadUid,
        inputTurnUid,
        status: DispatchStatus.COMPLETED,
        targets: [
          {
            participantUid: agentParticipantUid,
            turnUid: targetTurnUid,
            turnStatus: TurnStatus.COMPLETED,
          },
        ],
        createdAt: at(1_700_000_010),
        completedAt: at(1_700_000_020),
      }),
    ),
  },
  {
    kind: Kind.TURN,
    name: "TURN_INPUT",
    bytes: canonical(
      TurnSchema,
      create(TurnSchema, {
        turnUid: inputTurnUid,
        spaceUid,
        threadUid,
        participantUid,
        dispatchUid,
        rootTurnUid: inputTurnUid,
        status: TurnStatus.COMPLETED,
        parts: [{ part: { case: "text", value: { text: "Make it portable." } } }],
        createdAt: at(1_700_000_010),
        completedAt: at(1_700_000_011),
      }),
    ),
  },
  {
    kind: Kind.TURN,
    name: "TURN_TARGET",
    bytes: canonical(
      TurnSchema,
      create(TurnSchema, {
        turnUid: targetTurnUid,
        spaceUid,
        threadUid,
        participantUid: agentParticipantUid,
        dispatchUid,
        rootTurnUid: inputTurnUid,
        replyToTurnUid: inputTurnUid,
        status: TurnStatus.COMPLETED,
        parts: [
          { part: { case: "text", value: { text: "Done." } } },
          {
            part: {
              case: "toolUse",
              value: {
                toolCallRef: "fixture.map-order",
                toolName: "fixture",
                status: 2,
                input: {
                  z: "last",
                  zero: 0,
                  n: 1.5,
                  null: null,
                  false: false,
                  empty: "",
                  a: "first",
                },
                resultParts: [
                  { part: { case: "text", value: { text: "mapped" } } },
                ],
              },
            },
          },
        ],
        createdAt: at(1_700_000_012),
        startedAt: at(1_700_000_013),
        completedAt: at(1_700_000_020),
        durationMs: 8_000n,
      }),
    ),
  },
  {
    kind: Kind.ANNOTATION,
    name: "ANNOTATION",
    bytes: canonical(
      AnnotationSchema,
      create(AnnotationSchema, {
        turnUid: targetTurnUid,
        kind: AnnotationKind.PIN,
        participantUid,
        createdAt: at(1_700_000_021),
      }),
    ),
  },
  {
    kind: Kind.MEMORY_ENTRY,
    name: "MEMORY_ENTRY_OLD",
    bytes: canonical(
      MemoryEntrySchema,
      create(MemoryEntrySchema, {
        memoryEntryUid: "mem_018f0e7e2a0b7cc09f3b4d5e6f708308",
        spaceUid,
        kind: MemoryEntryKind.NOTE,
        parts: [{ part: { case: "text", value: { text: "old note" } } }],
        tags: ["portable"],
        key: "handoff",
        createdByParticipantUid: participantUid,
        createdAt: at(1_700_000_005),
        archivedAt: at(1_700_000_008),
        supersededByMemoryEntryUid: "mem_018f0e7e2a0b7cc09f3b4d5e6f708309",
      }),
    ),
  },
  {
    kind: Kind.MEMORY_ENTRY,
    name: "MEMORY_ENTRY_NEW",
    bytes: canonical(
      MemoryEntrySchema,
      create(MemoryEntrySchema, {
        memoryEntryUid: "mem_018f0e7e2a0b7cc09f3b4d5e6f708309",
        spaceUid,
        kind: MemoryEntryKind.NOTE,
        parts: [{ part: { case: "text", value: { text: "current note" } } }],
        tags: ["portable"],
        key: "handoff",
        supersedesMemoryEntryUid: "mem_018f0e7e2a0b7cc09f3b4d5e6f708308",
        createdByParticipantUid: participantUid,
        createdAt: at(1_700_000_008),
      }),
    ),
  },
  {
    kind: Kind.ARTIFACT,
    name: "ARTIFACT",
    bytes: canonical(
      BundleArtifactRecordSchema,
      create(BundleArtifactRecordSchema, {
        artifact: {
          artifactUid,
          spaceUid,
          kind: ArtifactKind.FILE,
          name: "portable.txt",
          description: "Every-kind canonical fixture",
          latestVersion: 2,
          createdByParticipantUid: participantUid,
          createdAt: at(1_700_000_013),
          archivedAt: at(1_700_000_022),
        },
        versions: [
          {
            artifactUid,
            version: 1,
            mediaType: "text/plain",
            contentSha256: sha256(oldContent),
            sizeBytes: BigInt(oldContent.length),
            turnUid: targetTurnUid,
            dispatchUid,
            createdByParticipantUid: participantUid,
            createdAt: at(1_700_000_014),
            contentEvicted: true,
          },
          {
            artifactUid,
            version: 2,
            mediaType: "text/plain",
            contentSha256: sha256(currentContent),
            sizeBytes: BigInt(currentContent.length),
            turnUid: targetTurnUid,
            dispatchUid,
            createdByParticipantUid: participantUid,
            createdAt: at(1_700_000_019),
          },
        ],
      }),
    ),
  },
  {
    kind: Kind.CONTENT_BLOB,
    name: "CONTENT_BLOB",
    bytes: currentContent,
  },
];

const publicKey = Buffer.from(
  "bd131627f0297d5978ffddd3c2968e8514472aee5075cc497835ecd6d89a90c9",
  "hex",
);
const publicSigningKey = create(PublicSigningKeySchema, {
  algorithm: SigningAlgorithm.ED25519,
  publicKey,
});
const manifest = create(BundleManifestSchema, {
  bundleFormatVersion: 1,
  spaceUid,
  exportingHostUid: "host_018f0e7e2a0b7cc09f3b4d5e6f70830b",
  exportingHostKey: publicSigningKey,
  exportedAt: at(1_700_000_030),
  records: entries.map(({ kind, bytes }) => ({
    kind,
    sha256: sha256(bytes),
    sizeBytes: BigInt(bytes.length),
  })),
});
const manifestBytes = canonical(BundleManifestSchema, manifest);
const signedPrefix = Buffer.concat([
  Buffer.from("SPCB"),
  Buffer.from([1]),
  varint(manifestBytes.length),
  manifestBytes,
  ...entries.flatMap(({ bytes }) => [varint(bytes.length), bytes]),
]);
const signedDigest = sha256(signedPrefix);
const signingPayload = Buffer.concat([
  Buffer.from("spaces.v1/bundle\0"),
  signedDigest,
]);
const restoration = synthesizeBundleRestorationEvents(
  manifestBytes,
  entries.map(({ kind, bytes }) => ({ kind, bytes })),
  at(1_700_000_040),
);
const rejectedRestorationEvent = create(SpaceLedgerEventSchema, {
  event: {
    case: "turnRejected",
    value: create(TurnRejectedSchema, {
      turnUid: targetTurnUid,
      error: create(ErrorSchema, {
        code: ErrorCode.PERMISSION_DENIED,
        message: "test-only import rejection",
      }),
      completedAt: at(1_700_000_020),
      dispatchStatusChanged: create(DispatchStatusChangedSchema, {
        dispatchUid,
        status: DispatchStatus.FAILED,
        targets: [create(DispatchTargetSchema, {
          participantUid: agentParticipantUid,
          turnUid: targetTurnUid,
          turnStatus: TurnStatus.REJECTED,
        })],
        completedAt: at(1_700_000_020),
      }),
    }),
  },
});
const fixture = {
  encoding: "spaces.canonical-proto.v1",
  fixture_usage:
    "Public deterministic test-only values. No private signing key or sensitive credential is stored or derived by this repository.",
  manifest_space_uid: spaceUid,
  public_key_hex: hex(publicKey),
  public_signing_key_canonical_hex: hex(
    canonical(PublicSigningKeySchema, publicSigningKey),
  ),
  records: entries.map(({ kind, name, bytes }) => ({
    kind,
    name,
    canonical_hex: hex(bytes),
    sha256_hex: hex(sha256(bytes)),
    size_bytes: bytes.length,
  })),
  manifest_canonical_hex: hex(manifestBytes),
  signed_prefix_through_body_hex: hex(signedPrefix),
  signed_prefix_through_body_sha256_hex: hex(signedDigest),
  signing_payload_hex: hex(signingPayload),
  restoration_import_commit_at_hex: hex(canonical(TimestampSchema, at(1_700_000_040))),
  restoration_conversation_events: restoration.conversation.map(({ event, emittedAt }) => ({
    event_case: event.event.case,
    emitted_at_hex: hex(canonical(TimestampSchema, emittedAt)),
    canonical_hex: hex(canonical(SpaceLedgerEventSchema, event)),
  })),
  restoration_memory_events: restoration.memory.map(({ event, emittedAt }) => ({
    event_case: event.event.case,
    emitted_at_hex: hex(canonical(TimestampSchema, emittedAt)),
    canonical_hex: hex(canonical(MemoryEventSchema, event)),
  })),
  restoration_rejected_event: {
    event_case: rejectedRestorationEvent.event.case,
    emitted_at_hex: hex(canonical(TimestampSchema, at(1_700_000_020))),
    canonical_hex: hex(canonical(SpaceLedgerEventSchema, rejectedRestorationEvent)),
  },
};

process.stdout.write(`${JSON.stringify(fixture, null, 2)}\n`);

function varint(value: number): Uint8Array {
  const bytes: number[] = [];
  let remaining = value;
  do {
    let byte = remaining & 0x7f;
    remaining = Math.floor(remaining / 128);
    if (remaining > 0) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0);
  return Uint8Array.from(bytes);
}
