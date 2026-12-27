import {
  afterEach,
} from "bun:test";

import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  sign,
} from "node:crypto";
import type {
  KeyObject,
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
  createRegistry,
  toJsonString,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  FrameSchema,
} from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
import {
  ApprovalPurpose,
  ApprovalStatementSchema,
  AutonomyApprovalSchema,
  AutonomyApprovalVariantSchema,
  AutonomyEnvelopeSchema,
  AutonomyMode,
  EvaluateGrantRequestSchema,
  GrantApprovalSchema,
  GrantLevel,
  UserPresenceAssertionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AuthCredentialSchema,
  CapabilityRequestSchema,
  ClientHelloSchema,
  ClientInfoSchema,
  KeyProofSchema,
  PublicSigningKeySchema,
  SessionAuthTranscriptSchema,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import type {
  ClientHello,
  PublicSigningKey,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  spacesV1FileDescriptors,
} from "../../sdk/ts/src/descriptor-registry.ts";
import {
  publicSigningKeyFingerprint,
  sessionAuthSigningMaterial,
} from "../../sdk/ts/src/session-auth.ts";
import {
  approvalSignaturePayload,
  approvalStatementSha256,
  autonomyApprovalSubjectSha256,
} from "./autonomy-approval.ts";
import {
  grantApprovalSubjectSha256,
} from "./grant-approval.ts";
import {
  DurableHostSecurityStore,
} from "./durable-host-security.ts";
import type {
  ApprovedTrustMutation,
  DurableHostSecurityConfiguration,
  HostSigningKeyDescriptor,
  HostSigningKeyProvider,
  TrustBootstrapEvidence,
  TrustMutationAction,
} from "./durable-host-security.ts";
import {
  DurableHostRouter,
} from "./host-router.ts";
import type {
  HostTextSocket,
} from "./proto-json-transport.ts";

import {
  TRANSPORT_TEST_DATE,
  transportTestTimestamp,
  transportTestUid,
} from "./transport-test-fixture.ts";

export const registry = createRegistry(...spacesV1FileDescriptors);

export const directories: string[] = [];

export function securityPath(): string {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-security-"));
  directories.push(directory);
  return join(directory, "security.sqlite3");
}

export function principalKeyHistoryDigestForTest(input: {
  readonly seq: number;
  readonly principalUid: string;
  readonly principalBytes: Uint8Array;
  readonly kind: "baseline" | "added" | "removed";
  readonly fingerprintHex?: string;
  readonly previousDigest: Uint8Array;
  readonly committedAtMs: number;
}): Uint8Array {
  const hash = createHash("sha256");
  hash.update("spaces.v1/principal-key-history/1");
  hash.update(Uint8Array.of(0));
  for (const component of [
    input.seq.toString(),
    input.principalUid,
    input.kind,
    input.fingerprintHex ?? "",
    input.committedAtMs.toString(),
  ]) {
    const bytes = Buffer.from(component, "utf8");
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(bytes.byteLength));
    hash.update(length);
    hash.update(bytes);
  }
  for (const component of [input.principalBytes, input.previousDigest]) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(component.byteLength));
    hash.update(length);
    hash.update(component);
  }
  return new Uint8Array(hash.digest());
}

export function signingPair() {
  const pair = generateKeyPairSync("ed25519");
  const der = pair.publicKey.export({ type: "spki", format: "der" });
  return {
    privateKey: pair.privateKey,
    publicKey: create(PublicSigningKeySchema, {
      algorithm: SigningAlgorithm.ED25519,
      publicKey: new Uint8Array(der.subarray(der.length - 32)),
    }),
  };
}

