import type { Turn } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

export const INTELLIGENCE_CONTEXT_MAX_TURNS = 64;
export const INTELLIGENCE_CONTEXT_MAX_BYTES = 48 * 1024;

const encoder = new TextEncoder();

export function selectIntelligenceContextWindow(
  inputTurn: Turn,
  priorTurns: readonly Turn[],
): readonly Turn[] {
  const candidates = priorTurns.filter((turn) =>
    turn.turnUid !== inputTurn.turnUid &&
    turn.spaceUid === inputTurn.spaceUid &&
    turn.threadUid === inputTurn.threadUid &&
    turn.parts.some((part) => (part.part.case === "text" && part.part.value.text.length > 0) || (part.part.case === "markdown" && part.part.value.markdown.length > 0)),
  );
  const selected: Turn[] = [];
  let bytes = 0;
  for (let index = candidates.length - 1; index >= 0 && selected.length < INTELLIGENCE_CONTEXT_MAX_TURNS; index -= 1) {
    const turn = candidates[index]!;
    const cost = turnByteCost(turn);
    if (bytes + cost > INTELLIGENCE_CONTEXT_MAX_BYTES) break;
    selected.unshift(turn);
    bytes += cost;
  }
  return selected;
}

export function turnByteCost(turn: Turn): number {
  const header = encoder.encode(`turn_uid=${turn.turnUid}\n`);
  const content = turn.parts.reduce((total, part) => {
    if (part.part.case === "text") return total + encoder.encode(part.part.value.text).byteLength;
    if (part.part.case === "markdown") return total + encoder.encode(part.part.value.markdown).byteLength;
    return total;
  }, 0);
  return header.byteLength + content;
}
