import { BodyReader, BodyWriter, NativeHostBridgeError, NativeHostBridgeOperation } from "./native-host-bridge-protocol.ts";

const MAX_REF_BYTES = 128;
const MAX_PROMPT_BYTES = 65_536;
const MAX_TEXT_BYTES = 262_144;
const RESPONSE_PREFIX_BYTES = 18;

export type IntelligenceAvailability =
  | "AVAILABLE" | "PROVIDER_UNAVAILABLE" | "DEVICE_NOT_ELIGIBLE" | "NOT_ENABLED" | "MODEL_NOT_READY";

export type IntelligencePromptOutcome =
  | "COMPLETED" | "PROVIDER_UNAVAILABLE" | "RATE_LIMITED" | "DEADLINE_EXCEEDED" | "INTERNAL";

export interface IntelligencePromptRequest {
  readonly turnUid: string;
  readonly modelRef: string;
  readonly prompt: string;
}

export interface IntelligencePromptResponse {
  readonly outcome: IntelligencePromptOutcome;
  readonly inputTokens?: bigint;
  readonly outputTokens?: bigint;
  readonly text?: string;
}

export interface NativeHostIntelligenceTransport {
  controlRequest(operation: NativeHostBridgeOperation, body: Uint8Array): Promise<Uint8Array>;
}

export function encodeIntelligencePromptRequest(request: IntelligencePromptRequest): Uint8Array {
  const writer = new BodyWriter();
  writer.text(request.turnUid, MAX_REF_BYTES);
  writer.text(request.modelRef, MAX_REF_BYTES);
  const prompt = strictUtf8(request.prompt, MAX_PROMPT_BYTES, true);
  const prefix = writer.finish();
  const body = new Uint8Array(prefix.byteLength + prompt.byteLength);
  body.set(prefix);
  body.set(prompt, prefix.byteLength);
  if (body.byteLength + 36 > 65_900) throw new NativeHostBridgeError("malformed");
  return body;
}

export function decodeIntelligencePromptResponse(body: Uint8Array): IntelligencePromptResponse {
  if (body.byteLength < RESPONSE_PREFIX_BYTES || body.byteLength + 36 > 262_400) {
    throw new NativeHostBridgeError("malformed");
  }
  const reader = new BodyReader(body);
  const outcome = reader.uint8();
  const usagePresent = reader.uint8();
  const inputTokens = reader.uint64();
  const outputTokens = reader.uint64();
  if (usagePresent !== 0 && usagePresent !== 1 || outcome < 1 || outcome > 5) {
    throw new NativeHostBridgeError("protocol");
  }
  const textBytes = body.slice(RESPONSE_PREFIX_BYTES);
  const text = textBytes.byteLength === 0 ? "" : strictDecode(textBytes, MAX_TEXT_BYTES);
  const mapped = ([undefined, "COMPLETED", "PROVIDER_UNAVAILABLE", "RATE_LIMITED", "DEADLINE_EXCEEDED", "INTERNAL"] as const)[outcome] as IntelligencePromptOutcome | undefined;
  if (mapped === undefined) throw new NativeHostBridgeError("protocol");
  if (mapped === "COMPLETED" && text.length === 0 || mapped !== "COMPLETED" && text.length !== 0) {
    throw new NativeHostBridgeError("protocol");
  }
  if (mapped === "COMPLETED") {
    return usagePresent === 1 ? { outcome: mapped, inputTokens, outputTokens, text } : { outcome: mapped, text };
  }
  return usagePresent === 1 ? { outcome: mapped, inputTokens, outputTokens } : { outcome: mapped };
}

export class NativeHostIntelligenceBridge {
  constructor(readonly transport: NativeHostIntelligenceTransport) {}

  async availability(): Promise<IntelligenceAvailability> {
    const body = await this.transport.controlRequest(
      NativeHostBridgeOperation.INTELLIGENCE_AVAILABILITY, new Uint8Array(),
    );
    const states = [undefined, "AVAILABLE", "PROVIDER_UNAVAILABLE", "DEVICE_NOT_ELIGIBLE", "NOT_ENABLED", "MODEL_NOT_READY"] as const;
    const state = body[0] === undefined ? undefined : states[body[0]];
    if (body.byteLength !== 1 || state === undefined) {
      throw new NativeHostBridgeError("protocol");
    }
    return state;
  }

  async prompt(request: IntelligencePromptRequest): Promise<IntelligencePromptResponse> {
    return decodeIntelligencePromptResponse(await this.transport.controlRequest(
      NativeHostBridgeOperation.INTELLIGENCE_PROMPT,
      encodeIntelligencePromptRequest(request),
    ));
  }
}

function strictUtf8(value: string, maximumBytes: number, nonEmpty: boolean): Uint8Array {
  const encoded = new TextEncoder().encode(value);
  if ((nonEmpty && encoded.byteLength === 0) || encoded.byteLength > maximumBytes || strictDecode(encoded, maximumBytes) !== value) {
    throw new NativeHostBridgeError("malformed");
  }
  return encoded;
}

function strictDecode(value: Uint8Array, maximumBytes: number): string {
  if (value.byteLength > maximumBytes) throw new NativeHostBridgeError("malformed");
  try { return new TextDecoder("utf-8", { fatal: true }).decode(value); }
  catch { throw new NativeHostBridgeError("malformed"); }
}
