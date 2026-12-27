import { create } from "@bufbuild/protobuf";
import { describe, expect, test } from "bun:test";
import {
  ClientKeyPurpose,
  ClientKind,
  ClientSchema,
  PurposeBoundEncryptionKeySchema,
} from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { NativeNoiseApplicationRoutes, type NativeNoiseSocketData } from "./native-noise-application-routes.ts";

const origin = "http://127.0.0.1:43127";
const hostUid = "host_0192f1d0000070008000000000000001";
const clientUid = "clt_0192f1d0000070008000000000000002";

function client() {
  return create(ClientSchema, {
    clientUid,
    hostUid,
    displayName: "test phone",
    platformRef: "test",
    kind: ClientKind.IPHONE,
    pairingTranscriptSha256: new Uint8Array(32).fill(7),
    encryptionKeys: [create(PurposeBoundEncryptionKeySchema, {
      suiteRef: "Noise_XX_25519_ChaChaPoly_SHA256",
      publicKey: new Uint8Array(32).fill(9),
      purpose: ClientKeyPurpose.NOISE_STATIC,
      fingerprintSha256: new Uint8Array(32).fill(8),
    })],
  });
}

function harness() {
  const upgraded: Array<{ request: Request; data: NativeNoiseSocketData }> = [];
  const server = {
    upgrade(request: Request, options: { data: NativeNoiseSocketData }) {
      upgraded.push({ request, data: options.data });
      return true;
    },
  };
  const native = {} as ConstructorParameters<typeof NativeNoiseApplicationRoutes>[0]["native"];
  const routes = new NativeNoiseApplicationRoutes({
    origin,
    client: uid => uid === clientUid ? client() : undefined,
    native,
    createInner: () => ({ receiveText: async () => {}, socketClosed: () => {} }),
  });
  return { routes, server, upgraded };
}

function request(path = `/connection/${clientUid}/noise`, headers: Record<string, string> = {}) {
  return new Request(`${origin}${path}`, {
    method: "GET",
    headers: { upgrade: "websocket", ...headers },
  });
}

describe("native direct Noise route admission", () => {
  test.each([
    ["wrong origin", new Request(`http://localhost:43127/connection/${clientUid}/noise`, { method: "GET", headers: { upgrade: "websocket" } })],
    ["wrong path", request("/connection/not-a-client/noise")],
    ["browser origin", request(undefined, { origin })],
    ["subprotocol", request(undefined, { "sec-websocket-protocol": "spaces.v1" })],
    ["unknown client", request("/connection/clt_0192f1d0000070008000000000000003/noise")],
  ])("rejects %s before upgrade", (_name, value) => {
    const { routes, server, upgraded } = harness();
    const response = routes.upgrade(value, server);
    expect(response).toBeInstanceOf(Response);
    expect(response?.status).toBe(_name === "unknown client" ? 404 : 400);
    expect(upgraded).toHaveLength(0);
  });

  test("admits a registered client and reserves a pending upgrade", () => {
    const { routes, server, upgraded } = harness();
    expect(routes.upgrade(request(), server)).toBeUndefined();
    expect(upgraded).toHaveLength(1);
    expect(upgraded[0]?.data.client.clientUid).toBe(clientUid);
    expect(upgraded[0]?.data.reservation).toBe(1);
  });

  test("caps pending reservations at eight and stop releases them", () => {
    const { routes, server } = harness();
    for (let index = 0; index < 8; index += 1) expect(routes.upgrade(request(), server)).toBeUndefined();
    expect(routes.upgrade(request(), server)?.status).toBe(429);
    routes.stop();
    expect(routes.upgrade(request(), server)?.status).toBe(503);
  });

  test("open and close consume the reservation", () => {
    const captured = harness();
    expect(captured.routes.upgrade(request(), captured.server)).toBeUndefined();
    const socket = {
      data: captured.upgraded[0]!.data,
      binaryType: "",
      sendBinary: (_value: Uint8Array) => {},
      getBufferedAmount: () => 0,
      close: (_code?: number, _reason?: string) => {},
    } as never;
    captured.routes.websocket.open?.(socket);
    captured.routes.websocket.close?.(socket, 1000, "test");
    for (let index = 0; index < 8; index += 1) expect(captured.routes.upgrade(request(), captured.server)).toBeUndefined();
  });
});
