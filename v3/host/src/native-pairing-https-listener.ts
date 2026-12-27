import { isIP } from "node:net";
import { loadNativePairingListenerConfiguration } from "./native-pairing-listener-configuration.ts";
import type { PairingHTTPHandler } from "./pairing-http-handler.ts";
import { HealthState } from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
import type { HostHealthReading } from "./host-router.ts";
import type { NativeNoiseApplicationRoutes, NativeNoiseSocketData } from "./native-noise-application-routes.ts";

/** Optional phone admission transport. A failure never disables the coordination Host. */
export class NativePairingHTTPSListener {
  #server: Bun.Server<NativeNoiseSocketData> | undefined;
  #application: NativeNoiseApplicationRoutes | undefined;
  #stopped = false;
  #started = false;
  #configured = false;
  #configurationFailed = false;

  constructor(private readonly options: {
    runtimeDirectory: string;
    createHandler: (origin: string) => PairingHTTPHandler;
    createApplication?: (origin: string) => NativeNoiseApplicationRoutes;
    unavailable: () => void;
    loadConfiguration?: typeof loadNativePairingListenerConfiguration;
    serve?: (options: Bun.Serve.Options<NativeNoiseSocketData>) => Bun.Server<NativeNoiseSocketData>;
  }) {}

  get running(): boolean { return this.#server !== undefined && !this.#stopped; }

  health(): HostHealthReading | undefined {
    if (!this.#configured && !this.#configurationFailed) return undefined;
    return this.running ? { subsystemRef: "host.pairing", state: HealthState.HEALTHY }
      : { subsystemRef: "host.pairing", state: HealthState.UNAVAILABLE,
        diagnosticRef: this.#configurationFailed ? "pairing.configuration_unavailable" : "pairing.listener_unavailable" };
  }

  start(): void {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    try {
      let config;
      try { config = (this.options.loadConfiguration ?? loadNativePairingListenerConfiguration)(this.options.runtimeDirectory); }
      catch { this.#configurationFailed = true; throw new Error("pairing configuration unavailable"); }
      if (!config) return;
      this.#configured = true;
      const handler = this.options.createHandler(config.origin);
      const application = this.options.createApplication?.(config.origin);
      this.#application = application;
      this.#server = (this.options.serve ?? Bun.serve<NativeNoiseSocketData>)({
        hostname: config.address, port: config.port,
        tls: { cert: config.certificate, key: config.privateKey },
        maxRequestBodySize: 32 * 1024, idleTimeout: 10,
        websocket: application?.websocket ?? { message: socket => socket.close(1008, 'application route disabled') },
        fetch: (request, server) => {
          if (!this.running) return new Response(null, { status: 503 });
          const channel = pairingSocketChannel(server.requestIP(request));
          if (!channel) return new Response(null, { status: 400 });
          if (application && new URL(request.url).pathname.startsWith('/connection/')) return application.upgrade(request, server);
          return handler.handle(request, channel);
        },
        error: () => new Response(null, { status: 500 }),
      });
    } catch {
      this.stop();
      this.options.unavailable();
    }
  }

  stop(): void {
    this.#stopped = true;
    this.#application?.stop(); this.#application = undefined;
    const server = this.#server;
    this.#server = undefined;
    if (server) void server.stop(true);
  }
}

/** Socket metadata only: forwarded headers can never select claim channel custody. */
export function pairingSocketChannel(peer: { address: string; port: number } | null): string | undefined {
  if (!peer || isIP(peer.address) === 0 || !Number.isInteger(peer.port) || peer.port < 1 || peer.port > 65535) return undefined;
  // Keep the limiter stable when the same phone opens a new TCP connection.
  const channel = `https:[${peer.address}]`;
  return channel.length <= 128 ? channel : undefined;
}
