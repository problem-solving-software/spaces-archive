/**
 * Pure normalization for the OpenCode ACP adapter: usage from the
 * `session/prompt` response, part/delta bookkeeping for text chunks, and the
 * closed classifications of stop reasons, client requests, and JSON-RPC
 * errors. Nothing here spawns, reads, writes, or reports.
 */

import { create, type MessageShape } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import {
  ContentPartSchema, TextPartSchema, TurnPartAddedSchema, TurnPartDeltaSchema, TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { AgentTurnProgressSchema } from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import type { AcpRpcError, AcpStopReason, AcpUsage } from "./opencode-acp-protocol.ts";
import { WorkerRuntimeError } from "./production-runtime.ts";

const USAGE_EVIDENCE_DOMAIN = new TextEncoder().encode(
  "spaces.opencode.acp/token-usage-evidence/v1\0",
);
const USAGE_IDEMPOTENCY_PREFIX = "opencode-acp-usage:";

export interface NormalizedOpenCodeUsage {
  readonly leaseCumulativeUsage: MessageShape<typeof TurnUsageSchema>;
  readonly sourceEvidenceSha256: Uint8Array;
  readonly idempotencyKey: string;
}

/**
 * Maps the prompt-response usage onto the neutral TurnUsage. One ACP prompt
 * reports that Turn only, so the observation is already lease-local. Prompt
 * tokens are the full processed prompt (uncached input plus cache writes plus
 * cache reads); completion tokens include thought tokens. `cost` never enters.
 */
export function normalizeOpenCodeUsage(usage: AcpUsage, rawResponseLine: string): NormalizedOpenCodeUsage {
  const prompt = usage.inputTokens + usage.cachedReadTokens + usage.cachedWriteTokens;
  const completion = usage.outputTokens + usage.thoughtTokens;
  if (usage.totalTokens !== prompt + completion || usage.cachedReadTokens > prompt) {
    throw new WorkerRuntimeError("HARNESS_USAGE_INVALID");
  }
  const leaseCumulativeUsage = create(TurnUsageSchema, {
    promptTokenCount: prompt,
    completionTokenCount: completion,
    cachedPromptTokenCount: usage.cachedReadTokens,
  });
  const sourceEvidenceSha256 = new Uint8Array(
    createHash("sha256")
      .update(USAGE_EVIDENCE_DOMAIN)
      .update(new TextEncoder().encode(rawResponseLine))
      .digest(),
  );
  return {
    leaseCumulativeUsage,
    sourceEvidenceSha256,
    idempotencyKey:
      `${USAGE_IDEMPOTENCY_PREFIX}${Buffer.from(sourceEvidenceSha256).toString("hex")}`,
  };
}

export interface ChunkProgressState {
  /** Accumulated text per output part, in part-index order. */
  readonly parts: readonly MessageShape<typeof ContentPartSchema>[];
  /** The `messageId` that owns the open (last) part. */
  readonly openMessageId: string | undefined;
  /** Deltas already reported for the open message; also the next event suffix. */
  readonly openMessageEventCount: number;
  readonly openedMessageIds: ReadonlySet<string>;
}

export const INITIAL_CHUNK_PROGRESS_STATE: ChunkProgressState = Object.freeze({
  parts: [], openMessageId: undefined, openMessageEventCount: 0,
  openedMessageIds: new Set<string>(),
});

export interface ChunkProgress {
  readonly state: ChunkProgressState;
  readonly progress: MessageShape<typeof AgentTurnProgressSchema>;
}

/**
 * The first delta of a `messageId` opens a new part (`partAdded`); later
 * deltas of the same message append to it (`partDelta`). A new `messageId`
 * opens the next part index. `providerEventRef` is `<messageId>#<n>`.
 */
export function progressForChunk(
  state: ChunkProgressState,
  chunk: { readonly messageId: string; readonly text: string },
  turnUid: string,
): ChunkProgress {
  if (chunk.messageId.length === 0 || chunk.messageId.length > 256) {
    throw new WorkerRuntimeError("HARNESS_PROTOCOL_MALFORMED");
  }
  if (state.openMessageId === chunk.messageId && state.parts.length > 0) {
    const partIndex = state.parts.length - 1;
    const open = state.parts[partIndex]!;
    const previous = open.part.case === "text" ? open.part.value.text : "";
    const parts = [...state.parts.slice(0, partIndex), textPart(previous + chunk.text)];
    return {
      state: {
        parts, openMessageId: chunk.messageId,
        openMessageEventCount: state.openMessageEventCount + 1,
        openedMessageIds: state.openedMessageIds,
      },
      progress: create(AgentTurnProgressSchema, {
        progress: {
          case: "partDelta",
          value: create(TurnPartDeltaSchema, { turnUid, partIndex, appendText: chunk.text }),
        },
        providerEventRef: `${chunk.messageId}#${state.openMessageEventCount}`,
      }),
    };
  }
  if (state.openedMessageIds.has(chunk.messageId)) throw new WorkerRuntimeError("HARNESS_PROTOCOL_OUT_OF_ORDER");
  const part = textPart(chunk.text);
  const partIndex = state.parts.length;
  const openedMessageIds = new Set(state.openedMessageIds);
  openedMessageIds.add(chunk.messageId);
  return {
    state: { parts: [...state.parts, part], openMessageId: chunk.messageId, openMessageEventCount: 1, openedMessageIds },
    progress: create(AgentTurnProgressSchema, {
      progress: {
        case: "partAdded",
        value: create(TurnPartAddedSchema, { turnUid, partIndex, part }),
      },
      providerEventRef: `${chunk.messageId}#0`,
    }),
  };
}

/** The last part's text, or undefined when the Turn produced no text at all. */
export function finalText(state: ChunkProgressState): string | undefined {
  if (state.parts.length === 0) return undefined;
  return state.parts.map((part) => part.part.case === "text" ? part.part.value.text : "").join("");
}

/**
 * `end_turn` succeeds. `cancelled` is ours only when we asked for it.
 * `max_tokens` is the token cap; `refusal`/`max_turn_requests` are provider
 * failures the Worker never reinterprets.
 */
export function classifyStopReason(
  stopReason: AcpStopReason,
  cancelRequested: boolean,
): string | undefined {
  switch (stopReason) {
    case "end_turn":
      return undefined;
    case "cancelled":
      return cancelRequested ? "EXECUTION_INTERRUPTED" : "HARNESS_TURN_FAILED";
    case "max_tokens":
      return "HARNESS_UNAVAILABLE";
    case "refusal":
    case "max_turn_requests":
  return "HARNESS_UNAVAILABLE";
}
}

export type ClientRequestClass = "permission" | "filesystem" | "terminal" | "unknown";

/** Every client request is an effect the RESTRICTED lease forbids; the class picks the reply. */
export function classifyClientRequest(method: string): ClientRequestClass {
  if (method === "session/request_permission") return "permission";
  if (method.startsWith("fs/")) return "filesystem";
  if (method.startsWith("terminal/")) return "terminal";
  return "unknown";
}

/**
 * A JSON-RPC error naming OpenCode's `ProviderAuthError` means the profile
 * holds no usable credential (spec 05 §9 `HARNESS_AUTH_REQUIRED`); an
 * "invalid params: session not found" answer to a resume is a lost session.
 * Everything else is a failed Turn.
 */
export function classifyRpcError(error: AcpRpcError): string {
  const text = `${error.message} ${JSON.stringify(error.data ?? {})}`;
  if (text.includes("ProviderAuthError")) return "HARNESS_AUTH_REQUIRED";
  if (error.code === -32602 && error.message.includes("session not found")) {
    return "HARNESS_SESSION_NOT_FOUND";
  }
      return "HARNESS_UNAVAILABLE";
}

function textPart(text: string): MessageShape<typeof ContentPartSchema> {
  return create(ContentPartSchema, {
    part: { case: "text", value: create(TextPartSchema, { text }) },
  });
}
