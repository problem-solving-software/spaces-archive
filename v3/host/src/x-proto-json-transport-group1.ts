

import type {
  Request,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";

import type {
  DurableHostConnection,
  RoutedRequest,
} from "./host-router.ts";

import {
  PROTOCOL,
} from "./x-proto-json-transport-misc.ts";

export type RequestDispatcher = (
  connection: DurableHostConnection,
  request: Request,
  signal: AbortSignal,
) => RoutedRequest | Promise<RoutedRequest>;

export function offeredSpacesV1Subprotocol(header: string | null): boolean {
  return header?.split(",").some((token) => token.trim() === PROTOCOL) ?? false;
}

export function spacesV1UpgradeRequiredResponse(): globalThis.Response {
  return new globalThis.Response(`Supported WebSocket subprotocol: ${PROTOCOL}\n`, {
    status: 426,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}
