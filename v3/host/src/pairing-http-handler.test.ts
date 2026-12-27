import { describe, expect, test } from "bun:test";
import { create, fromJsonString, toJsonString } from "@bufbuild/protobuf";
import { FinalizePairingResponseSchema, SubmitPairingClaimRequestSchema, SubmitPairingClaimResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_service_pb.ts";
import { PairingHTTPHandler } from "./pairing-http-handler.ts";

const origin = "https://example.invalid";
const claim = create(SubmitPairingClaimRequestSchema, { pairingCeremonyUid: "prc_018f1e2d3c4b7a698887766554433221", claimToken: new Uint8Array(16).fill(7) });

function request(path: string, init: RequestInit = {}): Request {
  return new Request(`${origin}${path}`, { method: "POST", ...init });
}

describe("pairing HTTPS handler", () => {
  test("round trips typed callbacks and preserves channel reference", async () => {
    const channels: string[] = [];
    const handler = new PairingHTTPHandler({ origin, submit: (input, channel) => { expect(input.pairingCeremonyUid).toBe(claim.pairingCeremonyUid); channels.push(channel); return create(SubmitPairingClaimResponseSchema); }, finalize: input => { expect(input.pairingCeremonyUid).toBe(""); return create(FinalizePairingResponseSchema); } });
    const response = await handler.handle(request("/pairing/claim", { body: toJsonString(SubmitPairingClaimRequestSchema, claim), headers: { "content-type": "application/json" } }), "channel-1");
    expect(response.status).toBe(200); expect(response.headers.get("content-type")).toContain("application/json");
    expect(channels).toEqual(["channel-1"]);
    expect(fromJsonString(SubmitPairingClaimResponseSchema, await response.text())).toEqual(create(SubmitPairingClaimResponseSchema));
    const finalized = await handler.handle(request("/pairing/finalize", { body: "{}", headers: { "content-type": "application/json" } }), "channel-1");
    expect(finalized.status).toBe(200);
    expect(fromJsonString(FinalizePairingResponseSchema, await finalized.text())).toEqual(create(FinalizePairingResponseSchema));
  });

  test("rejects malformed or unknown JSON before callback", async () => {
    let calls = 0; const handler = new PairingHTTPHandler({ origin, submit: () => { calls++; return create(SubmitPairingClaimResponseSchema); }, finalize: () => create(FinalizePairingResponseSchema) });
    for (const body of ["{", '{"unknown_field":true}']) {
      const response = await handler.handle(request("/pairing/claim", { body, headers: { "content-type": "application/json" } }), "c");
      expect(response.status).toBe(400); expect(await response.text()).toBe("");
    }
    expect(calls).toBe(0);
  });

  test("rejects oversized bodies before callback and rejects route policy", async () => {
    let calls = 0; const handler = new PairingHTTPHandler({ origin, submit: () => { calls++; return create(SubmitPairingClaimResponseSchema); }, finalize: () => create(FinalizePairingResponseSchema) });
    const oversized = await handler.handle(request("/pairing/claim", { body: "x".repeat(32 * 1024 + 1), headers: { "content-type": "application/json" } }), "c");
    expect(oversized.status).toBe(413); expect(calls).toBe(0);
    const refused: Array<[Request, number]> = [
      [request("/pairing/other"), 404], [new Request(`${origin}/pairing/claim`, { method: "GET" }), 405],
      [new Request("https://other.invalid/pairing/claim", { method: "POST" }), 404],
      [request("/pairing/claim", { headers: { "content-type": "application/json", Origin: origin }, body: "{}" }), 400],
    ];
    for (const [input, status] of refused) expect((await handler.handle(input, "c")).status).toBe(status);
    expect(calls).toBe(0);
  });

  test("maps callback failure to empty generic bad request", async () => {
    const handler = new PairingHTTPHandler({ origin, submit: () => { throw new Error("secret"); }, finalize: () => create(FinalizePairingResponseSchema) });
    const response = await handler.handle(request("/pairing/claim", { body: "{}", headers: { "content-type": "application/json" } }), "c");
    expect(response.status).toBe(400); expect(await response.text()).toBe("");
  });
});

test("bounds active uploads and cancellation never reaches dispatch", async () => {
  let calls = 0;
  const handler = new PairingHTTPHandler({ origin,
    submit: () => { calls++; return create(SubmitPairingClaimResponseSchema); },
    finalize: () => create(FinalizePairingResponseSchema) });
  const controllers = Array.from({ length: 8 }, () => new AbortController());
  const pending = controllers.map(controller => handler.handle(request("/pairing/claim", {
    body: new ReadableStream<Uint8Array>(), signal: controller.signal, headers: { "content-type": "application/json" },
  }), "transport-channel"));
  expect((await handler.handle(request("/pairing/claim"), "transport-channel")).status).toBe(429);
  controllers.forEach(controller => controller.abort());
  expect((await Promise.all(pending)).map(response => response.status)).toEqual(Array(8).fill(408));
  expect(calls).toBe(0);
  expect((await handler.handle(request("/pairing/claim", { body: "{}", headers: { "content-type": "application/json" } }), "transport-channel")).status).toBe(200);
  expect(calls).toBe(1);
});

test("aggregate attempts expire by monotonic minute and rollback refuses", async () => {
  let now = 0;
  const handler = new PairingHTTPHandler({ origin, clock: () => now,
    submit: () => create(SubmitPairingClaimResponseSchema), finalize: () => create(FinalizePairingResponseSchema) });
  for (let index = 0; index < 120; index++) expect((await handler.handle(request("/wrong"), "channel")).status).toBe(404);
  expect((await handler.handle(request("/wrong"), "channel")).status).toBe(429);
  now = 60_000;
  expect((await handler.handle(request("/wrong"), "channel")).status).toBe(404);
  now--;
  expect((await handler.handle(request("/wrong"), "channel")).status).toBe(429);
});

test("empty streamed chunks cannot bypass the bounded reader budget", async () => {
  let calls = 0;
  const handler = new PairingHTTPHandler({ origin,
    submit: () => { calls++; return create(SubmitPairingClaimResponseSchema); },
    finalize: () => { calls++; return create(FinalizePairingResponseSchema); } });
  const body = new ReadableStream<Uint8Array>({ start(controller) {
    for (let index = 0; index <= 4 * 1024; index++) controller.enqueue(new Uint8Array());
    controller.enqueue(new TextEncoder().encode("{}")); controller.close();
  } });
  const result = await handler.handle(request("/pairing/finalize", { body, headers: { "content-type": "application/json" } }), "channel");
  expect(result.status).toBe(413); expect(calls).toBe(0);
});

test("stalled body expires without durable dispatch", async () => {
  let calls = 0;
  const handler = new PairingHTTPHandler({ origin,
    submit: () => { calls++; return create(SubmitPairingClaimResponseSchema); },
    finalize: () => create(FinalizePairingResponseSchema) });
  const response = await handler.handle(request("/pairing/claim", {
    body: new ReadableStream<Uint8Array>(), headers: { "content-type": "application/json" },
  }), "channel");
  expect(response.status).toBe(408); expect(calls).toBe(0);
}, 10_000);


test("aborting during native transcript binding cannot return a successful claim", async () => {
  const entered = Promise.withResolvers<void>();
  const bound = Promise.withResolvers<ReturnType<typeof create<typeof SubmitPairingClaimResponseSchema>>>();
  const handler = new PairingHTTPHandler({ origin,
    submit: async () => { entered.resolve(); return await bound.promise; },
    finalize: () => create(FinalizePairingResponseSchema) });
  const controller = new AbortController();
  const response = handler.handle(request("/pairing/claim", { body: "{}", signal: controller.signal,
    headers: { "content-type": "application/json" } }), "transport-channel");
  await entered.promise;
  controller.abort();
  bound.resolve(create(SubmitPairingClaimResponseSchema));
  const result = await response;
  expect(result.status).toBe(408);
  expect(await result.text()).toBe("");
});
