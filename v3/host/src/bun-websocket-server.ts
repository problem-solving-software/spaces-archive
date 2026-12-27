import type { DurableHostRouter } from "./host-router.ts";
import {
  offeredSpacesV1Subprotocol,
  ProtoJsonHostSession,
  spacesV1UpgradeRequiredResponse,
} from "./proto-json-transport.ts";
import { hostListenerBindError } from "./host-listener-bind-error.ts";

interface SpacesWebSocketData {
  session?: ProtoJsonHostSession;
}

export interface SpacesWebSocketServerConfiguration {
  readonly router: DurableHostRouter;
  readonly frameUid: () => string;
  readonly port?: number;
  readonly hardMaxPayloadBytes?: number;
  readonly aggregateQueueBytes?: number;
  readonly reconciliationIntervalMilliseconds?: number;
}

export function serveSpacesWebSocket(
  configuration: SpacesWebSocketServerConfiguration,
) {
  const hardMaxPayloadBytes = configuration.hardMaxPayloadBytes ?? 8 * 1_048_576;
  const aggregateQueueBytes = configuration.aggregateQueueBytes ?? 8 * 1_048_576;
  if (
    !Number.isSafeInteger(hardMaxPayloadBytes) || hardMaxPayloadBytes < 1 ||
    !Number.isSafeInteger(aggregateQueueBytes) || aggregateQueueBytes < 1
  ) {
    throw new TypeError("WebSocket hard limits must be positive integers");
  }

  try {
    return Bun.serve<SpacesWebSocketData>({
    hostname: "127.0.0.1",
    port: configuration.port ?? 0,
    fetch(request, server) {
      if (!offeredSpacesV1Subprotocol(request.headers.get("Sec-WebSocket-Protocol"))) {
        return spacesV1UpgradeRequiredResponse();
      }
      const upgraded = server.upgrade(request, {
        data: {},
        headers: { "Sec-WebSocket-Protocol": "spaces.v1" },
      });
      return upgraded ? undefined : new Response("WebSocket upgrade failed\n", { status: 400 });
    },
    websocket: {
      open(socket) {
        socket.binaryType = "uint8array";
        socket.data.session = new ProtoJsonHostSession({
          router: configuration.router,
          origin: "loopback",
          frameUid: configuration.frameUid,
          aggregateQueueBytes,
          socket: {
            sendText: (text) => socket.sendText(text),
            sendBinary: (bytes) => socket.sendBinary(bytes),
            getBufferedAmount: () => socket.getBufferedAmount(),
            close: (code, reason) => socket.close(code, reason),
          },
          ...(configuration.reconciliationIntervalMilliseconds === undefined
            ? {}
            : {
              reconciliationIntervalMilliseconds:
                configuration.reconciliationIntervalMilliseconds,
            }),
        });
      },
      message(socket, message) {
        if (typeof message === "string") {
          socket.data.session?.receiveText(message);
        } else {
          socket.data.session?.receiveBinary(new Uint8Array(message));
        }
      },
      drain(socket) {
        socket.data.session?.drain();
      },
      close(socket) {
        socket.data.session?.socketClosed();
        delete socket.data.session;
      },
      backpressureLimit: aggregateQueueBytes,
      closeOnBackpressureLimit: false,
      maxPayloadLength: hardMaxPayloadBytes,
      perMessageDeflate: false,
      sendPings: false,
    },
    });
  } catch (error) {
    throw hostListenerBindError(error);
  }
}
