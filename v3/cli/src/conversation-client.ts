import {
  create,
  createRegistry,
  fromJsonString,
  toJsonString,
  type Message,
} from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import { anyPack, anyUnpack } from "@bufbuild/protobuf/wkt";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  AuthCredentialSchema,
  CapabilityRequestSchema,
  ClientHelloSchema,
  ClientInfoSchema,
  FrameSchema,
  KeyProofSchema,
  PongSchema,
  PublicSigningKeySchema,
  RequestSchema,
  SessionAuthTranscriptSchema,
  SigningAlgorithm,
  spacesV1FileDescriptors,
  sessionAuthSigningMaterial,
  type EventEnvelope,
  type Frame,
  type Error as ProtocolError,
  type ServerHello,
  type Welcome,
} from "@spaceskit/protocol";
import {
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";

const registry = createRegistry(...spacesV1FileDescriptors);
const PKCS8_ED25519_SEED_PREFIX = Uint8Array.fromHex("302e020100300506032b657004220420");
const DEFAULT_OPERATION_TIMEOUT_MS = 10_000;

export class ConversationProtocolError extends Error {
  readonly protocolError: ProtocolError;

  constructor(error: ProtocolError) {
    super(`Host error ${error.code}: ${error.message}`);
    this.name = "ConversationProtocolError";
    this.protocolError = error;
  }
}

export class ConversationConnection {
  readonly #socket: WebSocket;
  readonly #frames: FrameInbox;
  readonly #events: EventEnvelope[] = [];
  #closed = false;

  readonly welcome: Welcome;
  readonly hostUid: string;

  private constructor(
    socket: WebSocket,
    frames: FrameInbox,
    welcome: Welcome,
    hostUid: string,
  ) {
    this.#socket = socket;
    this.#frames = frames;
    this.welcome = welcome;
    this.hostUid = hostUid;
  }

  static async connect(options: Readonly<{
    url: string;
    authSeedHex: string;
  }>): Promise<ConversationConnection> {
    const privateKey = privateKeyFromSeed(options.authSeedHex);
    const socket = new WebSocket(options.url, "spaces.v1");
    const frames = new FrameInbox(socket);
    await frames.open(DEFAULT_OPERATION_TIMEOUT_MS);

    const first = await frames.next(DEFAULT_OPERATION_TIMEOUT_MS);
    if (first.kind.case !== "serverHello") {
      socket.close(1002, "ServerHello required");
      throw new Error(`Host sent ${first.kind.case ?? "an empty frame"} before ServerHello`);
    }
    const clientHello = signedClientHello(first.kind.value, privateKey);
    socket.send(encodeFrame({ case: "clientHello", value: clientHello }));
    const handshake = await frames.next(handshakeTimeoutMilliseconds(first.kind.value));
    if (handshake.kind.case === "error") {
      socket.close(4003, "authentication rejected");
      throw new ConversationProtocolError(handshake.kind.value);
    }
    if (handshake.kind.case !== "welcome") {
      socket.close(1002, "Welcome required");
      throw new Error(`Host sent ${handshake.kind.case ?? "an empty frame"} instead of Welcome`);
    }
    return new ConversationConnection(socket, frames, handshake.kind.value, first.kind.value.hostUid);
  }

  hasCapability(name: string, version = 1): boolean {
    return this.welcome.grantedCapabilities.some(
      (capability) => capability.name === name && capability.version === version,
    );
  }

  requireCapability(name: string, version = 1): void {
    if (!this.hasCapability(name, version)) {
      throw new Error(`Host did not grant required capability ${name}/${version}`);
    }
  }

  async request<I extends Message, O extends Message>(
    method: string,
    inputSchema: GenMessage<I>,
    input: I,
    outputSchema: GenMessage<O>,
  ): Promise<O> {
    if (this.#closed) throw new Error("Host connection is closed");
    const requestUid = protocolUid("req");
    this.#socket.send(encodeFrame({
      case: "request",
      value: create(RequestSchema, {
        requestUid,
        method,
        payload: anyPack(inputSchema, input),
      }),
    }));

    while (true) {
      const frame = await this.#frames.next(DEFAULT_OPERATION_TIMEOUT_MS);
      switch (frame.kind.case) {
        case "response": {
          const response = frame.kind.value;
          if (response.requestUid !== requestUid) {
            this.abort(`unexpected response ${response.requestUid}`);
            throw new Error(`Host response did not match request ${requestUid}`);
          }
          if (response.result.case === "error") {
            throw new ConversationProtocolError(response.result.value);
          }
          if (response.result.case !== "payload") {
            this.abort("empty response");
            throw new Error(`${method} returned an empty response`);
          }
          const unpacked = anyUnpack(response.result.value, outputSchema);
          if (unpacked === undefined) {
            this.abort("wrong Any response type");
            throw new Error(`${method} returned ${response.result.value.typeUrl}`);
          }
          return unpacked;
        }
        case "streamEvent":
          this.#events.push(frame.kind.value);
          break;
        case "ping":
          this.#socket.send(encodeFrame({
            case: "pong",
            value: create(PongSchema, { nonce: frame.kind.value.nonce }),
          }));
          break;
        case "error":
          throw new ConversationProtocolError(frame.kind.value);
        case "goAway":
          throw new Error(`Host is going away: ${frame.kind.value.reason}`);
        default:
          this.abort(`unexpected frame ${frame.kind.case ?? "empty"}`);
          throw new Error(`Unexpected ${frame.kind.case ?? "empty"} frame after Welcome`);
      }
    }
  }

  async nextEvent(): Promise<EventEnvelope> {
    const queued = this.#events.shift();
    if (queued !== undefined) return queued;
    while (true) {
      const frame = await this.#frames.next(0);
      switch (frame.kind.case) {
        case "streamEvent":
          return frame.kind.value;
        case "ping":
          this.#socket.send(encodeFrame({
            case: "pong",
            value: create(PongSchema, { nonce: frame.kind.value.nonce }),
          }));
          break;
        case "error":
          throw new ConversationProtocolError(frame.kind.value);
        case "goAway":
          throw new Error(`Host is going away: ${frame.kind.value.reason}`);
        default:
          this.abort(`unexpected frame ${frame.kind.case ?? "empty"}`);
          throw new Error(`Unexpected ${frame.kind.case ?? "empty"} frame while tailing`);
      }
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#socket.close(1000, "CLI command complete");
  }

  private abort(reason: string): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#socket.close(1002, reason.slice(0, 123));
  }
}

