import { create } from "@bufbuild/protobuf";
import {
  BridgeDestinationSchema,
  BridgeDraftSchema,
  BridgeFilterSchema,
  BridgeState,
  CommandDestinationSchema,
  CommandSpecSchema,
  CreateBridgeRequestSchema,
  CreateBridgeResponseSchema,
  DeleteBridgeRequestSchema,
  DeleteBridgeResponseSchema,
  EventEnvelopeSchema,
  ListBridgesRequestSchema,
  ListBridgesResponseSchema,
  StreamKind,
  StreamRefSchema,
  StreamSelectorSchema,
  SubscribeRequestSchema,
  SubscribeResponseSchema,
  WebhookDestinationSchema,
  type BoardEvent,
  type Bridge,
} from "@spaceskit/protocol";

import { validateLosslessCapability } from "./conversation-stream-commands.ts";
import { ConversationConnection } from "./conversation-client.ts";
import type { ConversationCommand } from "./conversation-command-types.ts";
import { idempotencyKey, protoJson } from "./conversation-command-helpers.ts";

export async function createBridge(
  connection: ConversationConnection,
  command: Extract<ConversationCommand, { case: "bridgesCreate" }>,
  output: (line: string) => void,
): Promise<void> {
  const destination = command.webhookUrl !== undefined
    ? create(BridgeDestinationSchema, { destination: {
      case: "webhook",
      value: create(WebhookDestinationSchema, {
        httpsUrl: command.webhookUrl,
        ...(command.signingSecretRef === undefined ? {} : { signingSecretRef: command.signingSecretRef }),
      }),
    } })
    : create(BridgeDestinationSchema, { destination: {
      case: "command",
      value: create(CommandDestinationSchema, { command: create(CommandSpecSchema, {
        command: command.command!,
        workingDirectoryPath: command.workingDirectoryPath!,
        timeoutMs: command.timeoutMs!,
      }) }),
    } });
  const response = await connection.request(
    "spaces.v1.WorkService.CreateBridge",
    CreateBridgeRequestSchema,
    create(CreateBridgeRequestSchema, {
      idempotencyKey: idempotencyKey("bridge"),
      bridge: create(BridgeDraftSchema, {
        spaceUid: command.spaceUid,
        name: command.name,
        source: create(StreamRefSchema, { scopeUid: command.spaceUid, kind: StreamKind.SPACE_LEDGER }),
        filter: create(BridgeFilterSchema),
        destination,
        autonomySessionUid: command.autonomySessionUid,
      }),
      ...(command.startAfterSeq === undefined ? {} : { startAfterSeq: command.startAfterSeq }),
    }),
    CreateBridgeResponseSchema,
  );
  if (command.json) output(protoJson(CreateBridgeResponseSchema, response));
  else if (response.bridge !== undefined) printBridge(response.bridge, output);
}

export async function listBridges(
  connection: ConversationConnection,
  command: Extract<ConversationCommand, { case: "bridgesList" }>,
  output: (line: string) => void,
): Promise<void> {
  const bridges: Bridge[] = [];
  let cursor: string | undefined;
  do {
    const response = await connection.request(
      "spaces.v1.WorkService.ListBridges",
      ListBridgesRequestSchema,
      create(ListBridgesRequestSchema, { spaceUid: command.spaceUid, ...(cursor === undefined ? {} : { cursor }) }),
      ListBridgesResponseSchema,
    );
    bridges.push(...response.bridges);
    cursor = response.nextCursor;
  } while (cursor !== undefined);
  const result = create(ListBridgesResponseSchema, { bridges });
  if (command.json) output(protoJson(ListBridgesResponseSchema, result));
  else for (const bridge of bridges) printBridge(bridge, output);
}

export async function deleteBridge(
  connection: ConversationConnection,
  command: Extract<ConversationCommand, { case: "bridgesDelete" }>,
  output: (line: string) => void,
): Promise<void> {
  const response = await connection.request(
    "spaces.v1.WorkService.DeleteBridge",
    DeleteBridgeRequestSchema,
    create(DeleteBridgeRequestSchema, {
      bridgeUid: command.bridgeUid,
      expectedRevisionCount: command.expectedRevisionCount,
      idempotencyKey: idempotencyKey("bridge-delete"),
    }),
    DeleteBridgeResponseSchema,
  );
  if (command.json) output(protoJson(DeleteBridgeResponseSchema, response));
  else if (response.bridge !== undefined) printBridge(response.bridge, output);
}

