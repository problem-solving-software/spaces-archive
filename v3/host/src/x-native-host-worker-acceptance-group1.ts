import {
  create,
} from "@bufbuild/protobuf";

import {
  ExecutionProfile,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  HarnessOptionSchema,
  MaterializedExecutionContextSchema,
  type ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  hostedCodexContextManifest,
  hostedCodexExecutionAuthority,
} from "./hosted-codex-execution-policy.ts";
import type {
  DurableHostSecurityStore,
} from "./durable-host-security.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";

import {
  INSTALLED_CODEX_PATH,
  SIGNING_DOMAIN,
  WORKER_REF,
  concat,
  liveMaterializedContext,
  materializedContext,
  sha256,
  timestamp,
} from "./x-native-host-worker-acceptance-group0.ts";

export function signedLease(
  security: DurableHostSecurityStore,
  option: "none" | "crash" | "resume" | "cancel",
  recovery: boolean,
): ExecutionLease {
  const context = materializedContext(recovery);
  const crashValue = new TextEncoder().encode("true");
  const clearedManifest = create(ContextManifestSchema, {
    turnUids: [recovery ? "trn_acceptance_recovery_input" : "trn_acceptance_input"],
    harnessOptions: option !== "none"
      ? [create(HarnessOptionSchema, {
          optionRef: option === "crash"
            ? "spaces.acceptance.crash-after-consume.v1"
            : option === "resume"
            ? "spaces.acceptance.bind-progress-crash.v1"
            : "spaces.acceptance.block-until-force.v1",
          mediaTypeRef: "application/json",
          canonicalValue: crashValue,
          valueSha256: sha256(crashValue),
        })]
      : [],
    canonicalSha256: new Uint8Array(),
  });
  const manifest = create(ContextManifestSchema, {
    ...clearedManifest,
    canonicalSha256: sha256(canonicalProtoBytes(ContextManifestSchema, clearedManifest)),
  });
  const authority = create(ExecutionAuthoritySchema, {
    resources: { maximumOutputBytes: 4_096n, maximumContextBytes: 4_096n },
  });
  const unsigned = create(ExecutionLeaseSchema, {
    executionLeaseUid: recovery ? "exl_acceptance_recovery" : "exl_acceptance",
    workerRef: WORKER_REF,
    principalUid: "pri_acceptance_agent",
    participantUid: "prt_acceptance_agent",
    agentSessionUid: recovery ? "ags_acceptance_recovery" : "ags_acceptance",
    dispatchUid: recovery ? "dsp_acceptance_recovery" : "dsp_acceptance",
    turnUid: recovery ? "trn_acceptance_recovery" : "trn_acceptance",
    executionProfile: ExecutionProfile.NATIVE,
    contextManifestSha256: manifest.canonicalSha256,
    nonce: new Uint8Array(32).fill(0x5a),
    issuedAt: timestamp(-30),
    expiresAt: timestamp(300),
    contextManifest: manifest,
    authority,
    authoritySha256: sha256(canonicalProtoBytes(ExecutionAuthoritySchema, authority)),
    purpose: ExecutionLeasePurpose.AGENT_TURN,
    hostSignature: new Uint8Array(),
    materializedContextSha256: sha256(
      canonicalProtoBytes(MaterializedExecutionContextSchema, context),
    ),
  });
  return create(ExecutionLeaseSchema, {
    ...unsigned,
    hostSignature: security.signWithHostIdentity(concat(
      SIGNING_DOMAIN,
      canonicalProtoBytes(ExecutionLeaseSchema, unsigned),
    )),
  });
}

export function signedLiveCodexLease(
  security: DurableHostSecurityStore,
  workspace: string,
  context: ReturnType<typeof liveMaterializedContext>,
): ExecutionLease {
  // The restricted manifest and authority come from the production policy, so
  // the security values this proof signs have exactly one source of truth.
  const manifest = hostedCodexContextManifest(context.inputTurnUid, workspace);
  const authority = hostedCodexExecutionAuthority(workspace, INSTALLED_CODEX_PATH);
  const unsigned = create(ExecutionLeaseSchema, {
    executionLeaseUid: "exl_acceptance",
    workerRef: WORKER_REF,
    principalUid: "pri_acceptance_agent",
    participantUid: "prt_acceptance_agent",
    agentSessionUid: "ags_acceptance",
    dispatchUid: "dsp_acceptance",
    turnUid: "trn_acceptance",
    executionProfile: ExecutionProfile.RESTRICTED,
    contextManifestSha256: manifest.canonicalSha256,
    nonce: new Uint8Array(32).fill(0x6c),
    issuedAt: timestamp(-5),
    expiresAt: timestamp(180),
    contextManifest: manifest,
    authority,
    authoritySha256: sha256(canonicalProtoBytes(ExecutionAuthoritySchema, authority)),
    purpose: ExecutionLeasePurpose.AGENT_TURN,
    hostSignature: new Uint8Array(),
    materializedContextSha256: sha256(
      canonicalProtoBytes(MaterializedExecutionContextSchema, context),
    ),
  });
  return create(ExecutionLeaseSchema, {
    ...unsigned,
    hostSignature: security.signWithHostIdentity(concat(
      SIGNING_DOMAIN,
      canonicalProtoBytes(ExecutionLeaseSchema, unsigned),
    )),
  });
}

export function signedRecoveryLease(
  security: DurableHostSecurityStore,
  predecessor: ExecutionLease,
): ExecutionLease {
  const unsigned = create(ExecutionLeaseSchema, {
    ...predecessor,
    executionLeaseUid: "exl_acceptance_successor",
    nonce: new Uint8Array(32).fill(0x5b),
    issuedAt: timestamp(-5),
    expiresAt: timestamp(300),
    predecessorExecutionLeaseUid: predecessor.executionLeaseUid,
    hostSignature: new Uint8Array(),
  });
  return create(ExecutionLeaseSchema, {
    ...unsigned,
    hostSignature: security.signWithHostIdentity(concat(
      SIGNING_DOMAIN,
      canonicalProtoBytes(ExecutionLeaseSchema, unsigned),
    )),
  });
}

export async function waitForLeaseState(
  ledger: DurableSpaceLedgerRepository,
  executionLeaseUid: string,
  state: ExecutionLeaseState,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (ledger.findExecutionLease(executionLeaseUid)?.state === state) return;
    await Bun.sleep(10);
  }
  throw new Error("E13_CONSUME_TIMEOUT");
}

export async function waitForProviderTurnBinding(
  ledger: DurableSpaceLedgerRepository,
  turnUid: string,
): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (ledger.findAgentTurnProviderBinding(turnUid) !== undefined) return;
    await Bun.sleep(10);
  }
  throw new Error("LIVE_PROVIDER_BIND_TIMEOUT");
}
