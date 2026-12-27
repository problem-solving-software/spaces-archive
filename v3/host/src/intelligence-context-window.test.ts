import { create } from "@bufbuild/protobuf";
import { expect, test } from "bun:test";
import { ContentPartSchema, MarkdownPartSchema, ToolUsePartSchema, TurnSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { INTELLIGENCE_CONTEXT_MAX_BYTES, INTELLIGENCE_CONTEXT_MAX_TURNS, selectIntelligenceContextWindow } from "./intelligence-context-window.ts";

const turn = (turnUid: string, text: string, threadUid = "thr_1") => create(TurnSchema, { turnUid, spaceUid: "spc_1", threadUid, participantUid: "prt_1", parts: [{ part: { case: "text", value: { text } } }] });
const input = turn("trn_input", "input");

test("keeps the newest 64 prior text turns and drops oldest first", () => {
  const turns = Array.from({ length: 70 }, (_, index) => turn(`trn_${index}`, `text-${index}`));
  const selected = selectIntelligenceContextWindow(input, turns);
  expect(selected).toHaveLength(INTELLIGENCE_CONTEXT_MAX_TURNS);
  expect(selected[0]?.turnUid).toBe("trn_6");
  expect(selected.at(-1)?.turnUid).toBe("trn_69");
});

test("filters non-text content, empty turns, and other threads", () => {
  const markdown = create(TurnSchema, { ...turn("trn_md", "ignored"), parts: [create(ContentPartSchema, { part: { case: "markdown", value: create(MarkdownPartSchema, { markdown: "md" }) } })] });
  const tool = create(TurnSchema, { ...turn("trn_tool", "ignored"), parts: [create(ContentPartSchema, { part: { case: "toolUse", value: create(ToolUsePartSchema, { toolCallRef: "tool", toolName: "x" }) } })] });
  expect(selectIntelligenceContextWindow(input, [turn("trn_empty", ""), markdown, tool, turn("trn_other", "x", "thr_2")]).map(({ turnUid }) => turnUid)).toEqual(["trn_md"]);
});

test("bounds UTF-8 content and is deterministic", () => {
  const turns = [turn("trn_old", "a".repeat(INTELLIGENCE_CONTEXT_MAX_BYTES)), turn("trn_new", "keep")];
  const first = selectIntelligenceContextWindow(input, turns);
  expect(first.map(({ turnUid }) => turnUid)).toEqual(["trn_new"]);
  expect(selectIntelligenceContextWindow(input, turns)).toEqual(first);
});

test("reselection stays anchored before the input when later turns arrive", () => {
  const anchored = [turn("trn_before", "before")];
  const later = turn("trn_after", "after");
  expect(selectIntelligenceContextWindow(input, anchored).map(({ turnUid }) => turnUid)).toEqual(["trn_before"]);
  expect(selectIntelligenceContextWindow(input, [...anchored, later]).map(({ turnUid }) => turnUid)).toEqual(["trn_before", "trn_after"]);
  expect(selectIntelligenceContextWindow(input, anchored).map(({ turnUid }) => turnUid)).toEqual(["trn_before"]);
});
