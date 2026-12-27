import { equals } from '@bufbuild/protobuf';
import { ClientKeyPurpose, ClientSchema, type Client } from '../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts';
import { NoiseHostCarrier } from './noise-host-carrier.ts';
import { noiseDirectClientPath, noiseDirectPrologue } from './noise-direct-profile.ts';
import type { NativeHostNoiseSessionClient } from './native-host-noise-session.ts';
import type { HostTextSocket, ProtoJsonHostSession } from './proto-json-transport.ts';

export interface NativeNoiseSocketData { client: Client; reservation: number; carrier?: NoiseHostCarrier }

/** Direct tunnel route only. Pairing HTTP and ordinary loopback routes remain separate handlers. */
export class NativeNoiseApplicationRoutes {
  #stopped = false;
  #active = new Set<NoiseHostCarrier>();
  #reservations = new Map<number, ReturnType<typeof setTimeout>>();
  #nextReservation = 1;
  #window = performance.now();
  #attempts = 0;
  constructor(private readonly options: {
    origin: string;
    client: (uid: string) => Client | undefined;
    native: NativeHostNoiseSessionClient;
    createInner: (socket: HostTextSocket) => Pick<ProtoJsonHostSession, 'receiveText' | 'socketClosed'>;
  }) {}

  upgrade(request: Request, server: Pick<Bun.Server<NativeNoiseSocketData>, 'upgrade'>): Response | undefined {
    const refuse = (status: number) => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });
    if (this.#stopped) return refuse(503);
    const now = performance.now();
    if (now - this.#window >= 60_000) { this.#window = now; this.#attempts = 0; }
    if (++this.#attempts > 120 || this.#reservations.size >= 8 || this.#active.size + this.#reservations.size >= 32) return refuse(429);
    const url = new URL(request.url);
    const uid = noiseDirectClientPath(url.pathname);
    if (request.method !== 'GET' || url.origin !== this.options.origin || url.search || url.hash ||
        url.username || url.password || !uid || request.headers.has('origin') ||
        request.headers.has('sec-websocket-protocol') || request.headers.has('authorization') ||
        request.headers.has('cookie') || request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return refuse(400);
    let client: Client | undefined;
    try { client = this.options.client(uid); } catch { return refuse(404); }
    if (!client) return refuse(404);
    const reservation = this.#nextReservation++;
    if (!Number.isSafeInteger(reservation)) return refuse(503);
    this.#reservations.set(reservation, setTimeout(() => this.#release(reservation), 10_000));
    try {
      if (server.upgrade(request, { data: { client, reservation } })) return undefined;
    } catch { /* Admission failed without a route. */ }
    this.#release(reservation);
    return refuse(400);
  }

  readonly websocket: Bun.WebSocketHandler<NativeNoiseSocketData> = {
    maxPayloadLength: 65_535,
    backpressureLimit: 65_535 * 32,
    closeOnBackpressureLimit: true,
    idleTimeout: 60,
    open: socket => {
      const reserved = this.#release(socket.data.reservation);
      socket.binaryType = 'uint8array';
      if (this.#stopped || !reserved) { socket.close(1001, 'Host admission expired'); return; }
      const client = socket.data.client;
      try {
        const key = client.encryptionKeys.find(key => key.purpose === ClientKeyPurpose.NOISE_STATIC);
        if (!key) throw new Error('Noise key missing');
        const carrier = new NoiseHostCarrier({
          native: this.options.native,
          socket: { send: record => socket.sendBinary(record), getBufferedAmount: () => socket.getBufferedAmount(), close: (code, reason) => socket.close(code, reason) },
          binding: { hostUid: client.hostUid, clientUid: client.clientUid,
            clientStaticKey: key.publicKey, prologue: noiseDirectPrologue(client.hostUid, client.clientUid, client.pairingTranscriptSha256) },
          admitted: () => {
            try { const current = this.options.client(client.clientUid); return current !== undefined && equals(ClientSchema, current, client); }
            catch { return false; }
          },
          createInner: this.options.createInner,
          closed: () => this.#active.delete(carrier),
        });
        socket.data.carrier = carrier; this.#active.add(carrier);
      } catch { socket.close(4000, 'Noise admission refused'); }
    },
    message: (socket, message) => socket.data.carrier?.receive(typeof message === 'string' ? message : new Uint8Array(message)),
    close: socket => { this.#release(socket.data.reservation); socket.data.carrier?.close(); delete socket.data.carrier; },
  };

  stop(): void {
    this.#stopped = true;
    for (const carrier of [...this.#active]) carrier.close(1001, 'Host stopped');
    this.#active.clear();
    for (const reservation of this.#reservations.keys()) this.#release(reservation);
  }

  #release(reservation: number): boolean {
    const timer = this.#reservations.get(reservation);
    if (timer === undefined) return false;
    clearTimeout(timer); this.#reservations.delete(reservation); return true;
  }
}
