import { create } from "@bufbuild/protobuf";
import {
  EventEnvelopeSchema,
  ListTurnsRequest_ListOrder,
  ListTurnsRequestSchema,
  ListTurnsResponseSchema,
  OpenConversationSnapshotRequestSchema,
  OpenConversationSnapshotResponseSchema,
  StreamDeliveryClass,
  StreamKind,
  StreamRefSchema,
  StreamSelectorSchema,
  SubscribeRequestSchema,
  SubscribeResponseSchema,
  TurnSchema,
  type EventEnvelope,
  type Turn,
} from "@spaceskit/protocol";

import { ConversationConnection } from "./conversation-client.ts";
import type { ConversationCommand } from "./conversation-command-types.ts";
import { protoJson } from "./conversation-command-helpers.ts";

export async function tail(
  connection: ConversationConnection,
  command: Extract<ConversationCommand, { case: "tail" }>,
  output: (line: string) => void,
): Promise<never> {
  validateSpaceLedgerCapability(connection);
  const selector = create(StreamSelectorSchema, {
    stream: create(StreamRefSchema, {
      scopeUid: command.spaceUid,
      kind: StreamKind.SPACE_LEDGER,
    }),
    start: command.fromSeq === undefined
      ? { case: "fromNow", value: true }
      : { case: "resumeFromSeq", value: command.fromSeq },
  });
  const subscribed = await connection.request(
    "spaces.v1.StreamControlService.Subscribe",
    SubscribeRequestSchema,
    create(SubscribeRequestSchema, { streams: [selector] }),
    SubscribeResponseSchema,
  );
  const acknowledgment = subscribed.streams[0];
  if (acknowledgment?.accepted !== true) {
    throw new Error(`Space-ledger subscription rejected: ${acknowledgment?.error?.message ?? "unknown error"}`);
  }

  let cursor: bigint;
  if (command.fromSeq === undefined) {
    const snapshot = await connection.request(
      "spaces.v1.ConversationService.OpenConversationSnapshot",
      OpenConversationSnapshotRequestSchema,
      create(OpenConversationSnapshotRequestSchema, { spaceUid: command.spaceUid }),
      OpenConversationSnapshotResponseSchema,
    );
    if (snapshot.asOfSeq < acknowledgment.lastSeq) {
      throw new Error(
        `Host violated H2 splice: snapshot ${snapshot.asOfSeq} precedes subscription ${acknowledgment.lastSeq}`,
      );
    }
    await printSnapshotTurns(
      connection,
      command.spaceUid,
      snapshot.snapshotCursor,
      snapshot.asOfSeq,
      command.json,
      output,
    );
    cursor = snapshot.asOfSeq;
  } else {
    cursor = command.fromSeq - 1n;
  }

  while (true) {
    const envelope = await connection.nextEvent();
    if (
      envelope.stream?.kind !== StreamKind.SPACE_LEDGER ||
      envelope.stream.scopeUid !== command.spaceUid
    ) {
      throw new Error("Host delivered an event outside the requested Space ledger");
    }
    if (envelope.seq <= cursor) continue;
    const expected = cursor + 1n;
    if (envelope.event.case === "gap") {
      if (
        envelope.event.value.fromSeq !== expected ||
        envelope.event.value.toSeq !== envelope.seq
      ) {
        throw new Error(`StreamGap ${envelope.event.value.fromSeq}..${envelope.event.value.toSeq} does not bridge ${cursor}`);
      }
    } else if (envelope.seq !== expected) {
      throw new Error(`Space ledger jumped from ${cursor} to ${envelope.seq} without StreamGap`);
    }
    printEvent(envelope, command.json, output);
    cursor = envelope.seq;
  }
}

async function printSnapshotTurns(
  connection: ConversationConnection,
  spaceUid: string,
  snapshotCursor: string,
  asOfSeq: bigint,
  json: boolean,
  output: (line: string) => void,
): Promise<void> {
  let cursor: string | undefined;
  do {
    const response = await connection.request(
      "spaces.v1.ConversationService.ListTurns",
      ListTurnsRequestSchema,
      create(ListTurnsRequestSchema, {
        spaceUid,
        order: ListTurnsRequest_ListOrder.ASC,
        snapshotCursor,
        ...(cursor === undefined ? {} : { cursor }),
      }),
      ListTurnsResponseSchema,
    );
    if (response.asOfSeq !== asOfSeq) {
      throw new Error(`ListTurns H2 boundary changed from ${asOfSeq} to ${response.asOfSeq}`);
    }
    for (const view of response.turns) {
      if (view.turn !== undefined) printTurn(view.turn, json, output);
    }
    cursor = response.nextCursor;
  } while (cursor !== undefined);
}

function printTurn(turn: Turn, json: boolean, output: (line: string) => void): void {
  if (json) {
    output(protoJson(TurnSchema, turn));
    return;
  }
  const content = turn.parts.map((part) => {
    if (part.part.case === "text") return part.part.value.text;
    return `<${part.part.case ?? "empty"}>`;
  }).join("");
  output(`turn ${turn.turnUid} [${turn.status}] ${turn.participantUid}: ${content}`);
}

function printEvent(
  envelope: EventEnvelope,
  json: boolean,
  output: (line: string) => void,
): void {
  if (json) output(protoJson(EventEnvelopeSchema, envelope));
  else {
    const event = envelope.event.case === "ledger"
      ? envelope.event.value.event.case ?? "empty-ledger-event"
      : envelope.event.case ?? "empty-event";
    output(`seq ${envelope.seq} ${event}`);
  }
}

function validateSpaceLedgerCapability(connection: ConversationConnection): void {
  const capability = connection.welcome.grantedCapabilities.find(
    (candidate) => candidate.name === "core.conversation" && candidate.version === 1,
  );
  const stream = capability?.streams.find((candidate) => candidate.kind === StreamKind.SPACE_LEDGER);
  if (
    stream === undefined ||
    stream.deliveryClass !== StreamDeliveryClass.LOSSLESS ||
    stream.retentionFloor === undefined ||
    stream.maxQueueEvents <= 0 ||
    stream.maxQueueBytes <= 0n
  ) {
    throw new Error("Host granted an invalid SPACE_LEDGER stream contract");
  }
}

export function validateSnapshotCapability(
  connection: ConversationConnection,
  capabilityName: string,
  kind: StreamKind,
): void {
  const capability = connection.welcome.grantedCapabilities.find(
    (candidate) => candidate.name === capabilityName && candidate.version === 1,
  );
  const stream = capability?.streams.find((candidate) => candidate.kind === kind);
  if (
    stream === undefined ||
    stream.deliveryClass !== StreamDeliveryClass.SNAPSHOT ||
    stream.retentionFloor === undefined ||
    stream.maxQueueEvents <= 0 ||
    stream.maxQueueBytes <= 0n
  ) throw new Error(`Host granted an invalid ${capabilityName}/1 stream contract`);
}

export function validateLosslessCapability(
  connection: ConversationConnection,
  kind: StreamKind,
  label: string,
): void {
  const stream = connection.welcome.grantedCapabilities
    .flatMap((capability) => capability.streams)
    .find((candidate) => candidate.kind === kind);
  if (
    stream === undefined ||
    stream.deliveryClass !== StreamDeliveryClass.LOSSLESS ||
    stream.retentionFloor === undefined ||
    stream.maxQueueEvents <= 0 ||
    stream.maxQueueBytes <= 0n
  ) throw new Error(`Host did not grant a valid ${label} stream capability`);
}
