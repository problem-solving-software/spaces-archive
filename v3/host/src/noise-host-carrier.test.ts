import { describe, expect, test } from "bun:test";
import { toJsonString, create } from "@bufbuild/protobuf";
import { FrameSchema } from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
import { ClientHelloSchema, ClientInfoSchema, KeyProofSchema, AuthCredentialSchema, CapabilityRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { NoiseHostCarrier, type NoiseOuterSocket } from "./noise-host-carrier.ts";

const binding = { hostUid: "host_0192f1d0000070008000000000000001", clientUid: "clt_0192f1d0000070008000000000000002", clientStaticKey: new Uint8Array(32), prologue: new Uint8Array() };
const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

class Gate<T> {
  promise: Promise<T>;
  resolve!: (value: T) => void;
  constructor() { this.promise = new Promise<T>(resolve => { this.resolve = resolve; }); }
}

function fixture(overrides: Partial<NativeStub> = {}) {
  const sent: Uint8Array[] = [], closes: Array<[number, string]> = [], inner = { received: [] as string[], closed: 0 };
  const socket: NoiseOuterSocket = { send(record) { sent.push(record.slice()); return record.length; }, getBufferedAmount: () => 0, close(code, reason) { closes.push([code, reason]); } };
  const native = new NativeStub(); Object.assign(native, overrides);
  const carrier = new NoiseHostCarrier({ native, socket, binding, admitted: () => native.admitted,
    createInner: () => ({ receiveText: text => { inner.received.push(text); }, socketClosed: () => { inner.closed++; } }) });
  return { carrier, native, sent, closes, inner };
}

class NativeStub {
  admitted = true; calls: string[] = []; handlesClosed: bigint[] = [];
  open = async ({ firstRecord }: { firstRecord: Uint8Array }) => { this.calls.push(`open:${firstRecord.length}`); return { handle: 41n, secondRecord: new Uint8Array(96) }; };
  finish = async (handle: bigint, record: Uint8Array) => { this.calls.push(`finish:${handle}:${record.length}`); };
  encrypt = async (handle: bigint, plaintext: Uint8Array) => { this.calls.push(`encrypt:${handle}:${plaintext.length}`); return new Uint8Array([1, 2, 3]); };
  decrypt = async (handle: bigint, record: Uint8Array): Promise<Uint8Array<ArrayBuffer>> => { this.calls.push(`decrypt:${handle}:${record.length}`); return new TextEncoder().encode('{"serverHello":{}}') as Uint8Array<ArrayBuffer>; };
  close = async (handle: bigint) => { this.calls.push(`close:${handle}`); this.handlesClosed.push(handle); };
}

async function establish(f: ReturnType<typeof fixture>) {
  f.carrier.receive(new Uint8Array(32)); await tick();
  f.carrier.receive(new Uint8Array(64)); await tick();
}

function clientHello(clientUid: string, binary = false): Uint8Array {
  const value = create(FrameSchema, { kind: { case: "clientHello", value: create(ClientHelloSchema, {
    client: create(ClientInfoSchema, { clientType: "spaces-ios", clientVersion: "1" }),
    auth: create(AuthCredentialSchema, { credential: { case: "keyProof", value: create(KeyProofSchema, { clientUid }) } }),
    requestedCapabilities: binary ? [create(CapabilityRequestSchema, { name: "transport.binary", version: 1 })] : [],
  }) } });
  return new TextEncoder().encode(toJsonString(FrameSchema, value));
}

describe("NoiseHostCarrier", () => {
  test("opens with m1, finishes with m3, then queues ServerHello encryption", async () => {
    const f = fixture(); await establish(f);
    expect(f.native.calls.slice(0, 2)).toEqual(["open:32", "finish:41:64"]);
    expect(f.sent).toHaveLength(1); expect(f.sent[0]).toEqual(new Uint8Array(96));
    expect(f.carrier.sendText('{"serverHello":{}}')).toBeGreaterThan(0); await tick();
    expect(f.native.calls[2]).toMatch(/^encrypt:41:/); expect(f.sent).toHaveLength(2);
  });

  test("serializes inbound decrypt and outbound encrypt on one native handle", async () => {
    const f = fixture(); await establish(f); const gate = new Gate<Uint8Array>();
    let inFlight = 0, maximum = 0;
    f.native.decrypt = async (): Promise<Uint8Array<ArrayBuffer>> => { f.native.calls.push("decrypt"); maximum = Math.max(maximum, ++inFlight); const value = await gate.promise; --inFlight; return value as Uint8Array<ArrayBuffer>; };
    f.native.encrypt = async () => { f.native.calls.push("encrypt"); maximum = Math.max(maximum, ++inFlight); --inFlight; return new Uint8Array([9]); };
    f.carrier.receive(new Uint8Array(16)); f.carrier.sendText('{"serverHello":{}}'); await tick();
    expect(f.native.calls).toEqual(["open:32", "finish:41:64", "decrypt"]); expect(maximum).toBe(1);
    gate.resolve(new TextEncoder().encode('{"serverHello":{}}')); await tick();
    expect(f.native.calls).toContain("encrypt"); expect(maximum).toBe(1);
  });

  test.each([["wrong client", clientHello("clt_0192f1d0000070008000000000000003")], ["binary capability", clientHello(binding.clientUid, true)]])(
    "closes before delivering %s", async (_name, plain) => {
      const f = fixture(); await establish(f); f.native.decrypt = async () => plain as Uint8Array<ArrayBuffer>;
      f.carrier.receive(new Uint8Array(16)); await tick();
      expect(f.inner.received).toHaveLength(0); expect(f.native.handlesClosed).toContain(41n); expect(f.closes.length).toBeGreaterThan(0);
    });

  test("revocation before finish closes without native finish", async () => {
    const f = fixture(); f.carrier.receive(new Uint8Array(32)); await tick(); f.native.admitted = false;
    f.carrier.receive(new Uint8Array(64)); await tick();
    expect(f.native.calls).toEqual(["open:32", "close:41"]); expect(f.closes.length).toBeGreaterThan(0);
  });

  test("late open result after close is immediately cleaned up", async () => {
    const f = fixture(), gate = new Gate<{ handle: bigint; secondRecord: Uint8Array<ArrayBuffer> }>();
    f.native.open = async () => gate.promise; f.carrier.receive(new Uint8Array(32)); await tick();
    f.carrier.close(); gate.resolve({ handle: 99n, secondRecord: new Uint8Array(96) as Uint8Array<ArrayBuffer> }); await tick();
    expect(f.native.handlesClosed).toEqual([99n]); expect(f.sent).toHaveLength(0);
  });
});
