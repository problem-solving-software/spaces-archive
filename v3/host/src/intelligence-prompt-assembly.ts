import { createHash } from "node:crypto";
import type { Turn } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ContextManifestSchema, type ContextManifest } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";

const encoder = new TextEncoder();

export interface IntelligencePromptParticipant {
  readonly role: string;
  readonly displayName: string;
}

export interface IntelligencePromptAssemblyOptions {
  readonly participant: (participantUid: string) => IntelligencePromptParticipant | undefined;
}

export function assembleIntelligencePrompt(
  inputTurn: Turn,
  windowTurns: readonly Turn[],
  options: IntelligencePromptAssemblyOptions,
): string {
  const lines = [
    `Spaces Thread ${inputTurn.threadUid} context (window: ${windowTurns.length}/${64} turns, ${windowBytes(windowTurns)}/${48 * 1024} bytes)`,
  ];
  for (const turn of windowTurns) {
    const participant = options.participant(turn.participantUid);
    lines.push(`\n[turn_uid=${turn.turnUid} role=${participant?.role ?? "participant"} display_name=${participant?.displayName ?? turn.participantUid} time=${timestamp(turn)}]`);
    lines.push(textParts(turn));
  }
  lines.push("\n[input]");
  lines.push(textParts(inputTurn));
  return lines.join("\n");
}

export function intelligenceContextDigest(manifest: ContextManifest, prompt: string): Uint8Array {
  void prompt;
  const cleared = { ...manifest, canonicalSha256: new Uint8Array() };
  return new Uint8Array(createHash("sha256").update(canonicalProtoBytes(ContextManifestSchema, cleared)).digest());
}

function textParts(turn: Turn): string {
  return turn.parts.map((part) => {
    if (part.part.case === "text") return part.part.value.text;
    if (part.part.case === "markdown") return part.part.value.markdown;
    return "";
  }).filter((text) => text.length > 0).join("\n");
}

function windowBytes(turns: readonly Turn[]): number {
  return turns.reduce((total, turn) => total + encoder.encode(textParts(turn)).byteLength, 0);
}

function timestamp(turn: Turn): string {
  const value = turn.createdAt;
  if (value === undefined) return "unknown";
  return new Date(Number(value.seconds) * 1000 + Math.floor(value.nanos / 1_000_000)).toISOString();
}
