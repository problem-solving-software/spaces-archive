import {
  afterEach,
} from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  createHash,
} from "node:crypto";
import {
  mkdtempSync,
  rmSync,
} from "node:fs";
import {
  tmpdir,
} from "node:os";
import {
  join,
} from "node:path";
import {
  create,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  AnswerCommitMode,
  ApprovalDetailSchema,
  AskKind,
  AskOptionSchema,
  AskExpiryBehavior,
  AskRaisedEventSchema,
  AskSchema,
  AskState,
  AutonomyAnswerDetailSchema,
  AutonomyApprovalSchema,
  AutonomyApprovalVariantSchema,
  AutonomyEnvelopeSchema,
  AutonomyMode,
  CapabilityAllowanceSchema,
  GrantLevel,
  GrantScopeSchema,
  SpaceLedgerEventSchema,
  ThreadSchema,
  ThreadStatus,
  UserPresenceAssertionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  PrincipalKind,
  PrincipalSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  autonomyApprovalSubjectSha256,
} from "./autonomy-approval.ts";
import {
  principalAuthorizationChangeDigestSha256,
  type PrincipalAuthorizationChange,
} from "./principal-authorization-feed.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";

import {
  transportTestUid,
} from "./transport-test-fixture.ts";

export const NOW = new Date("2026-07-19T12:00:00.000Z");

export const HOST_UID = transportTestUid("host", 901);

export const ASK_UID = transportTestUid("ask", 901);

export const CLIENT_UID = transportTestUid("clt", 901);

export const SPACE_UID = transportTestUid("spc", 901);

export const THREAD_UID = transportTestUid("thr", 901);

export const directories: string[] = [];

export function authorityOptions() {
  const ids = new Map<string, number>();
  return {
    autonomyHostUid: HOST_UID,
    autonomyAuthorityUid: (prefix: "aut" | "grt") => {
      const next = (ids.get(prefix) ?? 0) + 1;
      ids.set(prefix, next);
      return transportTestUid(prefix, 930 + next);
    },
    autonomyApprovalPolicy: {
      authorize: () => ({
        evaluationRevisionSha256: new Uint8Array(32).fill(0x41),
      }),
    },
  };
}

export function createFixture(
  repository: DurableSpaceLedgerRepository,
  idleTimeoutMs?: bigint,
  additionalCapability?: string,
) {
  const owner = create(ParticipantSchema, {
    participantUid: "prt_owner",
    kind: ParticipantKind.HUMAN,
    displayName: "Owner",
    principalUid: "pri_00000000000070008000000000000001",
    createdAt: timestamp(NOW),
  });
  const thread = create(ThreadSchema, {
    threadUid: THREAD_UID,
    spaceUid: SPACE_UID,
    title: "Main",
    status: ThreadStatus.ACTIVE,
    createdByParticipantUid: owner.participantUid,
    createdAt: timestamp(NOW),
    updatedAt: timestamp(NOW),
  });
  repository.createSpace({
    space: create(SpaceSchema, {
      spaceUid: SPACE_UID,
      name: "Alpha",
      status: SpaceStatus.ACTIVE,
      defaultThreadUid: thread.threadUid,
      createdByParticipantUid: owner.participantUid,
      createdAt: timestamp(NOW),
      updatedAt: timestamp(NOW),
    }),
    creator: owner,
    defaultThread: thread,
    emittedAt: NOW,
  });
  repository.admitParticipant(SPACE_UID, create(ParticipantSchema, {
    participantUid: "prt_delegate",
    kind: ParticipantKind.HOSTED_AGENT,
    displayName: "Atlas Delegate",
    principalUid: "pri_00000000000070008000000000000002",
    agentUid: "agt_atlas",
    createdAt: timestamp(NOW),
  }));
  return raiseAutonomyAsk(
    repository,
    ASK_UID,
    idleTimeoutMs,
    0,
    additionalCapability,
  );
}

