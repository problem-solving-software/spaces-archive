import {
  afterEach,
} from "bun:test";
import {
  create,
} from "@bufbuild/protobuf";
import {
  anyPack,
} from "@bufbuild/protobuf/wkt";
import {
  ThreadSchema,
  ThreadStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";

import {
  RequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  createTransportTestFixture,
  signedTransportClientHello,
  transportTestTimestamp,
  transportTestUid,
  type TransportTestFixture,
} from "./transport-test-fixture.ts";
import {
  DurableHostRouter,
} from "./host-router.ts";

export const fixtures: TransportTestFixture[] = [];

export function open(enableVoiceRuntime: boolean, enableCliParityRuntime = false) {
  const fixture = createTransportTestFixture({
    enableVoiceRuntime,
    enableCliParityRuntime,
  });
  fixtures.push(fixture);
  const connection = fixture.router.openConnection("loopback");
  const hello = signedTransportClientHello(
    connection.serverHello(),
    fixture.privateKey,
    {
      clientUid: fixture.clientUid,
      privateKey: fixture.clientPrivateKey,
      publicKey: fixture.clientPublicKey,
    },
    { includeVoice: true },
  );
  const accepted = connection.acceptClientHello(hello);
  if (!("welcome" in accepted)) throw new Error("Voice test authentication failed");
  return { fixture, connection };
}

export function connect(
  fixture: TransportTestFixture,
  router: DurableHostRouter,
  includeAsks = false,
) {
  const connection = router.openConnection("loopback");
  const hello = signedTransportClientHello(
    connection.serverHello(),
    fixture.privateKey,
    {
      clientUid: fixture.clientUid,
      privateKey: fixture.clientPrivateKey,
      publicKey: fixture.clientPublicKey,
    },
    { includeAsks, includeVoice: true },
  );
  const accepted = connection.acceptClientHello(hello);
  if (!("welcome" in accepted)) throw new Error("Voice test authentication failed");
  return connection;
}

export function foundation(fixture: TransportTestFixture) {
  const principalUid = transportTestUid("pri", 1);
  const participantUid = transportTestUid("prt", 2);
  const targetParticipantUid = transportTestUid("prt", 50_002);
  const spaceUid = transportTestUid("spc", 50_003);
  const threadUid = transportTestUid("thr", 50_004);
  const creator = create(ParticipantSchema, {
    participantUid,
    principalUid,
    kind: ParticipantKind.HUMAN,
    displayName: "Owner",
    createdAt: transportTestTimestamp(),
  });
  const thread = create(ThreadSchema, {
    threadUid,
    spaceUid,
    title: "Voice",
    status: ThreadStatus.ACTIVE,
    createdByParticipantUid: participantUid,
    createdAt: transportTestTimestamp(),
    updatedAt: transportTestTimestamp(),
  });
  const space = create(SpaceSchema, {
    spaceUid,
    name: "Voice",
    status: SpaceStatus.ACTIVE,
    defaultThreadUid: threadUid,
    createdByParticipantUid: participantUid,
    createdAt: transportTestTimestamp(),
    updatedAt: transportTestTimestamp(),
  });
  fixture.repository.createSpace({ space, defaultThread: thread, creator });
  fixture.repository.admitParticipant(spaceUid, create(ParticipantSchema, {
    participantUid: targetParticipantUid,
    principalUid: transportTestUid("pri", 50_005),
    agentUid: transportTestUid("agt", 50_006),
    kind: ParticipantKind.HOSTED_AGENT,
    displayName: "Agent",
    createdAt: transportTestTimestamp(),
  }));
  return { principalUid, participantUid, targetParticipantUid, spaceUid, threadUid };
}

export function rpc(method: string, requestUid: string, schema: Parameters<typeof anyPack>[0], payload: Parameters<typeof anyPack>[1]) {
  return create(RequestSchema, {
    requestUid,
    method,
    payload: anyPack(schema, payload),
  });
}

export function payload(result: ReturnType<ReturnType<typeof open>["connection"]["handleRequest"]>) {
  if (result.response.result.case !== "payload") {
    throw new Error(`expected payload, got ${result.response.result.case}`);
  }
  return result.response.result.value;
}

afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

// Re-export for split test files.
export {
  afterEach,
  describe,
  expect,
  test,
} from "bun:test";
export {
  create,
} from "@bufbuild/protobuf";
export {
  anyPack,
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
export {
  AskKind,
  AskState,
  ContentPartSchema,
  DispatchStatus,
  TextPartSchema,
  ThreadSchema,
  ThreadStatus,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  BudgetDraftSchema,
  CreateBudgetRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
export {
  BudgetScopeSchema,
  BudgetWindowKind,
  BudgetWindowSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
export {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
export {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
export {
  RequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
export {
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
export {
  BeginPttRequestSchema,
  BeginPttResponseSchema,
  CancelPttRequestSchema,
  CancelPttResponseSchema,
  CommitPttRequestSchema,
  CommitPttResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
export {
  VoiceCaptureProvenanceSchema,
  VoiceCallState,
  VoiceFailureReason,
  VoiceFailureSchema,
  VoiceRouteCandidateSchema,
  VoiceRouteKind,
  VoiceRouteSchema,
  VoiceSourceSurface,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
export {
  createTransportTestFixture,
  signedTransportClientHello,
  transportTestTimestamp,
  transportTestUid,
  type TransportTestFixture,
} from "./transport-test-fixture.ts";
export {
  createIncompleteAskRouterForTesting,
  DurableHostRouter,
  defaultDeniedGrant,
} from "./host-router.ts";
export {
  canonicalCommitPttRequestBytes,
  voiceCaptureIdempotencyKey,
  voiceRouteCandidateDigest,
} from "../../shared/ts/voice-identity.ts";
