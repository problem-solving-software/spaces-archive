import { create, equals } from "@bufbuild/protobuf";
import {
  PublicSigningKeySchema,
  SigningAlgorithm,
  type PublicSigningKey,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import type {
  HostSecurityIdentity,
  LocalOwnerBootstrap,
  TrustBootstrapEvidence,
} from "./durable-host-security-types.ts";
import { HostSecurityInvariantError } from "./durable-host-security.ts";
import {
  NativeHostBridgeSigningAlgorithm,
  type NativeHostLocalOwnerBootstrapKey,
} from "./native-host-bridge.ts";

export interface NativeLocalOwnerIdentityStore {
  identity(): HostSecurityIdentity;
  initialize(bootstrap: LocalOwnerBootstrap): HostSecurityIdentity;
}

export interface NativeLocalOwnerBootstrapBridge {
  localOwnerBootstrapKey(): NativeHostLocalOwnerBootstrapKey;
}

export function publicSigningKeyFromNativeLocalOwnerBootstrap(
  key: NativeHostLocalOwnerBootstrapKey,
): PublicSigningKey {
  if (key.algorithm !== NativeHostBridgeSigningAlgorithm.ED25519) {
    throw new HostSecurityInvariantError("local-owner bootstrap key algorithm is invalid");
  }
  return create(PublicSigningKeySchema, {
    algorithm: SigningAlgorithm.ED25519,
    publicKey: key.publicKey,
  });
}

export function sameOsUserBootstrapEvidence(
  peerProcessId = process.ppid,
  peerUserId = process.geteuid?.() ?? -1,
): TrustBootstrapEvidence {
  return {
    case: "same-os-user",
    peerProcessId,
    peerUserId,
  };
}

export function ensureNativeLocalOwnerIdentity(
  store: NativeLocalOwnerIdentityStore,
  bridge: NativeLocalOwnerBootstrapBridge,
): HostSecurityIdentity {
  const authenticationKey = publicSigningKeyFromNativeLocalOwnerBootstrap(
    bridge.localOwnerBootstrapKey(),
  );
  try {
    const identity = store.identity();
    const activeAuthenticationKeys = identity.localOwnerPrincipal.keys.filter((key) =>
      key.purposeRef === "authentication" && key.removedAt === undefined
    );
    const bootstrapKeyIsActive = activeAuthenticationKeys.some((key) =>
      key.publicKey !== undefined && equals(
        PublicSigningKeySchema,
        key.publicKey,
        authenticationKey,
      )
    );
    if (!bootstrapKeyIsActive) {
      throw new HostSecurityInvariantError(
        "local-owner bootstrap key does not match durable authentication lineage",
      );
    }
    return identity;
  } catch (error) {
    if (
      !(error instanceof HostSecurityInvariantError) ||
      error.message !== "Host security is not initialized"
    ) {
      throw error;
    }
  }
  return store.initialize({
    principalDisplayName: "Local Owner",
    participantDisplayName: "Local Owner",
    authenticationKey,
    evidence: sameOsUserBootstrapEvidence(),
  });
}
