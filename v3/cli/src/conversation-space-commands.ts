import { create } from "@bufbuild/protobuf";
import {
  ContentPartSchema,
  CreateDispatchRequestSchema,
  CreateDispatchResponseSchema,
  CreateSpaceRequestSchema,
  CreateSpaceResponseSchema,
  GetSpaceRequestSchema,
  GetSpaceResponseSchema,
  ListSpacesRequestSchema,
  ListSpacesResponseSchema,
  SpaceStatus,
  TextPartSchema,
} from "@spaceskit/protocol";

import { ConversationConnection } from "./conversation-client.ts";
import type { ConversationCommand } from "./conversation-command-types.ts";
import { idempotencyKey, protoJson } from "./conversation-command-helpers.ts";

export async function listSpaces(
  connection: ConversationConnection,
  json: boolean,
  output: (line: string) => void,
): Promise<void> {
  const spaces = [];
  let cursor: string | undefined;
  do {
    const response = await connection.request(
      "spaces.v1.SpaceService.ListSpaces",
      ListSpacesRequestSchema,
      create(ListSpacesRequestSchema, { ...(cursor === undefined ? {} : { cursor }) }),
      ListSpacesResponseSchema,
    );
    spaces.push(...response.spaces);
    cursor = response.nextCursor;
  } while (cursor !== undefined);
  const result = create(ListSpacesResponseSchema, { spaces });
  if (json) output(protoJson(ListSpacesResponseSchema, result));
  else for (const space of spaces) output(`${space.spaceUid}\t${space.name}\t${spaceStatus(space.status)}`);
}

export async function createSpace(
  connection: ConversationConnection,
  name: string,
  json: boolean,
  output: (line: string) => void,
): Promise<void> {
  const response = await connection.request(
    "spaces.v1.SpaceService.CreateSpace",
    CreateSpaceRequestSchema,
    create(CreateSpaceRequestSchema, { name, idempotencyKey: idempotencyKey("space") }),
    CreateSpaceResponseSchema,
  );
  if (json) output(protoJson(CreateSpaceResponseSchema, response));
  else if (response.space !== undefined) {
    output(`created space ${response.space.spaceUid} (${response.space.name})`);
    output(`default thread ${response.space.defaultThreadUid}`);
  }
}

export async function send(
  connection: ConversationConnection,
  command: Extract<ConversationCommand, { case: "send" }>,
  output: (line: string) => void,
): Promise<void> {
  let threadUid = command.threadUid;
  if (threadUid === undefined) {
    const space = await connection.request(
      "spaces.v1.SpaceService.GetSpace",
      GetSpaceRequestSchema,
      create(GetSpaceRequestSchema, { spaceUid: command.spaceUid }),
      GetSpaceResponseSchema,
    );
    if (space.space === undefined) throw new Error("GetSpace response omitted Space");
    threadUid = space.space.defaultThreadUid;
  }
  const response = await connection.request(
    "spaces.v1.ConversationService.CreateDispatch",
    CreateDispatchRequestSchema,
    create(CreateDispatchRequestSchema, {
      spaceUid: command.spaceUid,
      threadUid: threadUid!,
      parts: [create(ContentPartSchema, {
        part: { case: "text", value: create(TextPartSchema, { text: command.text }) },
      })],
      idempotencyKey: idempotencyKey("dispatch"),
      ...(command.targetParticipantUid === undefined
        ? {}
        : { targetParticipantUids: [command.targetParticipantUid] }),
    }),
    CreateDispatchResponseSchema,
  );
  if (command.json) output(protoJson(CreateDispatchResponseSchema, response));
  else if (response.dispatch !== undefined) {
    output(`dispatch ${response.dispatch.dispatchUid}`);
    output(`input turn ${response.dispatch.inputTurnUid}`);
    for (const target of response.dispatch.targets) output(`target turn ${target.turnUid}`);
  }
}


function spaceStatus(status: SpaceStatus): string {
  return status === SpaceStatus.ACTIVE ? "active" : status === SpaceStatus.ARCHIVED ? "archived" : "unspecified";
}
