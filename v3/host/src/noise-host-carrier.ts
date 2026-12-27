import { fromJsonString } from '@bufbuild/protobuf';
import { FrameSchema } from '../../sdk/ts/src/gen/spaces/v1/frame_pb.ts';
import { spacesProtoJsonRegistry } from './proto-json-frame-codec.ts';
import type { HostTextSocket, ProtoJsonHostSession } from './proto-json-transport.ts';
import type { NativeHostNoiseSessionClient, NativeNoiseSessionOpen } from './native-host-noise-session.ts';

export interface NoiseOuterSocket {
  send(record: Uint8Array): number;
  getBufferedAmount(): number;
  close(code: number, reason: string): void;
}
type Inner = Pick<ProtoJsonHostSession, 'receiveText' | 'socketClosed'>;
type Native = Pick<NativeHostNoiseSessionClient, 'open' | 'finish' | 'encrypt' | 'decrypt' | 'close'>;
const MAX_RECORD = 65_535, MAX_PLAINTEXT = 65_519, MAX_QUEUE = 32;

/** Serializes both native directions: one handle permits only one operation in flight. */
export class NoiseHostCarrier implements HostTextSocket {
  #phase: 'first' | 'finish' | 'active' | 'closed' = 'first';
  #handle: bigint | undefined;
  #inner: Inner | undefined;
  #queue: Array<{ bytes: number; run: () => Promise<void> }> = [];
  #pending = 0;
  #queuedBytes = 0;
  #running = false;
  #deadline: ReturnType<typeof setTimeout>;

  constructor(private readonly options: {
    native: Native; socket: NoiseOuterSocket;
    binding: Omit<NativeNoiseSessionOpen, 'firstRecord'>;
    admitted: () => boolean;
    createInner: (socket: HostTextSocket) => Inner;
    closed?: () => void;
  }) {
    this.#deadline = setTimeout(() => this.close(4001, 'Noise handshake expired'), 10_000);
  }

  receive(record: Uint8Array | string): void {
    if (typeof record === 'string' || record.length > MAX_RECORD) { this.close(4000, 'invalid Noise record'); return; }
    const copy = new Uint8Array(record);
    this.#enqueue(copy.length, async () => {
      if (!this.options.admitted()) throw new Error('Client no longer admitted');
      if (this.#phase === 'first') {
        if (copy.length !== 32) throw new Error('invalid first Noise record');
        const opened = await this.options.native.open({ ...this.options.binding, firstRecord: copy });
        if (this.#isClosed()) { await this.options.native.close(opened.handle); return; }
        this.#handle = opened.handle; this.#phase = 'finish';
        this.#sendRecord(opened.secondRecord);
      } else if (this.#phase === 'finish') {
        if (copy.length !== 64 || this.#handle === undefined) throw new Error('invalid final Noise record');
        await this.options.native.finish(this.#handle, copy);
        if (this.#isClosed()) return;
        if (!this.options.admitted()) throw new Error('Client no longer admitted');
        this.#phase = 'active'; clearTimeout(this.#deadline);
        this.#inner = this.options.createInner(this);
      } else if (this.#phase === 'active') {
        if (copy.length < 16 || this.#handle === undefined) throw new Error('invalid application record');
        const plain = await this.options.native.decrypt(this.#handle, copy);
        if (this.#isClosed()) return;
        if (plain.length > MAX_PLAINTEXT) throw new Error('oversize plaintext');
        const text = new TextDecoder('utf-8', { fatal: true }).decode(plain);
        const frame = fromJsonString(FrameSchema, text, { registry: spacesProtoJsonRegistry, ignoreUnknownFields: false, recursionLimit: 64 });
        if (frame.kind.case === 'clientHello') {
          const hello = frame.kind.value, proof = hello.auth?.credential;
          if (proof?.case !== 'keyProof' || proof.value.clientUid !== this.options.binding.clientUid ||
              hello.requestedCapabilities.some(capability => capability.name === 'transport.binary')) {
            throw new Error('inner Client does not match Noise route');
          }
        }
        this.#inner?.receiveText(text);
      }
    });
  }

  sendText(text: string): number {
    const bytes = new TextEncoder().encode(text);
    if (this.#phase !== 'active' || bytes.length > MAX_PLAINTEXT) { this.close(4000, 'invalid inner frame'); return 0; }
    const accepted = this.#enqueue(bytes.length, async () => {
      if (this.#handle === undefined) throw new Error('missing native custody');
      const record = await this.options.native.encrypt(this.#handle, bytes);
      if (this.#phase !== 'closed') this.#sendRecord(record);
    });
    return accepted ? Math.max(1, bytes.length) : 0;
  }
  sendBinary(_bytes: Uint8Array): number { this.close(4000, 'binary inner transport unavailable'); return 0; }
  getBufferedAmount(): number { return this.#queuedBytes + this.options.socket.getBufferedAmount(); }

  close(code = 1000, reason = 'connection closed'): void {
    if (this.#isClosed()) return;
    this.#phase = 'closed'; clearTimeout(this.#deadline);
    this.#queue = []; this.#pending = 0; this.#queuedBytes = 0;
    this.#inner?.socketClosed(); this.#inner = undefined;
    this.options.socket.close(code, reason);
    const handle = this.#handle; this.#handle = undefined;
    if (handle !== undefined) void this.options.native.close(handle).catch(() => {});
    this.options.closed?.();
  }

  #isClosed(): boolean { return this.#phase === 'closed'; }
  #sendRecord(record: Uint8Array): void {
    if (record.length > MAX_RECORD || this.options.socket.getBufferedAmount() + record.length > MAX_RECORD * MAX_QUEUE ||
        this.options.socket.send(record) === 0) throw new Error('Noise socket backpressure limit');
  }
  #enqueue(bytes: number, run: () => Promise<void>): boolean {
    if (this.#phase === 'closed') return false;
    if (this.#pending >= MAX_QUEUE || this.#queuedBytes + bytes > MAX_RECORD * MAX_QUEUE) {
      this.close(4000, 'Noise queue limit'); return false;
    }
    this.#pending++; this.#queuedBytes += bytes; this.#queue.push({ bytes, run });
    if (!this.#running) void this.#pump();
    return true;
  }
  async #pump(): Promise<void> {
    this.#running = true;
    try {
      while (this.#phase !== 'closed') {
        const next = this.#queue.shift(); if (!next) break;
        try { await next.run(); }
        finally { this.#pending = Math.max(0, this.#pending - 1); this.#queuedBytes = Math.max(0, this.#queuedBytes - next.bytes); }
      }
    } catch { this.close(4000, 'Noise session refused'); }
    finally { this.#running = false; }
  }
}
