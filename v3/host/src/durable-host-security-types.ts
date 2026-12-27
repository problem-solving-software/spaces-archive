import type { Participant } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type { Principal } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import type { PublicSigningKey } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PrincipalKind } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { SigningAlgorithm } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PrincipalLifecycleState } from "../../sdk/ts/src/gen/spaces/v1/principal_service_pb.ts";
import { INSTALLED_CODEX_RUNTIME_BINDING_REF } from "../../shared/ts/installed-codex-profile.ts";
export type HostKeyProtection =
  | "secure-enclave"
  | "keychain"
  | "test-only-memory";

export interface HostSigningKeyDescriptor {
  readonly handle: string;
  readonly publicKey: PublicSigningKey;
  readonly protection: HostKeyProtection;
}
/**
 * Private Host signing material stays behind this boundary. SQLite stores only its opaque handle,
 * public key, fingerprint, and diagnostic protection class.
 */
export interface HostSigningKeyProvider {
  /** Reserves an opaque handle without creating persistent private-key material. */
  reserveHandle(): string;
  /** Creates persistent private-key material at a handle already durably journaled by the caller. */
  createAt(
    handle: string,
    preferredAlgorithms: readonly SigningAlgorithm[],
  ): HostSigningKeyDescriptor;
  publicKey(handle: string): PublicSigningKey | undefined;
  sign(handle: string, payload: Uint8Array): Uint8Array;
  /** Must be idempotent: destroying an absent handle succeeds. */
  destroy(handle: string): void;
}

export type TrustBootstrapEvidence =
  | {
    readonly case: "same-os-user";
    readonly peerProcessId: number;
    readonly peerUserId: number;
  }
  | {
    readonly case: "local-user-approval";
    readonly approvalReference: string;
  }
  | {
    readonly case: "pairing-token";
    readonly pairingCeremonyUid: string;
  };

export interface ApprovedTrustMutation {
  readonly authorizationReference: string;
}

export type TrustMutationAction =
  | "add-principal-key"
  | "remove-principal-key"
  | "disable-principal"
  | "register-client"
  | "rotate-client-authentication-key"
  | "revoke-client"
  | "rotate-host-signing-key";

export interface DurableHostSecurityConfiguration {
  readonly path: string;
  readonly keyProvider: HostSigningKeyProvider;
  /**
   * Must throw unless the caller owns the kernel-held, lifetime Host-instance lock protecting
   * this database and key-provider namespace. It is checked before SQLite is opened or recovered.
   */
  readonly assertExclusiveHostOwnership: () => void;
  readonly uid: (prefix: "host" | "agt" | "pri" | "prt") => string;
  readonly verifyBootstrapEvidence: (evidence: TrustBootstrapEvidence) => boolean;
  readonly authorizeTrustMutation: (
    action: TrustMutationAction,
    authorization: ApprovedTrustMutation,
  ) => boolean;
  readonly preferredHostSigningAlgorithms?: readonly SigningAlgorithm[];
  readonly clock?: () => Date;
}

export interface LocalOwnerBootstrap {
  readonly principalDisplayName: string;
  readonly participantDisplayName: string;
  readonly authenticationKey: PublicSigningKey;
  readonly evidence: TrustBootstrapEvidence;
}

export interface HostSecurityIdentity {
  readonly hostUid: string;
  readonly activeSigningKey: PublicSigningKey;
  readonly activeSigningKeyFingerprint: Uint8Array;
  readonly activeKeyProtection: HostKeyProtection;
  readonly localOwnerPrincipal: Principal;
  readonly localOwnerParticipant: Participant;
}

/** The only runtime binding admitted by the internal Codex hosted-agent profile. */
export const INTERNAL_CODEX_RUNTIME_BINDING_REF =
  INSTALLED_CODEX_RUNTIME_BINDING_REF;
export const INTERNAL_INTELLIGENCE_RUNTIME_BINDING_REF =
  "spaces.native-hosted-intelligence/1";
/** Retained identity for the installed Claude Code hosted agent. */
export const INTERNAL_CLAUDE_CODE_RUNTIME_BINDING_REF =
  "spaces.native-hosted-claude-code/1";
export type InternalHostedAgentBindingRef =
  | typeof INTERNAL_CODEX_RUNTIME_BINDING_REF
  | typeof INTERNAL_INTELLIGENCE_RUNTIME_BINDING_REF
  | typeof INTERNAL_CLAUDE_CODE_RUNTIME_BINDING_REF;

export interface HostedAgentIdentity {
  readonly agentUid: string;
  readonly principalUid: string;
  readonly participantUid: string;
  readonly runtimeBindingRef: InternalHostedAgentBindingRef;
  readonly principal: Principal;
  readonly participant: Participant;
}

export interface HostedAgentUidCandidates {
  readonly agentUid: string;
  readonly principalUid: string;
  readonly participantUid: string;
}

export interface RetiredHostSigningKey {
  readonly publicKey: PublicSigningKey;
  readonly fingerprint: Uint8Array;
  readonly retiredAt: Date;
}

export interface AuthoritativePrincipalPageQuery {
  readonly kinds: readonly PrincipalKind[];
  readonly states: readonly PrincipalLifecycleState[];
  readonly limit: number;
  readonly afterPrincipalUid?: string;
}

export interface AuthoritativePrincipalPage {
  readonly principals: readonly Principal[];
  readonly nextPrincipalUid?: string;
}
