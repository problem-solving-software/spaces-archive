import { fromJsonString, toJsonString } from "@bufbuild/protobuf";
import { SubmitPairingClaimRequestSchema, SubmitPairingClaimResponseSchema,
  FinalizePairingRequestSchema, FinalizePairingResponseSchema,
  type SubmitPairingClaimRequest, type SubmitPairingClaimResponse,
  type FinalizePairingRequest, type FinalizePairingResponse,
} from "../../sdk/ts/src/gen/spaces/v1/pairing_service_pb.ts";

/** Dedicated pre-auth admission only. Constructing this handler never starts a listener.
 * The listener owns TLS, explicit tunnel binding, native readiness and channel identity.
 * Callbacks synchronously enter the existing durable cryptographic/admission boundary.
 */
export class PairingHTTPHandler {
  readonly #origin: string;
  readonly #clock: () => number;
  #active = 0;
  #windowStart = 0;
  #attempts = 0;
  #lastTime = 0;
  constructor(private readonly options: {
    origin: string;
    submit: (request: SubmitPairingClaimRequest, channelRef: string) => SubmitPairingClaimResponse | Promise<SubmitPairingClaimResponse>;
    finalize: (request: FinalizePairingRequest) => FinalizePairingResponse;
    clock?: () => number;
  }) {
    const url = new URL(options.origin);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
      throw new Error("invalid pairing origin");
    }
    this.#origin = url.origin;
    this.#clock = options.clock ?? (() => performance.now());
  }

  async handle(request: Request, channelRef: string): Promise<Response> {
    if (!channelRef || channelRef.length > 128) return refuse(400);
    if (!this.#admit()) return refuse(429);
    this.#active++;
    try {
      const url = new URL(request.url);
      const claim = url.pathname === "/pairing/claim";
      if (url.origin !== this.#origin || url.search || url.hash || url.username || url.password ||
          (!claim && url.pathname !== "/pairing/finalize")) return refuse(404);
      if (request.method !== "POST") return refuse(405);
      if (request.headers.has("origin") || request.headers.has("content-encoding") ||
          request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return refuse(400);
      const text = await readBody(request, claim ? 32 * 1024 : 4 * 1024);
      if (request.signal.aborted) return refuse(408);
      const decoding = { ignoreUnknownFields: false, recursionLimit: 32 };
      // Decode original text directly through the protobuf-aware parser, never JSON.parse first.
      const output = claim
        ? toJsonString(SubmitPairingClaimResponseSchema,
          await this.options.submit(fromJsonString(SubmitPairingClaimRequestSchema, text, decoding), channelRef))
        : toJsonString(FinalizePairingResponseSchema,
          this.options.finalize(fromJsonString(FinalizePairingRequestSchema, text, decoding)));
      if (request.signal.aborted) return refuse(408);
      if (new TextEncoder().encode(output).byteLength > (claim ? 64 * 1024 : 32 * 1024)) return refuse(500);
      return new Response(output, { status: 200, headers: headers() });
    } catch (error) {
      return refuse(error instanceof BodyRefusal ? error.status : 400);
    } finally { this.#active--; }
  }

  #admit(): boolean {
    const now = this.#clock();
    if (!Number.isFinite(now) || now < this.#lastTime) return false;
    this.#lastTime = now;
    if (now - this.#windowStart >= 60_000) { this.#windowStart = now; this.#attempts = 0; }
    if (this.#attempts >= 120 || this.#active >= 8) return false;
    this.#attempts++;
    return true;
  }
}

class BodyRefusal extends Error { constructor(readonly status: number) { super("pairing body refused"); } }
function headers(): Record<string, string> {
  return { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" };
}
function refuse(status: number): Response { return new Response(null, { status, headers: headers() }); }

async function readBody(request: Request, limit: number): Promise<string> {
  if (request.signal.aborted) throw new BodyRefusal(408);
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) throw new BodyRefusal(413);
  const reader = request.body?.getReader();
  if (!reader) return "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const ended = new Promise<never>((_, reject) => {
    onAbort = () => reject(new BodyRefusal(408));
    request.signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(onAbort, 5_000);
  });
  try {
    const chunks: Uint8Array[] = [];
    let size = 0, reads = 0;
    while (true) {
      const next = await Promise.race([reader.read(), ended]);
      if (next.done) break;
      // Bound reader overhead too; zero-byte chunks must not allocate indefinitely.
      if (++reads > limit) throw new BodyRefusal(413);
      size += next.value.byteLength;
      if (size > limit) throw new BodyRefusal(413);
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) request.signal.removeEventListener("abort", onAbort);
    void reader.cancel().catch(() => {});
  }
}
