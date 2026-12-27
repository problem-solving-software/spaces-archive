import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  fromBinary,
  create,
  fromJsonString,
  toBinary,
} from "@bufbuild/protobuf";
import {
  FrameSchema,
} from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
import {
  ClientKeyPurpose,
  ClientKind,
  ClientSchema,
  PurposeBoundSigningKeySchema,
} from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import {
  PrincipalSchema,
  PublicSigningKeySchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  publicSigningKeyFingerprint,
} from "../../sdk/ts/src/session-auth.ts";
import {
  DurableHostSecurityStore,
} from "./durable-host-security.ts";
import {
  DurableHostRouter,
} from "./host-router.ts";
import {
  ProtoJsonHostSession,
} from "./proto-json-transport.ts";
import {
  createTransportTestFixture,
  TRANSPORT_TEST_DATE,
  transportTestTimestamp,
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  MemoryHostKeyProvider,
  MemorySocket,
  approved,
  configuration,
  frame,
  initialize,
  principalKeyHistoryDigestForTest,
  registry,
  securityPath,
  signedAutonomyApproval,
  signedClientHello,
  signedGrantApproval,
  signingPair,
} from "./durable-host-security-helpers.ts";

describe("DurableHostSecurityStore", () => {
test("rejects a coherent Principal/key-table rewrite outside append-only key history", () => {
    const path = securityPath();
    const provider = new MemoryHostKeyProvider();
    const config = configuration(path, provider);
    const initial = signingPair();
    const replacement = signingPair();
    const store = new DurableHostSecurityStore(config);
    const identity = initialize(store, initial.publicKey);
    store.close();

    const initialFingerprint = Buffer.from(
      publicSigningKeyFingerprint(initial.publicKey),
    ).toString("hex");
    const replacementFingerprint = publicSigningKeyFingerprint(
      replacement.publicKey,
    );
    const replacementFingerprintHex =
      Buffer.from(replacementFingerprint).toString("hex");
    const database = new Database(path, { strict: true });
    const row = database.query(
      "SELECT message FROM principals WHERE principal_uid = ?",
    ).get(identity.localOwnerPrincipal.principalUid) as {
      message: Uint8Array;
    };
    const principal = fromBinary(PrincipalSchema, row.message);
    const key = principal.keys[0]!;
    key.publicKey = replacement.publicKey;
    key.fingerprintSha256 = replacementFingerprint;
    database.query(
      "UPDATE principals SET message = ? WHERE principal_uid = ?",
    ).run(
      toBinary(PrincipalSchema, principal),
      principal.principalUid,
    );
    database.query(
      `UPDATE principal_authentication_keys
       SET fingerprint_hex = ?, public_key = ?
       WHERE fingerprint_hex = ?`,
    ).run(
      replacementFingerprintHex,
      toBinary(PublicSigningKeySchema, replacement.publicKey),
      initialFingerprint,
    );
    const prior = database.query(
      `SELECT seq, row_digest_sha256
       FROM principal_key_history ORDER BY seq DESC LIMIT 1`,
    ).get() as { seq: number; row_digest_sha256: Uint8Array };
    const principalBytes = toBinary(PrincipalSchema, principal);
    const seq = prior.seq + 1;
    const committedAtMs = TRANSPORT_TEST_DATE.getTime() + 1;
    const forgedDigest = principalKeyHistoryDigestForTest({
      seq,
      principalUid: principal.principalUid,
      principalBytes,
      kind: "baseline",
      previousDigest: prior.row_digest_sha256,
      committedAtMs,
    });
    database.query(
      `INSERT INTO principal_key_history(
         seq, principal_uid, principal_message, kind, fingerprint_hex,
         previous_digest_sha256, row_digest_sha256, committed_at_ms
       ) VALUES (?, ?, ?, 'baseline', NULL, ?, ?, ?)`,
    ).run(
      seq,
      principal.principalUid,
      principalBytes,
      prior.row_digest_sha256,
      forgedDigest,
      committedAtMs,
    );
    database.close(false);

    expect(() => new DurableHostSecurityStore(config)).toThrow(
      "Principal key history baseline is invalid",
    );
  });

test("removing an authentication key closes its live transport with 4004 and rejects reconnect", () => {
    const fixture = createTransportTestFixture();
    const provider = new MemoryHostKeyProvider();
    const store = new DurableHostSecurityStore(configuration(securityPath(), provider));
    const firstKey = signingPair();
    const sessionKey = signingPair();
    let session: ProtoJsonHostSession | undefined;
    try {
      const identity = initialize(store, firstKey.publicKey);
      store.addPrincipalAuthenticationKey(
        identity.localOwnerPrincipal.principalUid,
        sessionKey.publicKey,
        approved,
      );
      const routerConfiguration = {
        ...fixture.configuration,
        serverHello: store.serverHello(fixture.configuration.serverHello),
        trustStore: store,
      };
      const router = new DurableHostRouter(routerConfiguration);
      const unaffected = router.openConnection("loopback");
      let unaffectedClose: number | undefined;
      unaffected.attachTerminationSink((code) => {
        unaffectedClose = code;
      });
      expect("welcome" in unaffected.acceptClientHello(
        signedClientHello(unaffected.serverHello(), firstKey),
      )).toBe(true);
      const socket = new MemorySocket();
      let outboundFrame = 8_000;
      session = new ProtoJsonHostSession({
        router,
        origin: "loopback",
        socket,
        frameUid: () => transportTestUid("frm", outboundFrame++),
        clock: () => TRANSPORT_TEST_DATE,
        reconciliationIntervalMilliseconds: 60_000,
      });
      const firstFrame = fromJsonString(FrameSchema, socket.texts[0]!, { registry });
      if (firstFrame.kind.case !== "serverHello") throw new Error("missing ServerHello");
      session.receiveText(frame(1, signedClientHello(firstFrame.kind.value, sessionKey)));
      expect(session.state).toBe("ready");
      const fingerprint = Buffer.from(
        publicSigningKeyFingerprint(sessionKey.publicKey),
      ).toString("hex");
      store.removePrincipalAuthenticationKey(fingerprint, approved);
      expect(socket.closes.at(-1)?.code).toBe(4004);
      expect(session.state).toBe("closed");
      expect(unaffected.state).toBe("ready");
      expect(unaffectedClose).toBeUndefined();

      const reconnect = router.openConnection("loopback");
      const result = reconnect.acceptClientHello(
        signedClientHello(reconnect.serverHello(), sessionKey),
      );
      expect("error" in result).toBe(true);
      unaffected.close();
    } finally {
      session?.socketClosed();
      store.close();
      fixture.cleanup();
    }
  });

test("persists approved Clients and invalidates non-loopback sessions on rotation or revocation", () => {
    const fixture = createTransportTestFixture();
    const securityConfiguration = configuration(
      securityPath(),
      new MemoryHostKeyProvider(),
    );
    let store = new DurableHostSecurityStore(securityConfiguration);
    const principalKey = signingPair();
    const clientKey = signingPair();
    const approvalKey = signingPair();
    try {
      const identity = initialize(store, principalKey.publicKey);
      const clientUid = transportTestUid("clt", 701);
      const client = create(ClientSchema, {
        clientUid,
        hostUid: identity.hostUid,
        displayName: "Paired CLI",
        platformRef: "test",
        principalUid: identity.localOwnerPrincipal.principalUid,
        participantUid: identity.localOwnerParticipant.participantUid,
        kind: ClientKind.CLI,
        pairedAt: transportTestTimestamp(),
        pairingTranscriptSha256: new Uint8Array(32).fill(0x33),
        signingKeys: [
          create(PurposeBoundSigningKeySchema, {
            key: clientKey.publicKey,
            purpose: ClientKeyPurpose.AUTHENTICATION,
            fingerprintSha256: publicSigningKeyFingerprint(clientKey.publicKey),
          }),
          create(PurposeBoundSigningKeySchema, {
            key: approvalKey.publicKey,
            purpose: ClientKeyPurpose.APPROVAL,
            fingerprintSha256: publicSigningKeyFingerprint(approvalKey.publicKey),
          }),
        ],
      });
      store.registerApprovedClient(client, approved);
      store.close();
      store = new DurableHostSecurityStore(securityConfiguration);
      expect(store.client(clientUid)?.principalUid)
        .toBe(identity.localOwnerPrincipal.principalUid);
      expect(store.client(clientUid)?.approvalKey).toEqual(approvalKey.publicKey);
      const router = new DurableHostRouter({
        ...fixture.configuration,
        serverHello: store.serverHello(fixture.configuration.serverHello),
        trustStore: store,
      });
      const connection = router.openConnection("non-loopback");
      let closeCode: number | undefined;
      connection.attachTerminationSink((code) => {
        closeCode = code;
      });
      const authenticated = connection.acceptClientHello(
        signedClientHello(connection.serverHello(), principalKey, {
          uid: clientUid,
          key: clientKey,
        }),
      );
      expect("welcome" in authenticated).toBe(true);
      const replacement = signingPair();
      store.rotateApprovedClientAuthenticationKey(
        clientUid,
        replacement.publicKey,
        approved,
      );
      expect(closeCode).toBe(4004);

      const oldReconnect = router.openConnection("non-loopback");
      expect("error" in oldReconnect.acceptClientHello(
        signedClientHello(oldReconnect.serverHello(), principalKey, {
          uid: clientUid,
          key: clientKey,
        }),
      )).toBe(true);

      const replacementReconnect = router.openConnection("non-loopback");
      let replacementClose: number | undefined;
      replacementReconnect.attachTerminationSink((code) => {
        replacementClose = code;
      });
      expect("welcome" in replacementReconnect.acceptClientHello(
        signedClientHello(replacementReconnect.serverHello(), principalKey, {
          uid: clientUid,
          key: replacement,
        }),
      )).toBe(true);
      store.revokeApprovedClient(clientUid, approved);
      expect(replacementClose).toBe(4004);
      const revokedReconnect = router.openConnection("non-loopback");
      expect("error" in revokedReconnect.acceptClientHello(
        signedClientHello(revokedReconnect.serverHello(), principalKey, {
          uid: clientUid,
          key: replacement,
        }),
      )).toBe(true);
    } finally {
      store.close();
      fixture.cleanup();
    }
  });

test("persists proof-free approval receipts and burns the first invalid signature attempt", () => {
    const path = securityPath();
    const store = new DurableHostSecurityStore(
      configuration(path, new MemoryHostKeyProvider()),
    );
    const principalKey = signingPair();
    const authenticationKey = signingPair();
    const approvalKey = signingPair();
    try {
      const identity = initialize(store, principalKey.publicKey);
      const clientUid = transportTestUid("clt", 812);
      store.registerApprovedClient(create(ClientSchema, {
        clientUid,
        hostUid: identity.hostUid,
        displayName: "Approval Client",
        platformRef: "test",
        principalUid: identity.localOwnerPrincipal.principalUid,
        participantUid: identity.localOwnerParticipant.participantUid,
        kind: ClientKind.CLI,
        pairedAt: transportTestTimestamp(),
        pairingTranscriptSha256: new Uint8Array(32).fill(0x44),
        signingKeys: [
          create(PurposeBoundSigningKeySchema, {
            key: authenticationKey.publicKey,
            purpose: ClientKeyPurpose.AUTHENTICATION,
            fingerprintSha256:
              publicSigningKeyFingerprint(authenticationKey.publicKey),
          }),
          create(PurposeBoundSigningKeySchema, {
            key: approvalKey.publicKey,
            purpose: ClientKeyPurpose.APPROVAL,
            fingerprintSha256:
              publicSigningKeyFingerprint(approvalKey.publicKey),
          }),
        ],
      }), approved);

      const request = signedAutonomyApproval(
        approvalKey,
        identity,
        clientUid,
        0x51,
      );
      const receipt = store.verifyAutonomyApproval(request);
      expect(store.verifyAutonomyApproval(request)).toEqual(receipt);
      expect(receipt.authorizationMethodRef)
        .toBe("spaces.user-presence/approval-key");

      const invalid = signedAutonomyApproval(
        approvalKey,
        identity,
        clientUid,
        0x52,
      );
      invalid.assertion.signature[0] =
        invalid.assertion.signature[0]! ^ 0xff;
      expect(() => store.verifyAutonomyApproval(invalid))
        .toThrow("approval signature is invalid");
      invalid.assertion.signature[0] =
        invalid.assertion.signature[0]! ^ 0xff;
      expect(() => store.verifyAutonomyApproval(invalid))
        .toThrow("already consumed");

      const grant = signedGrantApproval(
        approvalKey,
        identity,
        clientUid,
        0x54,
      );
      const grantReceipt = store.verifyGrantApproval(grant);
      expect(store.verifyGrantApproval(grant)).toEqual(grantReceipt);
      expect(grantReceipt.effectiveValidForMs).toBe(900_000);
      store.revokeApprovedClient(clientUid, approved);
      expect(store.verifyGrantApproval({
        ...grant,
        now: new Date(TRANSPORT_TEST_DATE.getTime() + 86_400_000),
      })).toEqual(grantReceipt);

      const crossPurposeReplay = signedGrantApproval(
        approvalKey,
        identity,
        clientUid,
        0x51,
      );
      expect(() => store.verifyGrantApproval(crossPurposeReplay))
        .toThrow("already consumed");

      const database = new Database(path, { readonly: true, strict: true });
      try {
        const rows = database.query(
          `SELECT purpose, status,
                  length(challenge_nonce_sha256) AS challenge_length,
                  length(approval_digest_sha256) AS approval_length
           FROM user_presence_approval_verifications
           ORDER BY purpose, status`,
        ).all() as Array<{
          purpose: number;
          status: number;
          challenge_length: number;
          approval_length: number;
        }>;
        expect(rows).toEqual([
          {
            purpose: 1,
            status: 1,
            challenge_length: 32,
            approval_length: 32,
          },
          {
            purpose: 2,
            status: 1,
            challenge_length: 32,
            approval_length: 32,
          },
          {
            purpose: 2,
            status: 2,
            challenge_length: 32,
            approval_length: 32,
          },
        ]);
        const columns = database.query(
          "PRAGMA table_info(user_presence_approval_verifications)",
        ).all() as Array<{ name: string }>;
        expect(columns.map((column) => column.name))
          .not.toContain("signature");
        expect(columns.map((column) => column.name))
          .not.toContain("statement");
      } finally {
        database.close(false);
      }
    } finally {
      store.close();
    }
  });

test("does not substitute a Client authentication key for approval authority", () => {
    const store = new DurableHostSecurityStore(
      configuration(securityPath(), new MemoryHostKeyProvider()),
    );
    const principalKey = signingPair();
    const authenticationKey = signingPair();
    try {
      const identity = initialize(store, principalKey.publicKey);
      const clientUid = transportTestUid("clt", 813);
      store.registerApprovedClient(create(ClientSchema, {
        clientUid,
        hostUid: identity.hostUid,
        displayName: "Authentication-only Client",
        platformRef: "test",
        principalUid: identity.localOwnerPrincipal.principalUid,
        participantUid: identity.localOwnerParticipant.participantUid,
        kind: ClientKind.CLI,
        pairedAt: transportTestTimestamp(),
        pairingTranscriptSha256: new Uint8Array(32).fill(0x45),
        signingKeys: [create(PurposeBoundSigningKeySchema, {
          key: authenticationKey.publicKey,
          purpose: ClientKeyPurpose.AUTHENTICATION,
          fingerprintSha256:
            publicSigningKeyFingerprint(authenticationKey.publicKey),
        })],
      }), approved);
      expect(store.client(clientUid)?.approvalKey).toBeUndefined();
      expect(() => store.verifyAutonomyApproval(
        signedAutonomyApproval(authenticationKey, identity, clientUid, 0x53),
      )).toThrow("approval authority is unavailable");
    } finally {
      store.close();
    }
  });
});