export function raiseAutonomyAsk(
  repository: DurableSpaceLedgerRepository,
  askUid: string,
  idleTimeoutMs?: bigint,
  uniqueness = 0,
  additionalCapability?: string,
) {
  const envelope = create(AutonomyEnvelopeSchema, {
    idleTimeoutMs,
    capabilityAllowances: [
      create(CapabilityAllowanceSchema, {
        capability: "core.conversation",
        maximumLevel: GrantLevel.WRITE,
        scopes: [create(GrantScopeSchema, {
          scope: { case: "spaceUid", value: SPACE_UID },
        })],
      }),
      ...(additionalCapability === undefined
        ? []
        : [create(CapabilityAllowanceSchema, {
          capability: additionalCapability,
          maximumLevel: GrantLevel.EXECUTE,
          scopes: [create(GrantScopeSchema, {
            scope: { case: "spaceUid", value: SPACE_UID },
          })],
        })]),
    ],
  });
  const variant = create(AutonomyApprovalVariantSchema, {
    optionKey: "approve",
    mode: AutonomyMode.BALANCED,
    envelope,
    expiresAt: timestamp(new Date(NOW.getTime() + 60_000)),
    envelopeDigestSha256: digest(
      canonicalProtoBytes(AutonomyEnvelopeSchema, envelope),
    ),
  });
  const approval = create(AutonomyApprovalSchema, {
    delegatePrincipalUid: "pri_00000000000070008000000000000002",
    delegateParticipantUid: "prt_delegate",
    spaceUid: SPACE_UID,
    threadUid: THREAD_UID,
    missionDigestSha256: new Uint8Array(32).fill(0x21 + uniqueness),
    missionSummary:
      `Complete the bounded conversation mission ${uniqueness}`,
    variants: [variant],
    challengeNonce: new Uint8Array(32).fill(0x31 + uniqueness),
  });
  const approvalDigestSha256 = new Uint8Array(32).fill(
    0x51 + uniqueness,
  );
  const ask = create(AskSchema, {
    askUid,
    spaceUid: SPACE_UID,
    askingParticipantUid: "prt_delegate",
    kind: AskKind.APPROVAL,
    state: AskState.PENDING,
    prompt: "Approve Atlas mission?",
    body: "Review the exact bounded envelope.",
    options: [
      create(AskOptionSchema, {
        optionKey: "approve",
        label: "Approve",
      }),
      create(AskOptionSchema, {
        optionKey: "deny",
        label: "Deny",
      }),
    ],
    allowsFreeText: false,
    timeoutMs: 120_000n,
    expiryBehavior: AskExpiryBehavior.FAIL,
    expiresAt: timestamp(new Date(NOW.getTime() + 120_000)),
    commitMode: AnswerCommitMode.FORK_RESUME,
    detail: {
      case: "approval",
      value: create(ApprovalDetailSchema, {
        approval: { case: "autonomy", value: approval },
      }),
    },
    createdAt: timestamp(NOW),
    threadUid: THREAD_UID,
  });
  repository.append(SPACE_UID, {
    participantUid: "prt_delegate",
    emittedAt: NOW,
    event: create(SpaceLedgerEventSchema, {
      event: {
        case: "askRaised",
        value: create(AskRaisedEventSchema, { ask }),
      },
    }),
  });
  return { approval, variant, askUid, approvalDigestSha256 };
}

export function answerRequest(
  fixture: ReturnType<typeof createFixture>,
  signature: Uint8Array,
  idempotencyKey: string,
) {
  const assertion = create(UserPresenceAssertionSchema, {
    clientUid: CLIENT_UID,
    challengeNonce: fixture.approval.challengeNonce,
    approvalDigestSha256: fixture.approvalDigestSha256,
    signature,
  });
  return create(AnswerAskRequestSchema, {
    askUid: fixture.askUid,
    selectedOptionKey: "approve",
    idempotencyKey,
    detail: {
      case: "autonomy",
      value: create(AutonomyAnswerDetailSchema, {
        userPresenceAssertion: assertion,
      }),
    },
  });
}

export function receipt(fixture: ReturnType<typeof createFixture>) {
  return {
    approvalDigestSha256: fixture.approvalDigestSha256,
    subjectDigestSha256: autonomyApprovalSubjectSha256(
      fixture.approval,
      fixture.variant,
      "approve",
    ),
    challengeNonceSha256: digest(fixture.approval.challengeNonce),
    securityRevisionSha256: new Uint8Array(32).fill(0x61),
    authorizationMethodRef: "spaces.user-presence/approval-key",
    hostUid: HOST_UID,
    clientUid: CLIENT_UID,
    principalUid: "pri_00000000000070008000000000000001",
    askUid: fixture.askUid,
    selectedOptionKey: "approve",
  };
}

export function authorityCounts(path: string) {
  const database = new Database(path, { readonly: true, strict: true });
  try {
    const count = (table: string) =>
      (database.query(`SELECT count(*) AS count FROM ${table}`).get() as {
        count: number;
      }).count;
    return {
      grants: count("grants"),
      sessions: count("autonomy_sessions"),
      approvals: count("autonomy_ask_approvals"),
      deliveries: count("autonomy_answer_deliveries"),
    };
  } finally {
    database.close(false);
  }
}

