import { create } from "@bufbuild/protobuf";
import {
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
  AskState,
  ListAsksRequestSchema,
  ListAsksResponseSchema,
  type Ask,
} from "@spaceskit/protocol";

import { ConversationConnection } from "./conversation-client.ts";
import type { ConversationCommand } from "./conversation-command-types.ts";
import { idempotencyKey, protoJson } from "./conversation-command-helpers.ts";

export async function listAsks(
  connection: ConversationConnection,
  spaceUid: string,
  json: boolean,
  output: (line: string) => void,
): Promise<void> {
  const asks: Ask[] = [];
  const asOfSeqBySpaceUid: Record<string, bigint> = {};
  let cursor = "";
  do {
    const response = await connection.request(
      "spaces.v1.AskService.ListAsks",
      ListAsksRequestSchema,
      create(ListAsksRequestSchema, { spaceUids: [spaceUid], cursor }),
      ListAsksResponseSchema,
    );
    asks.push(...response.asks);
    Object.assign(asOfSeqBySpaceUid, response.asOfSeqBySpaceUid);
    cursor = response.nextCursor;
  } while (cursor !== "");
  const result = create(ListAsksResponseSchema, { asks, asOfSeqBySpaceUid });
  if (json) output(protoJson(ListAsksResponseSchema, result));
  else for (const ask of asks) {
    output(`${ask.askUid}\t${ask.prompt}\t${askState(ask.state)}`);
    for (const option of ask.options) output(`  ${option.optionKey}\t${option.label}`);
  }
}

export async function answerAsk(
  connection: ConversationConnection,
  command: Extract<ConversationCommand, { case: "asksAnswer" }>,
  output: (line: string) => void,
): Promise<void> {
  const response = await connection.request(
    "spaces.v1.AskService.AnswerAsk",
    AnswerAskRequestSchema,
    create(AnswerAskRequestSchema, {
      askUid: command.askUid,
      selectedOptionKey: command.optionKey,
      ...(command.text === undefined ? {} : { text: command.text }),
      idempotencyKey: idempotencyKey("answer"),
    }),
    AnswerAskResponseSchema,
  );
  if (command.json) output(protoJson(AnswerAskResponseSchema, response));
  else if (response.ask !== undefined) {
    output(`answered ask ${response.ask.askUid}: ${askState(response.ask.state)}`);
  }
}


function askState(state: AskState): string {
  switch (state) {
    case AskState.PENDING: return "pending";
    case AskState.ANSWERED: return "answered";
    case AskState.EXPIRED: return "expired";
    case AskState.CANCELLED: return "cancelled";
    default: return "unspecified";
  }
}
