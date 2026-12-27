import { create } from "@bufbuild/protobuf";
import {
  AnnotationKind,
  SetAnnotationRequestSchema,
  SetAnnotationResponseSchema,
  ThreadStatus,
  UpdateThreadRequestSchema,
  UpdateThreadResponseSchema,
} from "@spaceskit/protocol";

import { ConversationConnection } from "./conversation-client.ts";
import type { ConversationCommand } from "./conversation-command-types.ts";
import { protoJson } from "./conversation-command-helpers.ts";

export async function setAnnotation(
  connection: ConversationConnection,
  command: Extract<ConversationCommand, { case: "annotationsPin" | "annotationsReact" }>,
  output: (line: string) => void,
): Promise<void> {
  const response = await connection.request(
    "spaces.v1.ConversationService.SetAnnotation",
    SetAnnotationRequestSchema,
    create(SetAnnotationRequestSchema, {
      turnUid: command.turnUid,
      kind: command.case === "annotationsPin" ? AnnotationKind.PIN : AnnotationKind.REACTION,
      active: command.active,
      ...(command.case === "annotationsReact" ? { reaction: command.reaction } : {}),
    }),
    SetAnnotationResponseSchema,
  );
  if (command.json) output(protoJson(SetAnnotationResponseSchema, response));
  else output(`${command.active ? "set" : "cleared"} ${command.case === "annotationsPin" ? "pin" : `reaction ${command.reaction}`} on ${command.turnUid}`);
}

export async function resolveThread(
  connection: ConversationConnection,
  command: Extract<ConversationCommand, { case: "annotationsResolve" }>,
  output: (line: string) => void,
): Promise<void> {
  const response = await connection.request(
    "spaces.v1.ConversationService.UpdateThread",
    UpdateThreadRequestSchema,
    create(UpdateThreadRequestSchema, {
      threadUid: command.threadUid,
      status: command.resolved ? ThreadStatus.RESOLVED : ThreadStatus.ACTIVE,
    }),
    UpdateThreadResponseSchema,
  );
  if (command.json) output(protoJson(UpdateThreadResponseSchema, response));
  else if (response.thread !== undefined) output(`thread ${response.thread.threadUid}: ${command.resolved ? "resolved" : "active"}`);
}