export function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-autonomy-"));
  directories.push(directory);
  return join(directory, "host.sqlite3");
}

export function authorizationChange(input: {
  seq: number;
  hostUid: string;
  principalUid: string;
  localOwner?: boolean;
  disabledAt?: Date;
  previousDigestSha256?: Uint8Array;
}): PrincipalAuthorizationChange {
  const principal = create(PrincipalSchema, {
    principalUid: input.principalUid,
    kind: input.localOwner
      ? PrincipalKind.HUMAN
      : PrincipalKind.HOSTED_AGENT,
    displayName: input.localOwner ? "Owner" : "Delegate",
    localOwner: input.localOwner ?? false,
    disabledAt: input.disabledAt
      ? timestamp(input.disabledAt)
      : undefined,
  });
  const unsigned = {
    seq: input.seq,
    hostUid: input.hostUid,
    principalUid: input.principalUid,
    principal,
    localOwner: input.localOwner ?? false,
    disabledAt: input.disabledAt,
    kind: input.disabledAt ? "disabled" as const : "created" as const,
    previousDigestSha256:
      input.previousDigestSha256 ?? new Uint8Array(32),
    committedAt: new Date(NOW.getTime() + input.seq),
  };
  return {
    ...unsigned,
    rowDigestSha256: principalAuthorizationChangeDigestSha256(unsigned),
  };
}

export function timestamp(date: Date) {
  const milliseconds = date.getTime();
  const seconds = Math.floor(milliseconds / 1_000);
  return create(TimestampSchema, {
    seconds: BigInt(seconds),
    nanos: (milliseconds - seconds * 1_000) * 1_000_000,
  });
}

export function digest(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(bytes).digest());
}

export function sequenceBytes(sequence: bigint): Uint8Array {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(sequence);
  return bytes;
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Re-export for split test files.
export {
  afterEach,
  describe,
  expect,
  test,
} from "bun:test";
export {
  Database,
} from "bun:sqlite";
export {
  createHash,
} from "node:crypto";
export {
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
export {
  tmpdir,
} from "node:os";
export {
  join,
} from "node:path";
export {
  clone,
  create,
  fromBinary,
} from "@bufbuild/protobuf";
export {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
export {
  AnswerCommitMode,
  ApprovalDetailSchema,
  AskKind,
  AskOptionSchema,
  AskExpiryBehavior,
  AskRaisedEventSchema,
  AskSchema,
  AskState,
  AutonomyAnswerDetailSchema,
  AutonomyApprovalSchema,
  AutonomyApprovalVariantSchema,
  AutonomyEnvelopeSchema,
  AutonomyMode,
  AutonomySessionSchema,
  AutonomyState,
  CapabilityAllowanceSchema,
  ContentPartSchema,
  GrantDecision,
  GrantAuditKind,
  GrantLevel,
  GrantSchema,
  GrantScopeSchema,
  SecurityProfileSchema,
  SpaceLedgerEventSchema,
  ThreadSchema,
  ThreadStatus,
  TextPartSchema,
  UserPresenceAssertionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  AnswerAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
export {
  GetAutonomySessionResponseSchema,
  ListAutonomySessionsResponseSchema,
  RevokeAutonomySessionRequestSchema,
  RevokeAutonomySessionResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
export {
  CreateWorkItemRequestSchema,
  StartWorkItemRequestSchema,
  UpdateWorkItemRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
export {
  WorkAttemptState,
  WorkMode,
  WorkSkipReason,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
export {
  PrincipalKind,
  PrincipalSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
export {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
export {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
export {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
export {
  autonomyApprovalSubjectSha256,
} from "./autonomy-approval.ts";
export {
  principalAuthorizationChangeDigestSha256,
  type PrincipalAuthorizationChange,
} from "./principal-authorization-feed.ts";
export {
  DEFAULT_WORK_STORAGE_LIMITS,
  DurableLedgerInvariantError,
  DurableSpaceLedgerRepository,
  DurableWorkCapacityError,
} from "./durable-space-ledger.ts";
export {
  MAXIMUM_AUTONOMY_SESSION_PAGE_CURSOR_TOKEN,
} from "./autonomy-session-page-cursor.ts";
export {
  protoJsonStreamEventFrameByteLength,
  protoJsonSuccessResponseFrameByteLength,
} from "./proto-json-frame-codec.ts";
export {
  transportTestUid,
} from "./transport-test-fixture.ts";
