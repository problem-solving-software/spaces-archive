import { create, createRegistry, fromJsonString, toJsonString } from "@bufbuild/protobuf";
import type { Any } from "@bufbuild/protobuf/wkt";

import type { Frame } from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
import { FrameSchema } from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
import { RequestSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import type { PublicSigningKey } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { spacesV1FileDescriptors } from "../../sdk/ts/src/descriptor-registry.ts";
import { gate3aTestPrivateKey } from "../../shared/ts/gate3a-test-key.ts";
import {
  signedTransportClientHello,
  transportTestTimestamp,
  transportTestUid,
} from "./transport-test-fixture.ts";

const registry = createRegistry(...spacesV1FileDescriptors);

/** A streamed Frame that is not an RPC response to an outstanding Request. */
export type AsyncFrame = Frame;

/**
 * Correlation- and type-aware Frame inbox.
 *
 * Asynchronous stream events, pings, and errors interleave freely with RPC
 * responses on one socket, so responses are routed by `request_uid` into their
 * own waiter and never consume an async Frame — and vice versa. Nothing here
 * assumes Host completion order.
 */
export class FrameInbox {
  readonly #asyncQueued: Frame[] = [];
  readonly #asyncWaiting: Array<{
    readonly resolve: (frame: Frame) => void;
    readonly reject: (error: Error) => void;
  }> = [];
  readonly #responses = new Map<string, Frame>();
  readonly #responseWaiting = new Map<string, {
    readonly resolve: (frame: Frame) => void;
    readonly reject: (error: Error) => void;
  }>();

  constructor(socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") throw new Error("unexpected binary frame");
      this.#accept(fromJsonString(FrameSchema, event.data, { registry }));
    });
  }

  #accept(frame: Frame): void {
    if (frame.kind.case === "response") {
      const requestUid = frame.kind.value.requestUid;
      const waiter = this.#responseWaiting.get(requestUid);
      if (waiter === undefined) this.#responses.set(requestUid, frame);
      else {
        this.#responseWaiting.delete(requestUid);
        waiter.resolve(frame);
      }
      return;
    }
    const waiter = this.#asyncWaiting.shift();
    if (waiter === undefined) this.#asyncQueued.push(frame);
    else waiter.resolve(frame);
  }

  /** Awaits the next asynchronous (non-response) Frame in Host emission order. */
  next(label = "Host frame", timeoutMs = 5_000): Promise<Frame> {
    const frame = this.#asyncQueued.shift();
    if (frame !== undefined) return Promise.resolve(frame);
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: (nextFrame: Frame) => {
          clearTimeout(timer);
          resolve(nextFrame);
        },
        reject,
      };
      const timer = setTimeout(() => {
        const index = this.#asyncWaiting.indexOf(waiter);
        if (index >= 0) this.#asyncWaiting.splice(index, 1);
        reject(new Error(`timed out waiting for ${label}`));
      }, timeoutMs);
      this.#asyncWaiting.push(waiter);
    });
  }

  /** Awaits the Response correlated to `requestUid`, whatever else interleaves. */
  response(requestUid: string, label: string, timeoutMs = 5_000): Promise<Frame> {
    const frame = this.#responses.get(requestUid);
    if (frame !== undefined) {
      this.#responses.delete(requestUid);
      return Promise.resolve(frame);
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: (nextFrame: Frame) => {
          clearTimeout(timer);
          resolve(nextFrame);
        },
        reject,
      };
      const timer = setTimeout(() => {
        this.#responseWaiting.delete(requestUid);
        reject(new Error(`timed out waiting for ${label}`));
      }, timeoutMs);
      this.#responseWaiting.set(requestUid, waiter);
    });
  }

  /**
   * Awaits the first queued async Frame matching `predicate`, buffering the
   * ones that do not match so no caller depends on relative completion order
   * between independent asynchronous producers.
   */
  async nextMatching(
    predicate: (frame: Frame) => boolean,
    label: string,
    timeoutMs = 5_000,
  ): Promise<Frame> {
    const skipped: Frame[] = [];
    const deadline = Date.now() + timeoutMs;
    try {
      for (;;) {
        const index = this.#asyncQueued.findIndex(predicate);
        if (index >= 0) return this.#asyncQueued.splice(index, 1)[0]!;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`timed out waiting for ${label}`);
        const frame = await this.next(label, remaining);
        if (predicate(frame)) return frame;
        skipped.push(frame);
      }
    } finally {
      this.#asyncQueued.unshift(...skipped);
    }
  }
}

let nextInbound = 1;

export function encodeFrame(kind: Frame["kind"]): string {
  const value = nextInbound++;
  return toJsonString(FrameSchema, create(FrameSchema, {
    frameUid: transportTestUid("frm", value),
    sentAt: transportTestTimestamp(BigInt(value)),
    kind,
  }), { registry });
}

export interface GateSession {
  readonly socket: WebSocket;
  readonly inbox: FrameInbox;
  readonly hostUID: string;
}

export async function connect(
  url: string,
  principalPublicKey?: PublicSigningKey,
): Promise<GateSession> {
  const socket = new WebSocket(url, "spaces.v1");
  const inbox = new FrameInbox(socket);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("WebSocket open failed")), {
      once: true,
    });
  });
  const hello = await inbox.next("ServerHello");
  if (hello.kind.case !== "serverHello") throw new Error("ServerHello was not first");
  const hostUID = hello.kind.value.hostUid;
  socket.send(encodeFrame({
    case: "clientHello",
    value: signedTransportClientHello(
      hello.kind.value,
      gate3aTestPrivateKey,
      undefined,
      {
        includeAsks: true,
        includeBinary: false,
        ...(principalPublicKey === undefined ? {} : { principalPublicKey }),
      },
    ),
  }));
  const welcome = await inbox.next("Welcome");
  if (welcome.kind.case !== "welcome") {
    const detail = welcome.kind.case === "error"
      ? `${welcome.kind.value.code}: ${welcome.kind.value.message}`
      : welcome.kind.case;
    throw new Error(`authentication failed (${detail})`);
  }
  return { socket, inbox, hostUID };
}

export async function request(
  socket: WebSocket,
  inbox: FrameInbox,
  method: string,
  payload: Any,
): Promise<Any> {
  const requestUid = transportTestUid("req", nextInbound + 200);
  const pending = inbox.response(requestUid, `${method} response`);
  socket.send(encodeFrame({
    case: "request",
    value: create(RequestSchema, { requestUid, method, payload }),
  }));
  const frame = await pending;
  if (
    frame.kind.case !== "response" ||
    frame.kind.value.requestUid !== requestUid ||
    frame.kind.value.result.case !== "payload"
  ) {
    const detail = frame.kind.case === "response" &&
        frame.kind.value.result.case === "error"
      ? `${frame.kind.value.result.value.code}: ${frame.kind.value.result.value.message}`
      : frame.kind.case;
    throw new Error(`${method} did not return a typed success response (${detail})`);
  }
  return frame.kind.value.result.value;
}

export function close(socket: WebSocket): Promise<void> {
  return new Promise((resolve) => {
    socket.addEventListener("close", () => resolve(), { once: true });
    socket.close(1000, "acceptance complete");
  });
}
