import {
  describe,
  expect,
  test,
} from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  verify,
} from "node:crypto";
import {
  readFileSync,
} from "node:fs";
import {
  create,
} from "@bufbuild/protobuf";
import {
  PrincipalKind,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  GetPrincipalResponseSchema,
  ListPrincipalsResponseSchema,
  PrincipalLifecycleState,
} from "../../sdk/ts/src/gen/spaces/v1/principal_service_pb.ts";
import {
  publicSigningKeyFingerprint,
} from "../../sdk/ts/src/session-auth.ts";
import {
  DurableHostSecurityStore,
  HostSecurityInvariantError,
} from "./durable-host-security.ts";
import {
  protoJsonSuccessResponseFrameByteLength,
} from "./proto-json-frame-codec.ts";
import {
  TRANSPORT_TEST_DATE,
} from "./transport-test-fixture.ts";
import {
  MemoryHostKeyProvider,
  approved,
  configuration,
  initialize,
  rawEd25519PublicKey,
  rawP256PublicKey,
  securityPath,
  signingPair,
} from "./durable-host-security-helpers.ts";

describe("DurableHostSecurityStore", () => {
test("asserts exclusive Host ownership before opening durable security state", () => {
    let assertions = 0;
    const config = configuration(securityPath(), new MemoryHostKeyProvider(), {
      assertOwnership: () => {
        assertions += 1;
        throw new HostSecurityInvariantError("test Host lock is not held");
      },
    });
    expect(() => new DurableHostSecurityStore(config)).toThrow("test Host lock is not held");
    expect(assertions).toBe(1);
  });

test("requires verified bootstrap and persists stable generated identity without private material", () => {
    const path = securityPath();
    const provider = new MemoryHostKeyProvider();
    const principal = signingPair();
    const rejected = new DurableHostSecurityStore(configuration(path, provider, {
      verifyBootstrap: () => false,
    }));
    try {
      expect(() => initialize(rejected, principal.publicKey))
        .toThrow(HostSecurityInvariantError);
    } finally {
      rejected.close();
    }

    const config = configuration(path, provider);
    let store = new DurableHostSecurityStore(config);
    const first = initialize(store, principal.publicKey);
    expect(first.hostUid.startsWith("host_")).toBe(true);
    expect(first.localOwnerPrincipal.localOwner).toBe(true);
    expect(first.localOwnerParticipant.principalUid)
      .toBe(first.localOwnerPrincipal.principalUid);
    expect(store.integrityCheck()).toBe("ok");
    const privateNeedles = provider.privateMaterial();
    store.close();
    const databaseBytes = readFileSync(path);
    expect(privateNeedles.every((needle) => !databaseBytes.includes(needle))).toBe(true);

    store = new DurableHostSecurityStore(config);
    try {
      const other = signingPair();
      const restarted = initialize(store, other.publicKey);
      expect(restarted.hostUid).toBe(first.hostUid);
      expect(restarted.activeSigningKey).toEqual(first.activeSigningKey);
      expect(
        store.principalByAuthenticationFingerprint(
          Buffer.from(publicSigningKeyFingerprint(principal.publicKey)).toString("hex"),
        )?.principal.principalUid,
      ).toBe(first.localOwnerPrincipal.principalUid);
      expect(store.principalByAuthenticationFingerprint(
        Buffer.from(publicSigningKeyFingerprint(other.publicKey)).toString("hex"),
      )).toBeUndefined();
    } finally {
      store.close();
    }
  });

test("publishes a durable hash-chained Principal authorization baseline", () => {
    const path = securityPath();
    const provider = new MemoryHostKeyProvider();
    const config = configuration(path, provider);
    let store = new DurableHostSecurityStore(config);
    const identity = initialize(store, signingPair().publicKey);
    expect(store.principalAuthorizationHead()).toEqual({
      hostUid: identity.hostUid,
      lastSeq: 1,
      lastDigestSha256: expect.any(Uint8Array),
    });
    const first = store.readPrincipalAuthorizationChanges(0, 1);
    expect(first).toHaveLength(1);
    expect(first[0]?.seq).toBe(1);
    expect(first[0]?.hostUid).toBe(identity.hostUid);
    expect(first[0]?.principal).toEqual(identity.localOwnerPrincipal);
    expect(first[0]?.kind).toBe("created");
    expect(first[0]?.localOwner).toBe(true);
    expect(first[0]?.disabledAt).toBeUndefined();
    expect(first[0]?.previousDigestSha256).toEqual(new Uint8Array(32));
    expect(first[0]?.rowDigestSha256).toEqual(
      store.principalAuthorizationHead()?.lastDigestSha256,
    );
    expect(store.readPrincipalAuthorizationChanges(1)).toEqual([]);
    store.close();

    store = new DurableHostSecurityStore(config);
    try {
      expect(store.principalAuthorizationHead()?.lastSeq).toBe(1);
      expect(store.readPrincipalAuthorizationChanges(0)[0]?.principal)
        .toEqual(identity.localOwnerPrincipal);
    } finally {
      store.close();
    }
  });

test("fails startup when the Principal authorization chain is tampered", () => {
    const path = securityPath();
    const provider = new MemoryHostKeyProvider();
    const config = configuration(path, provider);
    const store = new DurableHostSecurityStore(config);
    initialize(store, signingPair().publicKey);
    store.close();

    const database = new Database(path, { strict: true });
    database.exec("DROP TRIGGER principal_authorization_changes_update");
    database.query(
      "UPDATE principal_authorization_changes SET committed_at_ms = committed_at_ms + 1 WHERE seq = 1",
    ).run();
    database.exec(`
      CREATE TRIGGER principal_authorization_changes_update
      BEFORE UPDATE ON principal_authorization_changes BEGIN
        SELECT RAISE(ABORT, 'Principal authorization changes are append-only');
      END;
    `);
    database.close(false);

    expect(() => new DurableHostSecurityStore(config)).toThrow(
      "Principal authorization change digest is invalid",
    );
  });

test("fails startup when Principal authorization immutability is removed", () => {
    const path = securityPath();
    const provider = new MemoryHostKeyProvider();
    const config = configuration(path, provider);
    const store = new DurableHostSecurityStore(config);
    initialize(store, signingPair().publicKey);
    store.close();
    const database = new Database(path, { strict: true });
    database.exec("DROP TRIGGER principal_authorization_changes_delete");
    database.close(false);
    expect(() => new DurableHostSecurityStore(config)).toThrow(
      "Principal authorization immutability trigger is invalid",
    );
  });

test("rotates the Host signing key without changing host_uid and retains public verification", () => {
    const provider = new MemoryHostKeyProvider();
    let time = TRANSPORT_TEST_DATE;
    const config = configuration(
      securityPath(),
      provider,
      { clock: () => time },
    );
    let store = new DurableHostSecurityStore(config);
    try {
      const principal = signingPair();
      const first = initialize(store, principal.publicKey);
      const payload = new TextEncoder().encode("host signing proof");
      expect(verify(
        null,
        payload,
        rawEd25519PublicKey(first.activeSigningKey),
        store.signWithHostIdentity(payload),
      )).toBe(true);
      time = new Date(TRANSPORT_TEST_DATE.getTime() + 1_000);
      const rotated = store.rotateHostSigningKey(approved);
      expect(rotated.hostUid).toBe(first.hostUid);
      expect(rotated.activeSigningKey).not.toEqual(first.activeSigningKey);
      expect(provider.destroyed).toEqual(["test-key-1"]);
      const retired = store.retiredHostSigningKeys();
      expect(retired).toHaveLength(1);
      expect(retired[0]?.publicKey).toEqual(first.activeSigningKey);
      expect(verify(
        null,
        payload,
        rawEd25519PublicKey(rotated.activeSigningKey),
        store.signWithHostIdentity(payload),
      )).toBe(true);
      store.close();
      store = new DurableHostSecurityStore(config);
      expect(store.identity().hostUid).toBe(first.hostUid);
      expect(store.identity().activeSigningKey).toEqual(rotated.activeSigningKey);
      expect(store.retiredHostSigningKeys()[0]?.publicKey).toEqual(first.activeSigningKey);
    } finally {
      store.close();
    }
  });

test("fails startup when user-presence approval immutability is removed", () => {
    const path = securityPath();
    const provider = new MemoryHostKeyProvider();
    const store = new DurableHostSecurityStore(configuration(path, provider));
    store.close();

    const database = new Database(path, { strict: true });
    database.exec(
      "DROP TRIGGER user_presence_approval_verifications_delete",
    );
    database.close(false);

    expect(() =>
      new DurableHostSecurityStore(configuration(path, provider))
    ).toThrow("user-presence approval trigger is invalid");
  });

test("reconciles journaled Host key creations whether material exists or not", () => {
    for (const materialExists of [false, true]) {
      const path = securityPath();
      const provider = new MemoryHostKeyProvider();
      const config = configuration(path, provider);
      const initial = new DurableHostSecurityStore(config);
      const identity = initialize(initial, signingPair().publicKey);
      initial.close();

      const handle = provider.reserveHandle();
      if (materialExists) {
        provider.createAt(handle, [SigningAlgorithm.ED25519]);
      }
      const database = new Database(path, { strict: true });
      database.query(
        "INSERT INTO pending_host_key_creations(key_handle, operation_ref, created_at_ms) VALUES (?, ?, ?)",
      ).run(handle, "test-crash", TRANSPORT_TEST_DATE.getTime());
      database.close(false);

      const recovered = new DurableHostSecurityStore(config);
      try {
        expect(recovered.identity().hostUid).toBe(identity.hostUid);
        expect(provider.has(handle)).toBe(false);
        expect(provider.destroyed.at(-1)).toBe(handle);
      } finally {
        recovered.close();
      }
      const reopened = new DurableHostSecurityStore(config);
      reopened.close();
      expect(provider.destroyed.filter((value) => value === handle)).toHaveLength(1);
    }
  });

test("reconciles destruction already completed before its journal row was deleted", () => {
    const path = securityPath();
    const provider = new MemoryHostKeyProvider();
    const config = configuration(path, provider);
    const initial = new DurableHostSecurityStore(config);
    const identity = initialize(initial, signingPair().publicKey);
    initial.close();

    const handle = "test-key-already-destroyed";
    const database = new Database(path, { strict: true });
    database.query(
      "INSERT INTO pending_host_key_destructions(key_handle, queued_at_ms) VALUES (?, ?)",
    ).run(handle, TRANSPORT_TEST_DATE.getTime());
    database.close(false);

    const recovered = new DurableHostSecurityStore(config);
    try {
      expect(recovered.identity().hostUid).toBe(identity.hostUid);
      expect(provider.destroyed).toEqual([handle]);
    } finally {
      recovered.close();
    }
    const reopened = new DurableHostSecurityStore(config);
    reopened.close();
    expect(provider.destroyed).toEqual([handle]);
  });

test("fails closed without destroying an active key referenced by a corrupt journal", () => {
    const path = securityPath();
    const provider = new MemoryHostKeyProvider();
    const config = configuration(path, provider);
    const store = new DurableHostSecurityStore(config);
    initialize(store, signingPair().publicKey);
    store.close();

    const database = new Database(path, { strict: true });
    const active = database.query(
      "SELECT active_key_handle FROM host_identity WHERE singleton = 1",
    ).get() as { active_key_handle: string };
    database.query(
      "INSERT INTO pending_host_key_creations(key_handle, operation_ref, created_at_ms) VALUES (?, ?, ?)",
    ).run(active.active_key_handle, "test-corruption", TRANSPORT_TEST_DATE.getTime());
    database.close(false);

    expect(() => new DurableHostSecurityStore(config)).toThrow(
      "pending Host key cleanup references the active signing key",
    );
    expect(provider.has(active.active_key_handle)).toBe(true);
    expect(provider.destroyed).toEqual([]);
  });

test("persists a committed rotation until retired-key destruction can be confirmed", () => {
    const path = securityPath();
    const provider = new MemoryHostKeyProvider();
    const config = configuration(path, provider);
    const store = new DurableHostSecurityStore(config);
    const first = initialize(store, signingPair().publicKey);
    provider.destroyFailures.add("test-key-1");

    expect(() => store.rotateHostSigningKey(approved)).toThrow(
      "pending Host signing key cleanup could not be confirmed",
    );
    expect(() => store.identity()).toThrow("Host signing key cleanup is incomplete");
    expect(() => store.signWithHostIdentity(new Uint8Array([1])))
      .toThrow("Host signing key cleanup is incomplete");
    store.close();

    expect(() => new DurableHostSecurityStore(config)).toThrow(
      "pending Host signing key cleanup could not be confirmed",
    );
    provider.destroyFailures.clear();
    const recovered = new DurableHostSecurityStore(config);
    try {
      const identity = recovered.identity();
      expect(identity.hostUid).toBe(first.hostUid);
      expect(identity.activeSigningKey).not.toEqual(first.activeSigningKey);
      expect(provider.has("test-key-1")).toBe(false);
      expect(provider.has("test-key-2")).toBe(true);
      expect(provider.destroyed).toEqual(["test-key-1"]);
    } finally {
      recovered.close();
    }
    const reopened = new DurableHostSecurityStore(config);
    reopened.close();
    expect(provider.destroyed).toEqual(["test-key-1"]);
  });

test("fails closed when durable public identity loses its secure private-key handle", () => {
    const path = securityPath();
    const provider = new MemoryHostKeyProvider();
    const store = new DurableHostSecurityStore(configuration(path, provider));
    initialize(store, signingPair().publicKey);
    store.close();

    const unavailable = new DurableHostSecurityStore(configuration(
      path,
      new MemoryHostKeyProvider(),
    ));
    try {
      expect(() => unavailable.identity()).toThrow("secure Host signing key is missing");
      expect(() => unavailable.signWithHostIdentity(new Uint8Array([1])))
        .toThrow("secure Host signing key is missing");
    } finally {
      unavailable.close();
    }
  });

test("accepts Apple-profile P-256 Host keys only with canonical raw signatures", () => {
    const provider = new MemoryHostKeyProvider();
    const config = configuration(securityPath(), provider);
    const store = new DurableHostSecurityStore({
      ...config,
      preferredHostSigningAlgorithms: [
        SigningAlgorithm.P256_SHA256,
        SigningAlgorithm.ED25519,
      ],
    });
    try {
      const identity = initialize(store, signingPair().publicKey);
      expect(identity.activeSigningKey.algorithm).toBe(SigningAlgorithm.P256_SHA256);
      expect(identity.activeSigningKey.publicKey).toHaveLength(65);
      const payload = new TextEncoder().encode("p256 host signing proof");
      const signature = store.signWithHostIdentity(payload);
      expect(signature).toHaveLength(64);
      expect(verify("sha256", payload, {
        key: rawP256PublicKey(identity.activeSigningKey),
        dsaEncoding: "ieee-p1363",
      }, signature)).toBe(true);
    } finally {
      store.close();
    }
  });

test("rejects unauthorized mutations and protects the local owner's final authentication key", () => {
    const principal = signingPair();
    const store = new DurableHostSecurityStore(configuration(
      securityPath(),
      new MemoryHostKeyProvider(),
      { authorize: () => false },
    ));
    try {
      initialize(store, principal.publicKey);
      const fingerprint = Buffer.from(
        publicSigningKeyFingerprint(principal.publicKey),
      ).toString("hex");
      expect(() => store.rotateHostSigningKey(approved)).toThrow(HostSecurityInvariantError);
      expect(() => store.removePrincipalAuthenticationKey(fingerprint, approved))
        .toThrow(HostSecurityInvariantError);
    } finally {
      store.close();
    }

    const protectedStore = new DurableHostSecurityStore(configuration(
      securityPath(),
      new MemoryHostKeyProvider(),
    ));
    try {
      const identity = initialize(protectedStore, principal.publicKey);
      expect(() => protectedStore.removePrincipalAuthenticationKey(
        Buffer.from(publicSigningKeyFingerprint(principal.publicKey)).toString("hex"),
        approved,
      )).toThrow("must retain an authentication key");
      expect(() => protectedStore.disablePrincipal(
        identity.localOwnerPrincipal.principalUid,
        approved,
      )).toThrow("cannot be disabled");
    } finally {
      protectedStore.close();
    }
  });

test("reopens authoritative Principal truth after key add and removal", () => {
    const path = securityPath();
    const provider = new MemoryHostKeyProvider();
    const config = configuration(path, provider);
    const firstKey = signingPair();
    const addedKey = signingPair();
    let store = new DurableHostSecurityStore(config);
    const identity = initialize(store, firstKey.publicKey);
    const authorizationHead = store.principalAuthorizationHead();
    expect(authorizationHead).toBeDefined();
    store.addPrincipalAuthenticationKey(
      identity.localOwnerPrincipal.principalUid,
      addedKey.publicKey,
      approved,
    );
    expect(store.principalAuthorizationHead()).toEqual(authorizationHead);
    store.close();

    store = new DurableHostSecurityStore(config);
    const addedFingerprint = Buffer.from(
      publicSigningKeyFingerprint(addedKey.publicKey),
    ).toString("hex");
    expect(
      store.principalByAuthenticationFingerprint(addedFingerprint)
        ?.authenticationKey,
    ).toEqual(addedKey.publicKey);
    expect(store.principalAuthorizationHead()).toEqual(authorizationHead);
    store.removePrincipalAuthenticationKey(addedFingerprint, approved);
    expect(store.principalAuthorizationHead()).toEqual(authorizationHead);
    store.close();

    store = new DurableHostSecurityStore(config);
    expect(
      store.principalByAuthenticationFingerprint(addedFingerprint),
    ).toBeUndefined();
    expect(store.identity().localOwnerPrincipal.keys).toHaveLength(2);
    expect(
      store.identity().localOwnerPrincipal.keys.find((key) =>
        Buffer.from(key.fingerprintSha256).toString("hex") ===
          addedFingerprint
      )?.removedAt,
    ).toBeDefined();
    expect(store.principalAuthorizationHead()).toEqual(authorizationHead);
    store.close();
  });

test("serves bounded defensive Principal directory pages from authoritative state", () => {
    const store = new DurableHostSecurityStore(
      configuration(securityPath(), new MemoryHostKeyProvider()),
    );
    try {
      const identity = initialize(store, signingPair().publicKey);
      const principalUid = identity.localOwnerPrincipal.principalUid;
      const found = store.findPrincipal(principalUid)!;
      found.displayName = "mutated caller copy";
      expect(store.findPrincipal(principalUid)?.displayName).toBe("Local Owner");

      const active = store.listPrincipalPage({
        kinds: [PrincipalKind.HUMAN],
        states: [PrincipalLifecycleState.ACTIVE],
        limit: 1,
      });
      expect(active.principals.map((principal) => principal.principalUid))
        .toEqual([principalUid]);
      expect(active.nextPrincipalUid).toBeUndefined();
      active.principals[0]!.displayName = "mutated page copy";
      expect(store.findPrincipal(principalUid)?.displayName).toBe("Local Owner");

      expect(store.listPrincipalPage({
        kinds: [PrincipalKind.HOSTED_AGENT],
        states: [PrincipalLifecycleState.ACTIVE],
        limit: 1,
      }).principals).toEqual([]);
      expect(store.listPrincipalPage({
        kinds: [PrincipalKind.HUMAN],
        states: [PrincipalLifecycleState.ACTIVE],
        limit: 1,
        afterPrincipalUid: principalUid,
      }).principals).toEqual([]);
      expect(() => store.listPrincipalPage({
        kinds: [PrincipalKind.HUMAN, PrincipalKind.HUMAN],
        states: [PrincipalLifecycleState.ACTIVE],
        limit: 1,
      })).toThrow("Principal page query is invalid");

      expect(() => store.bindPrincipalReadFrameAdmission(1, "cursor"))
        .toThrow("Principal exceeds negotiated response frame capacity");
      store.bindPrincipalReadFrameAdmission(1_048_576, "cursor");
      store.bindPrincipalReadFrameAdmission(1_048_576, "cursor");
      expect(() =>
        store.bindPrincipalReadFrameAdmission(1_048_575, "cursor")
      ).toThrow("already bound differently");
    } finally {
      store.close();
    }
  });

test("rolls back a Principal key mutation that exceeds bound read framing", () => {
    const store = new DurableHostSecurityStore(
      configuration(securityPath(), new MemoryHostKeyProvider()),
    );
    try {
      const identity = initialize(store, signingPair().publicKey);
      const cursor = "maximum-cursor";
      const maximumFrameBytes = Math.max(
        protoJsonSuccessResponseFrameByteLength(
          GetPrincipalResponseSchema,
          create(GetPrincipalResponseSchema, {
            principal: identity.localOwnerPrincipal,
          }),
        ),
        protoJsonSuccessResponseFrameByteLength(
          ListPrincipalsResponseSchema,
          create(ListPrincipalsResponseSchema, {
            principals: [identity.localOwnerPrincipal],
            nextCursor: cursor,
          }),
        ),
      );
      store.bindPrincipalReadFrameAdmission(maximumFrameBytes, cursor);
      const added = signingPair();
      const fingerprintHex = Buffer.from(
        publicSigningKeyFingerprint(added.publicKey),
      ).toString("hex");
      expect(() => store.addPrincipalAuthenticationKey(
        identity.localOwnerPrincipal.principalUid,
        added.publicKey,
        approved,
      )).toThrow("exceeds negotiated response frame capacity");
      expect(
        store.findPrincipal(identity.localOwnerPrincipal.principalUid)?.keys,
      ).toEqual(identity.localOwnerPrincipal.keys);
      expect(store.principalByAuthenticationFingerprint(fingerprintHex))
        .toBeUndefined();
    } finally {
      store.close();
    }
  });

test("rejects a tampered authoritative Principal key projection on restart", () => {
    const path = securityPath();
    const provider = new MemoryHostKeyProvider();
    const config = configuration(path, provider);
    const store = new DurableHostSecurityStore(config);
    initialize(store, signingPair().publicKey);
    store.close();

    const database = new Database(path, { strict: true });
    database.query(
      `UPDATE principal_authentication_keys
       SET created_at_ms = created_at_ms + 1`,
    ).run();
    database.close(false);

    expect(() => new DurableHostSecurityStore(config)).toThrow(
      "authoritative Principal key projection is inconsistent",
    );
  });
});
