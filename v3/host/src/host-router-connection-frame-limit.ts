import { clone } from "@bufbuild/protobuf";
import type { ServerHello } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { ServerHelloSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import type { HostRouterConfiguration } from "./hrouter-misc.ts";

export function prepareHostRouterConnection(
  configuration: HostRouterConfiguration,
  challenge: () => Uint8Array,
  maximumFrameBytes?: number,
): { readonly configuration: HostRouterConfiguration; readonly hello: ServerHello } {
  const base = configuration.serverHello.limits?.maxFrameBytes;
  if (base === undefined) throw new TypeError("Host ServerHello frame limit is required");
  if (maximumFrameBytes !== undefined &&
      (!Number.isSafeInteger(maximumFrameBytes) || maximumFrameBytes < 1)) {
    throw new TypeError("connection frame limit must be a positive integer");
  }
  const hello = clone(ServerHelloSchema, configuration.serverHello);
  if (maximumFrameBytes !== undefined) hello.limits!.maxFrameBytes = Math.min(base, maximumFrameBytes);
  const authChallenge = challenge();
  if (authChallenge.byteLength < 32) throw new TypeError("Host challenge source returned fewer than 32 bytes");
  hello.authChallenge = authChallenge;
  return {
    configuration: maximumFrameBytes === undefined
      ? configuration
      : { ...configuration, serverHello: clone(ServerHelloSchema, hello) },
    hello,
  };
}
