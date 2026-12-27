import {
  INSTALLED_CODEX_EXECUTABLE_PATH,
  INSTALLED_CODEX_MODEL_REF,
  INSTALLED_CODEX_RUNTIME_BINDING_REF,
} from "../../shared/ts/installed-codex-profile.ts";
import {
  decodeInstalledCodexSeal,
  encodeInstalledCodexSeal,
  installedCodexSealSha256,
} from "../../shared/ts/installed-codex-seal.ts";
import type { NativeHostCodexPreflightEvidence } from "./native-host-bridge-protocol.ts";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import {
  hostedCodexExecutablePreflightFromNativeEvidence,
  type HostedCodexExecutablePreflight,
} from "./hosted-codex-execution-policy.ts";
import {
  ensureNativeHostedCodexIdentity,
} from "./native-hosted-codex-identity.ts";
import type { DurableHostSecurityStore } from "./durable-host-security-store.ts";
import type { HostedAgentIdentity } from "./durable-host-security-types.ts";
export { ensureNativeHostedCodexWorkspace } from "./native-hosted-workspace.ts";
import { clone } from "@bufbuild/protobuf";
import { ParticipantSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { PrincipalSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";

export interface NativeHostedCodexActivationBridge {
  readonly codexPreflight?: () => NativeHostCodexPreflightEvidence;
}

export interface NativeHostedCodexActivationOptions {
  readonly bridge: NativeHostedCodexActivationBridge;
  readonly security: DurableHostSecurityStore;
}

/** A no-secret result used when the installation is not safely executable. */
export class NativeHostedCodexActivationUnavailable extends Error {
  constructor(readonly reason: string, options?: ErrorOptions) {
    super(`native hosted Codex activation unavailable: ${reason}`, options);
    this.name = "NativeHostedCodexActivationUnavailable";
  }
}

/**
 * Immutable, evidence-backed activation input for the later runtime composition.
 *
 * The seal and its digest are copied on construction and on every read. This
 * prevents a caller from mutating the exact identity that operation 17 must
 * carry into the Worker.
 */
export class NativeHostedCodexActivation {
  readonly identity: HostedAgentIdentity;
  readonly agentUid: string;
  readonly principalUid: string;
  readonly participantUid: string;
  readonly modelRef = INSTALLED_CODEX_MODEL_REF;
  readonly runtimeBindingRef = INSTALLED_CODEX_RUNTIME_BINDING_REF;
  readonly executablePreflight: HostedCodexExecutablePreflight;
  readonly #installedCodexSeal: Uint8Array;
  readonly #installedCodexSealSha256: Uint8Array;

  constructor(input: {
    readonly identity: HostedAgentIdentity;
    readonly executablePreflight: HostedCodexExecutablePreflight;
    readonly installedCodexSeal: Uint8Array;
    readonly installedCodexSealSha256: Uint8Array;
  }) {
    this.identity = Object.freeze({
      ...input.identity,
      principal: clone(PrincipalSchema, input.identity.principal),
      participant: clone(ParticipantSchema, input.identity.participant),
    });
    this.agentUid = input.identity.agentUid;
    this.principalUid = input.identity.principalUid;
    this.participantUid = input.identity.participantUid;
    this.executablePreflight = input.executablePreflight;
    this.#installedCodexSeal = Uint8Array.from(input.installedCodexSeal);
    this.#installedCodexSealSha256 = Uint8Array.from(input.installedCodexSealSha256);
    if (this.#installedCodexSeal.byteLength !== 60) {
      throw new TypeError("native hosted Codex activation seal must be 60 bytes");
    }
    if (this.#installedCodexSealSha256.byteLength !== 32) {
      throw new TypeError("native hosted Codex activation seal digest must be 32 bytes");
    }
    decodeInstalledCodexSeal(this.#installedCodexSeal);
    if (!equalBytes(
      installedCodexSealSha256(this.#installedCodexSeal),
      this.#installedCodexSealSha256,
    )) {
      throw new TypeError("native hosted Codex activation seal digest does not match the seal");
    }
  }

  get installedCodexSeal(): Uint8Array {
    return Uint8Array.from(this.#installedCodexSeal);
  }

  get installedCodexSealSha256(): Uint8Array {
    return Uint8Array.from(this.#installedCodexSealSha256);
  }
}

/**
 * Builds activation from one authenticated operation-19 response.
 *
 * Native bridge protocol corruption is deliberately allowed to escape. Only
 * an explicitly unavailable installation becomes the unavailable result.
 */
export function createNativeHostedCodexActivation(
  options: NativeHostedCodexActivationOptions,
): NativeHostedCodexActivation {
  let evidence: NativeHostCodexPreflightEvidence;
  if (options.bridge.codexPreflight === undefined) {
    throw new NativeHostedCodexActivationUnavailable("operation-19-unsupported");
  }
  try {
    evidence = options.bridge.codexPreflight();
  } catch (error) {
    if (isUnavailableBridgeError(error)) {
      throw new NativeHostedCodexActivationUnavailable(
        `bridge-${error.kind}`,
        { cause: error },
      );
    }
    throw error;
  }

  if (evidence.canonicalExecutablePath !== INSTALLED_CODEX_EXECUTABLE_PATH) {
    throw new TypeError("native Codex evidence names an unauthorized executable");
  }
  const executablePreflight = hostedCodexExecutablePreflightFromNativeEvidence({
    signature: {
      canonicalExecutablePath: evidence.canonicalExecutablePath,
      signingIdentifier: evidence.signingIdentifier,
      teamIdentifier: evidence.teamIdentifier,
      hardenedRuntime: evidence.hardenedRuntime,
    },
    discovery: {
      canonicalExecutablePath: evidence.canonicalExecutablePath,
      version: evidence.version,
      schemaSha256: canonicalDigestHex(evidence.schemaSha256),
      v2SchemaSha256: canonicalDigestHex(evidence.v2SchemaSha256),
    },
  });
  if (evidence.size <= 0n) {
    throw new TypeError("native Codex evidence requires a positive executable size");
  }
  const seal = encodeInstalledCodexSeal({
    cdHash: Uint8Array.from(evidence.cdHash),
    device: evidence.device,
    inode: evidence.inode,
    size: evidence.size,
    modificationTimeSeconds: evidence.modificationTimeSeconds,
    modificationTimeNanoseconds: BigInt(evidence.modificationTimeNanoseconds),
  });
  const sealSha256 = installedCodexSealSha256(seal);
  // Security-store failures are not an unavailable provider. They indicate a
  // Host invariant violation and must remain visible to the composition root.
  const identity = ensureNativeHostedCodexIdentity(options.security);
  if (identity.runtimeBindingRef !== INSTALLED_CODEX_RUNTIME_BINDING_REF) {
    throw new TypeError("durable hosted Codex identity has the wrong runtime binding");
  }
  return new NativeHostedCodexActivation({
    identity,
    executablePreflight,
    installedCodexSeal: seal,
    installedCodexSealSha256: sealSha256,
  });
}

/** Returns no activation only for an explicitly unavailable installation. */
export function tryCreateNativeHostedCodexActivation(
  options: NativeHostedCodexActivationOptions,
): NativeHostedCodexActivation | undefined {
  try {
    return createNativeHostedCodexActivation(options);
  } catch (error) {
    if (error instanceof NativeHostedCodexActivationUnavailable) return undefined;
    throw error;
  }
}

function canonicalDigestHex(value: Uint8Array): string {
  if (value.byteLength !== 32) {
    throw new TypeError("native Codex schema digest must be exactly 32 bytes");
  }
  return Buffer.from(value).toString("hex");
}

function isUnavailableBridgeError(
  error: unknown,
): error is NativeHostBridgeError {
  return error instanceof NativeHostBridgeError && error.kind === "unavailable";
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let difference = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}
