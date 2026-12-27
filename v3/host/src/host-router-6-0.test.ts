import { describe, expect, test } from "bun:test";
import {
  createHash,
} from "node:crypto";
import {
  clone,
  create,
  toBinary,
} from "@bufbuild/protobuf";
import {
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  AskKind,
  ContentPartSchema,
  GrantLevel as GrantLevelValue,
  TextPartSchema,
  ImagePartSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentSessionSchema,
  AgentSessionState,
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  MaterializedContentPartSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
  ResourceAuthoritySchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  CreateDispatchResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  ReportPresenceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/attention_service_pb.ts";
import {
  AgentTurnAskIntentSchema,
  ConsumeExecutionLeaseRequestSchema,
  RequestAgentTurnAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  AgentPresenceState,
  HumanAttention,
} from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  GetMemoryEntryResponseSchema,
  QueryMemoryResponseSchema,
  WriteMemoryEntryRequestSchema,
  WriteMemoryEntryResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";
import {
  MemoryEntryKind,
  MemoryEntrySchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  StreamRefSchema,
  StreamSelectorSchema,
  SubscribeRequestSchema,
  SubscribeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  DurableHostRouter,
} from "./host-router.ts";
import {
  FIXED_DATE,
  admitHostedAgent,
  archiveMemoryRequest,
  authenticate,
  authenticateWithClient,
  createDispatchRequest,
  createSpaceRequest,
  ed25519KeyPair,
  fixture,
  getMemoryRequest,
  queryMemoryRequest,
  reportPresenceRequest,
  request,
  setReadCursorRequest,
  successPayload,
  timestamp,
  uid,
  writeMemoryRequest,
} from "./host-router-helpers.ts";

describe("DurableHostRouter", () => {
test("emits personalized current Attention for presence and cursor changes", () => {
    const values = fixture();
    let now = FIXED_DATE;
    const configuration = {
      ...values.configuration,
      clock: () => now,
    };
    const clientPair = ed25519KeyPair();
    const clientUid = uid("clt", 470);
    values.clients.set(clientUid, {
      clientUid,
      principalUid: values.principal.principalUid,
      authenticationKey: clientPair.publicKey,
      revoked: false,
    });
    try {
      const router = new DurableHostRouter(configuration);
      const connection = authenticateWithClient(
        router,
        configuration,
        values.pair.privateKey,
        clientUid,
        clientPair,
      ).connection;
      const visible = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 470), "attention-visible", "Visible"),
      )), CreateSpaceResponseSchema)!.space!;
      const hidden = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 471), "attention-hidden", "Hidden"),
      )), CreateSpaceResponseSchema)!.space!;
      values.authorization.deniedSpaceUids.add(hidden.spaceUid);

      const agent = admitHostedAgent(
        values.repository,
        visible.spaceUid,
        478,
      );
      const dispatch = anyUnpack(successPayload(connection.handleRequest(
        createDispatchRequest(
          uid("req", 478),
          visible.spaceUid,
          visible.defaultThreadUid,
          [agent.participantUid],
          "attention-agent-dispatch",
        ),
      )), CreateDispatchResponseSchema)!.dispatch!;
      const inputTurn = values.repository.findTurnView(
        dispatch.inputTurnUid,
      )!.turn!;
      const targetTurnUid = dispatch.targets[0]!.turnUid;
      const materializedContext = create(
        MaterializedExecutionContextSchema,
        {
          inputTurnUid: inputTurn.turnUid,
          turns: [create(MaterializedTurnSchema, {
            turnUid: inputTurn.turnUid,
            participantUid: inputTurn.participantUid,
            threadUid: inputTurn.threadUid,
            spaceUid: inputTurn.spaceUid,
            contentParts: inputTurn.parts.map((part, partIndex) =>
              create(MaterializedContentPartSchema, {
                partIndex,
                part: clone(ContentPartSchema, part),
              })
            ),
          })],
        },
      );
      const contextManifest = create(ContextManifestSchema, {
        turnUids: [inputTurn.turnUid],
      });
      contextManifest.canonicalSha256 = createHash("sha256")
        .update(canonicalProtoBytes(ContextManifestSchema, contextManifest))
        .digest();
      const authority = create(ExecutionAuthoritySchema, {
        resources: create(ResourceAuthoritySchema, {
          maximumContextBytes: 4_096n,
        }),
      });
      const agentSession = create(AgentSessionSchema, {
        agentSessionUid: uid("ags", 478),
        agentUid: agent.agentUid!,
        participantUid: agent.participantUid,
        spaceUid: visible.spaceUid,
        threadUid: visible.defaultThreadUid,
        harnessRef: "harness.attention",
        providerRef: "provider.attention",
        modelRef: "model.attention",
        state: AgentSessionState.READY,
        createdAt: timestamp(),
        updatedAt: timestamp(),
      });
      const lease = create(ExecutionLeaseSchema, {
        executionLeaseUid: uid("exl", 478),
        workerRef: "worker.attention",
        principalUid: agent.principalUid!,
        participantUid: agent.participantUid,
        agentSessionUid: agentSession.agentSessionUid,
        dispatchUid: dispatch.dispatchUid,
        turnUid: targetTurnUid,
        contextManifestSha256: contextManifest.canonicalSha256,
        nonce: new Uint8Array(32).fill(0x47),
        issuedAt: timestamp(),
        expiresAt: timestamp(3_600n),
        hostSignature: new Uint8Array(64).fill(0x48),
        contextManifest,
        authority,
        authoritySha256: createHash("sha256")
          .update(canonicalProtoBytes(ExecutionAuthoritySchema, authority))
          .digest(),
        purpose: ExecutionLeasePurpose.AGENT_TURN,
        materializedContextSha256: createHash("sha256")
          .update(canonicalProtoBytes(
            MaterializedExecutionContextSchema,
            materializedContext,
          ))
          .digest(),
      });
      values.repository.issueAgentTurnExecutionLease(
        lease,
        agentSession,
        materializedContext,
      );
      const workerGeneration =
        values.repository.allocateExecutionLeaseWorkerGeneration(
          lease.executionLeaseUid,
        );

      const events: Array<Parameters<Parameters<typeof connection.attachEventSink>[0]>[0]> = [];
      connection.attachEventSink((event) => {
        events.push(event);
        return true;
      });
      const subscribed = connection.handleRequest(request(
        uid("req", 472),
        "spaces.v1.StreamControlService.Subscribe",
        SubscribeRequestSchema,
        create(SubscribeRequestSchema, {
          streams: [create(StreamSelectorSchema, {
            stream: create(StreamRefSchema, {
              kind: StreamKind.ATTENTION,
              scopeUid: configuration.serverHello.hostUid,
            }),
            start: { case: "fromNow", value: true },
          })],
        }),
      ));
      const acknowledgement = anyUnpack(
        successPayload(subscribed),
        SubscribeResponseSchema,
      )!.streams[0]!;
      expect(events).toEqual([]);
      subscribed.afterResponse?.();
      expect(events).toHaveLength(1);
      expect(events[0]?.seq).toBe(acknowledgement.lastSeq);
      expect(acknowledgement.retentionFloorSeq).toBe(acknowledgement.lastSeq);
      const initial = events[0]?.event.case === "attention"
        ? events[0].event.value
        : undefined;
      expect(initial?.threads.map((thread) => thread.spaceUid)).toEqual([visible.spaceUid]);
      expect(initial?.threads[0]?.unreadEventCount).toBe(2);
      expect(initial?.humans).toEqual([]);
      expect(initial?.agents).toHaveLength(1);
      expect(initial?.agents[0]).toMatchObject({
        participantUid: agent.participantUid,
        state: AgentPresenceState.IDLE,
        spaceUid: visible.spaceUid,
        threadUid: visible.defaultThreadUid,
        activities: [{
          agentSessionUid: agentSession.agentSessionUid,
          state: AgentPresenceState.IDLE,
          spaceUid: visible.spaceUid,
          threadUid: visible.defaultThreadUid,
        }],
      });
      expect(initial?.threads[0]?.activeAgentCount).toBe(0);
      expect(initial?.projection?.omittedRecentResultCount).toBe(0);
      expect(initial?.projection?.complete).toBe(true);

      values.repository.consumeExecutionLease(
        create(ConsumeExecutionLeaseRequestSchema, {
          executionLeaseUid: lease.executionLeaseUid,
          workerRef: lease.workerRef,
          nonce: lease.nonce,
          hostSignature: lease.hostSignature,
        }),
      );
      connection.pumpSubscriptions();
      const workingEvent = events.at(-1);
      const working = workingEvent?.event.case === "attention"
        ? workingEvent.event.value
        : undefined;
      expect(working?.agents[0]?.state)
        .toBe(AgentPresenceState.WORKING);
      expect(working?.agents[0]?.activities[0]).toMatchObject({
        turnUid: targetTurnUid,
        dispatchUid: dispatch.dispatchUid,
      });
      expect(working?.threads[0]?.activeAgentCount).toBe(1);

      const raised = values.repository.raiseAgentTurnAsk({
        askUid: "ask_018f0e7e2a0b747880000000000001de",
        workerGeneration,
        request: create(RequestAgentTurnAskRequestSchema, {
          executionLeaseUid: lease.executionLeaseUid,
          acknowledgedProgressSeq: 0n,
          intent: create(AgentTurnAskIntentSchema, {
            kind: AskKind.QUESTION,
            prompt: "Continue this projected execution?",
            allowsFreeText: true,
          }),
          idempotencyKey: "attention-agent-ask",
        }),
      });
      connection.pumpSubscriptions();
      const waitingEvent = events.at(-1);
      const waiting = waitingEvent?.event.case === "attention"
        ? waitingEvent.event.value
        : undefined;
      expect(waiting?.agents[0]?.state)
        .toBe(AgentPresenceState.WAITING_ASK);
      expect(waiting?.agents[0]?.pendingAskUid).toBe(raised.ask.askUid);
      expect(waiting?.agents[0]?.activities[0]?.pendingAskUid)
        .toBe(raised.ask.askUid);
      expect(waiting?.pendingAsks.map(({ askUid }) => askUid))
        .toContain(raised.ask.askUid);
      expect(waiting?.threads[0]?.activeAgentCount).toBe(1);
      const ledgerHeadBeforeAskSeen = values.repository.lastSequence(visible.spaceUid);
      expect(waiting?.pendingAsks.find(({ askUid }) => askUid === raised.ask.askUid)?.raisedSeq)
        .toBe(raised.ask.raisedSeq);
      expect(connection.handleRequest(setReadCursorRequest(
        uid("req", 479),
        visible.spaceUid,
        visible.defaultThreadUid,
        raised.ask.raisedSeq,
      )).response.result.case).toBe("payload");
      connection.pumpSubscriptions();
      const askSeenEvent = events.at(-1);
      const askSeen = askSeenEvent?.event.case === "attention"
        ? askSeenEvent.event.value
        : undefined;
      expect(askSeen?.pendingAsks.find(({ askUid }) => askUid === raised.ask.askUid)?.raisedSeq)
        .toBeLessThanOrEqual(
        askSeen?.readCursors[0]?.seenSeq ?? -1n,
      );
      expect(values.repository.lastSequence(visible.spaceUid))
        .toBe(ledgerHeadBeforeAskSeen);

      values.repository.reconcileNonresumableAgentTurnCrash(
        lease.executionLeaseUid,
        create(ErrorSchema, {
          code: ErrorCode.UNAVAILABLE,
          message: "projected Worker disappeared",
          retryable: true,
        }),
      );
      connection.pumpSubscriptions();
      const disconnectedEvent = events.at(-1);
      const disconnected = disconnectedEvent?.event.case === "attention"
        ? disconnectedEvent.event.value
        : undefined;
      expect(disconnected?.agents[0]?.state)
        .toBe(AgentPresenceState.DISCONNECTED);
      expect(disconnected?.agents[0]?.pendingAskUid).toBeUndefined();
      expect(disconnected?.pendingAsks.map(({ askUid }) => askUid))
        .not.toContain(raised.ask.askUid);
      expect(disconnected?.threads[0]?.activeAgentCount).toBe(0);

      const beforePresence = events.length;
      expect(anyUnpack(successPayload(connection.handleRequest(reportPresenceRequest(
        uid("req", 473),
        HumanAttention.ACTIVE,
        visible.spaceUid,
        visible.defaultThreadUid,
      ))), ReportPresenceResponseSchema)).toBeDefined();
      connection.pumpSubscriptions();
      expect(events).toHaveLength(beforePresence + 1);
      const presentEvent = events.at(-1);
      const present = presentEvent?.event.case === "attention"
        ? presentEvent.event.value
        : undefined;
      expect(present?.humans[0]?.clientUid).toBe(clientUid);
      expect(present?.humans[0]?.focusedThreadUid).toBe(visible.defaultThreadUid);
      const presenceSequence = presentEvent!.seq;
      now = new Date(FIXED_DATE.getTime() + 4_000);
      connection.handleRequest(reportPresenceRequest(
        uid("req", 474),
        HumanAttention.ACTIVE,
        visible.spaceUid,
        visible.defaultThreadUid,
      ));
      connection.pumpSubscriptions();
      expect(events).toHaveLength(beforePresence + 1);

      const hiddenFocus = connection.handleRequest(reportPresenceRequest(
        uid("req", 475),
        HumanAttention.ACTIVE,
        hidden.spaceUid,
        hidden.defaultThreadUid,
      ));
      expect(hiddenFocus.response.result.case).toBe("payload");
      connection.pumpSubscriptions();
      const filteredEvent = events.at(-1);
      const filtered = filteredEvent?.event.case === "attention"
        ? filteredEvent.event.value
        : undefined;
      expect(filtered?.humans[0]?.focusedSpaceUid).toBeUndefined();
      expect(filtered?.threads.some((thread) => thread.spaceUid === hidden.spaceUid)).toBe(false);

      const visibleHeadBeforeRead =
        values.repository.lastSequence(visible.spaceUid);
      connection.handleRequest(setReadCursorRequest(
        uid("req", 476),
        visible.spaceUid,
        visible.defaultThreadUid,
        visibleHeadBeforeRead,
      ));
      connection.pumpSubscriptions();
      const cursorEvent = events.at(-1);
      const cursorSnapshot = cursorEvent?.event.case === "attention"
        ? cursorEvent.event.value
        : undefined;
      expect(cursorSnapshot?.readCursors[0]?.participantUid)
        .toBe(values.participant.participantUid);
      expect(cursorSnapshot?.threads[0]?.unreadEventCount).toBe(0);
      expect(events.at(-1)!.seq).toBeGreaterThan(presenceSequence);

      const beforeStale = events.length;
      now = new Date(FIXED_DATE.getTime() + 16_000);
      connection.pumpSubscriptions();
      expect(events).toHaveLength(beforeStale);
      now = new Date(FIXED_DATE.getTime() + 20_000);
      connection.pumpSubscriptions();
      expect(events).toHaveLength(beforeStale + 1);
      const staleEvent = events.at(-1);
      const stale = staleEvent?.event.case === "attention"
        ? staleEvent.event.value
        : undefined;
      expect(stale?.humans[0]?.attention).toBe(HumanAttention.INACTIVE);

      connection.close();
      const replacement = authenticateWithClient(
        router,
        configuration,
        values.pair.privateKey,
        clientUid,
        clientPair,
      ).connection;
      const replacementEvents: typeof events = [];
      replacement.attachEventSink((event) => {
        replacementEvents.push(event);
        return true;
      });
      const replacementSubscribe = replacement.handleRequest(request(
        uid("req", 477),
        "spaces.v1.StreamControlService.Subscribe",
        SubscribeRequestSchema,
        create(SubscribeRequestSchema, {
          streams: [create(StreamSelectorSchema, {
            stream: create(StreamRefSchema, {
              kind: StreamKind.ATTENTION,
              scopeUid: configuration.serverHello.hostUid,
            }),
            start: { case: "fromEarliest", value: true },
          })],
        }),
      ));
      replacementSubscribe.afterResponse?.();
      expect(replacementEvents).toHaveLength(1);
      expect(replacementEvents[0]?.event.case === "attention"
        ? replacementEvents[0].event.value.humans
        : undefined).toEqual([]);
      replacement.close();
    } finally {
      values.repository.close();
    }
  });