function printBridge(bridge: Bridge, output: (line: string) => void): void {
  const acknowledged = bridge.acknowledgedSeq === undefined ? "none" : bridge.acknowledgedSeq.toString();
  output(`${bridge.bridgeUid}\t${bridge.name}\t${bridgeState(bridge.state)}\tack ${acknowledged}\tfailures ${bridge.consecutiveFailureCount}`);
}

export async function tailBridges(
  connection: ConversationConnection,
  command: Extract<ConversationCommand, { case: "bridgesTail" }>,
  output: (line: string) => void,
): Promise<never> {
  validateLosslessCapability(connection, StreamKind.BOARD_EVENTS, "Bridge lifecycle");
  const response = await connection.request(
    "spaces.v1.StreamControlService.Subscribe",
    SubscribeRequestSchema,
    create(SubscribeRequestSchema, { streams: [create(StreamSelectorSchema, {
      stream: create(StreamRefSchema, { scopeUid: command.spaceUid, kind: StreamKind.BOARD_EVENTS }),
      start: command.fromSeq === undefined
        ? { case: "fromEarliest", value: true }
        : { case: "resumeFromSeq", value: command.fromSeq },
    })] }),
    SubscribeResponseSchema,
  );
  const acknowledgment = response.streams[0];
  if (acknowledgment?.accepted !== true) {
    throw new Error(`Board subscription rejected: ${acknowledgment?.error?.message ?? "unknown error"}`);
  }
  let cursor = command.fromSeq === undefined
    ? (acknowledgment.retentionFloorSeq === 0n ? 0n : acknowledgment.retentionFloorSeq - 1n)
    : command.fromSeq - 1n;
  while (true) {
    const envelope = await connection.nextEvent();
    if (envelope.stream?.kind !== StreamKind.BOARD_EVENTS || envelope.stream.scopeUid !== command.spaceUid) {
      throw new Error("Host delivered an event outside the requested Board stream");
    }
    if (envelope.seq <= cursor) continue;
    if (envelope.event.case === "gap") {
      if (
        envelope.event.value.fromSeq !== cursor + 1n ||
        envelope.event.value.toSeq !== envelope.seq
      ) throw new Error(`Board StreamGap does not bridge cursor ${cursor}`);
    } else if (envelope.seq !== cursor + 1n) {
      throw new Error(`Board stream jumped from ${cursor} to ${envelope.seq} without StreamGap`);
    }
    cursor = envelope.seq;
    if (envelope.event.case !== "board") continue;
    const event = envelope.event.value.event;
    const bridgeUid = bridgeEventUid(event);
    if (bridgeUid === undefined || (command.bridgeUid !== undefined && bridgeUid !== command.bridgeUid)) continue;
    if (command.json) output(protoJson(EventEnvelopeSchema, envelope));
    else if (event.case === "bridgeDeliveryStateChanged") {
      const value = event.value;
      output(`seq ${envelope.seq} bridge ${value.bridgeUid} source ${value.sourceSeq} result ${value.resultRef} ack ${value.acknowledgedSeq ?? "none"} failures ${value.consecutiveFailureCount}`);
    } else output(`seq ${envelope.seq} ${event.case} ${bridgeUid}`);
  }
}

function bridgeEventUid(event: BoardEvent["event"]): string | undefined {
  switch (event.case) {
    case "bridgeCreated": return event.value.bridge?.bridgeUid;
    case "bridgeUpdated": return event.value.bridge?.bridgeUid;
    case "bridgeDeliveryStateChanged": return event.value.bridgeUid;
    default: return undefined;
  }
}



function bridgeState(state: BridgeState): string {
  switch (state) {
    case BridgeState.ACTIVE: return "active";
    case BridgeState.PAUSED: return "paused";
    case BridgeState.DEGRADED: return "degraded";
    case BridgeState.TOMBSTONED: return "tombstoned";
    default: return "unspecified";
  }
}
