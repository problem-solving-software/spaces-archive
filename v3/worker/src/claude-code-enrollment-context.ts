import { CLAUDE_CODE_HARNESS_REF } from "../../shared/ts/claude-code-command.ts";
import { selectClaudeCodeAccountProbePurpose, type ClaudeCodeAccountProbePurpose } from "./claude-code-local-account-selector.ts";
import { claudeCodeProviderProfileRef } from "./production-provider-profiles.ts";
import { encodeInstalledClaudeCodeSeal, installedClaudeCodeSealSha256 } from "../../shared/ts/installed-claude-code-seal.ts";
import { readInstalledClaudeCodeSealFromEnvironment } from "./installed-claude-code-seal.ts";

export interface ClaudeCodeEnrollmentRequestIdentity {
  readonly generation: bigint; readonly harnessRef: string;
  readonly providerStateRef: string; readonly sealSha256: Uint8Array;
}
const unavailable = (): never => { throw new Error("CLAUDE_ENROLLMENT_CONTEXT_INVALID"); };
/**
 * Both private account and login entrypoints bind the same supervisor generation/profile/seal.
 *
 * `admittedPurposes` is the closed set of account sources this caller may name. It defaults to the
 * managed account alone, so login and every existing caller keep their exact prior meaning; only a
 * caller that explicitly admits `local-user` can reach the local account, and the returned purpose
 * is the one the request actually named — never a fallback for an unrecognized selector.
 */
export function claudeCodeEnrollmentContext(
  request: ClaudeCodeEnrollmentRequestIdentity,
  environment: Record<string, string | undefined> = process.env,
  admittedPurposes: readonly ClaudeCodeAccountProbePurpose[] = ["managed"],
) {
  const generationSpelling = environment.SPACES_WORKER_GENERATION;
  if (generationSpelling === undefined || !/^(?:[1-9][0-9]{0,19})$/u.test(generationSpelling)) unavailable();
  const validGenerationSpelling = generationSpelling ?? unavailable();
  const generation = (() => { try { return BigInt(validGenerationSpelling); } catch { return unavailable(); } })();
  if (generation > 0xffff_ffff_ffff_ffffn) unavailable();
  const validatedRequest = request;
  const purpose = selectClaudeCodeAccountProbePurpose(validatedRequest.providerStateRef);
  if (validatedRequest.generation !== generation || validatedRequest.harnessRef !== CLAUDE_CODE_HARNESS_REF ||
      purpose === undefined || !admittedPurposes.includes(purpose) ||
      validatedRequest.sealSha256.byteLength !== 32) unavailable();
  const admittedPurpose: ClaudeCodeAccountProbePurpose = purpose ?? unavailable();
  let profile: ReturnType<typeof claudeCodeProviderProfileRef>;
  try {
    profile = claudeCodeProviderProfileRef(environment, admittedPurposes.includes("local-user"));
  } catch { unavailable(); }
  if (profile === undefined) unavailable();
  const validatedProfile: NonNullable<typeof profile> = profile ?? unavailable();
  // The source must agree across the whole probe: the lane the supervisor launched, the selector
  // its environment carries and the selector the request names are one account source or none.
  if (selectClaudeCodeAccountProbePurpose(validatedProfile.stateRef) !== admittedPurpose) unavailable();
  const identity = (() => {
    try { return readInstalledClaudeCodeSealFromEnvironment(environment); } catch { return unavailable(); }
  })();
  const seal = encodeInstalledClaudeCodeSeal({
    cdHash: identity.cdhash, device: identity.device, inode: identity.inode, size: identity.size,
    modificationTimeSeconds: identity.modificationSeconds, modificationTimeNanoseconds: identity.modificationNanoseconds,
  });
  const digest = installedClaudeCodeSealSha256(seal);
  if (!digest.every((byte, index) => byte === validatedRequest.sealSha256[index])) unavailable();
  // `providerHome` stays the Spaces-owned managed profile for both purposes: the local probe uses
  // only its `tmp`, and the account it reads comes from the native effective-uid record.
  return { identity, providerHome: validatedProfile.providerHome, purpose: admittedPurpose };
}
