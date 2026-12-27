import { afterEach, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PrincipalKind,
  PublicSigningKeySchema,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  ContentPartSchema,
  GrantApprovalSchema,
  GrantDecision,
  GrantLevel,
  GrantScopeSchema,
  SecurityProfileSchema,
  TextPartSchema,
  ThreadSchema,
  ThreadStatus,
  UserPresenceAssertionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  CreateWorkItemRequestSchema,
  StartWorkItemRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  CreateGrantRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import { WorkMode } from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  DurableHostSecurityStore,
  type HostSigningKeyDescriptor,
  type HostSigningKeyProvider,
} from "./durable-host-security.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import {
  DurablePrincipalAuthorizationCoordinator,
} from "./principal-authorization-coordinator.ts";
import { transportTestUid } from "./transport-test-fixture.ts";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

class TestHostKeyProvider implements HostSigningKeyProvider {
  readonly #keys = new Map<string, HostSigningKeyDescriptor>();
  #next = 0;

  reserveHandle(): string {
    this.#next += 1;
    return `test-host-key-${this.#next}`;
  }

  createAt(handle: string): HostSigningKeyDescriptor {
    const descriptor = {
      handle,
      publicKey: create(PublicSigningKeySchema, {
        algorithm: SigningAlgorithm.ED25519,
        publicKey: new Uint8Array(32).fill(this.#next),
      }),
      protection: "test-only-memory" as const,
    };
    this.#keys.set(handle, descriptor);
    return descriptor;
  }

  publicKey(handle: string) {
    return this.#keys.get(handle)?.publicKey;
  }

  sign(): Uint8Array {
    return new Uint8Array(64);
  }

  destroy(handle: string): void {
    this.#keys.delete(handle);
  }
}

test("coordinator catches up the source before ephemeral ledger activation", () => {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-principal-coordinator-"));
  directories.push(directory);
  const provider = new TestHostKeyProvider();
  let nextUid = 900;
  const security = new DurableHostSecurityStore({
    path: join(directory, "security.sqlite3"),
    keyProvider: provider,
    assertExclusiveHostOwnership: () => {},
    uid: (prefix) => transportTestUid(prefix, nextUid++),
    verifyBootstrapEvidence: () => true,
    authorizeTrustMutation: () => true,
    clock: () => new Date("2026-07-19T12:00:00.000Z"),
  });
  const identity = security.initialize({
    principalDisplayName: "Owner",
    participantDisplayName: "Owner",
    authenticationKey: create(PublicSigningKeySchema, {
      algorithm: SigningAlgorithm.ED25519,
      publicKey: new Uint8Array(32).fill(0x44),
    }),
    evidence: {
      case: "local-user-approval",
      approvalReference: "test",
    },
  });
  const ledgerPath = join(directory, "ledger.sqlite3");
  const authority = {
    localOwnerPrincipalUid: identity.localOwnerPrincipal.principalUid,
    securityProfile: create(SecurityProfileSchema, {
      profileRef: "test",
      displayName: "Test",
    }),
    capabilityRegistry: [{
      capability: "profile.work/1",
      grantable: true,
      levels: [GrantLevel.EXECUTE],
      scopeKinds: ["spaceUid" as const],
      defaultDecision: GrantDecision.DENY as const,
    }, {
      capability: "core.grants/1",
      grantable: true,
      levels: [GrantLevel.WRITE],
      scopeKinds: ["hostWide" as const],
      defaultDecision: GrantDecision.DENY as const,
    }, {
      capability: "test.capability/1",
      grantable: true,
      levels: [GrantLevel.READ, GrantLevel.WRITE],
      scopeKinds: ["spaceUid" as const],
      defaultDecision: GrantDecision.DENY as const,
    }],
  };
  let ledger = new DurableSpaceLedgerRepository(
    ledgerPath,
    () => new Date("2026-07-19T12:00:00.000Z"),
    { grantEvaluatorAuthority: authority },
  );
  const coordinator = new DurablePrincipalAuthorizationCoordinator(
    security,
    ledger,
  );
  expect(coordinator.ready()).toBe(false);
  expect(coordinator.coordinatesRepository(ledger)).toBe(true);
  expect(coordinator.coordinatesTrustStore(security)).toBe(true);
  coordinator.synchronize();
  expect(coordinator.ready()).toBe(true);
  expect(
    coordinator.coordinatesReadyHost(
      security.principalAuthorizationHead()!.hostUid,
    ),
  ).toBe(true);
  expect(
    coordinator.coordinatesReadyHost(transportTestUid("host", 999)),
  ).toBe(false);
  expect(
    ledger.principalAuthorizationSnapshot(
      identity.localOwnerPrincipal.principalUid,
    ).principal.kind,
  ).toBe(PrincipalKind.HUMAN);
  const now = new Date("2026-07-19T12:00:00.000Z");
  const timestamp = create(TimestampSchema, {
    seconds: BigInt(Math.floor(now.getTime() / 1_000)),
  });
  const spaceUid = transportTestUid("spc", 930);
  const threadUid = transportTestUid("thr", 931);
  ledger.createSpace({
    space: create(SpaceSchema, {
      spaceUid,
      name: "Coordinator Work",
      status: SpaceStatus.ACTIVE,
      defaultThreadUid: threadUid,
      createdByParticipantUid:
        identity.localOwnerParticipant.participantUid,
      createdAt: timestamp,
      updatedAt: timestamp,
    }),
    creator: create(
      ParticipantSchema,
      identity.localOwnerParticipant,
    ),
    defaultThread: create(ThreadSchema, {
      threadUid,
      spaceUid,
      title: "Work",
      status: ThreadStatus.ACTIVE,
      createdByParticipantUid:
        identity.localOwnerParticipant.participantUid,
      createdAt: timestamp,
      updatedAt: timestamp,
    }),
    emittedAt: now,
  });
  const actor = {
    principalUid: identity.localOwnerPrincipal.principalUid,
    participantUid: identity.localOwnerParticipant.participantUid,
  };
  const createGrant = create(CreateGrantRequestSchema, {
    capability: "test.capability/1",
    level: GrantLevel.READ,
    decision: GrantDecision.ALLOW,
    principalUid: actor.principalUid,
    participantUid: actor.participantUid,
    scope: create(GrantScopeSchema, {
      scope: { case: "spaceUid", value: spaceUid },
    }),
    reason: "coordinator test",
    idempotencyKey: transportTestUid("idem", 940),
  });
  const createdGrant = coordinator.createGrantIdempotent(
    createGrant,
    transportTestUid("grt", 941),
    actor,
  );
  expect(createdGrant.created).toBe(true);
  expect(createdGrant.grantExpiry).toMatchObject({
    expiredGrantUids: [],
    leaseCutoffs: [],
  });
  expect(createdGrant.response.grant?.level).toBe(GrantLevel.READ);
  expect(createdGrant.grantAuditEnvelopes.map((envelope) =>
    envelope.event.case === "grantAudit"
      ? envelope.event.value.kind.case
      : envelope.event.case
  )).toEqual(["grantCreated"]);
  let routedAllocationCalls = 0;
  const replayedGrant = coordinator.createGrant(
    createGrant,
    actor,
    () => {
      routedAllocationCalls += 1;
      return transportTestUid("grt", 942);
    },
  );
  expect(routedAllocationCalls).toBe(0);
  expect(replayedGrant.case).toBe("created");
  if (replayedGrant.case !== "created") throw new Error("expected replay");
  expect(replayedGrant.result.replayed).toBe(true);
  expect(replayedGrant.result.response).toEqual(createdGrant.response);
  expect(replayedGrant.result.grantAuditEnvelopes).toEqual([]);
  expect(replayedGrant.result.grantExpiry).toBeUndefined();
  const updateGrant = create(CreateGrantRequestSchema, {
    ...createGrant,
    level: GrantLevel.WRITE,
    idempotencyKey: transportTestUid("idem", 943),
  });
  const updatedGrant = coordinator.createGrantIdempotent(
    updateGrant,
    transportTestUid("grt", 944),
    actor,
  );
  expect(updatedGrant.created).toBe(false);
  expect(updatedGrant.response.grant?.grantUid)
    .toBe(createdGrant.response.grant?.grantUid);
  expect(updatedGrant.response.grant?.level).toBe(GrantLevel.WRITE);
  expect(updatedGrant.response.grant?.reason).toBe("coordinator test");
  expect(updatedGrant.grantAuditEnvelopes.map((envelope) =>
    envelope.event.case === "grantAudit"
      ? envelope.event.value.kind.case
      : envelope.event.case
  )).toEqual(["grantUpdated"]);
  const expireGrant = create(CreateGrantRequestSchema, {
    ...updateGrant,
    expiresAt: timestamp,
    idempotencyKey: transportTestUid("idem", 945),
  });
  const expiredGrant = coordinator.createGrantIdempotent(
    expireGrant,
    transportTestUid("grt", 946),
    actor,
  );
  expect(expiredGrant.created).toBe(false);
  expect(expiredGrant.grantExpiry?.expiredGrantUids)
    .toEqual([createdGrant.response.grant!.grantUid]);
  expect(expiredGrant.grantAuditEnvelopes.map((envelope) =>
    envelope.event.case === "grantAudit"
      ? envelope.event.value.kind.case
      : envelope.event.case
  )).toEqual(["grantUpdated", "grantExpired"]);
  const replacementGrant = coordinator.createGrantIdempotent(
    create(CreateGrantRequestSchema, {
      ...updateGrant,
      idempotencyKey: transportTestUid("idem", 947),
    }),
    transportTestUid("grt", 948),
    actor,
  );
  expect(replacementGrant.created).toBe(true);
  expect(replacementGrant.response.grant?.grantUid)
    .not.toBe(createdGrant.response.grant?.grantUid);
  const targetParticipantUid = transportTestUid("prt", 936);
  ledger.admitParticipant(spaceUid, create(ParticipantSchema, {
    participantUid: targetParticipantUid,
    kind: ParticipantKind.HOSTED_AGENT,
    displayName: "Worker",
    principalUid: transportTestUid("pri", 937),
    agentUid: transportTestUid("agt", 938),
    createdAt: timestamp,
  }));
  const workItem = ledger.createWorkItemFoundationIdempotent(
    create(CreateWorkItemRequestSchema, {
      idempotencyKey: transportTestUid("idem", 932),
      workItem: {
        spaceUid,
        threadUid,
        title: "Close the synchronization race",
        promptParts: [create(ContentPartSchema, {
          part: {
            case: "text",
            value: create(TextPartSchema, { text: "Start safely." }),
          },
        })],
        targetParticipantUids: [targetParticipantUid],
        mode: WorkMode.MANUAL,
      },
    }),
    transportTestUid("wrk", 933),
    actor,
    actor,
    now,
  ).response.workItem!;
  ledger.close();

  ledger = new DurableSpaceLedgerRepository(
    ledgerPath,
    () => new Date("2026-07-19T12:00:00.000Z"),
    { grantEvaluatorAuthority: authority },
  );
  expect(ledger.principalAuthorizationReady()).toBe(false);
  const restarted = new DurablePrincipalAuthorizationCoordinator(
    security,
    ledger,
  );
  const started = restarted.beginEligibleManualWorkAttemptIdempotent(
    create(StartWorkItemRequestSchema, {
      workItemUid: workItem.workItemUid,
      idempotencyKey: transportTestUid("idem", 934),
      expectedRevisionCount: workItem.revisionCount,
    }),
    transportTestUid("run", 935),
    actor,
  );
  expect(started.case).toBe("started");
  if (started.case !== "started") throw new Error("expected Work Start");
  expect(started.result.response.workAttempt?.workItemUid)
    .toBe(workItem.workItemUid);
  expect(started.grantExpiry).toMatchObject({
    expiredGrantUids: [],
    leaseCutoffs: [],
  });
  expect(restarted.ready()).toBe(true);
  ledger.close();
  security.close();
});

test("Grant answer replay returns before source synchronization, proof, or allocation", () => {
  const events: string[] = [];
  const response = create(AnswerAskResponseSchema);
  const security = {
    principalAuthorizationHead() {
      events.push("source");
      throw new Error("security must not be read");
    },
    verifyGrantApproval() {
      events.push("verify");
      throw new Error("proof must not be verified");
    },
  } as unknown as DurableHostSecurityStore;
  const ledger = {
    replayGrantAskAnswerIdempotent() {
      events.push("replay");
      return {
        response,
        envelopes: [],
        grantAuditEnvelopes: [],
        replayed: true,
      };
    },
  } as unknown as DurableSpaceLedgerRepository;
  const coordinator = new DurablePrincipalAuthorizationCoordinator(
    security,
    ledger,
  );
  const result = coordinator.answerGrantAsk(
    create(AnswerAskRequestSchema, {
      askUid: transportTestUid("ask", 1000),
      selectedOptionKey: "allow_always",
      idempotencyKey: transportTestUid("idem", 1001),
    }),
    {
      principalUid: transportTestUid("pri", 1002),
      participantUid: transportTestUid("prt", 1003),
      clientUid: transportTestUid("clt", 1004),
    },
    () => {
      events.push("allocate");
      throw new Error("Grant UID must not be allocated");
    },
  );
  expect(result.response).toBe(response);
  expect(events).toEqual(["replay"]);
});

test("Grant answer orders stores and retries a post-proof ledger failure without latching", () => {
  const events: string[] = [];
  const hostUid = transportTestUid("host", 1010);
  const principalUid = transportTestUid("pri", 1011);
  const participantUid = transportTestUid("prt", 1012);
  const clientUid = transportTestUid("clt", 1013);
  const askUid = transportTestUid("ask", 1014);
  const digest = new Uint8Array(32).fill(0x71);
  const head = { hostUid, lastSeq: 0, lastDigestSha256: digest };
  const approval = create(GrantApprovalSchema);
  const assertion = create(UserPresenceAssertionSchema);
  const response = create(AnswerAskResponseSchema);
  let commitAttempts = 0;
  const security = {
    principalAuthorizationHead() {
      events.push("source");
      return head;
    },
    readPrincipalAuthorizationChanges() {
      throw new Error("stable empty source must not need changes");
    },
    verifyGrantApproval() {
      events.push("verify");
      return {
        approvalDigestSha256: new Uint8Array(32).fill(0x72),
        subjectDigestSha256: new Uint8Array(32).fill(0x73),
        challengeNonceSha256: new Uint8Array(32).fill(0x74),
        securityRevisionSha256: new Uint8Array(32).fill(0x75),
        authorizationMethodRef: "test",
        hostUid,
        clientUid,
        principalUid,
        askUid,
        selectedOptionKey: "allow_always" as const,
      };
    },
  } as unknown as DurableHostSecurityStore;
  const ledger = {
    replayGrantAskAnswerIdempotent() {
      events.push("replay");
      return undefined;
    },
    invalidatePrincipalAuthorizationReadiness() {
      events.push("invalidate");
    },
    principalAuthorizationMirrorHead() {
      events.push("mirror");
      return head;
    },
    activatePrincipalAuthorizationMirror() {
      events.push("activate");
    },
    prepareGrantAskAnswerIdempotent() {
      events.push("prepare");
      return {
        case: "pending" as const,
        approval,
        selectedOptionKey: "allow_always" as const,
        requiresUserPresence: true,
        userPresenceAssertion: assertion,
        hostUid,
        requiresCandidateGrantUid: true,
      };
    },
    trustedNow() {
      events.push("clock");
      return new Date("2026-07-20T00:00:00.000Z");
    },
    answerGrantAskIdempotent(
      _request: unknown,
      candidateGrantUid: string | undefined,
    ) {
      events.push(`commit:${candidateGrantUid}`);
      commitAttempts += 1;
      if (commitAttempts === 1) {
        throw new Error("injected ledger failure after proof");
      }
      return {
        response,
        envelopes: [],
        grantAuditEnvelopes: [],
        replayed: false,
      };
    },
  } as unknown as DurableSpaceLedgerRepository;
  const coordinator = new DurablePrincipalAuthorizationCoordinator(
    security,
    ledger,
  );
  const request = create(AnswerAskRequestSchema, {
    askUid,
    selectedOptionKey: "allow_always",
    idempotencyKey: transportTestUid("idem", 1016),
  });
  let allocation = 0;
  const allocate = () => {
    events.push("allocate");
    allocation += 1;
    return transportTestUid("grt", 1014 + allocation);
  };
  expect(() => coordinator.answerGrantAskIdempotent(
    request,
    { principalUid, participantUid, clientUid },
    allocate,
  )).toThrow("injected ledger failure after proof");
  const firstAttemptEvents = events.splice(0);
  const result = coordinator.answerGrantAskIdempotent(
    request,
    { principalUid, participantUid, clientUid },
    allocate,
  );
  expect(result.replayed).toBe(false);
  expect(firstAttemptEvents).toEqual([
    "replay",
    "invalidate",
    "source",
    "mirror",
    "source",
    "mirror",
    "activate",
    "clock",
    "prepare",
    "clock",
    "verify",
    "allocate",
    "clock",
    `commit:${transportTestUid("grt", 1015)}`,
  ]);
  expect(events).toEqual([
    "replay",
    "invalidate",
    "source",
    "mirror",
    "source",
    "mirror",
    "activate",
    "clock",
    "prepare",
    "clock",
    "verify",
    "allocate",
    "clock",
    `commit:${transportTestUid("grt", 1016)}`,
  ]);
});
