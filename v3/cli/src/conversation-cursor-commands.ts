import { create } from "@bufbuild/protobuf";
import {
  AttentionSnapshotSchema,
  SetReadCursorRequestSchema,
  SetReadCursorResponseSchema,
  StreamKind,
  StreamRefSchema,
  StreamSelectorSchema,
  SubscribeRequestSchema,
  SubscribeResponseSchema,
} from "@spaceskit/protocol";

import { validateSnapshotCapability } from "./conversation-stream-commands.ts";
import { ConversationConnection } from "./conversation-client.ts";
import type { ConversationCommand } from "./conversation-command-types.ts";
import { protoJson } from "./conversation-command-helpers.ts";

export async function setCursor(
  connection: ConversationConnection,
  command: Extract<ConversationCommand, { case: "cursorsSet" }>,
  output: (line: string) => void,
): Promise<void> {
  const response = await connection.request(
    "spaces.v1.ConversationService.SetReadCursor",
    SetReadCursorRequestSchema,
    create(SetReadCursorRequestSchema, {
      spaceUid: command.spaceUid,
      threadUid: command.threadUid,
      seenSeq: command.seenSeq,
    }),
    SetReadCursorResponseSchema,
  );
  if (command.json) output(protoJson(SetReadCursorResponseSchema, response));
  else if (response.cursor !== undefined) {
    output(`cursor ${response.cursor.threadUid}: seen seq ${response.cursor.seenSeq}`);
  }
}

export async function listCursors(
  connection: ConversationConnection,
  command: Extract<ConversationCommand, { case: "cursorsList" }>,
  output: (line: string) => void,
): Promise<void> {
  validateSnapshotCapability(connection, "core.attention", StreamKind.ATTENTION);
  const response = await connection.request(
    "spaces.v1.StreamControlService.Subscribe",
    SubscribeRequestSchema,
    create(SubscribeRequestSchema, { streams: [create(StreamSelectorSchema, {
      stream: create(StreamRefSchema, { scopeUid: connection.hostUid, kind: StreamKind.ATTENTION }),
      start: { case: "fromNow", value: true },
    })] }),
    SubscribeResponseSchema,
  );
  const acknowledgment = response.streams[0];
  if (acknowledgment?.accepted !== true) {
    throw new Error(`Attention subscription rejected: ${acknowledgment?.error?.message ?? "unknown error"}`);
  }
  const envelope = await connection.nextEvent();
  if (
    envelope.stream?.kind !== StreamKind.ATTENTION ||
    envelope.stream.scopeUid !== connection.hostUid ||
    envelope.event.case !== "attention"
  ) throw new Error("Host did not deliver the current AttentionSnapshot");
  const snapshot = envelope.event.value;
  if (command.json) {
    output(protoJson(AttentionSnapshotSchema, snapshot));
    return;
  }
  for (const cursor of snapshot.readCursors.filter((row) => row.spaceUid === command.spaceUid)) {
    output(`${cursor.threadUid}\tseen seq ${cursor.seenSeq}\t${cursor.participantUid}`);
  }
  const omitted = snapshot.projection?.omittedReadCursorCount ?? 0;
  if (omitted > 0) output(`attention projection incomplete: ${omitted} read cursor(s) omitted`);
}
