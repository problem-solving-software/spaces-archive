import { create } from "@bufbuild/protobuf";
import { describe, expect, test } from "bun:test";
import {
  PublicSigningKeySchema,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import type {
  HostSecurityIdentity,
  LocalOwnerBootstrap,
} from "./durable-host-security-types.ts";
import { HostSecurityInvariantError } from "./durable-host-security.ts";
import {
  ensureNativeLocalOwnerIdentity,
  publicSigningKeyFromNativeLocalOwnerBootstrap,
} from "./native-host-bootstrap-identity.ts";
import {
  NativeHostBridgeSigningAlgorithm,
  type NativeHostLocalOwnerBootstrapKey,
} from "./native-host-bridge.ts";

describe("native Host local-owner bootstrap identity", () => {
  test("maps operation 18 public key into the Host authentication key", () => {
    const publicKey = Uint8Array.from({ length: 32 }, (_, index) => 0xa0 + index);
    expect(publicSigningKeyFromNativeLocalOwnerBootstrap({
      algorithm: NativeHostBridgeSigningAlgorithm.ED25519,
      publicKey,
    })).toEqual(create(PublicSigningKeySchema, {
      algorithm: SigningAlgorithm.ED25519,
      publicKey,
    }));
  });

  test("initializes an empty Host from the verified bridge key exactly once", () => {
    const publicKey = Uint8Array.from({ length: 32 }, (_, index) => 0xb0 + index);
    const identity = fakeIdentity(publicKey);
    let bridgeReads = 0;
    let bootstrap: LocalOwnerBootstrap | undefined;
    const store = {
      identity(): HostSecurityIdentity {
        throw new HostSecurityInvariantError("Host security is not initialized");
      },
      initialize(value: LocalOwnerBootstrap): HostSecurityIdentity {
        bootstrap = value;
        return identity;
      },
    };
    const bridge = {
      localOwnerBootstrapKey(): NativeHostLocalOwnerBootstrapKey {
        bridgeReads += 1;
        return {
          algorithm: NativeHostBridgeSigningAlgorithm.ED25519,
          publicKey,
        };
      },
    };

    expect(ensureNativeLocalOwnerIdentity(store, bridge)).toBe(identity);
    expect(bridgeReads).toBe(1);
    expect(bootstrap?.principalDisplayName).toBe("Local Owner");
    expect(bootstrap?.participantDisplayName).toBe("Local Owner");
    expect(bootstrap?.authenticationKey).toEqual(create(PublicSigningKeySchema, {
      algorithm: SigningAlgorithm.ED25519,
      publicKey,
    }));
    expect(bootstrap?.evidence.case).toBe("same-os-user");
  });

  test("keeps an existing Host identity only after verifying its exact bootstrap lineage", () => {
    const publicKey = Uint8Array.from({ length: 32 }, (_, index) => 0xc0 + index);
    const identity = fakeIdentity(publicKey);
    let bridgeReads = 0;
    const store = {
      identity(): HostSecurityIdentity {
        return identity;
      },
      initialize(): HostSecurityIdentity {
        throw new Error("initialize should not be called");
      },
    };
    const bridge = {
      localOwnerBootstrapKey(): NativeHostLocalOwnerBootstrapKey {
        bridgeReads += 1;
        return {
          algorithm: NativeHostBridgeSigningAlgorithm.ED25519,
          publicKey,
        };
      },
    };

    expect(ensureNativeLocalOwnerIdentity(store, bridge)).toBe(identity);
    expect(bridgeReads).toBe(1);
  });

  test("accepts the bootstrap key alongside a paired active Client authentication key", () => {
    const bootstrapKey = new Uint8Array(32).fill(0xc1);
    const identity = fakeIdentity(bootstrapKey);
    identity.localOwnerPrincipal.keys.push({
      $typeName: "spaces.v1.PrincipalKey",
      publicKey: create(PublicSigningKeySchema, {
        algorithm: SigningAlgorithm.ED25519,
        publicKey: new Uint8Array(32).fill(0xc2),
      }),
      fingerprintSha256: new Uint8Array(32).fill(0xc3),
      purposeRef: "authentication",
    });

    expect(ensureNativeLocalOwnerIdentity({
      identity: () => identity,
      initialize: () => { throw new Error("initialize should not be called"); },
    }, {
      localOwnerBootstrapKey: () => ({
        algorithm: NativeHostBridgeSigningAlgorithm.ED25519,
        publicKey: bootstrapKey,
      }),
    })).toBe(identity);
  });

  test("withholds an existing Host identity when the bootstrap lineage mismatches", () => {
    const identity = fakeIdentity(new Uint8Array(32).fill(0x31));
    const store = {
      identity(): HostSecurityIdentity {
        return identity;
      },
      initialize(): HostSecurityIdentity {
        throw new Error("initialize should not be called");
      },
    };
    const bridge = {
      localOwnerBootstrapKey(): NativeHostLocalOwnerBootstrapKey {
        return {
          algorithm: NativeHostBridgeSigningAlgorithm.ED25519,
          publicKey: new Uint8Array(32).fill(0x32),
        };
      },
    };

    expect(() => ensureNativeLocalOwnerIdentity(store, bridge))
      .toThrow(new HostSecurityInvariantError(
        "local-owner bootstrap key does not match durable authentication lineage",
      ));
  });

  test("does not replace a corrupt existing Host identity", () => {
    let bridgeReads = 0;
    const store = {
      identity(): HostSecurityIdentity {
        throw new HostSecurityInvariantError("local-owner Principal is missing");
      },
      initialize(): HostSecurityIdentity {
        throw new Error("initialize should not be called");
      },
    };
    const bridge = {
      localOwnerBootstrapKey(): NativeHostLocalOwnerBootstrapKey {
        bridgeReads += 1;
        return {
          algorithm: NativeHostBridgeSigningAlgorithm.ED25519,
          publicKey: new Uint8Array(32),
        };
      },
    };

    expect(() => ensureNativeLocalOwnerIdentity(store, bridge))
      .toThrow(new HostSecurityInvariantError("local-owner Principal is missing"));
    expect(bridgeReads).toBe(1);
  });
});

function fakeIdentity(publicKey: Uint8Array): HostSecurityIdentity {
  return {
    hostUid: "host_018f24a9b23870008000000000000000",
    activeSigningKey: create(PublicSigningKeySchema, {
      algorithm: SigningAlgorithm.ED25519,
      publicKey,
    }),
    activeSigningKeyFingerprint: new Uint8Array(32),
    activeKeyProtection: "test-only-memory",
    localOwnerPrincipal: {
      $typeName: "spaces.v1.Principal",
      principalUid: "pri_018f24a9b23870008000000000000001",
      kind: 1,
      displayName: "Local Owner",
      localOwner: true,
      keys: [{
        $typeName: "spaces.v1.PrincipalKey",
        publicKey: create(PublicSigningKeySchema, {
          algorithm: SigningAlgorithm.ED25519,
          publicKey,
        }),
        fingerprintSha256: new Uint8Array(32),
        purposeRef: "authentication",
      }],
    },
    localOwnerParticipant: {
      $typeName: "spaces.v1.Participant",
      participantUid: "prt_018f24a9b23870008000000000000002",
      kind: 1,
      displayName: "Local Owner",
      principalUid: "pri_018f24a9b23870008000000000000001",
    },
  };
}
