// Re-export for split test files.
export {
  describe,
  expect,
  test,
} from "bun:test";
export {
  Database,
} from "bun:sqlite";
export {
  verify,
} from "node:crypto";
export {
  readFileSync,
} from "node:fs";
export {
  fromBinary,
  create,
  fromJsonString,
  toBinary,
} from "@bufbuild/protobuf";
export {
  FrameSchema,
} from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
export {
  ClientKeyPurpose,
  ClientKind,
  ClientSchema,
  PurposeBoundSigningKeySchema,
} from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
export {
  PrincipalKind,
  PrincipalSchema,
  PublicSigningKeySchema,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
export {
  GetPrincipalResponseSchema,
  ListPrincipalsResponseSchema,
  PrincipalLifecycleState,
} from "../../sdk/ts/src/gen/spaces/v1/principal_service_pb.ts";
export {
  publicSigningKeyFingerprint,
} from "../../sdk/ts/src/session-auth.ts";
export {
  DurableHostSecurityStore,
  HostSecurityInvariantError,
} from "./durable-host-security.ts";
export {
  DurableHostRouter,
} from "./host-router.ts";
export {
  ProtoJsonHostSession,
} from "./proto-json-transport.ts";
export {
  protoJsonSuccessResponseFrameByteLength,
} from "./proto-json-frame-codec.ts";
export {
  createTransportTestFixture,
  TRANSPORT_TEST_DATE,
  transportTestTimestamp,
  transportTestUid,
} from "./transport-test-fixture.ts";
export {
  MemoryHostKeyProvider,
  MemorySocket,
  approved,
  configuration,
  frame,
  initialize,
  principalKeyHistoryDigestForTest,
  rawEd25519PublicKey,
  rawP256PublicKey,
  registry,
  securityPath,
  signedAutonomyApproval,
  signedClientHello,
  signedGrantApproval,
  signingPair,
} from "./durable-host-security-helpers.ts";
