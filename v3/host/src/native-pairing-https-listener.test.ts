import type { NativeNoiseSocketData } from "./native-noise-application-routes.ts";
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { NativePairingHTTPSListener, pairingSocketChannel } from "./native-pairing-https-listener.ts";
import { HealthState } from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
import type { PairingHTTPHandler } from "./pairing-http-handler.ts";

describe("native pairing HTTPS listener", () => {
  test("derives channel identity only from valid socket peer metadata", () => {
    expect(pairingSocketChannel({ address: "192.0.2.5", port: 443 })).toBe("https:[192.0.2.5]");
    expect(pairingSocketChannel({ address: "2001:db8::5", port: 65535 })).toBe("https:[2001:db8::5]");
    expect(pairingSocketChannel(null)).toBeUndefined();
    expect(pairingSocketChannel({ address: "not-an-ip", port: 443 })).toBeUndefined();
    expect(pairingSocketChannel({ address: "192.0.2.5", port: 0 })).toBeUndefined();
    expect(pairingSocketChannel({ address: "192.0.2.5", port: 65536 })).toBeUndefined();
  });

  test("missing configuration leaves the coordination caller alive", () => {
    const directory = join(tmpdir(), `spaces-pairing-listener-missing-${crypto.randomUUID()}`); mkdirSync(directory, 0o700);
    let unavailable = 0;
    const listener = new NativePairingHTTPSListener({ runtimeDirectory: directory, createHandler: () => { throw new Error("must not create handler"); }, unavailable: () => { unavailable++; } });
    try { listener.start(); expect(listener.running).toBe(false); expect(unavailable).toBe(0); expect(listener.health()).toBeUndefined(); }
    finally { listener.stop(); rmSync(directory, { recursive: true, force: true }); }
  });

  test("malformed configuration reports unavailable without throwing into Host startup", () => {
    const directory = join(tmpdir(), `spaces-pairing-listener-invalid-${crypto.randomUUID()}`); mkdirSync(directory, 0o700);
    writeFileSync(join(directory, "pairing-https.v1.json"), "{}", { mode: 0o600 }); chmodSync(join(directory, "pairing-https.v1.json"), 0o600);
    let unavailable = 0;
    const listener = new NativePairingHTTPSListener({ runtimeDirectory: directory, createHandler: () => { throw new Error("must not create handler"); }, unavailable: () => { unavailable++; } });
    try { expect(() => listener.start()).not.toThrow(); expect(listener.running).toBe(false); expect(unavailable).toBe(1); listener.start(); expect(unavailable).toBe(1);
      expect(listener.health()).toEqual({ subsystemRef: "host.pairing", state: HealthState.UNAVAILABLE, diagnosticRef: "pairing.configuration_unavailable" }); }
    finally { listener.stop(); rmSync(directory, { recursive: true, force: true }); }
  });

  test("binds configured TLS endpoint, derives request channel, and force-stops", async () => {
    const config = { address: "192.0.2.12", port: 8443, origin: "https://host.example.test:8443", certificate: Uint8Array.of(1, 2), privateKey: Uint8Array.of(3, 4) };
    let captured: Bun.Serve.Options<NativeNoiseSocketData> | undefined; let stopped: boolean | undefined;
    let peer: { address: string; port: number } | null = { address: "192.0.2.13", port: 4321 };
    const server = { requestIP: () => peer, stop: (force: boolean) => { stopped = force; } } as unknown as Bun.Server<NativeNoiseSocketData>;
    const channels: string[] = [];
    const listener = new NativePairingHTTPSListener({ runtimeDirectory: "/tmp/unused", loadConfiguration: () => config,
      serve: options => { captured = options; return server; },
      createHandler: () => ({ handle: async (_request: Request, channel: string) => { channels.push(channel); return new Response("ok"); } } as PairingHTTPHandler), unavailable: () => { throw new Error("unexpected unavailable"); } });
    try {
      listener.start(); expect(listener.running).toBe(true); expect(captured?.hostname).toBe(config.address); expect(captured?.port).toBe(config.port);
      expect(listener.health()).toEqual({ subsystemRef: "host.pairing", state: HealthState.HEALTHY });
      expect(captured?.tls).toEqual({ cert: config.certificate, key: config.privateKey }); expect(captured?.maxRequestBodySize).toBe(32 * 1024);
      const fetch = captured?.fetch; if (fetch === undefined) throw new Error("listener fetch missing");
      const invoke = async (request: Request): Promise<Response> => {
        const response = await fetch.call(server, request, server);
        if (!(response instanceof Response)) throw new Error("listener response missing");
        return response;
      };
      expect((await invoke(new Request("https://host.example.test:8443/pairing/claim"))).status).toBe(200); expect(channels).toEqual(["https:[192.0.2.13]"]);
      peer = null; expect((await invoke(new Request("https://host.example.test:8443/pairing/claim"))).status).toBe(400);
      listener.stop(); expect(stopped).toBe(true); expect(listener.running).toBe(false); expect((await invoke(new Request("https://host.example.test:8443/pairing/claim"))).status).toBe(503);
      expect(listener.health()).toEqual({ subsystemRef: "host.pairing", state: HealthState.UNAVAILABLE, diagnosticRef: "pairing.listener_unavailable" });
    } finally { listener.stop(); }
  });

});
