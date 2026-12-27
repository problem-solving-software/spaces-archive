import { clone, create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { AnySchema, TimestampSchema } from "@bufbuild/protobuf/wkt";
import type {
  AuthCredential,
  Error as ProtocolError,
  EventEnvelope,
  Frame,
  ListThreadsResponse,
  ServerHello,
  Space,
  StreamGap,
  Thread,
  Welcome,
} from "@spaceskit/protocol";
import {
  AuthCredentialSchema,
  CapabilityRequestSchema,
  ClientHelloSchema,
  ClientInfoSchema,
  CreateSpaceRequestSchema,
  CreateSpaceResponseSchema,
  ErrorSchema,
  EventEnvelopeSchema,
  FrameSchema,
  RequestSchema,
  SpaceSchema,
  StreamGapSchema,
  StreamKind,
  ThreadSchema,
  WelcomeSchema,
} from "@spaceskit/protocol";

export type ContractClientPhase = "negotiating" | "ready" | "failed";

const CREATE_SPACE_RESPONSE_TYPE_URL =
  "type.googleapis.com/spaces.v1.CreateSpaceResponse";

/** Derived UI state, not a wire contract. Every protocol value remains generated. */
export type ThreadView = Readonly<{
  spaceUid: string;
  cursor: bigint;
  resumeFromSeq: bigint;
  threads: readonly Thread[];
  pendingSeqs: readonly bigint[];
  gaps: readonly StreamGap[];
}>;

export class ContractClient {
  private readonly supportedRevision: number;
  private readonly clientType: string;
  private readonly clientVersion: string;
  private uidCounter = 0n;
  private currentPhase: ContractClientPhase = "negotiating";
  private currentWelcome: Welcome | undefined;
  private currentError: ProtocolError | undefined;
  private spaceUid: string | undefined;
  private cursor = 0n;
  private readonly threads = new Map<string, Thread>();
  private readonly pending = new Map<bigint, EventEnvelope>();
  private readonly gaps: StreamGap[] = [];
  private readonly outstandingCreateSpaceRequestUids = new Set<string>();

  constructor(
    options: Readonly<{
      supportedRevision?: number;
      clientType?: string;
      clientVersion?: string;
    }> = {},
  ) {
    this.supportedRevision = options.supportedRevision ?? 1;
    this.clientType = options.clientType ?? "spaces-cli";
    this.clientVersion = options.clientVersion ?? "0.1.0";
  }

  get phase(): ContractClientPhase {
    return this.currentPhase;
  }

  get acceptedWelcome(): Welcome | undefined {
    return this.currentWelcome === undefined
      ? undefined
      : clone(WelcomeSchema, this.currentWelcome);
  }

  get rejectedError(): ProtocolError | undefined {
    return this.currentError === undefined
      ? undefined
      : clone(ErrorSchema, this.currentError);
  }

  buildClientHelloFrame(
    serverHello: ServerHello,
    auth: AuthCredential,
  ): Frame {
    if (
      this.supportedRevision < serverHello.minRevision ||
      this.supportedRevision > serverHello.maxRevision
    ) {
      throw new RangeError(
        `revision ${this.supportedRevision} is outside ${serverHello.minRevision}..${serverHello.maxRevision}`,
      );
    }

    const hello = create(ClientHelloSchema, {
      revision: this.supportedRevision,
      client: create(ClientInfoSchema, {
        clientType: this.clientType,
        clientVersion: this.clientVersion,
      }),
      requestedCapabilities: serverHello.capabilities.map((capability) =>
        create(CapabilityRequestSchema, {
          name: capability.name,
          version: capability.version,
        }),
      ),
      auth: clone(AuthCredentialSchema, auth),
    });

    const frameUid = this.nextUid("frm");
    return create(FrameSchema, {
      frameUid,
      sentAt: this.deterministicSentAt(),
      kind: { case: "clientHello", value: hello },
    });
  }

  acceptHandshakeFrame(frame: Frame): Welcome | ProtocolError {
    switch (frame.kind.case) {
      case "welcome": {
        this.currentWelcome = clone(WelcomeSchema, frame.kind.value);
        this.currentError = undefined;
        this.currentPhase = "ready";
        return clone(WelcomeSchema, this.currentWelcome);
      }
      case "error": {
        this.currentError = clone(ErrorSchema, frame.kind.value);
        this.currentWelcome = undefined;
        this.currentPhase = "failed";
        return clone(ErrorSchema, this.currentError);
      }
      default:
        throw new TypeError(
          `expected Welcome or Error frame, received ${frame.kind.case ?? "empty"}`,
        );
    }
  }

  buildCreateSpaceRequestFrame(
    name: string,
    idempotencyKey: string,
  ): Frame {
    if (this.currentPhase !== "ready") {
      throw new Error("CreateSpace requires an accepted Welcome");
    }
    if (name.trim() === "" || idempotencyKey === "") {
      throw new RangeError("name and idempotencyKey must be non-empty");
    }

    const payload = create(CreateSpaceRequestSchema, {
      name,
      idempotencyKey,
    });
    const request = create(RequestSchema, {
      requestUid: this.nextUid("req"),
      method: "spaces.v1.SpaceService.CreateSpace",
      payload: create(AnySchema, {
        typeUrl: "type.googleapis.com/spaces.v1.CreateSpaceRequest",
        value: toBinary(CreateSpaceRequestSchema, payload, {
          writeUnknownFields: false,
        }),
      }),
    });
    this.outstandingCreateSpaceRequestUids.add(request.requestUid);

    const frameUid = this.nextUid("frm");
    return create(FrameSchema, {
      frameUid,
      sentAt: this.deterministicSentAt(),
      kind: { case: "request", value: request },
    });
  }

  acceptCreateSpaceResponseFrame(frame: Frame): Space | ProtocolError {
    if (frame.kind.case !== "response") {
      throw new TypeError(
        `expected Response frame, received ${frame.kind.case ?? "empty"}`,
      );
    }

    const response = frame.kind.value;
    if (!this.outstandingCreateSpaceRequestUids.has(response.requestUid)) {
      throw new RangeError(
        `response does not match an outstanding CreateSpace request: ${response.requestUid}`,
      );
    }

    switch (response.result.case) {
      case "error":
        this.outstandingCreateSpaceRequestUids.delete(response.requestUid);
        return clone(ErrorSchema, response.result.value);
      case "payload": {
        if (response.result.value.typeUrl !== CREATE_SPACE_RESPONSE_TYPE_URL) {
          throw new TypeError(
            `CreateSpace response payload type must be ${CREATE_SPACE_RESPONSE_TYPE_URL}`,
          );
        }

        let decoded;
        try {
          decoded = fromBinary(
            CreateSpaceResponseSchema,
            response.result.value.value,
            { readUnknownFields: false },
          );
        } catch {
          throw new TypeError(
            "CreateSpace response is not a valid spaces.v1.CreateSpaceResponse",
          );
        }
        if (decoded.space === undefined) {
          throw new TypeError("CreateSpace response omitted Space");
        }

        this.outstandingCreateSpaceRequestUids.delete(response.requestUid);
        return clone(SpaceSchema, decoded.space);
      }
      default:
        throw new TypeError("CreateSpace Response has no result");
    }
  }

  beginSpaceLedger(spaceUid: string): ThreadView {
    if (spaceUid === "") {
      throw new RangeError("spaceUid must be non-empty");
    }
    this.spaceUid = spaceUid;
    this.cursor = 0n;
    this.threads.clear();
    this.pending.clear();
    this.gaps.length = 0;
    return this.threadView();
  }

  spliceThreadSnapshot(
    snapshot: ListThreadsResponse,
  ): ThreadView {
    const spaceUid = this.requireSpaceUid();
    if (snapshot.asOfSeq < this.cursor) {
      throw new RangeError("snapshot sequence cannot precede the cursor");
    }
    if (snapshot.threads.some((thread) => thread.spaceUid !== spaceUid)) {
      throw new RangeError("snapshot contains a Thread from another Space");
    }

    this.threads.clear();
    for (const thread of snapshot.threads) {
      this.threads.set(thread.threadUid, clone(ThreadSchema, thread));
    }
    this.cursor = snapshot.asOfSeq;
    for (const seq of this.pending.keys()) {
      if (seq <= snapshot.asOfSeq) {
        this.pending.delete(seq);
      }
    }
    this.drainContiguous();
    return this.threadView();
  }

  consumeSpaceLedgerEnvelope(envelope: EventEnvelope): ThreadView {
    const spaceUid = this.requireSpaceUid();
    if (
      envelope.stream?.kind !== StreamKind.SPACE_LEDGER ||
      envelope.stream.scopeUid !== spaceUid
    ) {
      throw new RangeError("envelope does not belong to the active Space ledger");
    }
    if (envelope.seq <= this.cursor || this.pending.has(envelope.seq)) {
      return this.threadView();
    }

    this.pending.set(
      envelope.seq,
      clone(EventEnvelopeSchema, envelope),
    );
    this.drainContiguous();
    return this.threadView();
  }

  threadView(): ThreadView {
    const spaceUid = this.requireSpaceUid();
    return {
      spaceUid,
      cursor: this.cursor,
      resumeFromSeq: this.cursor + 1n,
      threads: [...this.threads.values()]
        .sort((left, right) => left.threadUid.localeCompare(right.threadUid))
        .map((thread) => clone(ThreadSchema, thread)),
      pendingSeqs: [...this.pending.keys()].sort(compareBigInt),
      gaps: this.gaps.map((gap) => clone(StreamGapSchema, gap)),
    };
  }

  private drainContiguous(): void {
    while (true) {
      const expectedSeq = this.cursor + 1n;
      const next =
        this.pending.get(expectedSeq) ?? this.findGapBridge(expectedSeq);
      if (next === undefined) {
        return;
      }

      this.pending.delete(next.seq);
      this.applyEnvelope(next, expectedSeq);
      this.cursor = next.seq;
    }
  }

  private findGapBridge(expectedSeq: bigint): EventEnvelope | undefined {
    return [...this.pending.values()]
      .sort((left, right) => compareBigInt(left.seq, right.seq))
      .find(
        (envelope) =>
          envelope.event.case === "gap" &&
          envelope.event.value.fromSeq === expectedSeq &&
          envelope.event.value.toSeq === envelope.seq,
      );
  }

  private applyEnvelope(envelope: EventEnvelope, expectedSeq: bigint): void {
    switch (envelope.event.case) {
      case "gap": {
        if (
          envelope.event.value.fromSeq !== expectedSeq ||
          envelope.event.value.toSeq !== envelope.seq
        ) {
          throw new RangeError("StreamGap does not exactly bridge the cursor");
        }
        this.gaps.push(clone(StreamGapSchema, envelope.event.value));
        return;
      }
      case "ledger": {
        const ledgerEvent = envelope.event.value.event;
        if (
          ledgerEvent.case === "threadCreated" ||
          ledgerEvent.case === "threadUpdated"
        ) {
          const thread = ledgerEvent.value.thread;
          if (thread !== undefined) {
            if (thread.spaceUid !== this.requireSpaceUid()) {
              throw new RangeError("ledger Thread belongs to another Space");
            }
            this.threads.set(
              thread.threadUid,
              clone(ThreadSchema, thread),
            );
          }
        }
        return;
      }
      default:
        return;
    }
  }

  private requireSpaceUid(): string {
    if (this.spaceUid === undefined) {
      throw new Error("beginSpaceLedger must be called first");
    }
    return this.spaceUid;
  }

  private nextUid(prefix: "frm" | "req"): string {
    this.uidCounter += 1n;
    const counter = this.uidCounter.toString(16).padStart(4, "0");
    return `${prefix}_018f000000007000800000000000${counter}`;
  }

  private deterministicSentAt() {
    return create(TimestampSchema, {
      seconds: 1_710_000_000n + this.uidCounter,
    });
  }
}

function compareBigInt(left: bigint, right: bigint): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