export class MemoryHostKeyProvider implements HostSigningKeyProvider {
  readonly destroyed: string[] = [];
  readonly destroyFailures = new Set<string>();
  readonly #keys = new Map<string, {
    privateKey: KeyObject;
    publicKey: PublicSigningKey;
    privateDer: Uint8Array;
  }>();
  #next = 1;

  reserveHandle(): string {
    return `test-key-${this.#next++}`;
  }

  createAt(
    handle: string,
    preferredAlgorithms: readonly SigningAlgorithm[],
  ): HostSigningKeyDescriptor {
    if (!preferredAlgorithms.includes(SigningAlgorithm.ED25519)) {
      throw new Error("test provider requires Ed25519");
    }
    if (this.#keys.has(handle)) throw new Error("test key already exists");
    const pair = preferredAlgorithms[0] === SigningAlgorithm.P256_SHA256
      ? p256SigningPair()
      : signingPair();
    this.#keys.set(handle, {
      ...pair,
      privateDer: new Uint8Array(pair.privateKey.export({ type: "pkcs8", format: "der" })),
    });
    return {
      handle,
      publicKey: pair.publicKey,
      protection: "test-only-memory",
    };
  }

  publicKey(handle: string): PublicSigningKey | undefined {
    return this.#keys.get(handle)?.publicKey;
  }

  sign(handle: string, payload: Uint8Array): Uint8Array {
    const key = this.#keys.get(handle);
    if (key === undefined) throw new Error("missing test key");
    return new Uint8Array(key.publicKey.algorithm === SigningAlgorithm.ED25519
      ? sign(null, payload, key.privateKey)
      : sign("sha256", payload, { key: key.privateKey, dsaEncoding: "ieee-p1363" }));
  }

  destroy(handle: string): void {
    if (this.destroyFailures.has(handle)) throw new Error("test destroy failure");
    this.destroyed.push(handle);
    this.#keys.delete(handle);
  }

  has(handle: string): boolean {
    return this.#keys.has(handle);
  }

  privateMaterial(): readonly Uint8Array[] {
    return [...this.#keys.values()].map((value) => value.privateDer);
  }
}

export function p256SigningPair() {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = pair.publicKey.export({ format: "jwk" });
  if (jwk.x === undefined || jwk.y === undefined) throw new Error("missing P-256 coordinates");
  return {
    privateKey: pair.privateKey,
    publicKey: create(PublicSigningKeySchema, {
      algorithm: SigningAlgorithm.P256_SHA256,
      publicKey: new Uint8Array(Buffer.concat([
        Buffer.from([0x04]),
        Buffer.from(jwk.x, "base64url"),
        Buffer.from(jwk.y, "base64url"),
      ])),
    }),
  };
}

export function configuration(
  path: string,
  provider: HostSigningKeyProvider,
  options: {
    assertOwnership?: () => void;
    verifyBootstrap?: (evidence: TrustBootstrapEvidence) => boolean;
    authorize?: (action: TrustMutationAction, auth: ApprovedTrustMutation) => boolean;
    clock?: () => Date;
  } = {},
): DurableHostSecurityConfiguration {
  const counters = new Map<string, number>();
  return {
    path,
    keyProvider: provider,
    // Tests are single-process and sequence store ownership explicitly. Production composition
    // must back this assertion with the HostAgent's kernel-held lifetime lock.
    assertExclusiveHostOwnership: options.assertOwnership ?? (() => {}),
    uid: (prefix) => {
      const next = (counters.get(prefix) ?? 600) + 1;
      counters.set(prefix, next);
      return transportTestUid(prefix, next);
    },
    verifyBootstrapEvidence: options.verifyBootstrap ?? (() => true),
    authorizeTrustMutation: options.authorize ?? ((_action, auth) =>
      auth.authorizationReference === "approved"),
    clock: options.clock ?? (() => TRANSPORT_TEST_DATE),
  };
}

export const approved = { authorizationReference: "approved" } as const;

export const bootstrapEvidence = {
  case: "local-user-approval",
  approvalReference: "test-only-local-approval",
} as const;

export function initialize(
  store: DurableHostSecurityStore,
  authenticationKey: PublicSigningKey,
) {
  return store.initialize({
    principalDisplayName: "Local Owner",
    participantDisplayName: "Local Owner",
    authenticationKey,
    evidence: bootstrapEvidence,
  });
}

