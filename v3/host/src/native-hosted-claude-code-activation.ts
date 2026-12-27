import {
  CLAUDE_CODE_EXECUTABLE_PATH,
  CLAUDE_CODE_VERSION,
} from "../../shared/ts/installed-claude-code-profile.ts";
import {
  encodeInstalledClaudeCodeSeal,
  installedClaudeCodeSealSha256,
} from "../../shared/ts/installed-claude-code-seal.ts";
import type { NativeHostClaudeCodePreflightEvidence } from "./native-host-bridge-claude-code-preflight-protocol.ts";
import type { DurableHostSecurityStore } from "./durable-host-security-store.ts";
import type { HostedAgentIdentity } from "./durable-host-security-types.ts";
import { INTERNAL_CLAUDE_CODE_RUNTIME_BINDING_REF } from "./durable-host-security-types.ts";
import { ensureNativeHostedClaudeCodeIdentity } from "./native-hosted-claude-code-identity.ts";
import { clone } from "@bufbuild/protobuf";
import { ParticipantSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { PrincipalSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";

const CLAUDE_CODE_TEAM_IDENTIFIER = "TEAM000001";
const CLAUDE_CODE_SIGNING_IDENTIFIER = "com.anthropic.claude-code";
const CLAUDE_CODE_MODEL_REF = "sonnet";

export interface NativeHostedClaudeCodeActivationBridge {
  readonly claudeCodePreflight?: () => NativeHostClaudeCodePreflightEvidence;
}

export interface NativeHostedClaudeCodeActivationOptions {
  readonly bridge: NativeHostedClaudeCodeActivationBridge;
  readonly security: DurableHostSecurityStore;
}

export class NativeHostedClaudeCodeActivationUnavailable extends Error {
  constructor(readonly reason: string, options?: ErrorOptions) {
    super(`native hosted Claude Code activation unavailable: ${reason}`, options);
    this.name = "NativeHostedClaudeCodeActivationUnavailable";
  }
}

/** Immutable executable admission evidence. Account presence is a separate fact. */
export class NativeHostedClaudeCodeActivation {
  readonly identity: HostedAgentIdentity;
  readonly agentUid: string;
  readonly principalUid: string;
  readonly participantUid: string;
  readonly modelRef = CLAUDE_CODE_MODEL_REF;
  readonly executablePath = CLAUDE_CODE_EXECUTABLE_PATH;
  readonly signingIdentifier = CLAUDE_CODE_SIGNING_IDENTIFIER;
  readonly teamIdentifier = CLAUDE_CODE_TEAM_IDENTIFIER;
  readonly #seal: Uint8Array;
  readonly #sealSha256: Uint8Array;

  constructor(input: {
    readonly identity: HostedAgentIdentity;
    readonly seal: Uint8Array;
    readonly sealSha256: Uint8Array;
  }) {
    if (input.identity.runtimeBindingRef !== INTERNAL_CLAUDE_CODE_RUNTIME_BINDING_REF) {
      throw new TypeError("durable hosted Claude Code identity has the wrong runtime binding");
    }
    if (input.seal.byteLength !== 60 || input.sealSha256.byteLength !== 32) {
      throw new TypeError("native hosted Claude Code activation evidence has invalid size");
    }
    const digest = installedClaudeCodeSealSha256(input.seal);
    if (!sameBytes(digest, input.sealSha256)) {
      throw new TypeError("native hosted Claude Code seal digest does not match the seal");
    }
    this.identity = Object.freeze({
      ...input.identity,
      principal: clone(PrincipalSchema, input.identity.principal),
      participant: clone(ParticipantSchema, input.identity.participant),
    });
    this.agentUid = input.identity.agentUid;
    this.principalUid = input.identity.principalUid;
    this.participantUid = input.identity.participantUid;
    this.#seal = Uint8Array.from(input.seal);
    this.#sealSha256 = Uint8Array.from(input.sealSha256);
  }

  get installedClaudeCodeSeal(): Uint8Array { return Uint8Array.from(this.#seal); }
  get installedClaudeCodeSealSha256(): Uint8Array { return Uint8Array.from(this.#sealSha256); }
}

export function createNativeHostedClaudeCodeActivation(
  options: NativeHostedClaudeCodeActivationOptions,
): NativeHostedClaudeCodeActivation {
  if (options.bridge.claudeCodePreflight === undefined) {
    throw new NativeHostedClaudeCodeActivationUnavailable("operation-27-unsupported");
  }
  let seal: Uint8Array;
  try {
    // Keep the bridge as receiver: production XPC-backed methods may use `this`.
    seal = sealFromEvidence(options.bridge.claudeCodePreflight());
  } catch (error) {
    throw new NativeHostedClaudeCodeActivationUnavailable(
      "preflight-invalid-or-unavailable",
      { cause: error },
    );
  }
  const identity = ensureNativeHostedClaudeCodeIdentity(options.security);
  return new NativeHostedClaudeCodeActivation({
    identity,
    seal,
    sealSha256: installedClaudeCodeSealSha256(seal),
  });
}

export function tryCreateNativeHostedClaudeCodeActivation(
  options: NativeHostedClaudeCodeActivationOptions,
): NativeHostedClaudeCodeActivation | undefined {
  try {
    return createNativeHostedClaudeCodeActivation(options);
  } catch (error) {
    if (error instanceof NativeHostedClaudeCodeActivationUnavailable) return undefined;
    throw error;
  }
}

/** Re-reads op27 and requires the complete pinned executable seal to remain unchanged. */
export function revalidateNativeHostedClaudeCodeActivation(options: {
  readonly bridge: NativeHostedClaudeCodeActivationBridge;
  readonly admitted: NativeHostedClaudeCodeActivation;
}): boolean {
  if (options.bridge.claudeCodePreflight === undefined) return false;
  try {
    const seal = sealFromEvidence(options.bridge.claudeCodePreflight());
    return sameBytes(seal, options.admitted.installedClaudeCodeSeal) &&
      sameBytes(installedClaudeCodeSealSha256(seal), options.admitted.installedClaudeCodeSealSha256);
  } catch {
    return false;
  }
}

function sealFromEvidence(evidence: NativeHostClaudeCodePreflightEvidence): Uint8Array {
  if (evidence.canonicalExecutablePath !== CLAUDE_CODE_EXECUTABLE_PATH ||
      evidence.signingIdentifier !== CLAUDE_CODE_SIGNING_IDENTIFIER ||
      evidence.teamIdentifier !== CLAUDE_CODE_TEAM_IDENTIFIER ||
      evidence.version !== `${CLAUDE_CODE_VERSION} (Claude Code)` || !evidence.hardenedRuntime || evidence.size <= 0n) {
    throw new TypeError("native Claude Code evidence does not match the pinned executable");
  }
  return encodeInstalledClaudeCodeSeal({
    cdHash: Uint8Array.from(evidence.cdHash), device: evidence.device, inode: evidence.inode,
    size: evidence.size, modificationTimeSeconds: evidence.modificationTimeSeconds,
    modificationTimeNanoseconds: BigInt(evidence.modificationTimeNanoseconds),
  });
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let difference = 0;
  for (let index = 0; index < left.byteLength; index += 1) difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  return difference === 0;
}
