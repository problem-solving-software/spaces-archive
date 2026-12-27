import { ConcealedGrantReadError } from "./durable-grant-management-read.ts";
import { GrantDecision, GrantLevel } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { decodeGrantCursor, encodeGrantCursor } from "./host-router-support.ts";
import { protoJsonResponseFrameByteLength } from "./proto-json-frame-codec.ts";
import { DurableHostRouter } from "./host-router.ts";
import { ClientSchema, ClientKind, ClientKeyPurpose, PurposeBoundSigningKeySchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { publicSigningKeyFingerprint } from "../../sdk/ts/src/session-auth.ts";
import { HostWorkerExecutionCoordinator, createAgentTurnAskRuntime } from "./host-worker-execution-coordinator.ts";
import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { timestampFromDate, anyUnpack } from "@bufbuild/protobuf/wkt";
import { sign } from "node:crypto";
import { CapabilitySchema, CapabilityRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { CreateExecutionGrantRequestSchema, CreateExecutionGrantResponseSchema, ListExecutionGrantsRequestSchema, ListExecutionGrantsResponseSchema, GetExecutionGrantRequestSchema, GetExecutionGrantResponseSchema, RevokeExecutionGrantRequestSchema, RevokeExecutionGrantResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/harness_permission_service_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { sessionAuthSigningMaterial } from "../../sdk/ts/src/session-auth.ts";
import { SessionAuthTranscriptSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { harnessPermissionFixture } from "./harness-permission-test-fixture.ts";
import { fixture, recoveredAskOwners, request, uid } from "./host-router-helpers.ts";
import { createRecoveredHostRouter } from "./host-router.ts";
import { signingPair, approved, signedClientHello } from "./durable-host-security-helpers.ts";

function routerFixture(negotiate = true, origin: "loopback" | "non-loopback" = "loopback", asHosted = false, maximumFrameBytes?: number, hardBlocked: string[] = []) {
  const f = harnessPermissionFixture(hardBlocked);
  const base = fixture();
  base.repository.close();
  const configuration = { ...base.configuration, repository: f.repository, trustStore: f.security, clock: f.clock,
    serverHello: f.security.serverHello(base.configuration.serverHello),
  };
  configuration.serverHello.capabilities = [...configuration.serverHello.capabilities.filter(cap => cap.name !== "core.grants"), create(CapabilitySchema, { name: "profile.harness.permissions", version: 1, limits: { max_grant_page_size: 1000n } })];
  configuration.serverHello.limits!.maxFrameBytes = 1_048_576;
  const owners = recoveredAskOwners(configuration);
  const worker = new HostWorkerExecutionCoordinator(f.repository, {
    start() { throw new Error("unexpected Worker start"); }, advance() { throw new Error("unexpected Worker advance"); },
    interrupt() { throw new Error("unexpected Worker interrupt"); }, finish() { throw new Error("unexpected Worker finish"); }, abort() { throw new Error("unexpected Worker abort"); },
  }, { agentTurnAskRuntime: createAgentTurnAskRuntime(() => uid("ask", 95001)),
    scheduler: { now: f.clock, waitUntil: async () => { throw new Error("unexpected deadline"); } }, interruptionGraceMs: 2500 });
  Object.assign(owners, { askAnswerController: worker, budgetUpdateController: worker, grantExpiryController: worker, grantRevocationController: worker, autonomySessionRevocationController: worker });
  const config = { ...configuration, ...owners, grantCreationController: f.coordinator, principalReadController: f.coordinator, grantAskAnswerController: f.coordinator };
  const router = createRecoveredHostRouter(config);
  let pair = f.pair;
  if (asHosted) {
    pair = signingPair();
    f.security.addPrincipalAuthenticationKey(f.hosted.principalUid, pair.publicKey, approved);
    f.coordinator.synchronize();
  }
  let client: { uid: string; key: ReturnType<typeof signingPair> } | undefined;
  if (origin === "non-loopback") {
    client = { uid: uid("clt", 95002), key: signingPair() };
    f.security.registerApprovedClient(create(ClientSchema, {
      clientUid: client.uid, hostUid: f.identity.hostUid, principalUid: f.actor.principalUid, participantUid: f.actor.participantUid,
      displayName: "Paired phone", platformRef: "ios", kind: ClientKind.IPHONE, pairedAt: timestampFromDate(new Date("2026-08-23T12:00:00Z")), pairingTranscriptSha256: new Uint8Array(32).fill(0x51),
      signingKeys: [create(PurposeBoundSigningKeySchema, { key: client.key.publicKey, purpose: ClientKeyPurpose.AUTHENTICATION, fingerprintSha256: publicSigningKeyFingerprint(client.key.publicKey) })],
    }), approved);
  }
  const connection = router.openConnection(origin, maximumFrameBytes);
  const hello = signedClientHello(connection.serverHello(), pair, client);
  hello.requestedCapabilities = negotiate ? [create(CapabilityRequestSchema, { name: "profile.harness.permissions", version: 1 })] : [];
  if (hello.auth!.credential.case !== "keyProof") throw new Error("key proof missing");
  hello.auth!.credential.value.signature = new Uint8Array(sign(null, sessionAuthSigningMaterial(create(SessionAuthTranscriptSchema, { serverHello: connection.serverHello(), clientHello: hello })).signingPayload, pair.privateKey));
  if (client) hello.auth!.credential.value.clientSignature = new Uint8Array(sign(null, sessionAuthSigningMaterial(create(SessionAuthTranscriptSchema, { serverHello: connection.serverHello(), clientHello: hello })).signingPayload, client.key.privateKey));
  const accepted = connection.acceptClientHello(hello);
  if (!("welcome" in accepted)) throw new Error(`authentication failed: ${accepted.error.message}`);
  let sequence = 95_000;
  return { ...f, config, worker, router, connection, next: () => uid("req", sequence++) };
}

test("recovered authenticated routing supports four narrow methods without core.grants offer", () => {
  const f = routerFixture();
  try {
    const created = f.connection.handleRequest(request(f.next(), "spaces.v1.HarnessPermissionService.CreateExecutionGrant", CreateExecutionGrantRequestSchema, create(CreateExecutionGrantRequestSchema, { idempotencyKey: "router-create", reason: "Explicit review" })));
    expect(created.response.result.case).toBe("payload");
    if (created.response.result.case !== "payload") throw new Error("expected created payload");
    const grant = anyUnpack(created.response.result.value, CreateExecutionGrantResponseSchema)!.grant!;
    const got = f.connection.handleRequest(request(f.next(), "spaces.v1.HarnessPermissionService.GetExecutionGrant", GetExecutionGrantRequestSchema, create(GetExecutionGrantRequestSchema, { grantUid: grant.grantUid })));
    expect(got.response.result.case === "payload" && anyUnpack(got.response.result.value, GetExecutionGrantResponseSchema)?.grant?.grantUid).toBe(grant.grantUid);
    const list = f.connection.handleRequest(request(f.next(), "spaces.v1.HarnessPermissionService.ListExecutionGrants", ListExecutionGrantsRequestSchema, create(ListExecutionGrantsRequestSchema)));
    expect(list.response.result.case === "payload" && anyUnpack(list.response.result.value, ListExecutionGrantsResponseSchema)?.grants.length).toBe(1);
    const revoked = f.connection.handleRequest(request(f.next(), "spaces.v1.HarnessPermissionService.RevokeExecutionGrant", RevokeExecutionGrantRequestSchema, create(RevokeExecutionGrantRequestSchema, { grantUid: grant.grantUid, idempotencyKey: "router-revoke" })));
    expect(revoked.response.result.case === "payload" && anyUnpack(revoked.response.result.value, RevokeExecutionGrantResponseSchema)?.grant?.revokedAt).toBeDefined();
  } finally { f.connection.close(); }
});

test("omitted negotiation and excess limit are refused before target operations", () => {
  const omitted = routerFixture(false);
  try {
    const result = omitted.connection.handleRequest(request(omitted.next(), "spaces.v1.HarnessPermissionService.ListExecutionGrants", ListExecutionGrantsRequestSchema, create(ListExecutionGrantsRequestSchema)));
    expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
  } finally { omitted.connection.close(); }
  const admitted = routerFixture();
  try {
    const result = admitted.connection.handleRequest(request(admitted.next(), "spaces.v1.HarnessPermissionService.ListExecutionGrants", ListExecutionGrantsRequestSchema, create(ListExecutionGrantsRequestSchema, { limit: 1001 })));
    expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.RESOURCE_EXHAUSTED);
  } finally { admitted.connection.close(); }
});


test.each(["remote", "non-owner"])("authenticated %s session cannot manage harness permission", (kind) => {
  const f = routerFixture(true, kind === "remote" ? "non-loopback" : "loopback", kind === "non-owner");
  try {
    const result = f.connection.handleRequest(request(f.next(), "spaces.v1.HarnessPermissionService.GetExecutionGrant", GetExecutionGrantRequestSchema, create(GetExecutionGrantRequestSchema, { grantUid: uid("grt", 99900) })));
    expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.PERMISSION_DENIED);
  } finally { f.connection.close(); }
});


test("cursor is service-bound and a frame-shaped page continues without skipping Grants", () => {
  const f = routerFixture(true, "loopback", false, 4096);
  try {
    const expected: string[] = [];
    for (let index = 0; index < 4; index++) {
      const result = f.coordinator.createExecutionGrant({ ...f.request, idempotencyKey: `page-create-${index}`, reason: "review ".repeat(200) }, f.actor, f.allocate);
      if (result.case !== "created") throw new Error("expected creation");
      expected.push(result.result.response.grant!.grantUid);
      if (index < 3) f.coordinator.revokeExecutionGrant({ $typeName: "spaces.v1.RevokeExecutionGrantRequest", grantUid: expected.at(-1)!, idempotencyKey: `page-revoke-${index}` }, f.actor, timestampFromDate(new Date("2026-08-23T12:00:01Z")));
    }
    const page = (cursor = "") => f.connection.handleRequest(request(f.next(), "spaces.v1.HarnessPermissionService.ListExecutionGrants", ListExecutionGrantsRequestSchema, create(ListExecutionGrantsRequestSchema, { cursor, limit: 1000 })));
    const first = page();
    expect(protoJsonResponseFrameByteLength(first.response)).toBeLessThanOrEqual(4096);
    if (first.response.result.case !== "payload") throw new Error("expected page");
    const firstPage = anyUnpack(first.response.result.value, ListExecutionGrantsResponseSchema)!;
    expect(firstPage.grants.length).toBeGreaterThan(0);
    expect(firstPage.grants.length).toBeLessThan(4);
    expect(firstPage.nextCursor).not.toBe("");
    const cursor = decodeGrantCursor(f.config.cursorKey, firstPage.nextCursor);
    if (cursor instanceof Error) throw cursor;
    const wrongService = page(encodeGrantCursor(f.config.cursorKey, { ...cursor, f: "0".repeat(64) }));
    expect(wrongService.response.result.case === "error" && wrongService.response.result.value.code).toBe(ErrorCode.INVALID_ARGUMENT);
    const found = firstPage.grants.map(grant => grant.grantUid);
    let next = firstPage.nextCursor;
    while (next !== "") {
      const result = page(next);
      expect(protoJsonResponseFrameByteLength(result.response)).toBeLessThanOrEqual(4096);
      if (result.response.result.case !== "payload") throw new Error("expected page");
      const current = anyUnpack(result.response.result.value, ListExecutionGrantsResponseSchema)!;
      expect(current.asOfSeq).toBe(firstPage.asOfSeq);
      found.push(...current.grants.map(grant => grant.grantUid));
      next = current.nextCursor;
    }
    expect(found).toEqual(expected);
  } finally { f.connection.close(); }
});

test("concealed Get adopts committed expiry before response and delivers after response", () => {
  const f = routerFixture();
  try {
    const live = f.coordinator.createExecutionGrant({ ...f.request, expiresAt: timestampFromDate(new Date("2026-08-23T12:00:01Z")) }, f.actor, f.allocate);
    if (live.case !== "created") throw new Error("expected creation");
    const deny = f.coordinator.createGrant({ ...f.ordinary(), decision: GrantDecision.DENY, idempotencyKey: "hidden-deny" }, f.actor, f.allocate);
    if (deny.case !== "created") throw new Error("expected creation");
    const events: string[] = [];
    const adopt = f.worker.adoptGrantExpiry.bind(f.worker), deliver = f.worker.deliverGrantExpiry.bind(f.worker);
    f.worker.adoptGrantExpiry = result => { events.push(`adopt:${result.expiredGrantUids.length}`); return adopt(result); };
    f.worker.deliverGrantExpiry = result => { events.push(`deliver:${result.expiredGrantUids.length}`); return deliver(result); };
    f.setClock(new Date("2026-08-23T12:00:02Z"));
    const result = f.connection.handleRequest(request(f.next(), "spaces.v1.HarnessPermissionService.GetExecutionGrant", GetExecutionGrantRequestSchema, create(GetExecutionGrantRequestSchema, { grantUid: deny.result.response.grant!.grantUid })));
    expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.NOT_FOUND);
    expect(events).toEqual(["adopt:1"]);
    result.afterResponse?.();
    expect(events).toEqual(["adopt:1", "deliver:1"]);
  } finally { f.connection.close(); }
});

test("permission advertisement rejects missing recovered construction and changed frame authority", () => {
  const f = routerFixture();
  try {
    expect(() => new DurableHostRouter(f.config)).toThrow("requires recovered Host construction");
    expect(() => createRecoveredHostRouter({ ...f.config, serverHello: { ...f.config.serverHello, limits: { ...f.config.serverHello.limits!, maxFrameBytes: 512_000 } } })).toThrow("exact recovered page/frame authority");
  } finally { f.connection.close(); }
});


test("Get preserves concealed durable failures as NOT_FOUND", () => {
  const f = routerFixture();
  try {
    f.coordinator.getExecutionGrant = () => { throw new ConcealedGrantReadError(new Error("target-dependent failure")); };
    const result = f.connection.handleRequest(request(f.next(), "spaces.v1.HarnessPermissionService.GetExecutionGrant", GetExecutionGrantRequestSchema, create(GetExecutionGrantRequestSchema, { grantUid: uid("grt", 99700) })));
    expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.NOT_FOUND);
  } finally { f.connection.close(); }
});


