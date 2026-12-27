import { create } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  ExecutionProfile,
  type Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  AgentSessionState,
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionNetworkMode,
  MaterializedContentPartSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
  type ContextManifest,
  type ExecutionAuthority,
  type MaterializedExecutionContext,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { ParticipantKind } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  CODEX_LOCAL_USER_ACCOUNT_SOURCE,
  CODEX_MANAGED_ACCOUNT_SOURCE,
} from "./durable-host-account-source-preference.ts";
import { providerNetworkDestinationRef } from "../../shared/ts/provider-network-destinations.ts";
import {
  CODEX_APP_SERVER_SUPPORTED_SCHEMA,
  INSTALLED_CODEX_ENVIRONMENT_KEY_REFS,
  INSTALLED_CODEX_EXECUTABLE_PATH,
  INSTALLED_CODEX_EXECUTABLE_REF,
  INSTALLED_CODEX_MAXIMUM_WALL_TIME_MS,
  INSTALLED_CODEX_SIGNING_IDENTIFIER,
  INSTALLED_CODEX_TEAM_IDENTIFIER,
  installedCodexCommand,
  processArgumentVectorSha256,
} from "../../shared/ts/installed-codex-profile.ts";
import type { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import type {
  HostedAgentDispatchWork,
  PreparedHostedAgentExecution,
} from "./hosted-agent-dispatch-service.ts";
import { dispatchReasoningEffortRef } from "./dispatch-lease-target.ts";

/**
 * The exact preselected provider identity for hosted Codex execution
 * (spec 05 §8.2.3). The Host fixes harness, provider, persistence, and the
 * protected state selector before lease issuance; the Worker cannot choose or
 * promote any of them.
 */
export const HOSTED_CODEX_HARNESS_REF = "openai.codex-app-server";
export const HOSTED_CODEX_PROVIDER_REF = "openai";

export class HostedCodexExecutionPolicyError extends Error {
  readonly code = "HARNESS_PROFILE_UNAVAILABLE" as const;

  constructor() {
    super("HARNESS_PROFILE_UNAVAILABLE");
    this.name = "HostedCodexExecutionPolicyError";
  }
}

/**
 * The lexically ordered safe environment-key set the Worker's restricted Codex
 * child receives (spec 05 §8.2.2). Authority and manifest both name exactly
 * this set, so a widening is visible in the signed lease.
 */
export const HOSTED_CODEX_ENVIRONMENT_KEY_REFS = INSTALLED_CODEX_ENVIRONMENT_KEY_REFS;

/** Positive output and context bounds are mandatory for a restricted profile. */
const HOSTED_CODEX_MAXIMUM_OUTPUT_BYTES = 4_096n;
const HOSTED_CODEX_MAXIMUM_CONTEXT_BYTES = 4_096n;
/** One positive token cap, paired with the `report_usage` obligation. */
const HOSTED_CODEX_MAXIMUM_TOKEN_COUNT = 16_384n;
const HOSTED_CODEX_MAXIMUM_CHILD_PROCESS_COUNT = 1;

/**
 * Provider-only egress. Nothing else is reachable, so a Codex child that tries
 * to talk to anything but its own provider is refused by the signed authority
 * rather than by a downstream check.
 */
function hostedCodexNetworkPolicy() {
  return {
    mode: ExecutionNetworkMode.ALLOW_LIST,
    destinationRefs: [providerNetworkDestinationRef(HOSTED_CODEX_HARNESS_REF)],
  };
}

/**
 * The self-digested purpose closure for one hosted Codex Turn: exactly the one
 * input Turn, the one workspace prefix, the safe environment keys, and
 * provider-only network. The digest covers the cleared message, so the Host's
 * issuance check and the Worker's pre-spawn check compute the same value.
 */
export function hostedCodexContextManifest(
  inputTurnUid: string,
  workspacePath: string,
): ContextManifest {
  const cleared = create(ContextManifestSchema, {
    turnUids: [inputTurnUid],
    workspacePathPrefixes: [workspacePath],
    environmentKeyRefs: [...HOSTED_CODEX_ENVIRONMENT_KEY_REFS],
    networkPolicy: hostedCodexNetworkPolicy(),
    canonicalSha256: new Uint8Array(),
  });
  return create(ContextManifestSchema, {
    ...cleared,
    canonicalSha256: sha256(canonicalProtoBytes(ContextManifestSchema, cleared)),
  });
}

/**
 * The exact RESTRICTED authority for one installed-Codex Turn.
 *
 * Every value here is a containment boundary rather than a tuning knob: the
 * installed executable ref, the full-argv digest of the pinned command, the
 * seven safe environment keys, provider-only egress, one child process, and
 * bounded wall time, output, context, and tokens under a `report_usage`
 * obligation. Nothing grants tools, MCP servers, effects, secrets, or
 * capability allowances.
 */
export function hostedCodexExecutionAuthority(
  workspacePath: string,
  codexExecutablePath: string,
  argumentVectorSha256 = processArgumentVectorSha256(installedCodexCommand(codexExecutablePath)),
): ExecutionAuthority {
  return create(ExecutionAuthoritySchema, {
    workspacePathPrefixes: [workspacePath],
    networkPolicy: hostedCodexNetworkPolicy(),
    process: {
      executableRefs: [INSTALLED_CODEX_EXECUTABLE_REF],
      argumentVectorSha256s: [argumentVectorSha256],
      environmentKeyRefs: [...HOSTED_CODEX_ENVIRONMENT_KEY_REFS],
      maximumChildProcessCount: HOSTED_CODEX_MAXIMUM_CHILD_PROCESS_COUNT,
    },
    resources: {
      maximumWallTimeMs: INSTALLED_CODEX_MAXIMUM_WALL_TIME_MS,
      maximumOutputBytes: HOSTED_CODEX_MAXIMUM_OUTPUT_BYTES,
      maximumTokenCount: HOSTED_CODEX_MAXIMUM_TOKEN_COUNT,
      maximumContextBytes: HOSTED_CODEX_MAXIMUM_CONTEXT_BYTES,
    },
    obligations: { reportUsage: true },
  });
}

/**
 * Code-signature facts about the on-disk executable, as reported by the native
 * collector that reads them from the kernel's view of the binary.
 *
 * This is evidence, not configuration: the Host never asks for these values,
 * it compares them against the one identity it authorizes. The interface is
 * exported so a future `SecCode`-backed collector in the Apple layer can
 * produce it without this module importing anything native.
 */
export interface HostedCodexNativeSignatureEvidence {
  /** Canonical path of the executable from which these facts were collected. */
  readonly canonicalExecutablePath: string;
  /** `kSecCodeInfoIdentifier` — the designated requirement's identifier. */
  readonly signingIdentifier: string;
  /** `kSecCodeInfoTeamIdentifier` — the Developer ID team. */
  readonly teamIdentifier: string;
  /** Whether the binary is signed with the hardened runtime enabled. */
  readonly hardenedRuntime: boolean;
}

/**
 * Version and schema digests the candidate executable reported when it was
 * probed, which is the second independent source: a signature proves who built
 * the binary, and this proves which release it is.
 */
export interface HostedCodexDiscoveryEvidence {
  /** Canonical path of the executable from which these facts were collected. */
  readonly canonicalExecutablePath: string;
  readonly version: string;
  readonly schemaSha256: string;
  readonly v2SchemaSha256: string;
}

declare const hostedCodexExecutablePreflightBrand: unique symbol;

/**
 * Proof that one canonical path was checked against both trusted evidence
 * sources and is the exact installed Codex this Host authorizes.
 *
 * The brand is the point. A raw path is not sufficient identity — any file can
 * sit at any path — so the policy refuses to accept one, and the only way to
 * obtain this type is `hostedCodexExecutablePreflight`, which cannot be
 * satisfied by a structurally similar object literal. The private symbol field
 * is never read at runtime; it exists so the type system enforces provenance.
 */
export interface HostedCodexExecutablePreflight {
  readonly executablePath: string;
  readonly [hostedCodexExecutablePreflightBrand]: true;
}

/**
 * The only constructor of a {@link HostedCodexExecutablePreflight}.
 *
 * Both evidence sources must match exactly and the path must pass the same
 * canonical-file validation the workspace does. Every comparison is equality
 * against a pinned constant rather than a range or a prefix, because there is
 * exactly one authorized executable identity and "close enough" is how a
 * different binary gets signed into an authority.
 */
export function hostedCodexExecutablePreflight(input: {
  readonly executablePath: string;
  readonly signature: HostedCodexNativeSignatureEvidence;
  readonly discovery: HostedCodexDiscoveryEvidence;
}): HostedCodexExecutablePreflight {
  validateHostedCodexEvidence(input);
  const executablePath = canonicalPath(input.executablePath, "executable");
  if (input.signature.canonicalExecutablePath !== executablePath) {
    throw new TypeError(
      "hosted Codex signature evidence must name the canonical executable path",
    );
  }
  if (input.discovery.canonicalExecutablePath !== executablePath) {
    throw new TypeError(
      "hosted Codex discovery evidence must name the canonical executable path",
    );
  }
  return { executablePath } as HostedCodexExecutablePreflight;
}

/**
 * Brands the fixed executable from an authenticated native operation-19
 * report. The native collector has already performed canonical path, file,
 * ownership, signature, and hardened-runtime validation; repeating an ambient
 * filesystem lookup here would race that sealed report and make clean test
 * hosts depend on an installed ChatGPT application.
 */
export function hostedCodexExecutablePreflightFromNativeEvidence(input: {
  readonly signature: HostedCodexNativeSignatureEvidence;
  readonly discovery: HostedCodexDiscoveryEvidence;
}): HostedCodexExecutablePreflight {
  const executablePath = INSTALLED_CODEX_EXECUTABLE_PATH;
  validateHostedCodexEvidence({ ...input, executablePath });
  if (
    input.signature.canonicalExecutablePath !== executablePath ||
    input.discovery.canonicalExecutablePath !== executablePath
  ) {
    throw new TypeError("native hosted Codex evidence must name the fixed executable path");
  }
  return { executablePath } as HostedCodexExecutablePreflight;
}

function validateHostedCodexEvidence(input: {
  readonly executablePath: string;
  readonly signature: HostedCodexNativeSignatureEvidence;
  readonly discovery: HostedCodexDiscoveryEvidence;
}): void {
  const { signature, discovery } = input;
  if (signature.signingIdentifier !== INSTALLED_CODEX_SIGNING_IDENTIFIER) {
    throw new TypeError(
      "hosted Codex preflight requires the exact Codex signing identifier",
    );
  }
  if (signature.teamIdentifier !== INSTALLED_CODEX_TEAM_IDENTIFIER) {
    throw new TypeError("hosted Codex preflight requires the exact OpenAI team identifier");
  }
  if (signature.hardenedRuntime !== true) {
    throw new TypeError("hosted Codex preflight requires a hardened-runtime binary");
  }
  // The pinned release, digest for digest. A provider that reports another
  // schema is not the thing the executable ref names, and the Worker would
  // refuse it after the Host had already signed.
  if (
    discovery.version !== CODEX_APP_SERVER_SUPPORTED_SCHEMA.version ||
    discovery.schemaSha256 !== CODEX_APP_SERVER_SUPPORTED_SCHEMA.schemaSha256 ||
    discovery.v2SchemaSha256 !== CODEX_APP_SERVER_SUPPORTED_SCHEMA.v2SchemaSha256
  ) {
    throw new TypeError("hosted Codex preflight requires the exact pinned provider schema");
  }
}

export interface HostedCodexExecutionPolicyOptions {
  readonly repository: DurableSpaceLedgerRepository;
  /** The one hosted agent this policy serves. Any other target is not ours. */
  readonly agentUid: string;
  /** Explicit model selection. There is deliberately no default. */
  readonly modelRef: string;
  /**
   * Proven identity of the installed Codex executable. Deliberately not a
   * path: the Host signs an authority naming this binary, so it must have been
   * checked against signature and discovery evidence first.
   */
  readonly executablePreflight: HostedCodexExecutablePreflight;
  /** Absolute path to the single workspace the Codex child may touch. */
  readonly workspacePath: string;
  /** Host-owned uid minting for the newly proposed AgentSession. */
  readonly allocateUid: (prefix: "ags") => string;
  readonly now?: () => Date;
  /** Host-derived account source. The provider-governed source is never a dispatch override. */
  readonly providerStateRef?: string;
  /** Supplied by the Worker lane once its provider-governed command is available. */
  readonly providerGovernedArgumentVectorSha256?: Uint8Array;
}

/**
 * Builds the `prepareExecution` policy that drives one hosted agent through the
 * installed Codex app-server under RESTRICTED authority.
 *
 * Every newly claimed Dispatch target gets a fresh STARTING AgentSession. No
 * prior session is ever resumed, and that is deliberate: resuming provider
 * state is only sound when the workspace it was created against is provably
 * the same working tree, and there is no durable `WorkspaceCheckout` entity to
 * prove that with yet. Until one exists, cross-dispatch resume is fail-closed
 * — the cost is a cold provider session per dispatch, and the alternative is
 * silently attaching accumulated provider state to a tree that may have moved
 * underneath it. Within a single session, provider state stays PERSISTENT so
 * post-crash recovery still works.
 *
 * Minting per call is safe against duplicates because the dispatch service
 * claims and dedupes each target before this policy is consulted, so one
 * target is prepared exactly once.
 *
 * The policy holds no process state: it reads durable truth for every
 * decision, and issuance is what makes a proposal durable, so nothing here
 * caches a session, a lease, or a provider binding.
 */
export function createHostedCodexExecutionPolicy(
  options: HostedCodexExecutionPolicyOptions,
): (work: HostedAgentDispatchWork) => PreparedHostedAgentExecution | undefined {
  const { agentUid, modelRef } = options;
  if (modelRef.length === 0) {
    throw new TypeError("hosted Codex policy requires an explicit model ref");
  }
  if (agentUid.length === 0) {
    throw new TypeError("hosted Codex policy requires the exact agent uid it serves");
  }
  const providerStateRef = options.providerStateRef ?? CODEX_MANAGED_ACCOUNT_SOURCE;
  if (providerStateRef !== CODEX_MANAGED_ACCOUNT_SOURCE && providerStateRef !== CODEX_LOCAL_USER_ACCOUNT_SOURCE) {
    throw new TypeError("hosted Codex policy requires a supported account-source selector");
  }
  if (providerStateRef === CODEX_LOCAL_USER_ACCOUNT_SOURCE && options.providerGovernedArgumentVectorSha256 === undefined) {
    throw new HostedCodexExecutionPolicyError();
  }
  // The executable arrives already canonical and already proven; only the
  // workspace still needs resolving. Everything downstream — the argv digest,
  // the workspace prefix, the Worker's own spawn check — compares resolved
  // paths, so an alias accepted here would produce an authority the Worker can
  // never satisfy.
  const codexExecutablePath = options.executablePreflight.executablePath;
  const workspacePath = canonicalPath(options.workspacePath, "workspace");
  const authority = hostedCodexExecutionAuthority(
    workspacePath,
    codexExecutablePath,
    providerStateRef === CODEX_LOCAL_USER_ACCOUNT_SOURCE
      ? options.providerGovernedArgumentVectorSha256
      : undefined,
  );
  const now = options.now ?? (() => new Date());

  return (work) => {
    const target = work.targetTurn;
    const participant = options.repository.findParticipant(target.participantUid);
    // Not ours: a foreign agent, a human target, or a participant this Space
    // does not hold. None of these is an error.
    if (
      participant === undefined ||
      participant.kind !== ParticipantKind.HOSTED_AGENT ||
      participant.agentUid !== agentUid
    ) {
      return undefined;
    }
    const materializedContext = oneTurnMaterializedContext(work.inputTurn);
    if (materializedContext === undefined) return undefined;

    return {
      agentSession: proposeSession({
        ...options,
        modelRef: work.dispatch?.requestedModelRef ?? options.modelRef,
        providerStateRef,
      }, target, now(), dispatchReasoningEffortRef(work.dispatch)),
      materializedContext,
      contextManifest: hostedCodexContextManifest(
        work.inputTurn.turnUid,
        workspacePath,
      ),
      authority,
      executionProfile: providerStateRef === CODEX_LOCAL_USER_ACCOUNT_SOURCE
        ? ExecutionProfile.PROVIDER_GOVERNED
        : ExecutionProfile.RESTRICTED,
      authorizingGrantUids: [],
    };
  };
}

/**
 * Resolves one configured path to its canonical form and refuses anything that
 * is not exactly that path.
 *
 * Requiring the input to already equal its own canonical spelling is the point:
 * accepting an alias would let two different configurations name the same
 * target, and the Host would sign a workspace prefix or an argv the Worker's
 * own resolved-path check rejects. `lstat` runs before `realpath` so a symlink
 * is refused as itself rather than silently followed to a valid target.
 */
function canonicalPath(
  path: string,
  kind: "executable" | "workspace",
): string {
  if (!isAbsolute(path)) {
    throw new TypeError(`hosted Codex policy requires an absolute ${kind} path`);
  }
  // Root would place every path on the machine inside the signed prefix, and a
  // path that is its own parent cannot be scoped at all.
  if (kind === "workspace" && dirname(path) === path) {
    throw new TypeError("hosted Codex policy refuses the filesystem root as a workspace");
  }
  let resolved: string;
  let link: ReturnType<typeof lstatSync>;
  try {
    link = lstatSync(path);
    resolved = realpathSync(path);
  } catch (error) {
    throw new TypeError(`hosted Codex policy requires an existing ${kind} path`, {
      cause: error,
    });
  }
  if (link.isSymbolicLink()) {
    throw new TypeError(`hosted Codex policy refuses a symlinked ${kind} path`);
  }
  if (resolved !== path) {
    throw new TypeError(`hosted Codex policy requires a canonical ${kind} path`);
  }
  const target = statSync(resolved);
  if (kind === "executable" && !target.isFile()) {
    throw new TypeError("hosted Codex policy requires a regular file executable");
  }
  if (kind === "workspace" && !target.isDirectory()) {
    throw new TypeError("hosted Codex policy requires a directory workspace");
  }
  return resolved;
}

/**
 * A newly proposed STARTING session carrying the exact preselected identity.
 * It becomes durable only when the Host signs and issues a lease for it.
 */
function proposeSession(
  options: HostedCodexExecutionPolicyOptions & { readonly providerStateRef: string },
  target: Turn,
  at: Date,
  reasoningEffortRef: string | undefined,
) {
  const createdAt = create(TimestampSchema, {
    seconds: BigInt(Math.floor(at.getTime() / 1_000)),
  });
  return create(AgentSessionSchema, {
    agentSessionUid: options.allocateUid("ags"),
    agentUid: options.agentUid,
    participantUid: target.participantUid,
    spaceUid: target.spaceUid,
    threadUid: target.threadUid,
    harnessRef: HOSTED_CODEX_HARNESS_REF,
    providerRef: HOSTED_CODEX_PROVIDER_REF,
    modelRef: options.modelRef,
    ...(reasoningEffortRef === undefined ? {} : { reasoningEffortRef }),
    state: AgentSessionState.STARTING,
    providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
    providerStateRef: options.providerStateRef,
    createdAt,
    updatedAt: createdAt,
  });
}

/**
 * Exactly one materialized input Turn carrying exactly one `TextPart` at index
 * zero (spec 05 §8.2.2). Anything else fails here rather than at the Worker.
 */
function oneTurnMaterializedContext(
  inputTurn: Turn,
): MaterializedExecutionContext | undefined {
  if (inputTurn.parts.length !== 1) return undefined;
  const part = inputTurn.parts[0]!;
  if (part.part.case !== "text") return undefined;
  return create(MaterializedExecutionContextSchema, {
    inputTurnUid: inputTurn.turnUid,
    turns: [create(MaterializedTurnSchema, {
      turnUid: inputTurn.turnUid,
      participantUid: inputTurn.participantUid,
      threadUid: inputTurn.threadUid,
      spaceUid: inputTurn.spaceUid,
      contentParts: [create(MaterializedContentPartSchema, { partIndex: 0, part })],
    })],
  });
}

function sha256(bytes: Uint8Array): Uint8Array {
  return createHash("sha256").update(bytes).digest();
}
