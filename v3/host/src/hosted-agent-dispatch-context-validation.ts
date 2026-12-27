import { create } from "@bufbuild/protobuf";
import { ContextManifestSchema, type ContextManifest, type MaterializedExecutionContext } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type { Turn } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { INTELLIGENCE_CONTEXT_MAX_BYTES, INTELLIGENCE_CONTEXT_MAX_TURNS } from "./intelligence-context-window.ts";

export function validateHostedContext(
  context: MaterializedExecutionContext,
  manifest: ContextManifest,
  inputTurn: Turn,
  promptText?: string,
): boolean {
  if (context.inputTurnUid !== inputTurn.turnUid || context.turns.length > INTELLIGENCE_CONTEXT_MAX_TURNS + 1) return false;
  const inputIndex = context.turns.length - 1;
  if (inputIndex < 0) return false;
  const materializedInput = context.turns[inputIndex]!;
  if (materializedInput.turnUid !== inputTurn.turnUid || materializedInput.spaceUid !== inputTurn.spaceUid || materializedInput.threadUid !== inputTurn.threadUid || materializedInput.participantUid !== inputTurn.participantUid || materializedInput.contentParts.length !== 1 || materializedInput.contentParts[0]?.part?.part.case !== "text") return false;
  let priorBytes = 0;
  const priorUids = new Set<string>();
  for (let index = 0; index < inputIndex; index += 1) {
    const prior = context.turns[index]!;
    if (priorUids.has(prior.turnUid) || prior.turnUid === inputTurn.turnUid || prior.spaceUid !== inputTurn.spaceUid || prior.threadUid !== inputTurn.threadUid || prior.contentParts.length === 0 || prior.contentParts.some((part) => part.part?.part.case !== "text" && part.part?.part.case !== "markdown")) return false;
    priorUids.add(prior.turnUid);
    priorBytes += new TextEncoder().encode(`turn_uid=${prior.turnUid}\n`).byteLength + prior.contentParts.reduce((total, part) => total + new TextEncoder().encode(part.part?.part.case === "text" ? part.part.part.value.text : part.part?.part.case === "markdown" ? part.part.part.value.markdown : "").byteLength, 0);
  }
  if (priorBytes > INTELLIGENCE_CONTEXT_MAX_BYTES) return false;
  if (manifest.turnUids.length !== context.turns.length || manifest.turnUids[inputIndex] !== inputTurn.turnUid || manifest.turnUids.some((turnUid, index) => turnUid !== context.turns[index]?.turnUid)) return false;
  const clearedManifest = create(ContextManifestSchema, { ...manifest, canonicalSha256: new Uint8Array() });
  const digestInput = canonicalProtoBytes(ContextManifestSchema, clearedManifest);
  void promptText;
  const expected = digestInput;
  return equalBytes(manifest.canonicalSha256, sha256(expected));
}

function sha256(value: Uint8Array): Uint8Array { return new Uint8Array(new Bun.CryptoHasher("sha256").update(value).digest()); }
function equalBytes(left: Uint8Array, right: Uint8Array): boolean { return left.byteLength === right.byteLength && left.every((value, index) => value === right[index]); }