test("router replays create and derives revoke deadline from its actual Worker scheduler", () => {
  const f = routerFixture();
  try {
    const input = create(CreateExecutionGrantRequestSchema, { idempotencyKey: "wire-replay", reason: "Explicit review" });
    const invoke = () => f.connection.handleRequest(request(f.next(), "spaces.v1.HarnessPermissionService.CreateExecutionGrant", CreateExecutionGrantRequestSchema, input));
    const first = invoke(), second = invoke();
    expect(second.response.result).toEqual(first.response.result);
    if (first.response.result.case !== "payload") throw new Error("expected creation");
    const grant = anyUnpack(first.response.result.value, CreateExecutionGrantResponseSchema)!.grant!;
    const original = f.coordinator.revokeExecutionGrant.bind(f.coordinator);
    let deadline: number | undefined;
    f.coordinator.revokeExecutionGrant = (...args) => {
      deadline = Number(args[2].seconds) * 1000 + args[2].nanos / 1_000_000;
      return original(...args);
    };
    const result = f.connection.handleRequest(request(f.next(), "spaces.v1.HarnessPermissionService.RevokeExecutionGrant", RevokeExecutionGrantRequestSchema, create(RevokeExecutionGrantRequestSchema, { grantUid: grant.grantUid, idempotencyKey: "wire-revoke" })));
    expect(result.response.result.case).toBe("payload");
    expect(deadline).toBe(f.clock().getTime() + 2500);
  } finally { f.connection.close(); }
});