class FrameInbox {
  readonly #socket: WebSocket;
  readonly #queued: Frame[] = [];
  readonly #waiting: Array<{
    resolve: (frame: Frame) => void;
    reject: (error: Error) => void;
  }> = [];
  #failure: Error | undefined;

  constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") {
        this.fail(new Error("Host sent an unnegotiated binary frame"));
        socket.close(1003, "text frames required");
        return;
      }
      let frame: Frame;
      try {
        frame = fromJsonString(FrameSchema, event.data, { registry });
      } catch (error) {
        this.fail(new Error("Host sent invalid proto-JSON", { cause: error }));
        socket.close(1002, "invalid proto-JSON");
        return;
      }
      const waiter = this.#waiting.shift();
      if (waiter === undefined) this.#queued.push(frame);
      else waiter.resolve(frame);
    });
    socket.addEventListener("close", () => this.fail(new Error("Host connection closed")));
    socket.addEventListener("error", () => this.fail(new Error("WebSocket transport failed")));
  }

  open(timeoutMilliseconds: number): Promise<void> {
    if (this.#socket.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#socket.close();
        reject(new Error(`WebSocket open timed out after ${timeoutMilliseconds}ms`));
      }, timeoutMilliseconds);
      this.#socket.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      this.#socket.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("WebSocket open failed"));
      }, { once: true });
    });
  }

  next(timeoutMilliseconds: number): Promise<Frame> {
    const queued = this.#queued.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.#failure !== undefined) return Promise.reject(this.#failure);
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject };
      this.#waiting.push(waiter);
      if (timeoutMilliseconds <= 0) return;
      const timer = setTimeout(() => {
        const index = this.#waiting.indexOf(waiter);
        if (index >= 0) this.#waiting.splice(index, 1);
        this.#socket.close(1001, "operation deadline exceeded");
        reject(new Error(`Host operation timed out after ${timeoutMilliseconds}ms`));
      }, timeoutMilliseconds);
      waiter.resolve = (frame) => {
        clearTimeout(timer);
        resolve(frame);
      };
      waiter.reject = (error) => {
        clearTimeout(timer);
        reject(error);
      };
    });
  }

  private fail(error: Error): void {
    if (this.#failure !== undefined) return;
    this.#failure = error;
    for (const waiter of this.#waiting.splice(0)) waiter.reject(error);
  }
}

function signedClientHello(serverHello: ServerHello, privateKey: KeyObject) {
  if (serverHello.minRevision > 1 || serverHello.maxRevision < 1) {
    throw new Error(
      `Host revision range ${serverHello.minRevision}..${serverHello.maxRevision} excludes CLI revision 1`,
    );
  }
  if (!serverHello.authSigningAlgorithms.includes(SigningAlgorithm.ED25519)) {
    throw new Error("Host does not offer mandatory Ed25519 session authentication");
  }
  const publicDer = createPublicKey({
    key: privateKey.export({ type: "pkcs8", format: "pem" }),
    format: "pem",
  }).export({ type: "spki", format: "der" });
  const principalKey = create(PublicSigningKeySchema, {
    algorithm: SigningAlgorithm.ED25519,
    publicKey: new Uint8Array(publicDer.subarray(publicDer.length - 32)),
  });
  const hello = create(ClientHelloSchema, {
    revision: 1,
    client: create(ClientInfoSchema, {
      clientType: "spaces-cli",
      clientVersion: "0.1.0",
    }),
    requestedCapabilities: serverHello.capabilities.map((capability) =>
      create(CapabilityRequestSchema, {
        name: capability.name,
        version: capability.version,
      })
    ),
    auth: create(AuthCredentialSchema, {
      credential: {
        case: "keyProof",
        value: create(KeyProofSchema, { principalKey }),
      },
    }),
  });
  const material = sessionAuthSigningMaterial(create(SessionAuthTranscriptSchema, {
    serverHello,
    clientHello: hello,
  }));
  const proof = hello.auth?.credential;
  if (proof?.case !== "keyProof") throw new Error("ClientHello omitted KeyProof");
  proof.value.signature = new Uint8Array(sign(null, material.signingPayload, privateKey));
  return hello;
}

function privateKeyFromSeed(seedHex: string): KeyObject {
  if (!/^[0-9a-fA-F]{64}$/.test(seedHex)) {
    throw new Error("SPACES_GATE3A_AUTH_SEED_HEX must be exactly 64 hexadecimal characters");
  }
  return createPrivateKey({
    key: Buffer.concat([
      Buffer.from(PKCS8_ED25519_SEED_PREFIX),
      Buffer.from(seedHex, "hex"),
    ]),
    format: "der",
    type: "pkcs8",
  });
}

function encodeFrame(kind: Frame["kind"]): string {
  return toJsonString(FrameSchema, create(FrameSchema, {
    frameUid: protocolUid("frm"),
    sentAt: create(TimestampSchema, {
      seconds: BigInt(Math.floor(Date.now() / 1_000)),
      nanos: (Date.now() % 1_000) * 1_000_000,
    }),
    kind,
  }), { registry });
}

export function protocolUid(prefix: "frm" | "req"): string {
  const bytes = randomBytes(16);
  const timestamp = BigInt(Date.now());
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = Number(timestamp >> BigInt((5 - index) * 8) & 0xffn);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return `${prefix}_${bytes.toString("hex")}`;
}

function handshakeTimeoutMilliseconds(serverHello: ServerHello): number {
  const deadline = serverHello.limits?.handshakeDeadline;
  if (deadline === undefined) return DEFAULT_OPERATION_TIMEOUT_MS;
  const value = Number(deadline.seconds) * 1_000 + Math.ceil(deadline.nanos / 1_000_000);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_OPERATION_TIMEOUT_MS;
}
