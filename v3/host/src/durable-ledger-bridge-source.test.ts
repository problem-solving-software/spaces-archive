import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { ThreadSchema, ThreadStatus } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { StreamKind } from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import { StreamRefSchema } from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  BoardEventSchema,
  BridgeConfigurationSchema,
  BridgeCreatedSchema,
  BridgeDeliveryStateChangedSchema,
  BridgeState,
  BridgeUpdatedSchema,
  WorkEventActorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  DurableLedgerBridgeEventSource,
  DurableLedgerBridgeLifecycleEventSink,
} from "./durable-ledger-bridge-source.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";

const now = new Date("2026-07-22T10:00:00.000Z");
const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

describe("Bridge lifecycle Board ledger", () => {
  test("durably replays generated lifecycle events and H2 snapshot agrees", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaces-bridge-board-"));
    cleanup.push(directory);
    const path = join(directory, "ledger.sqlite");
    let repository = new DurableSpaceLedgerRepository(path, () => now);
    createSpace(repository);
    let sink = new DurableLedgerBridgeLifecycleEventSink(repository);
    const active = configuration(BridgeState.ACTIVE, 1n);
    sink.append("created", spaceUid, create(BoardEventSchema, {
      event: { case: "bridgeCreated", value: create(BridgeCreatedSchema, {
        bridge: active,
        actor: humanActor(),
      }) },
    }), participantUid, now);
    const paused = configuration(BridgeState.PAUSED, 2n);
    sink.append("updated", spaceUid, create(BoardEventSchema, {
      event: { case: "bridgeUpdated", value: create(BridgeUpdatedSchema, {
        bridge: paused,
        actor: humanActor(),
      }) },
    }), participantUid, now);
    sink.append("failure", spaceUid, create(BoardEventSchema, {
      event: {
        case: "bridgeDeliveryStateChanged",
        value: create(BridgeDeliveryStateChangedSchema, {
          bridgeUid,
          source: paused.source,
          sourceSeq: 1n,
          resultRef: "delivery_failed",
          consecutiveFailureCount: 1,
          actor: create(WorkEventActorSchema, { hostSystem: true }),
        }),
      },
    }), undefined, now);

    expect(repository.replayBoardPage(spaceUid, 1n, 10).map((envelope) =>
      envelope.event.case === "board" ? envelope.event.value.event.case : envelope.event.case
    )).toEqual(["bridgeCreated", "bridgeUpdated", "bridgeDeliveryStateChanged"]);
    expect(repository.listWorkSnapshotPage({ spaceUid, limit: 10 })).toMatchObject({
      snapshotSequence: 3n,
      rows: [{ row: { case: "bridge", value: paused } }],
    });

    repository.close();
    repository = new DurableSpaceLedgerRepository(path, () => now);
    sink = new DurableLedgerBridgeLifecycleEventSink(repository);
    sink.append("failure", spaceUid, create(BoardEventSchema, {
      event: {
        case: "bridgeDeliveryStateChanged",
        value: create(BridgeDeliveryStateChangedSchema, {
          bridgeUid,
          source: paused.source,
          sourceSeq: 1n,
          resultRef: "delivery_failed",
          consecutiveFailureCount: 1,
          actor: create(WorkEventActorSchema, { hostSystem: true }),
        }),
      },
    }), undefined, now);
    expect(repository.boardStreamBoundary(spaceUid).lastSequence).toBe(3n);
    expect(repository.listWorkSnapshotPage({ spaceUid, limit: 10 }).rows[0]?.row)
      .toEqual({ case: "bridge", value: paused });
    repository.close();
  });
});

describe("Bridge source addressability validation", () => {
  test.each([
    [StreamKind.SPACE_LEDGER, "spc_00000000009170008000000000000000"],
    [StreamKind.BOARD_EVENTS, "spc_00000000009270008000000000000000"],
    [StreamKind.MEMORY_EVENTS, "spc_00000000009370008000000000000000"],
    [StreamKind.GRANT_AUDIT, "host_00000000009470008000000000000000"],
    [StreamKind.TRANSFER, "trf_00000000009570008000000000000000"],
  ])("rejects unavailable repository-backed source kind %s", (kind, scopeUid) => {
    const directory = mkdtempSync(join(tmpdir(), "spaces-bridge-source-"));
    cleanup.push(directory);
    const repository = new DurableSpaceLedgerRepository(join(directory, "ledger.sqlite"), () => now);
    const source = new DurableLedgerBridgeEventSource(repository);
    expect(() => source.validateAddressable(
      create(StreamRefSchema, { scopeUid, kind }),
      principalUid,
    )).toThrow();
    repository.close();
  });
});

const spaceUid = "spc_00000000000170008000000000000000";
const threadUid = "thr_00000000000170008000000000000000";
const participantUid = "prt_00000000000170008000000000000000";
const principalUid = "pri_00000000000170008000000000000000";
const bridgeUid = "brg_00000000000170008000000000000000";

function createSpace(repository: DurableSpaceLedgerRepository): void {
  const participant = create(ParticipantSchema, {
    participantUid,
    principalUid,
    kind: ParticipantKind.HUMAN,
    displayName: "Owner",
    createdAt: timestampFromDate(now),
  });
  const thread = create(ThreadSchema, {
    threadUid,
    spaceUid,
    title: "Main",
    status: ThreadStatus.ACTIVE,
    createdByParticipantUid: participantUid,
    createdAt: timestampFromDate(now),
    updatedAt: timestampFromDate(now),
  });
  repository.createSpace({
    space: create(SpaceSchema, {
      spaceUid,
      name: "Bridge audit",
      status: SpaceStatus.ACTIVE,
      defaultThreadUid: threadUid,
      createdByParticipantUid: participantUid,
      createdAt: timestampFromDate(now),
      updatedAt: timestampFromDate(now),
    }),
    creator: participant,
    defaultThread: thread,
    emittedAt: now,
  });
}

function configuration(state: BridgeState, revisionCount: bigint) {
  return create(BridgeConfigurationSchema, {
    bridgeUid,
    spaceUid,
    name: "Audit sink",
    source: { scopeUid: spaceUid, kind: StreamKind.BOARD_EVENTS },
    filter: {},
    destination: {
      destination: { case: "webhook", value: { httpsUrl: "https://example.test/events" } },
    },
    state,
    autonomySessionUid: "aut_00000000000170008000000000000000",
    executionPrincipalUid: "pri_00000000000270008000000000000000",
    executionParticipantUid: "prt_00000000000270008000000000000000",
    revisionCount,
  });
}

function humanActor() {
  return create(WorkEventActorSchema, {
    principalUid,
    participantUid,
    hostSystem: false,
  });
}