export function signedAutonomyApproval(
  approvalKey: ReturnType<typeof signingPair>,
  identity: ReturnType<typeof initialize>,
  clientUid: string,
  challengeByte: number,
) {
  const variant = create(AutonomyApprovalVariantSchema, {
    optionKey: "approve",
    mode: AutonomyMode.BALANCED,
    envelope: create(AutonomyEnvelopeSchema, {}),
    expiresAt: testTimestamp(TRANSPORT_TEST_DATE.getTime() + 60_000),
    envelopeDigestSha256: new Uint8Array(32).fill(0x77),
  });
  const approval = create(AutonomyApprovalSchema, {
    delegatePrincipalUid: transportTestUid("pri", 811),
    delegateParticipantUid: transportTestUid("prt", 811),
    spaceUid: transportTestUid("spc", 811),
    missionDigestSha256: new Uint8Array(32).fill(0x66),
    missionSummary: "Bounded security receipt proof",
    variants: [variant],
    challengeNonce: new Uint8Array(32).fill(challengeByte),
  });
  const statement = create(ApprovalStatementSchema, {
    purpose: ApprovalPurpose.AUTONOMY,
    hostUid: identity.hostUid,
    clientUid,
    principalUid: identity.localOwnerPrincipal.principalUid,
    askUid: transportTestUid("ask", 811),
    selectedOptionKey: "approve",
    subjectDigestSha256: autonomyApprovalSubjectSha256(
      approval,
      variant,
      "approve",
    ),
    challengeNonce: approval.challengeNonce,
    issuedAt: testTimestamp(TRANSPORT_TEST_DATE.getTime() - 1_000),
    expiresAt: testTimestamp(TRANSPORT_TEST_DATE.getTime() + 10_000),
  });
  const approvalDigestSha256 = approvalStatementSha256(statement);
  const assertion = create(UserPresenceAssertionSchema, {
    clientUid,
    challengeNonce: statement.challengeNonce,
    approvalDigestSha256,
    issuedAt: statement.issuedAt,
    expiresAt: statement.expiresAt,
    signature: new Uint8Array(sign(
      null,
      approvalSignaturePayload(approvalDigestSha256),
      approvalKey.privateKey,
    )),
    statement,
    approvalKeyFingerprintSha256:
      publicSigningKeyFingerprint(approvalKey.publicKey),
  });
  return {
    approval,
    selectedVariant: variant,
    selectedOptionKey: "approve",
    assertion,
    hostUid: identity.hostUid,
    clientUid,
    principalUid: identity.localOwnerPrincipal.principalUid,
    askUid: statement.askUid!,
    now: TRANSPORT_TEST_DATE,
  };
}

export function signedGrantApproval(
  approvalKey: ReturnType<typeof signingPair>,
  identity: ReturnType<typeof initialize>,
  clientUid: string,
  challengeByte: number,
) {
  const approval = create(GrantApprovalSchema, {
    context: create(EvaluateGrantRequestSchema, {
      principalUid: transportTestUid("pri", 812),
      participantUid: transportTestUid("prt", 812),
      capability: "profile.work/1",
      level: GrantLevel.EXECUTE,
      spaceUid: transportTestUid("spc", 812),
    }),
    capabilityDescription: "Start this manual Work item",
    challengeNonce: new Uint8Array(32).fill(challengeByte),
  });
  const statement = create(ApprovalStatementSchema, {
    purpose: ApprovalPurpose.GRANT,
    hostUid: identity.hostUid,
    clientUid,
    principalUid: identity.localOwnerPrincipal.principalUid,
    askUid: transportTestUid("ask", 812),
    selectedOptionKey: "allow_time_window",
    subjectDigestSha256: grantApprovalSubjectSha256(
      approval,
      "allow_time_window",
      900_000,
    ),
    challengeNonce: approval.challengeNonce,
    issuedAt: testTimestamp(TRANSPORT_TEST_DATE.getTime() - 1_000),
    expiresAt: testTimestamp(TRANSPORT_TEST_DATE.getTime() + 10_000),
  });
  const approvalDigestSha256 = approvalStatementSha256(statement);
  const assertion = create(UserPresenceAssertionSchema, {
    clientUid,
    challengeNonce: statement.challengeNonce,
    approvalDigestSha256,
    issuedAt: statement.issuedAt,
    expiresAt: statement.expiresAt,
    signature: new Uint8Array(sign(
      null,
      approvalSignaturePayload(approvalDigestSha256),
      approvalKey.privateKey,
    )),
    statement,
    approvalKeyFingerprintSha256:
      publicSigningKeyFingerprint(approvalKey.publicKey),
  });
  return {
    approval,
    selectedOptionKey: "allow_time_window" as const,
    effectiveValidForMs: 900_000,
    assertion,
    hostUid: identity.hostUid,
    clientUid,
    principalUid: identity.localOwnerPrincipal.principalUid,
    askUid: statement.askUid!,
    now: TRANSPORT_TEST_DATE,
  };
}

export function testTimestamp(milliseconds: number) {
  const seconds = Math.floor(milliseconds / 1_000);
  return create(TimestampSchema, {
    seconds: BigInt(seconds),
    nanos: (milliseconds - seconds * 1_000) * 1_000_000,
  });
}

export function rawEd25519PublicKey(key: PublicSigningKey): KeyObject {
  const prefix = Buffer.from("302a300506032b6570032100", "hex");
  return createPublicKey({
    key: Buffer.concat([prefix, Buffer.from(key.publicKey)]),
    type: "spki",
    format: "der",
  });
}

export function rawP256PublicKey(key: PublicSigningKey): KeyObject {
  return createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: Buffer.from(key.publicKey.subarray(1, 33)).toString("base64url"),
      y: Buffer.from(key.publicKey.subarray(33, 65)).toString("base64url"),
    },
    format: "jwk",
  });
}

