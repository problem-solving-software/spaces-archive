import {
  afterEach,
  AgentProviderSessionPersistence,
  AgentSessionState,
  canonicalProtoBytes,
  cleanupCoordinatorTestDirectories,
  CODEX_PERSISTENT_PROVIDER_STATE_REF,
  concat,
  ContextManifestSchema,
  create,
  describe,
  DurableSpaceLedgerRepository,
  ExecutionAuthoritySchema,
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  ExecutionNetworkMode,
  ExecutionProfile,
  expect,
  keyPair,
  MaterializedExecutionContextSchema,
  openPrepared,
  processArgumentVectorSha256,
  sha256,
  sign,
  SIGNING_DOMAIN,
  test,
  timestamp,
  TurnSchema,
} from "./host-worker-execution-test-support.ts";
import {
  CODEX_PROVIDER_NETWORK_DESTINATION_REF,
  INSTALLED_CODEX_EXECUTABLE_REF,
  INSTALLED_CODEX_MAXIMUM_WALL_TIME_MS,
  installedCodexCommand,
} from "../../worker/src/codex-app-server-harness.ts";
import {
  CODEX_APP_SERVER_SUPPORTED_SCHEMA,
  INSTALLED_CODEX_SIGNING_IDENTIFIER,
  INSTALLED_CODEX_TEAM_IDENTIFIER,
} from "../../shared/ts/installed-codex-profile.ts";
import {
  createHostedCodexExecutionPolicy,
  HOSTED_CODEX_ENVIRONMENT_KEY_REFS,
  HOSTED_CODEX_HARNESS_REF,
  HOSTED_CODEX_PROVIDER_REF,
  hostedCodexContextManifest,
  hostedCodexExecutablePreflight,
  hostedCodexExecutionAuthority,
  type HostedCodexDiscoveryEvidence,
  type HostedCodexExecutablePreflight,
  type HostedCodexExecutionPolicyOptions,
  type HostedCodexNativeSignatureEvidence,
} from "./hosted-codex-execution-policy.ts";
import type {
  HostedAgentDispatchWork,
  PreparedHostedAgentExecution,
} from "./hosted-agent-dispatch-service.ts";
import type {
  MaterializedTurn,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

afterEach(() => {
  cleanupCoordinatorTestDirectories();
});

const MODEL_REF = "gpt-5.6-sol";

/**
 * Real files in a real temp directory: canonicalization is a filesystem
 * property, so a fixture path that does not exist cannot exercise it. Every
 * path is resolved through realpath here because macOS `/var` and `/tmp` are
 * themselves symlinks, and the policy stores only canonical paths.
 */
const fixtureRoot = realpathSync(mkdtempSync(join(tmpdir(), "spaces-codex-policy-")));
const EXECUTABLE_PATH = join(fixtureRoot, "codex");
const OTHER_EXECUTABLE_PATH = join(fixtureRoot, "other-codex");
const WORKSPACE_PATH = join(fixtureRoot, "workspace");
writeFileSync(EXECUTABLE_PATH, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
writeFileSync(OTHER_EXECUTABLE_PATH, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
mkdirSync(WORKSPACE_PATH, { recursive: true });

/**
 * Evidence matching the one authorized identity exactly.
 *
 * The fixture executable is not a real signed Codex, so the signature facts
 * are stated rather than collected — which is precisely the boundary the
 * branded preflight draws. A test may assert fake evidence; it may never hand
 * the policy a bare path, because the type refuses one.
 */
const TRUSTED_SIGNATURE: HostedCodexNativeSignatureEvidence = {
  canonicalExecutablePath: EXECUTABLE_PATH,
  signingIdentifier: INSTALLED_CODEX_SIGNING_IDENTIFIER,
  teamIdentifier: INSTALLED_CODEX_TEAM_IDENTIFIER,
  hardenedRuntime: true,
};
const TRUSTED_DISCOVERY: HostedCodexDiscoveryEvidence = {
  canonicalExecutablePath: EXECUTABLE_PATH,
  version: CODEX_APP_SERVER_SUPPORTED_SCHEMA.version,
  schemaSha256: CODEX_APP_SERVER_SUPPORTED_SCHEMA.schemaSha256,
  v2SchemaSha256: CODEX_APP_SERVER_SUPPORTED_SCHEMA.v2SchemaSha256,
};

function preflight(
  overrides: {
    readonly executablePath?: string;
    readonly signature?: Partial<HostedCodexNativeSignatureEvidence>;
    readonly discovery?: Partial<HostedCodexDiscoveryEvidence>;
  } = {},
): HostedCodexExecutablePreflight {
  return hostedCodexExecutablePreflight({
    executablePath: overrides.executablePath ?? EXECUTABLE_PATH,
    signature: { ...TRUSTED_SIGNATURE, ...overrides.signature },
    discovery: { ...TRUSTED_DISCOVERY, ...overrides.discovery },
  });
}

/** The proven fixture executable, built once because it cannot vary. */
const EXECUTABLE_PREFLIGHT = preflight();

/** Reads a committed DispatchCreated back as the work the service would present. */
function workFromLedger(
  repository: DurableSpaceLedgerRepository,
  dispatchUid = "dsp_one",
): HostedAgentDispatchWork {
  for (const envelope of repository.replay("spc_alpha")) {
    if (envelope.event.case !== "ledger") continue;
    const event = envelope.event.value.event;
    if (event.case !== "dispatchCreated") continue;
    const created = event.value;
    if (created.dispatch?.dispatchUid !== dispatchUid) continue;
    return {
      dispatch: created.dispatch,
      inputTurn: created.inputTurn!,
      targetTurn: created.targetTurns[0]!,
    };
  }
  throw new Error(`no committed dispatch ${dispatchUid}`);
}

/** Hands out exactly the queued uids; an unexpected extra mint throws. */
function uidAllocator(...values: readonly string[]): (prefix: "ags") => string {
  const queue = [...values];
  return (prefix) => {
    expect(prefix).toBe("ags");
    const next = queue.shift();
    if (next === undefined) throw new Error("uid allocator exhausted");
    return next;
  };
}

function policyOptions(
  repository: DurableSpaceLedgerRepository,
  overrides: Partial<HostedCodexExecutionPolicyOptions> = {},
): HostedCodexExecutionPolicyOptions {
  return {
    repository,
    agentUid: "agt_agent",
    modelRef: MODEL_REF,
    executablePreflight: EXECUTABLE_PREFLIGHT,
    workspacePath: WORKSPACE_PATH,
    allocateUid: uidAllocator("ags_minted"),
    ...overrides,
  };
}

/**
 * Makes a proposed session durable through the one real path that stores it:
 * signed AGENT_TURN lease issuance. Nothing about the policy is process-local,
 * so a later call must read this back rather than re-propose.
 */
function issuePrepared(
  repository: DurableSpaceLedgerRepository,
  work: HostedAgentDispatchWork,
  prepared: PreparedHostedAgentExecution,
  executionLeaseUid = "exl_policy",
): void {
  const unsigned = create(ExecutionLeaseSchema, {
    executionLeaseUid,
    workerRef: "worker_local",
    principalUid: "pri_agent",
    participantUid: prepared.agentSession.participantUid,
    agentSessionUid: prepared.agentSession.agentSessionUid,
    dispatchUid: work.dispatch.dispatchUid,
    turnUid: work.targetTurn.turnUid,
    executionProfile: prepared.executionProfile,
    contextManifestSha256: prepared.contextManifest.canonicalSha256,
    nonce: new Uint8Array(32).fill(0x71),
    issuedAt: timestamp(-30),
    expiresAt: timestamp(300),
    contextManifest: prepared.contextManifest,
    authority: prepared.authority,
    authoritySha256: sha256(
      canonicalProtoBytes(ExecutionAuthoritySchema, prepared.authority),
    ),
    authorizingGrantUids: [...prepared.authorizingGrantUids],
    purpose: ExecutionLeasePurpose.AGENT_TURN,
    hostSignature: new Uint8Array(),
    materializedContextSha256: sha256(
      canonicalProtoBytes(
        MaterializedExecutionContextSchema,
        prepared.materializedContext,
      ),
    ),
  });
  const lease = create(ExecutionLeaseSchema, {
    ...unsigned,
    hostSignature: sign(
      null,
      concat(SIGNING_DOMAIN, canonicalProtoBytes(ExecutionLeaseSchema, unsigned)),
      keyPair.privateKey,
    ),
  });
  repository.issueAgentTurnExecutionLease(
    lease,
    prepared.agentSession,
    prepared.materializedContext,
  );
}

function materializedText(turn: MaterializedTurn): string | undefined {
  const part = turn.contentParts[0]?.part?.part;
  return part?.case === "text" ? part.value.text : undefined;
}

describe("hosted Codex execution policy construction", () => {
  test("rejects a nonabsolute or empty workspace path", () => {
    const repository = openPrepared();
    try {
      for (const workspacePath of ["workspace", "../workspace", ""]) {
        expect(() =>
          createHostedCodexExecutionPolicy(policyOptions(repository, { workspacePath }))
        ).toThrow(TypeError);
      }
    } finally {
      repository.close();
    }
  });

  test("rejects a workspace that does not exist", () => {
    const repository = openPrepared();
    try {
      expect(() =>
        createHostedCodexExecutionPolicy(
          policyOptions(repository, { workspacePath: join(fixtureRoot, "absent-tree") }),
        )
      ).toThrow(TypeError);
    } finally {
      repository.close();
    }
  });

  test("rejects a workspace whose type is wrong", () => {
    const repository = openPrepared();
    try {
      // A file is not a workspace.
      expect(() =>
        createHostedCodexExecutionPolicy(
          policyOptions(repository, { workspacePath: EXECUTABLE_PATH }),
        )
      ).toThrow(TypeError);
    } finally {
      repository.close();
    }
  });

  test("rejects the filesystem root as a workspace", () => {
    const repository = openPrepared();
    try {
      // Root would place every path on the machine inside the signed prefix.
      expect(() =>
        createHostedCodexExecutionPolicy(policyOptions(repository, { workspacePath: "/" }))
      ).toThrow(TypeError);
    } finally {
      repository.close();
    }
  });

  test("rejects a lexical parent-traversal alias of the workspace", () => {
    const repository = openPrepared();
    try {
      // Resolves to the right target, but is not the canonical spelling of it.
      // Built by concatenation, not join(), because join() would normalize the
      // traversal away before the policy ever sees it.
      expect(() =>
        createHostedCodexExecutionPolicy(
          policyOptions(repository, {
            workspacePath: `${EXECUTABLE_PATH}/../workspace`,
          }),
        )
      ).toThrow(TypeError);
    } finally {
      repository.close();
    }
  });

  test("rejects a symlink alias of the workspace", () => {
    const repository = openPrepared();
    const workspaceLink = join(fixtureRoot, "workspace-link");
    symlinkSync(WORKSPACE_PATH, workspaceLink);
    try {
      // The symlink resolves to an authorized target, but the Worker resolves
      // the canonical path. Accepting the alias here would sign a workspace
      // prefix the Worker can never match.
      expect(() =>
        createHostedCodexExecutionPolicy(
          policyOptions(repository, { workspacePath: workspaceLink }),
        )
      ).toThrow(TypeError);
    } finally {
      rmSync(workspaceLink, { force: true });
      repository.close();
    }
  });

  test("rejects an empty model or agent selector, and defaults neither", () => {
    const repository = openPrepared();
    try {
      expect(() =>
        createHostedCodexExecutionPolicy(policyOptions(repository, { modelRef: "" }))
      ).toThrow(TypeError);
      expect(() =>
        createHostedCodexExecutionPolicy(policyOptions(repository, { agentUid: "" }))
      ).toThrow(TypeError);
    } finally {
      repository.close();
    }
  });
});

describe("hosted Codex execution policy session selection", () => {
  test("proposes one STARTING session with the exact preselected identity", () => {
    const repository = openPrepared();
    try {
      const policy = createHostedCodexExecutionPolicy(policyOptions(repository));
      const prepared = policy(workFromLedger(repository));
      expect(prepared).toBeDefined();
      const session = prepared!.agentSession;
      expect(session.agentSessionUid).toBe("ags_minted");
      expect(session.state).toBe(AgentSessionState.STARTING);
      expect(session.harnessRef).toBe(HOSTED_CODEX_HARNESS_REF);
      expect(session.harnessRef).toBe("openai.codex-app-server");
      expect(session.providerRef).toBe(HOSTED_CODEX_PROVIDER_REF);
      expect(session.providerRef).toBe("openai");
      expect(session.modelRef).toBe(MODEL_REF);
      expect(session.agentUid).toBe("agt_agent");
      expect(session.participantUid).toBe("prt_agent");
      expect(session.spaceUid).toBe("spc_alpha");
      expect(session.threadUid).toBe("thr_main");
    } finally {
      repository.close();
    }
  });

  test("carries the admitted Dispatch effort into the proposed AgentSession", () => {
    const repository = openPrepared();
    try {
      const work = workFromLedger(repository);
      work.dispatch.requestedReasoningEffortRef = "high";
      const prepared = createHostedCodexExecutionPolicy(policyOptions(repository))(work);
      expect(prepared?.agentSession.reasoningEffortRef).toBe("high");
    } finally {
      repository.close();
    }
  });

  test("preselects PERSISTENT provider session state before issuance", () => {
    const repository = openPrepared();
    try {
      const policy = createHostedCodexExecutionPolicy(policyOptions(repository));
      const session = policy(workFromLedger(repository))!.agentSession;
      expect(session.providerSessionPersistence).toBe(
        AgentProviderSessionPersistence.PERSISTENT,
      );
      expect(session.providerStateRef).toBe(CODEX_PERSISTENT_PROVIDER_STATE_REF);
      expect(session.providerStateRef).toBe("spaces.provider-state.codex.default.v1");
    } finally {
      repository.close();
    }
  });

  test("mints a fresh session per dispatch and never resumes a durable one", () => {
    const repository = openPrepared();
    try {
      // Cross-dispatch resume is fail-closed until a durable WorkspaceCheckout
      // exists to prove the workspace is the same working tree. Two mints are
      // required here: an allocator holding one value throws on the second.
      const policy = createHostedCodexExecutionPolicy(
        policyOptions(repository, { allocateUid: uidAllocator("ags_first", "ags_second") }),
      );
      const work = workFromLedger(repository);
      const first = policy(work)!;
      expect(first.agentSession.agentSessionUid).toBe("ags_first");
      issuePrepared(repository, work, first);
      expect(repository.findAgentSession("ags_first")?.state).toBe(
        AgentSessionState.STARTING,
      );

      // The durable session is fully compatible on every preselected axis and
      // is still not reused.
      const second = policy(work)!;
      expect(second.agentSession.agentSessionUid).toBe("ags_second");
      expect(second.agentSession.state).toBe(AgentSessionState.STARTING);
    } finally {
      repository.close();
    }
  });

  test("keeps PERSISTENT provider state on every freshly minted session", () => {
    const repository = openPrepared();
    try {
      // A fresh session per dispatch is not the same as ephemeral provider
      // state: within one session, recovery still depends on PERSISTENT.
      const policy = createHostedCodexExecutionPolicy(
        policyOptions(repository, { allocateUid: uidAllocator("ags_first", "ags_second") }),
      );
      const work = workFromLedger(repository);
      for (const expectedUid of ["ags_first", "ags_second"]) {
        const session = policy(work)!.agentSession;
        expect(session.agentSessionUid).toBe(expectedUid);
        expect(session.providerSessionPersistence).toBe(
          AgentProviderSessionPersistence.PERSISTENT,
        );
        expect(session.providerStateRef).toBe(CODEX_PERSISTENT_PROVIDER_STATE_REF);
      }
    } finally {
      repository.close();
    }
  });

  test("returns undefined for an agent this Host does not serve", () => {
    const repository = openPrepared();
    try {
      const policy = createHostedCodexExecutionPolicy(
        policyOptions(repository, { agentUid: "agt_other" }),
      );
      expect(policy(workFromLedger(repository))).toBeUndefined();
    } finally {
      repository.close();
    }
  });

  test("returns undefined for a target participant that is not a hosted agent", () => {
    const repository = openPrepared();
    try {
      const policy = createHostedCodexExecutionPolicy(policyOptions(repository));
      const work = workFromLedger(repository);
      const humanTarget = create(TurnSchema, {
        ...work.targetTurn,
        participantUid: "prt_owner",
      });
      expect(policy({ ...work, targetTurn: humanTarget })).toBeUndefined();
    } finally {
      repository.close();
    }
  });

  test("returns undefined for an unknown target participant", () => {
    const repository = openPrepared();
    try {
      const policy = createHostedCodexExecutionPolicy(policyOptions(repository));
      const work = workFromLedger(repository);
      const unknown = create(TurnSchema, {
        ...work.targetTurn,
        participantUid: "prt_missing",
      });
      expect(policy({ ...work, targetTurn: unknown })).toBeUndefined();
    } finally {
      repository.close();
    }
  });
});

describe("hosted Codex execution policy materialized context", () => {
  test("materializes exactly the one input Turn with its single text part", () => {
    const repository = openPrepared();
    try {
      const policy = createHostedCodexExecutionPolicy(policyOptions(repository));
      const work = workFromLedger(repository);
      const context = policy(work)!.materializedContext;
      expect(context.inputTurnUid).toBe(work.inputTurn.turnUid);
      expect(context.turns).toHaveLength(1);
      const turn = context.turns[0]!;
      expect(turn.turnUid).toBe(work.inputTurn.turnUid);
      expect(turn.spaceUid).toBe(work.inputTurn.spaceUid);
      expect(turn.threadUid).toBe(work.inputTurn.threadUid);
      expect(turn.participantUid).toBe(work.inputTurn.participantUid);
      expect(turn.contentParts).toHaveLength(1);
      expect(turn.contentParts[0]!.partIndex).toBe(0);
      expect(materializedText(turn)).toBe("fixture input");
    } finally {
      repository.close();
    }
  });

  test("declines an input Turn that is not exactly one text part", () => {
    const repository = openPrepared();
    try {
      const policy = createHostedCodexExecutionPolicy(policyOptions(repository));
      const work = workFromLedger(repository);
      const emptied = create(TurnSchema, { ...work.inputTurn, parts: [] });
      expect(policy({ ...work, inputTurn: emptied })).toBeUndefined();
      const doubled = create(TurnSchema, {
        ...work.inputTurn,
        parts: [work.inputTurn.parts[0]!, work.inputTurn.parts[0]!],
      });
      expect(policy({ ...work, inputTurn: doubled })).toBeUndefined();
    } finally {
      repository.close();
    }
  });
});

describe("hosted Codex execution policy context manifest", () => {
  test("self-digests over the cleared manifest", () => {
    const repository = openPrepared();
    try {
      const policy = createHostedCodexExecutionPolicy(policyOptions(repository));
      const manifest = policy(workFromLedger(repository))!.contextManifest;
      const cleared = create(ContextManifestSchema, {
        ...manifest,
        canonicalSha256: new Uint8Array(),
      });
      expect(manifest.canonicalSha256).toEqual(
        sha256(canonicalProtoBytes(ContextManifestSchema, cleared)),
      );
      expect(manifest.canonicalSha256.byteLength).toBe(32);
    } finally {
      repository.close();
    }
  });

  test("closes over exactly the input Turn, workspace, environment, and network", () => {
    const repository = openPrepared();
    try {
      const policy = createHostedCodexExecutionPolicy(policyOptions(repository));
      const work = workFromLedger(repository);
      const manifest = policy(work)!.contextManifest;
      expect(manifest.turnUids).toEqual([work.inputTurn.turnUid]);
      expect(manifest.workspacePathPrefixes).toEqual([WORKSPACE_PATH]);
      expect(manifest.environmentKeyRefs).toEqual([
        "CODEX_HOME",
        "HOME",
        "LANG",
        "LC_ALL",
        "NO_COLOR",
        "PATH",
        "TMPDIR",
      ]);
      expect(manifest.networkPolicy?.mode).toBe(ExecutionNetworkMode.ALLOW_LIST);
      expect(manifest.networkPolicy?.destinationRefs).toEqual([
        CODEX_PROVIDER_NETWORK_DESTINATION_REF,
      ]);
      expect(manifest.memoryEntryUids).toEqual([]);
      expect(manifest.selectedArtifacts).toEqual([]);
      expect(manifest.toolRefs).toEqual([]);
      expect(manifest.mcpServerRefs).toEqual([]);
      expect(manifest.secretHandleRefs).toEqual([]);
      expect(manifest.selectedTurns).toEqual([]);
      expect(manifest.toolSchemas).toEqual([]);
      expect(manifest.harnessOptions).toEqual([]);
    } finally {
      repository.close();
    }
  });

  test("exported builder produces the same manifest the policy carries", () => {
    const repository = openPrepared();
    try {
      const policy = createHostedCodexExecutionPolicy(policyOptions(repository));
      const work = workFromLedger(repository);
      expect(policy(work)!.contextManifest).toEqual(
        hostedCodexContextManifest(work.inputTurn.turnUid, WORKSPACE_PATH),
      );
    } finally {
      repository.close();
    }
  });
});

describe("hosted Codex execution policy restricted authority", () => {
  test("runs under the RESTRICTED execution profile", () => {
    const repository = openPrepared();
    try {
      const policy = createHostedCodexExecutionPolicy(policyOptions(repository));
      expect(policy(workFromLedger(repository))!.executionProfile).toBe(
        ExecutionProfile.RESTRICTED,
      );
    } finally {
      repository.close();
    }
  });

  test("scopes the workspace in both manifest and authority", () => {
    const repository = openPrepared();
    try {
      const policy = createHostedCodexExecutionPolicy(policyOptions(repository));
      const prepared = policy(workFromLedger(repository))!;
      expect(prepared.authority.workspacePathPrefixes).toEqual([WORKSPACE_PATH]);
      expect(prepared.contextManifest.workspacePathPrefixes).toEqual([WORKSPACE_PATH]);
    } finally {
      repository.close();
    }
  });

  test("binds the installed executable ref and the exact argv digest", () => {
    const repository = openPrepared();
    try {
      const policy = createHostedCodexExecutionPolicy(policyOptions(repository));
      const process = policy(workFromLedger(repository))!.authority.process;
      expect(process?.executableRefs).toEqual([INSTALLED_CODEX_EXECUTABLE_REF]);
      expect(process?.argumentVectorSha256s).toEqual([
        processArgumentVectorSha256(installedCodexCommand(EXECUTABLE_PATH)),
      ]);
      // A different installed path must not satisfy this digest.
      expect(process?.argumentVectorSha256s[0]).not.toEqual(
        processArgumentVectorSha256(installedCodexCommand("/usr/local/bin/codex")),
      );
    } finally {
      repository.close();
    }
  });

  test("authorizes exactly the seven safe environment keys", () => {
    const repository = openPrepared();
    try {
      const policy = createHostedCodexExecutionPolicy(policyOptions(repository));
      const process = policy(workFromLedger(repository))!.authority.process;
      expect(process?.environmentKeyRefs).toEqual([...HOSTED_CODEX_ENVIRONMENT_KEY_REFS]);
      expect(process?.environmentKeyRefs).toEqual([
        "CODEX_HOME",
        "HOME",
        "LANG",
        "LC_ALL",
        "NO_COLOR",
        "PATH",
        "TMPDIR",
      ]);
      expect(process?.secretHandleRefs).toEqual([]);
    } finally {
      repository.close();
    }
  });

  test("allows exactly the Codex provider network destination", () => {
    const repository = openPrepared();
    try {
      const policy = createHostedCodexExecutionPolicy(policyOptions(repository));
      const networkPolicy = policy(workFromLedger(repository))!.authority.networkPolicy;
      expect(networkPolicy?.mode).toBe(ExecutionNetworkMode.ALLOW_LIST);
      expect(networkPolicy?.destinationRefs).toEqual([
        CODEX_PROVIDER_NETWORK_DESTINATION_REF,
      ]);
      expect(networkPolicy?.destinationRefs).toEqual([
        "openai.codex-app-server/provider",
      ]);
    } finally {
      repository.close();
    }
  });

  test("bounds processes, resources, and requires usage reporting", () => {
    const repository = openPrepared();
    try {
      const policy = createHostedCodexExecutionPolicy(policyOptions(repository));
      const authority = policy(workFromLedger(repository))!.authority;
      expect(authority.process?.maximumChildProcessCount).toBe(1);
      expect(authority.resources?.maximumWallTimeMs).toBe(
        INSTALLED_CODEX_MAXIMUM_WALL_TIME_MS,
      );
      expect(authority.resources?.maximumOutputBytes).toBe(4_096n);
      expect(authority.resources?.maximumContextBytes).toBe(4_096n);
      expect(authority.resources?.maximumTokenCount).toBe(16_384n);
      expect(authority.obligations?.reportUsage).toBe(true);
      expect(authority.obligations?.reportToolCalls).toBe(false);
      expect(authority.obligations?.reportFileChanges).toBe(false);
      expect(authority.obligations?.reportFinalVerification).toBe(false);
      expect(authority.obligations?.progressIntervalMs).toBe(0n);
    } finally {
      repository.close();
    }
  });

  test("grants no tools, MCP servers, effects, or capability allowances", () => {
    const repository = openPrepared();
    try {
      const policy = createHostedCodexExecutionPolicy(policyOptions(repository));
      const authority = policy(workFromLedger(repository))!.authority;
      expect(authority.tools).toEqual([]);
      expect(authority.mcpServerRefs).toEqual([]);
      expect(authority.effectRefs).toEqual([]);
      expect(authority.capabilityAllowances).toEqual([]);
    } finally {
      repository.close();
    }
  });

  test("exported builder produces the same authority the policy carries", () => {
    const repository = openPrepared();
    try {
      const policy = createHostedCodexExecutionPolicy(policyOptions(repository));
      expect(policy(workFromLedger(repository))!.authority).toEqual(
        hostedCodexExecutionAuthority(WORKSPACE_PATH, EXECUTABLE_PATH),
      );
    } finally {
      repository.close();
    }
  });

  test("authorizes no grants for this restricted preselected profile", () => {
    const repository = openPrepared();
    try {
      const policy = createHostedCodexExecutionPolicy(policyOptions(repository));
      expect(policy(workFromLedger(repository))!.authorizingGrantUids).toEqual([]);
    } finally {
      repository.close();
    }
  });
});

describe("hosted Codex provider-governed policy", () => {
  test("refuses local-user issuance until the Worker argv digest is supplied", () => {
    const repository = openPrepared();
    try {
      expect(() => createHostedCodexExecutionPolicy(policyOptions(repository, {
        providerStateRef: "spaces.provider-state.codex.local-user.v1",
      }))).toThrow(expect.objectContaining({ code: "HARNESS_PROFILE_UNAVAILABLE" }));
    } finally {
      repository.close();
    }
  });

  test("issues a provider-governed lease preparation with the supplied argv digest", () => {
    const repository = openPrepared();
    try {
      const digest = new Uint8Array(32).fill(9);
      const policy = createHostedCodexExecutionPolicy(policyOptions(repository, {
        providerStateRef: "spaces.provider-state.codex.local-user.v1",
        providerGovernedArgumentVectorSha256: digest,
      }));
      const prepared = policy(workFromLedger(repository))!;
      expect(prepared.executionProfile).toBe(ExecutionProfile.PROVIDER_GOVERNED);
      expect(prepared.agentSession.providerStateRef).toBe("spaces.provider-state.codex.local-user.v1");
      expect(prepared.authority.process?.argumentVectorSha256s).toEqual([digest]);
    } finally {
      repository.close();
    }
  });

  test("re-derives provider-governed profile on retry and regeneration", () => {
    const repository = openPrepared();
    try {
      const policy = createHostedCodexExecutionPolicy(policyOptions(repository, {
        providerStateRef: "spaces.provider-state.codex.local-user.v1",
        providerGovernedArgumentVectorSha256: new Uint8Array(32).fill(8),
        allocateUid: uidAllocator("ags_retry", "ags_regenerated"),
      }));
      const work = workFromLedger(repository);
      expect(policy(work)!.executionProfile).toBe(ExecutionProfile.PROVIDER_GOVERNED);
      expect(policy(work)!.executionProfile).toBe(ExecutionProfile.PROVIDER_GOVERNED);
    } finally {
      repository.close();
    }
  });
});

describe("hosted Codex executable preflight", () => {
  test("accepts matching evidence and exposes the canonical path", () => {
    expect(preflight().executablePath).toBe(EXECUTABLE_PATH);
  });

  test.each([
    ["a different signing identifier", { signingIdentifier: "codex-dev" }],
    ["an empty signing identifier", { signingIdentifier: "" }],
    ["a case-shifted signing identifier", { signingIdentifier: "Codex" }],
    ["a signing identifier that merely contains the real one", {
      signingIdentifier: "com.example.codex",
    }],
    ["a different team identifier", { teamIdentifier: "ABCDE12345" }],
    ["an empty team identifier", { teamIdentifier: "" }],
    ["a case-shifted team identifier", { teamIdentifier: "2dc432gll2" }],
    ["a team identifier with surrounding whitespace", {
      teamIdentifier: " TEAM000000 ",
    }],
    ["an unhardened runtime", { hardenedRuntime: false }],
  ] as const)("rejects %s", (_label, signature) => {
    // Identity is exact equality against one pinned value. Anything that is
    // merely close is a different binary wearing a familiar name.
    expect(() => preflight({ signature })).toThrow(TypeError);
  });

  test.each([
    ["a different provider version", { version: "codex-cli 0.149.0" }],
    ["an empty version", { version: "" }],
    ["a version missing its release prefix", { version: "0.148.0-alpha.9" }],
    ["a different schema digest", { schemaSha256: "0".repeat(64) }],
    ["an empty schema digest", { schemaSha256: "" }],
    ["a different v2 schema digest", { v2SchemaSha256: "0".repeat(64) }],
    ["an empty v2 schema digest", { v2SchemaSha256: "" }],
    ["the two schema digests swapped", {
      schemaSha256: CODEX_APP_SERVER_SUPPORTED_SCHEMA.v2SchemaSha256,
      v2SchemaSha256: CODEX_APP_SERVER_SUPPORTED_SCHEMA.schemaSha256,
    }],
  ] as const)("rejects %s", (_label, discovery) => {
    expect(() => preflight({ discovery })).toThrow(TypeError);
  });

  test("requires evidence from both sources, not either one", () => {
    // Valid signature paired with a wrong release, and the reverse. Neither
    // source alone is sufficient identity.
    expect(() => preflight({ discovery: { version: "codex-cli 0.1.0" } })).toThrow(
      TypeError,
    );
    expect(() => preflight({ signature: { teamIdentifier: "ABCDE12345" } })).toThrow(
      TypeError,
    );
  });

  test.each([
    ["a relative path", "codex"],
    ["an empty path", ""],
  ] as const)("rejects %s even with matching evidence", (_label, executablePath) => {
    expect(() => preflight({ executablePath })).toThrow(TypeError);
  });

  test("rejects a path that does not exist, is the wrong type, or is an alias", () => {
    // Same canonical-file validation the workspace gets: evidence about the
    // wrong path is still evidence about the wrong path.
    expect(() => preflight({ executablePath: join(fixtureRoot, "absent-codex") }))
      .toThrow(TypeError);
    expect(() => preflight({ executablePath: WORKSPACE_PATH })).toThrow(TypeError);
    expect(() => preflight({ executablePath: `${WORKSPACE_PATH}/../codex` }))
      .toThrow(TypeError);
  });

  test("rejects a symlink to the authorized executable", () => {
    const link = join(fixtureRoot, "codex-preflight-link");
    symlinkSync(EXECUTABLE_PATH, link);
    try {
      expect(() => preflight({ executablePath: link })).toThrow(TypeError);
    } finally {
      rmSync(link, { force: true });
    }
  });

  test("rejects signature evidence naming another canonical executable", () => {
    expect(() => preflight({
      signature: Object.assign({}, TRUSTED_SIGNATURE, {
        canonicalExecutablePath: OTHER_EXECUTABLE_PATH,
      }),
    })).toThrow(TypeError);
  });

  test("rejects discovery evidence naming another canonical executable", () => {
    expect(() => preflight({
      discovery: Object.assign({}, TRUSTED_DISCOVERY, {
        canonicalExecutablePath: OTHER_EXECUTABLE_PATH,
      }),
    })).toThrow(TypeError);
  });

  test("cannot be satisfied by a raw path or a bare object at the type level", () => {
    const repository = openPrepared();
    try {
      // Compile-time facts, asserted here so the guarantee is exercised rather
      // than assumed: `@ts-expect-error` fails the typecheck if either
      // erroneous form ever starts compiling.

      const withRawPath: HostedCodexExecutionPolicyOptions = {
        repository,
        agentUid: "agt_agent",
        modelRef: MODEL_REF,
        // @ts-expect-error a raw executable path is not an option this policy
        // has; the only way in is a proven preflight.
        codexExecutablePath: EXECUTABLE_PATH,
        workspacePath: WORKSPACE_PATH,
        allocateUid: uidAllocator("ags_minted"),
      };
      // @ts-expect-error the brand is a private symbol, so a lookalike literal
      // is not assignable however correct its fields look.
      const withBareObject: HostedCodexExecutablePreflight = {
        executablePath: EXECUTABLE_PATH,
      };
      expect(withRawPath.workspacePath).toBe(WORKSPACE_PATH);
      expect(withBareObject.executablePath).toBe(EXECUTABLE_PATH);
    } finally {
      repository.close();
    }
  });
});
