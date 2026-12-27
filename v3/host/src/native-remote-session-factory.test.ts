import { expect, test } from "bun:test";
import { fromJsonString } from "@bufbuild/protobuf";
import { FrameSchema } from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
import { createNativeRemoteSessionFactory } from "./native-remote-session-factory.ts";
import { createTransportTestFixture, transportTestUid } from "./transport-test-fixture.ts";

function socket() {
  const text: string[] = [];
  const closes: Array<{ code: number; reason: string }> = [];
  return {
    text,
    closes,
    sendText(value: string) { text.push(value); return 1; },
    sendBinary() { return 1; },
    getBufferedAmount() { return 0; },
    close(code: number, reason: string) { closes.push({ code, reason }); },
  };
}

function rejectingSocket() {
  const value = socket();
  value.sendText = () => 0;
  return value;
}

test("native remote factory prepares a 65,519-byte non-loopback session", () => {
  const fixture = createTransportTestFixture();
  const factory = createNativeRemoteSessionFactory();
  const first = socket();
  try {
    factory.bind(fixture.router, () => transportTestUid("frm", 90_001));
    const session = factory.create(first);
    expect(first.text).toHaveLength(1);
    const frame = fromJsonString(FrameSchema, first.text[0]!);
    expect(frame.kind.case).toBe("serverHello");
    if (frame.kind.case === "serverHello") expect(frame.kind.value.limits?.maxFrameBytes).toBe(65_519);
    session.socketClosed();
    expect(first.closes).toHaveLength(0);
  } finally {
    factory.close();
    fixture.cleanup();
  }
});

test("native remote factory closes active carriers and clears its binding", () => {
  const fixture = createTransportTestFixture();
  const factory = createNativeRemoteSessionFactory();
  const first = socket();
  const second = socket();
  try {
    factory.bind(fixture.router, () => transportTestUid("frm", 90_002));
    factory.create(first);
    factory.create(second);
    factory.close();
    expect(first.closes).toEqual([{ code: 1001, reason: "native remote sessions closed" }]);
    expect(second.closes).toEqual([{ code: 1001, reason: "native remote sessions closed" }]);
    expect(() => factory.create(socket())).toThrow(TypeError);
  } finally {
    factory.close();
    fixture.cleanup();
  }
});

test("factory closes the router connection when the carrier closes during construction", () => {
  const fixture = createTransportTestFixture();
  const factory = createNativeRemoteSessionFactory();
  try {
    factory.bind(fixture.router, () => transportTestUid("frm", 90_003));
    expect(() => factory.create(rejectingSocket())).toThrow("closed during session creation");
    factory.close();
  } finally {
    fixture.cleanup();
  }
});
