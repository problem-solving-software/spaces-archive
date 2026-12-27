/**
 * Re-export barrel: transport-test-fixture.ts split by domain.
 * Every declaration is re-exported so consumer imports are unchanged.
 */

export {
  CLI_PARITY_EXECUTOR_AUTH_SEED_HEX,
  CLI_PARITY_EXECUTOR_PARTICIPANT_UID,
  TRANSPORT_TEST_DATE,
  cliParityBridgeStorage,
  cliParityExecutorRecord,
  createTransportTestFixture,
  signedTransportClientHello,
  transportTestTimestamp,
  transportTestUid,
  type TransportTestFixture,
  type TransportTestFixtureOptions,
} from "./y-transport-test-fixture-misc.ts";
export {
  CLI_PARITY_EXECUTOR_PRINCIPAL_UID,
  VOICE_ROUTING_CONTROLLER_PARTICIPANT_UID,
} from "./y-transport-test-fixture-group1.ts";

export {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
} from "node:crypto";
export {
  type KeyObject,
} from "node:crypto";
export {
  mkdtempSync,
  rmSync,
} from "node:fs";
export {
  tmpdir,
} from "node:os";
export {
  join,
} from "node:path";
export {
  create,
} from "@bufbuild/protobuf";
export {
  DurationSchema,
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
export {
  ParticipantKind,
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
export {
  HealthState,
} from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
export {
  type ClientHello,
  type PublicSigningKey,
  type ServerHello,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
export {
  AuthCredentialSchema,
  CapabilityRequestSchema,
  CapabilitySchema,
  ClientHelloSchema,
  ClientInfoSchema,
  KeyProofSchema,
  LimitsSchema,
  PrincipalKind,
  PrincipalSchema,
  PublicSigningKeySchema,
  ServerHelloSchema,
  SessionAuthTranscriptSchema,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
export {
  StreamCapabilitySchema,
  StreamDeliveryClass,
  StreamKind,
  StreamRetentionFloorSchema,
  StreamRetentionMode,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
export {
  publicSigningKeyFingerprint,
  sessionAuthSigningMaterial,
} from "../../sdk/ts/src/session-auth.ts";
export {
  DurableSpaceLedgerRepository,
  grantPromptPolicyRevisionSha256,
  type DurableGrantPromptCapabilityPolicy,
} from "./durable-space-ledger.ts";
export {
  type HostExecutionCancellationController,
  type HostAuthorizationPolicy,
  type HostRouterConfiguration,
  type HostTrustStore,
  type TrustedClientRecord,
  type TrustedPrincipalRecord,
} from "./host-router.ts";
export {
  createIncompleteAskRouterForTesting,
  DurableHostRouter,
} from "./host-router.ts";
export {
  DurableWireAskController,
} from "./durable-wire-ask-controller.ts";
export {
  BridgeRpcService,
  DurableBridgeService,
} from "./bridge-service.ts";
export {
  DurableLedgerBridgeEventSource,
  DurableLedgerBridgeLifecycleEventSink,
} from "./durable-ledger-bridge-source.ts";
export {
  GrantDecision,
  GrantLevel,
  SecurityProfileSchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  WorkRpcService,
} from "./work-service.ts";
export {
  principalAuthorizationChangeDigestSha256,
} from "./principal-authorization-feed.ts";