test("post-commit reply refusal retains adoption and response-fenced expiry delivery", () => {
  const f = routerFixture();
  try {
    const original = f.coordinator.createExecutionGrant.bind(f.coordinator);
    f.coordinator.createExecutionGrant = (...args) => {
      const result = original(...args);
      if (result.case === "created") result.result.response.grant!.level = GrantLevel.READ;
      return result;
    };
    const events: string[] = [];
    const adopt = f.worker.adoptGrantExpiry.bind(f.worker), deliver = f.worker.deliverGrantExpiry.bind(f.worker);
    f.worker.adoptGrantExpiry = result => { events.push(`adopt:${result.expiredGrantUids.length}`); return adopt(result); };
    f.worker.deliverGrantExpiry = result => { events.push(`deliver:${result.expiredGrantUids.length}`); return deliver(result); };
    const result = f.connection.handleRequest(request(f.next(), "spaces.v1.HarnessPermissionService.CreateExecutionGrant", CreateExecutionGrantRequestSchema, create(CreateExecutionGrantRequestSchema, {
      idempotencyKey: "post-commit-error", reason: "Explicit review", expiresAt: timestampFromDate(f.clock()),
    })));
    expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.INTERNAL);
    expect(events).toEqual(["adopt:1"]);
    result.afterResponse?.();
    expect(events).toEqual(["adopt:1", "deliver:1"]);
  } finally { f.connection.close(); }
});