test("routes durable shared Memory with grants, max-wins supersession, and pinned queries", () => {
    const values = fixture();
    try {
      const connection = authenticate(values.configuration, values.pair.privateKey).connection;
      const space = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 500), "memory-space", "Shared memory"),
      )), CreateSpaceResponseSchema)!.space!;
      const first = anyUnpack(successPayload(connection.handleRequest(writeMemoryRequest(
        uid("req", 501),
        space.spaceUid,
        "blue note",
        "memory-first",
        { tags: ["blue", "shared"], slot: "status" },
      ))), WriteMemoryEntryResponseSchema)!.entry!;
      expect(first.createdByParticipantUid).toBe(values.participant.participantUid);
      expect(values.repository.memoryStreamBoundary(space.spaceUid).lastSequence).toBe(1n);

      const replay = anyUnpack(successPayload(connection.handleRequest(writeMemoryRequest(
        uid("req", 502),
        space.spaceUid,
        "blue note",
        "memory-first",
        { tags: ["shared", "blue"], slot: "status" },
      ))), WriteMemoryEntryResponseSchema)!.entry!;
      expect(replay).toEqual(first);
      expect(values.repository.memoryStreamBoundary(space.spaceUid).lastSequence).toBe(1n);
      const conflict = connection.handleRequest(writeMemoryRequest(
        uid("req", 503),
        space.spaceUid,
        "changed",
        "memory-first",
        { tags: ["shared", "blue"], slot: "status" },
      ));
      expect(
        conflict.response.result.case === "error" && conflict.response.result.value.code,
      ).toBe(ErrorCode.INVALID_ARGUMENT);
      const emptySlot = connection.handleRequest(writeMemoryRequest(
        uid("req", 514),
        space.spaceUid,
        "invalid slot",
        "memory-empty-slot",
        { slot: "" },
      ));
      expect(
        emptySlot.response.result.case === "error" && emptySlot.response.result.value.code,
      ).toBe(ErrorCode.INVALID_ARGUMENT);

      const second = anyUnpack(successPayload(connection.handleRequest(writeMemoryRequest(
        uid("req", 504),
        space.spaceUid,
        "green note",
        "memory-second",
        { tags: ["shared", "green"], slot: "status" },
      ))), WriteMemoryEntryResponseSchema)!.entry!;
      expect(second.supersedesMemoryEntryUid).toBe(first.memoryEntryUid);
      expect(anyUnpack(successPayload(connection.handleRequest(getMemoryRequest(
        uid("req", 505),
        first.memoryEntryUid,
      ))), GetMemoryEntryResponseSchema)!.entry?.supersededByMemoryEntryUid)
        .toBe(second.memoryEntryUid);
      expect(anyUnpack(successPayload(connection.handleRequest(queryMemoryRequest(
        uid("req", 506),
        space.spaceUid,
        { tags: ["shared"] },
      ))), QueryMemoryResponseSchema)!.entries.map((entry) => entry.memoryEntryUid))
        .toEqual([second.memoryEntryUid]);

      const other = create(ParticipantSchema, {
        participantUid: uid("prt", 510),
        kind: ParticipantKind.HUMAN,
        displayName: "Other memory writer",
        principalUid: uid("pri", 510),
        createdAt: timestamp(),
      });
      values.repository.admitParticipant(space.spaceUid, other);
      const otherEntry = create(MemoryEntrySchema, {
        memoryEntryUid: uid("mem", 510),
        spaceUid: space.spaceUid,
        kind: MemoryEntryKind.NOTE,
        parts: [create(ContentPartSchema, {
          part: { case: "text", value: create(TextPartSchema, { text: "other" }) },
        })],
        key: "other-slot",
        createdByParticipantUid: other.participantUid,
        createdAt: timestamp(1n),
      });
      values.repository.writeMemoryEntryIdempotent(otherEntry, {
        principalUid: other.principalUid!,
        method: "spaces.v1.MemoryService.WriteMemoryEntry",
        key: "other-memory",
        requestBytes: new TextEncoder().encode("other-memory"),
      });
      values.authorization.deniedLevels.add(GrantLevelValue.EXECUTE);
      const poisoned = connection.handleRequest(writeMemoryRequest(
        uid("req", 507),
        space.spaceUid,
        "replace other",
        "replace-other",
        { slot: "other-slot" },
      ));
      expect(
        poisoned.response.result.case === "error" && poisoned.response.result.value.code,
      ).toBe(ErrorCode.PERMISSION_DENIED);
      const instruction = connection.handleRequest(writeMemoryRequest(
        uid("req", 508),
        space.spaceUid,
        "do unsafe thing",
        "instruction",
        { kind: MemoryEntryKind.INSTRUCTION },
      ));
      expect(
        instruction.response.result.case === "error" && instruction.response.result.value.code,
      ).toBe(ErrorCode.PERMISSION_DENIED);
      values.authorization.deniedLevels.clear();

      const unresolvedArtifact = connection.handleRequest(request(
        uid("req", 513),
        "spaces.v1.MemoryService.WriteMemoryEntry",
        WriteMemoryEntryRequestSchema,
        create(WriteMemoryEntryRequestSchema, {
          spaceUid: space.spaceUid,
          kind: MemoryEntryKind.REFERENCE,
          parts: [create(ContentPartSchema, {
            part: {
              case: "image",
              value: create(ImagePartSchema, {
                artifactUid: uid("art", 513),
                artifactVersion: 1,
                mediaType: "image/png",
                contentSha256: new Uint8Array(32).fill(0x51),
                sizeBytes: 1n,
              }),
            },
          })],
          idempotencyKey: "unresolved-memory-artifact",
        }),
      ));
      expect(
        unresolvedArtifact.response.result.case === "error" &&
          unresolvedArtifact.response.result.value.code,
      ).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);

      const firstPage = anyUnpack(successPayload(connection.handleRequest(queryMemoryRequest(
        uid("req", 509),
        space.spaceUid,
        { includeSuperseded: true, limit: 1 },
      ))), QueryMemoryResponseSchema)!;
      expect(firstPage.entries).toHaveLength(1);
      expect(firstPage.nextCursor).toBeDefined();
      connection.handleRequest(archiveMemoryRequest(
        uid("req", 510),
        second.memoryEntryUid,
      ));
      connection.handleRequest(writeMemoryRequest(
        uid("req", 511),
        space.spaceUid,
        "later",
        "memory-later",
      ));
      const secondPage = anyUnpack(successPayload(connection.handleRequest(queryMemoryRequest(
        uid("req", 512),
        space.spaceUid,
        {
          includeSuperseded: true,
          limit: 1,
          cursor: firstPage.nextCursor!,
        },
      ))), QueryMemoryResponseSchema)!;
      expect(secondPage.asOfSeq).toBe(firstPage.asOfSeq);
      expect(secondPage.entries).toHaveLength(1);
      expect(secondPage.entries[0]?.memoryEntryUid)
        .not.toBe(firstPage.entries[0]?.memoryEntryUid);
    } finally {
      values.repository.close();
    }
  });