export class MemorySocket implements HostTextSocket {
  readonly texts: string[] = [];
  readonly binaries: Uint8Array[] = [];
  readonly closes: Array<{ code: number; reason: string }> = [];

  sendText(text: string): number {
    this.texts.push(text);
    return Buffer.byteLength(text);
  }

  sendBinary(bytes: Uint8Array): number {
    this.binaries.push(new Uint8Array(bytes));
    return bytes.byteLength;
  }

  getBufferedAmount(): number {
    return 0;
  }

  close(code: number, reason: string): void {
    this.closes.push({ code, reason });
  }
}

export function signedClientHello(
  serverHello: ReturnType<DurableHostRouter["openConnection"]>["serverHello"] extends () => infer Value
    ? Value
    : never,
  principal: ReturnType<typeof signingPair>,
  client?: { uid: string; key: ReturnType<typeof signingPair> },
): ClientHello {
  const hello = create(ClientHelloSchema, {
    revision: 1,
    client: create(ClientInfoSchema, {
      clientType: "spaces-cli",
      clientVersion: "security-test",
    }),
    requestedCapabilities: [
      create(CapabilityRequestSchema, { name: "core.conversation", version: 1 }),
    ],
    auth: create(AuthCredentialSchema, {
      credential: {
        case: "keyProof",
        value: create(KeyProofSchema, {
          principalKey: principal.publicKey,
          ...(client === undefined
            ? {}
            : { clientUid: client.uid, clientKey: client.key.publicKey }),
        }),
      },
    }),
  });
  const transcript = create(SessionAuthTranscriptSchema, {
    serverHello,
    clientHello: hello,
  });
  const payload = sessionAuthSigningMaterial(transcript).signingPayload;
  const proof = hello.auth?.credential;
  if (proof?.case !== "keyProof") throw new Error("missing KeyProof");
  proof.value.signature = new Uint8Array(sign(null, payload, principal.privateKey));
  if (client !== undefined) {
    proof.value.clientSignature = new Uint8Array(sign(null, payload, client.key.privateKey));
  }
  return hello;
}

export function frame(value: number, clientHello: ClientHello): string {
  return toJsonString(FrameSchema, create(FrameSchema, {
    frameUid: transportTestUid("frm", value),
    sentAt: transportTestTimestamp(BigInt(value)),
    kind: { case: "clientHello", value: clientHello },
  }), { registry });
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
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";
export type {
  KeyObject,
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
  fromBinary,
  create,
  createRegistry,
  fromJsonString,
  toBinary,
  toJsonString,
} from "@bufbuild/protobuf";
export {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
export {
  FrameSchema,
} from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
export {
  ApprovalPurpose,
  ApprovalStatementSchema,
  AutonomyApprovalSchema,
  AutonomyApprovalVariantSchema,
  AutonomyEnvelopeSchema,
  AutonomyMode,
  EvaluateGrantRequestSchema,
  GrantApprovalSchema,
  GrantLevel,
  UserPresenceAssertionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  ClientKeyPurpose,
  ClientKind,
  ClientSchema,
  PurposeBoundSigningKeySchema,
} from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
export {
  AuthCredentialSchema,
  CapabilityRequestSchema,
  ClientHelloSchema,
  ClientInfoSchema,
  KeyProofSchema,
  PrincipalKind,
  PrincipalSchema,
  PublicSigningKeySchema,
  SessionAuthTranscriptSchema,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
export {
  GetPrincipalResponseSchema,
  ListPrincipalsResponseSchema,
  PrincipalLifecycleState,
} from "../../sdk/ts/src/gen/spaces/v1/principal_service_pb.ts";
export type {
  ClientHello,
  PublicSigningKey,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
export {
  spacesV1FileDescriptors,
} from "../../sdk/ts/src/descriptor-registry.ts";
export {
  publicSigningKeyFingerprint,
  sessionAuthSigningMaterial,
} from "../../sdk/ts/src/session-auth.ts";
export {
  approvalSignaturePayload,
  approvalStatementSha256,
  autonomyApprovalSubjectSha256,
} from "./autonomy-approval.ts";
export {
  grantApprovalSubjectSha256,
} from "./grant-approval.ts";
export {
  DurableHostSecurityStore,
  HostSecurityInvariantError,
} from "./durable-host-security.ts";
export type {
  ApprovedTrustMutation,
  DurableHostSecurityConfiguration,
  HostSigningKeyDescriptor,
  HostSigningKeyProvider,
  TrustBootstrapEvidence,
  TrustMutationAction,
} from "./durable-host-security.ts";
export {
  DurableHostRouter,
} from "./host-router.ts";
export type {
  HostTextSocket,
} from "./proto-json-transport.ts";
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