test("denied Revoke carries committed expiry delivery through its error response", () => {
  const f = routerFixture(true, "loopback", false, undefined, ["core.grants/1"]);
  try {
    const events: string[] = [];
    const adopt = f.worker.adoptGrantExpiry.bind(f.worker), deliver = f.worker.deliverGrantExpiry.bind(f.worker);
    f.worker.adoptGrantExpiry = result => { events.push("adopt"); return adopt(result); };
    f.worker.deliverGrantExpiry = result => { events.push("deliver"); return deliver(result); };
    const before = f.repository.grantAuditStreamBoundary(f.hostUid).lastSequence;
    const result = f.connection.handleRequest(request(f.next(), "spaces.v1.HarnessPermissionService.RevokeExecutionGrant", RevokeExecutionGrantRequestSchema, create(RevokeExecutionGrantRequestSchema, { grantUid: uid("grt", 99801), idempotencyKey: "denied-revoke" })));
    expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.PERMISSION_DENIED);
    expect(f.repository.grantAuditStreamBoundary(f.hostUid).lastSequence).toBe(before + 1n);
    expect(events).toEqual(["adopt"]);
    result.afterResponse?.();
    expect(events).toEqual(["adopt", "deliver"]);
  } finally { f.connection.close(); }
});

test("frame-refused Revoke still adopts and delivers its committed revocation", () => {
  const f = routerFixture(true, "loopback", false, 4096);
  try {
    const created = f.coordinator.createExecutionGrant({ ...f.request, reason: "review".repeat(1500) }, f.actor, f.allocate);
    if (created.case !== "created") throw new Error("expected creation");
    const events: string[] = [];
    const adopt = f.worker.adoptGrantRevocation.bind(f.worker), deliver = f.worker.deliverGrantRevocation.bind(f.worker);
    f.worker.adoptGrantRevocation = result => { events.push("adopt"); return adopt(result); };
    f.worker.deliverGrantRevocation = result => { events.push("deliver"); return deliver(result); };
    const grantUid = created.result.response.grant!.grantUid;
    const result = f.connection.handleRequest(request(f.next(), "spaces.v1.HarnessPermissionService.RevokeExecutionGrant", RevokeExecutionGrantRequestSchema, create(RevokeExecutionGrantRequestSchema, { grantUid, idempotencyKey: "frame-revoke" })));
    expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.RESOURCE_EXHAUSTED);
    expect(f.repository.findGrant(grantUid)?.revokedAt).toBeDefined();
    expect(events).toEqual(["adopt"]);
    result.afterResponse?.();
    expect(events).toEqual(["adopt", "deliver"]);
  } finally { f.connection.close(); }
});