test("enforces the exact protobuf Memory entry and negotiated page limits", () => {
    const values = fixture();
    const capability = values.configuration.serverHello.capabilities.find(
      (candidate) => candidate.name === "core.memory" && candidate.version === 1,
    );
    if (capability === undefined) throw new Error("core.memory capability is missing");
    const exactEntry = create(MemoryEntrySchema, {
      memoryEntryUid: uid("mem", 101),
      spaceUid: uid("spc", 101),
      kind: MemoryEntryKind.NOTE,
      parts: [create(ContentPartSchema, {
        part: { case: "text", value: create(TextPartSchema, { text: "cap" }) },
      })],
      createdByParticipantUid: values.participant.participantUid,
      createdAt: timestamp(),
    });
    capability.limits.max_memory_entry_bytes = BigInt(
      toBinary(MemoryEntrySchema, exactEntry).byteLength,
    );
    try {
      const connection = authenticate(values.configuration, values.pair.privateKey).connection;
      const space = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 515), "memory-cap-space", "Memory cap"),
      )), CreateSpaceResponseSchema)!.space!;
      expect(space.spaceUid).toBe(exactEntry.spaceUid);

      const atCap = connection.handleRequest(writeMemoryRequest(
        uid("req", 516),
        space.spaceUid,
        "cap",
        "memory-at-cap",
      ));
      expect(atCap.response.result.case).toBe("payload");
      expect(values.repository.memoryStreamBoundary(space.spaceUid).lastSequence).toBe(1n);

      const overCap = connection.handleRequest(writeMemoryRequest(
        uid("req", 517),
        space.spaceUid,
        "caps",
        "memory-over-cap",
      ));
      expect(
        overCap.response.result.case === "error" && overCap.response.result.value.code,
      ).toBe(ErrorCode.RESOURCE_EXHAUSTED);
      expect(values.repository.memoryStreamBoundary(space.spaceUid).lastSequence).toBe(1n);

      const oversizedPage = connection.handleRequest(queryMemoryRequest(
        uid("req", 518),
        space.spaceUid,
        { limit: 101 },
      ));
      expect(
        oversizedPage.response.result.case === "error" &&
          oversizedPage.response.result.value.code,
      ).toBe(ErrorCode.RESOURCE_EXHAUSTED);
    } finally {
      values.repository.close();
    }
  });
});
