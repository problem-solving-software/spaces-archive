import { clone, create, type MessageShape } from "@bufbuild/protobuf";
import { DurationSchema, TimestampSchema } from "@bufbuild/protobuf/wkt";
import type {
  Annotation,
  Ask,
  Dispatch,
  ReadCursor,
  SpaceLedgerEvent,
  Thread,
  Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  DispatchStatus,
  SpaceLedgerEventSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { Error as ProtocolError } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { ErrorCode, ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import { EventEnvelopeSchema } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import type {
  Participant,
  Space,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type { CreateSpaceResponse } from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import type { Budget } from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type { CreateDispatchResponse } from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import type {
  Capability,
  ClientHello,
  Limits,
  Principal,
  Response,
  ServerHello,
  Welcome,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  CapabilitySchema,
  LimitsSchema,
  PrincipalKind,
  PrincipalSchema,
  PublicSigningKeySchema,
  ResponseSchema,
  ServerHelloSchema,
  SigningAlgorithm,
  WelcomeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import type { StreamRef } from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import { StreamRefSchema } from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  StreamCapabilitySchema,
  StreamDeliveryClass,
  StreamKind,
  StreamRetentionFloorSchema,
  StreamRetentionMode,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";

const FIXED_EPOCH_SECONDS = 1_710_000_000n;
export const CREATE_SPACE_METHOD = "spaces.v1.SpaceService.CreateSpace";
export const CREATE_SPACE_REQUEST_TYPE_URL =
  "type.googleapis.com/spaces.v1.CreateSpaceRequest";
export const CORE_ATTENTION_CAPABILITY = "core.attention/1";

export interface AttentionRecentResultFixture {
  readonly dispatchUid: string;
  readonly status: DispatchStatus;
  readonly completedAt: MessageShape<typeof TimestampSchema>;
  readonly completedSeq: bigint;
}

export const METHODS = {
  listParticipants: "spaces.v1.SpaceService.ListParticipants",
  createDispatch: "spaces.v1.ConversationService.CreateDispatch",
  listAnnotations: "spaces.v1.ConversationService.ListAnnotations",
  listReadCursors: "spaces.v1.ConversationService.ListReadCursors",
  setAnnotation: "spaces.v1.ConversationService.SetAnnotation",
  setReadCursor: "spaces.v1.ConversationService.SetReadCursor",
  updateThread: "spaces.v1.ConversationService.UpdateThread",
  listAsks: "spaces.v1.AskService.ListAsks",
  raiseAsk: "spaces.v1.AskService.RaiseAsk",
  answerAsk: "spaces.v1.AskService.AnswerAsk",
  cancelAsk: "spaces.v1.AskService.CancelAsk",
  getAsk: "spaces.v1.AskService.GetAsk",
  listBudgets: "spaces.v1.BudgetService.ListBudgets",
  createBudget: "spaces.v1.BudgetService.CreateBudget",
  preflightBudget: "spaces.v1.BudgetService.PreflightBudget",
  listWorkItems: "spaces.v1.WorkService.ListWorkItems",
} as const;

export function deterministicTimestamp(offset = 0n) {
  return create(TimestampSchema, {
    seconds: FIXED_EPOCH_SECONDS + offset,
    nanos: 0,
  });
}

function defaultCapabilities(): Capability[] {
  return [
    create(CapabilitySchema, {
      name: "core.conversation",
      version: 1,
      streams: [
        create(StreamCapabilitySchema, {
          kind: StreamKind.SPACE_LEDGER,
          deliveryClass: StreamDeliveryClass.LOSSLESS,
          retentionFloor: create(StreamRetentionFloorSchema, {
            mode: StreamRetentionMode.BOUNDED,
            minimumEvents: 1n,
            minimumBytes: 0n,
          }),
          maxQueueEvents: 128,
          maxQueueBytes: 1_048_576n,
        }),
      ],
    }),
    create(CapabilitySchema, {
      name: "core.attention",
      version: 1,
      limits: {
        max_attention_agents: 64n,
        max_attention_agent_activities: 64n,
        max_attention_humans: 64n,
        max_attention_threads: 64n,
        max_attention_read_cursors: 64n,
        max_attention_recent_results: 64n,
      },
      streams: [
        create(StreamCapabilitySchema, {
          kind: StreamKind.ATTENTION,
          deliveryClass: StreamDeliveryClass.SNAPSHOT,
          retentionFloor: create(StreamRetentionFloorSchema, {
            mode: StreamRetentionMode.CURRENT_SNAPSHOT,
          }),
          maxQueueEvents: 1,
          maxQueueBytes: 1_048_576n,
        }),
      ],
    }),
  ];
}

export function protocolError(code: ErrorCode, message: string): ProtocolError {
  return create(ErrorSchema, {
    code,
    message,
    retryable: false,
  });
}

/**
 * Deterministic, in-memory proof of the first generated Host contract slice.
 * It deliberately models no transport, persistence, authentication, or live queues.
 */
export class FakeHostSession {
  protected uidCounter = 0n;
  protected readonly hostUid = this.nextUid("host");
  protected readonly principal: Principal = create(PrincipalSchema, {
    principalUid: this.nextUid("pri"),
    kind: PrincipalKind.HUMAN,
    displayName: "Local Owner",
  });
  protected readonly creatorParticipant: Participant = create(ParticipantSchema, {
    participantUid: this.nextUid("prt"),
    kind: ParticipantKind.HUMAN,
    displayName: "Local Owner",
    principalUid: this.principal.principalUid,
    createdAt: deterministicTimestamp(),
  });
  protected readonly limits: Limits = create(LimitsSchema, {
    maxFrameBytes: 1_048_576,
    pingInterval: create(DurationSchema, { seconds: 30n }),
    handshakeDeadline: create(DurationSchema, { seconds: 10n }),
    maxInflightRequests: 64,
    maxSubscriptions: 64,
  });
  protected readonly hello: ServerHello;
  protected negotiatedCapabilities = new Set<string>();
  protected readonly spaces = new Map<string, Space>();
  protected readonly threads = new Map<string, Thread>();
  protected readonly rosters = new Map<string, Participant[]>();
  protected readonly ledgers = new Map<string, EventEnvelope[]>();
  protected readonly turns = new Map<string, Turn>();
  protected readonly dispatches = new Map<string, Dispatch>();
  protected readonly dispatchCreateRequests = new Map<
    string,
    readonly [Uint8Array, CreateDispatchResponse]
  >();
  protected readonly annotations = new Map<string, Annotation>();
  protected readonly readCursors = new Map<string, ReadCursor>();
  protected readonly asks = new Map<string, Ask>();
  protected readonly askRaiseRequests = new Map<string, readonly [Uint8Array, Ask]>();
  protected readonly askAnswerRequests = new Map<string, readonly [Uint8Array, Ask]>();
  protected readonly askCancelRequests = new Map<string, readonly [Uint8Array, Ask]>();
  protected readonly budgets = new Map<string, Budget>();
  protected readonly budgetCreateRequests = new Map<string, readonly [Uint8Array, Budget]>();
  protected readonly budgetSnapshots = new Map<string, readonly string[]>();
  protected readonly retentionFloors = new Map<string, bigint>();
  protected attentionRecentResults: readonly AttentionRecentResultFixture[] = [];
  protected attentionRecentResultLimit = 64;
  protected readonly createRequests = new Map<
    string,
    readonly [name: string, response: CreateSpaceResponse]
  >();

  constructor(
    capabilities: readonly Capability[] = defaultCapabilities(),
    minRevision = 1,
    maxRevision = 1,
  ) {
    if (minRevision === 0 || maxRevision < minRevision) {
      throw new RangeError("revision range must be nonzero and ordered");
    }

    this.hello = create(ServerHelloSchema, {
      hostUid: this.hostUid,
      hostDisplayName: "Deterministic Fake Host",
      minRevision,
      maxRevision,
      capabilities: capabilities.map((capability) =>
        clone(CapabilitySchema, capability)
      ),
      authChallenge: new Uint8Array(32).fill(0xa5),
      limits: clone(LimitsSchema, this.limits),
      authSigningAlgorithms: [SigningAlgorithm.ED25519],
      hostSigningKey: create(PublicSigningKeySchema, {
        algorithm: SigningAlgorithm.ED25519,
        publicKey: new Uint8Array(32).fill(0x5a),
      }),
    });
  }

  serverHello(): ServerHello {
    return clone(ServerHelloSchema, this.hello);
  }

  /** Deterministic conformance-only seed for the generated AttentionSnapshot stream. */
  seedAttentionRecentResults(
    results: readonly AttentionRecentResultFixture[],
    limit = 64,
  ): void {
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw new RangeError("attention recent-result limit must be nonnegative");
    }
    this.attentionRecentResults = results.map((result) => ({
      ...result,
      completedAt: clone(TimestampSchema, result.completedAt),
    }));
    this.attentionRecentResultLimit = limit;
  }

  acceptClientHello(clientHello: ClientHello): Welcome | ProtocolError {
    if (
      clientHello.revision < this.hello.minRevision ||
      clientHello.revision > this.hello.maxRevision
    ) {
      return protocolError(
        ErrorCode.UNSUPPORTED_VERSION,
        `revision ${clientHello.revision} is outside ${this.hello.minRevision}..${this.hello.maxRevision}`,
      );
    }

    const grantedCapabilities = clientHello.requestedCapabilities.flatMap(
      (requested) => {
        const offered = this.hello.capabilities.find(
          (capability) =>
            capability.name === requested.name &&
            capability.version === requested.version,
        );
        return offered === undefined
          ? []
          : [clone(CapabilitySchema, offered)];
      },
    );

    this.negotiatedCapabilities = new Set(
      grantedCapabilities.map((capability) => `${capability.name}/${capability.version}`),
    );

    return create(WelcomeSchema, {
      sessionUid: this.nextUid("ses"),
      revision: clientHello.revision,
      principal: clone(PrincipalSchema, this.principal),
      grantedCapabilities,
      limits: clone(LimitsSchema, this.limits),
    });
  }


  appendSpaceLedgerEvent(
    spaceUid: string,
    event: SpaceLedgerEvent,
    participantUid: string | undefined = this.creatorParticipant.participantUid,
  ): EventEnvelope | ProtocolError {
    const ledger = this.ledgers.get(spaceUid);
    if (ledger === undefined) {
      return protocolError(ErrorCode.NOT_FOUND, "space does not exist");
    }

    const seq = BigInt(ledger.length + 1);
    const envelope = this.makeLedgerEnvelope(
      spaceUid,
      seq,
      event,
      participantUid,
    );
    ledger.push(envelope);
    return clone(EventEnvelopeSchema, envelope);
  }


  spaceLedgerRef(spaceUid: string): StreamRef {
    return create(StreamRefSchema, {
      scopeUid: spaceUid,
      kind: StreamKind.SPACE_LEDGER,
    });
  }

  protected makeLedgerEnvelope(
    spaceUid: string,
    seq: bigint,
    event: SpaceLedgerEvent,
    participantUid: string | undefined,
  ): EventEnvelope {
    return create(EventEnvelopeSchema, {
      stream: this.spaceLedgerRef(spaceUid),
      seq,
      emittedAt: deterministicTimestamp(seq),
      participantUid,
      event: {
        case: "ledger",
        value: clone(SpaceLedgerEventSchema, event),
      },
    });
  }

  protected errorResponse(requestUid: string, error: ProtocolError): Response {
    return create(ResponseSchema, {
      requestUid,
      result: {
        case: "error",
        value: clone(ErrorSchema, error),
      },
    });
  }

  protected nextUid(prefix: string): string {
    this.uidCounter += 1n;
    const counter = this.uidCounter.toString(16).padStart(4, "0");
    return `${prefix}_018f000000007000800000000000${counter}`;
  }
}
