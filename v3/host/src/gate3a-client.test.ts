import { expect, test } from "bun:test";
import { create, createRegistry, toJsonString } from "@bufbuild/protobuf";
import { FrameSchema } from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
import {
  ResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import { spacesV1FileDescriptors } from "../../sdk/ts/src/descriptor-registry.ts";
import { FrameInbox } from "./gate3a-client.ts";
import { transportTestTimestamp, transportTestUid } from "./transport-test-fixture.ts";

const registry = createRegistry(...spacesV1FileDescriptors);

/** Minimal socket stand-in that lets a test push exact Host Frame ordering. */
class FakeSocket {
  #listener: ((event: { data: unknown }) => void) | undefined;
  addEventListener(_type: "message", listener: (event: { data: unknown }) => void) {
    this.#listener = listener;
  }
  deliver(json: string): void {
    this.#listener?.({ data: json });
  }
}

type FrameKind = ReturnType<typeof create<typeof FrameSchema>>["kind"];

function frameJson(value: number, kind: FrameKind) {
  return toJsonString(FrameSchema, create(FrameSchema, {
    frameUid: transportTestUid("frm", value),
    sentAt: transportTestTimestamp(BigInt(value)),
    kind,
  }), { registry });
}

function streamEventJson(value: number, seq: bigint): string {
  return frameJson(value, {
    case: "streamEvent",
    value: create(EventEnvelopeSchema, { seq }),
  });
}

function responseJson(value: number, requestUid: string): string {
  return frameJson(value, {
    case: "response",
    value: create(ResponseSchema, { requestUid }),
  });
}

test("a response arriving after async stream frames is not mistaken for them", async () => {
  const socket = new FakeSocket();
  const inbox = new FrameInbox(socket as unknown as WebSocket);
  const requestUid = transportTestUid("req", 4_001);

  const pending = inbox.response(requestUid, "late response");
  // Host emits two async stream events before the RPC response lands.
  socket.deliver(streamEventJson(4_101, 11n));
  socket.deliver(streamEventJson(4_102, 12n));
  socket.deliver(responseJson(4_103, requestUid));

  const response = await pending;
  expect(response.kind.case).toBe("response");

  // The stream events must still be queued in emission order, unconsumed.
  const firstEvent = await inbox.next("first stream event");
  const secondEvent = await inbox.next("second stream event");
  expect(firstEvent.kind.case).toBe("streamEvent");
  expect(secondEvent.kind.case).toBe("streamEvent");
  if (firstEvent.kind.case === "streamEvent") expect(firstEvent.kind.value.seq).toBe(11n);
  if (secondEvent.kind.case === "streamEvent") expect(secondEvent.kind.value.seq).toBe(12n);
});

test("an async stream frame never resolves an outstanding response waiter", async () => {
  const socket = new FakeSocket();
  const inbox = new FrameInbox(socket as unknown as WebSocket);
  const requestUid = transportTestUid("req", 4_002);

  const pending = inbox.response(requestUid, "correlated response", 250);
  socket.deliver(streamEventJson(4_201, 21n));

  await expect(pending).rejects.toThrow("timed out waiting for correlated response");
  const event = await inbox.next("stream event");
  expect(event.kind.case).toBe("streamEvent");
});

test("responses are correlated by request_uid regardless of completion order", async () => {
  const socket = new FakeSocket();
  const inbox = new FrameInbox(socket as unknown as WebSocket);
  const slow = transportTestUid("req", 4_003);
  const fast = transportTestUid("req", 4_004);

  const slowPending = inbox.response(slow, "slow response");
  const fastPending = inbox.response(fast, "fast response");
  // The second request completes first; neither waiter may steal the other.
  socket.deliver(responseJson(4_301, fast));
  socket.deliver(responseJson(4_302, slow));

  const fastFrame = await fastPending;
  const slowFrame = await slowPending;
  if (fastFrame.kind.case !== "response" || slowFrame.kind.case !== "response") {
    throw new Error("expected correlated responses");
  }
  expect(fastFrame.kind.value.requestUid).toBe(fast);
  expect(slowFrame.kind.value.requestUid).toBe(slow);
});

test("nextMatching selects out-of-order async frames without dropping the rest", async () => {
  const socket = new FakeSocket();
  const inbox = new FrameInbox(socket as unknown as WebSocket);
  socket.deliver(streamEventJson(4_401, 31n));
  socket.deliver(streamEventJson(4_402, 32n));

  const selected = await inbox.nextMatching(
    (frame) => frame.kind.case === "streamEvent" && frame.kind.value.seq === 32n,
    "seq 32",
  );
  if (selected.kind.case !== "streamEvent") throw new Error("expected stream event");
  expect(selected.kind.value.seq).toBe(32n);

  // The skipped Frame must remain available in its original position.
  const remaining = await inbox.next("seq 31");
  if (remaining.kind.case !== "streamEvent") throw new Error("expected stream event");
  expect(remaining.kind.value.seq).toBe(31n);
});
