import { expect, test } from "bun:test";
import { create, fromBinary } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentTurnProviderBindingSchema,
  ProviderTurnCleanupCommandSchema,
  RecordAgentTurnProviderTerminalRequestSchema,
  RecordAgentTurnProviderTerminalResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  CODEX_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/codex-provider-profile.ts";
import {
  CODEX_LOCAL_USER_PROVIDER_STATE_REF,
} from "../../shared/ts/installed-codex-profile.ts";
import {
  encodeCodexProviderTerminalEvidence,
} from "../../shared/ts/codex-provider-terminal-evidence.ts";
import {
  encodeInstalledCodexSeal,
  installedCodexSealSha256,
} from "../../shared/ts/installed-codex-seal.ts";
import {
  runProviderTurnCleanup,
} from "../../worker/src/provider-turn-cleanup-runtime.ts";
import {
  createProductionProviderTerminalEvidenceValidatorRegistry,
} from "./codex-provider-terminal-evidence.ts";
import {
  decodeNativeProviderTurnCleanupEnvelope,
  encodeNativeProviderTurnCleanupEnvelope,
  NATIVE_PROVIDER_TURN_CLEANUP_ENVELOPE_VERSION,
  NATIVE_PROVIDER_TURN_CLEANUP_MAX_COMMAND_BYTES,
  NATIVE_PROVIDER_TURN_CLEANUP_MAX_ENVELOPE_BYTES,
  NativeProviderTurnCleanup,
} from "./native-provider-turn-cleanup.ts";
import {
  HostProviderTurnCleanupService,
  type ProviderTurnCleanupLedger,
} from "./provider-turn-cleanup-service.ts";

test("private cleanup envelope permits one full public command transport bound", () => {
  const installedCodexSeal = encodeInstalledCodexSeal({
    cdHash: new Uint8Array(20).fill(0x42),
    device: 1n,
    inode: 2n,
    size: 3n,
    modificationTimeSeconds: 4n,
    modificationTimeNanoseconds: 5n,
  });
  const command = new Uint8Array(NATIVE_PROVIDER_TURN_CLEANUP_MAX_COMMAND_BYTES);
  const exact = encodeNativeProviderTurnCleanupEnvelope({
    providerStateRef: CODEX_PERSISTENT_PROVIDER_STATE_REF,
    installedCodexSeal,
    command,
  });

  expect(exact.byteLength).toBe(
    4 + new TextEncoder().encode(CODEX_PERSISTENT_PROVIDER_STATE_REF).byteLength +
      installedCodexSeal.byteLength + command.byteLength,
  );
  expect(exact.byteLength).toBeLessThanOrEqual(
    NATIVE_PROVIDER_TURN_CLEANUP_MAX_ENVELOPE_BYTES,
  );
  expect(decodeNativeProviderTurnCleanupEnvelope(exact)).toEqual({
    providerStateRef: CODEX_PERSISTENT_PROVIDER_STATE_REF,
    installedCodexSeal,
    command,
  });
  expect(() => encodeNativeProviderTurnCleanupEnvelope({
    providerStateRef: CODEX_PERSISTENT_PROVIDER_STATE_REF,
    installedCodexSeal,
    command: new Uint8Array(NATIVE_PROVIDER_TURN_CLEANUP_MAX_COMMAND_BYTES + 1),
  })).toThrow("provider cleanup command exceeds its transport bound");
  expect(() => decodeNativeProviderTurnCleanupEnvelope(
    new Uint8Array(NATIVE_PROVIDER_TURN_CLEANUP_MAX_ENVELOPE_BYTES + 1),
  )).toThrow("provider cleanup envelope exceeds its transport bound");
  expect(new DataView(exact.buffer).getUint16(0, false)).toBe(
    NATIVE_PROVIDER_TURN_CLEANUP_ENVELOPE_VERSION,
  );
  const changedVersion = exact.slice();
  new DataView(changedVersion.buffer).setUint16(0, 1, false);
  expect(() => decodeNativeProviderTurnCleanupEnvelope(changedVersion))
    .toThrow("provider cleanup envelope is malformed");
});

test("Host carries the persisted local-user selector into provider cleanup", async () => {
  const installedCodexSeal = encodeInstalledCodexSeal({
    cdHash: new Uint8Array(20).fill(0x42),
    device: 1n,
    inode: 2n,
    size: 3n,
    modificationTimeSeconds: 4n,
    modificationTimeNanoseconds: 5n,
  });
  const binding = create(AgentTurnProviderBindingSchema, {
    turnUid: "trn_cleanup",
    agentSessionUid: "ags_cleanup",
    providerSessionRef: "codex-thread",
    providerTurnRef: "codex-turn",
    establishingExecutionLeaseUid: "exl_predecessor",
    providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
    providerStateRef: CODEX_LOCAL_USER_PROVIDER_STATE_REF,
  });
  let selectedProviderStateRef: string | undefined;
  const ledger: ProviderTurnCleanupLedger = {
    findExecutionLease: () => ({
      lease: create(ExecutionLeaseSchema, {
        executionLeaseUid: "exl_predecessor",
        turnUid: binding.turnUid,
        agentSessionUid: binding.agentSessionUid,
      }),
      state: ExecutionLeaseState.REVOKED,
    }),
    findAgentTurnProviderBinding: () => binding,
    findAgentSession: () => create(AgentSessionSchema, {
      agentSessionUid: binding.agentSessionUid,
      harnessRef: "openai.codex-app-server",
      providerRef: "openai",
      providerSessionRef: binding.providerSessionRef,
      providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
      providerStateRef: CODEX_LOCAL_USER_PROVIDER_STATE_REF,
    }),
    findExecutionLeaseWorkerGenerationSeal: () => ({
      workerGeneration: 7n,
      seal: installedCodexSeal,
      sealSha256: installedCodexSealSha256(installedCodexSeal),
    }),
    recordAgentTurnProviderTerminal: () =>
      create(RecordAgentTurnProviderTerminalResponseSchema),
  };
  const cleanup = new NativeProviderTurnCleanup(
    ledger,
    new HostProviderTurnCleanupService(
      ledger,
      createProductionProviderTerminalEvidenceValidatorRegistry(),
    ),
    {
      cleanup(envelopeBytes) {
        selectedProviderStateRef = decodeNativeProviderTurnCleanupEnvelope(
          envelopeBytes,
        ).providerStateRef;
        throw new Error("stop after selector capture");
      },
    },
  );

  await expect(cleanup.acquire("exl_predecessor", "cleanup-local"))
    .rejects.toThrow("stop after selector capture");
  expect(selectedProviderStateRef).toBe(CODEX_LOCAL_USER_PROVIDER_STATE_REF);
});

test("Host command to cleanup-only Worker records one receipt without naming or consuming a successor", async () => {
  const installedCodexSeal = encodeInstalledCodexSeal({
    cdHash: new Uint8Array(20).fill(0x42),
    device: 1n,
    inode: 2n,
    size: 3n,
    modificationTimeSeconds: 4n,
    modificationTimeNanoseconds: 5n,
  });
  const binding = create(AgentTurnProviderBindingSchema, {
    turnUid: "trn_cleanup",
    agentSessionUid: "ags_cleanup",
    providerSessionRef: "codex-thread",
    providerTurnRef: "codex-turn",
    establishingExecutionLeaseUid: "exl_predecessor",
    providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
    providerStateRef: CODEX_PERSISTENT_PROVIDER_STATE_REF,
  });
  const session = create(AgentSessionSchema, {
    agentSessionUid: binding.agentSessionUid,
    harnessRef: "openai.codex-app-server",
    providerRef: "openai",
    providerSessionRef: binding.providerSessionRef,
    providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
    providerStateRef: binding.providerStateRef,
  });
  let recorded = 0;
  let transportCalls = 0;
  const cleanupEnvelopes: Uint8Array[] = [];
  const ledger: ProviderTurnCleanupLedger = {
    findExecutionLease: (executionLeaseUid) => executionLeaseUid === "exl_predecessor"
      ? {
        lease: create(ExecutionLeaseSchema, {
          executionLeaseUid,
          turnUid: binding.turnUid,
          agentSessionUid: binding.agentSessionUid,
        }),
        state: ExecutionLeaseState.REVOKED,
      }
      : undefined,
    findAgentTurnProviderBinding: () => binding,
    findAgentSession: () => session,
    findExecutionLeaseWorkerGenerationSeal: () => ({
      workerGeneration: 7n,
      seal: installedCodexSeal,
      sealSha256: installedCodexSealSha256(installedCodexSeal),
    }),
    recordAgentTurnProviderTerminal: () => {
      recorded += 1;
      return create(RecordAgentTurnProviderTerminalResponseSchema);
    },
  };
  const service = new HostProviderTurnCleanupService(
    ledger,
    createProductionProviderTerminalEvidenceValidatorRegistry(),
  );
  const cleanup = new NativeProviderTurnCleanup(ledger, service, {
    async cleanup(envelopeBytes) {
      transportCalls += 1;
      cleanupEnvelopes.push(Uint8Array.from(envelopeBytes));
      if (transportCalls === 1) {
        throw new Error("transient cleanup transport failure");
      }
      const envelope = decodeNativeProviderTurnCleanupEnvelope(envelopeBytes);
      expect(envelope.installedCodexSeal).toEqual(installedCodexSeal);
      const commandBytes = envelope.command;
      const command = fromBinary(ProviderTurnCleanupCommandSchema, commandBytes);
      expect(Object.keys(command).sort()).toEqual([
        "$typeName",
        "binding",
        "harnessRef",
        "idempotencyKey",
        "predecessorExecutionLeaseUid",
        "providerRef",
        "providerTurnBindingSha256",
      ]);
      const request = await runProviderTurnCleanup(command, {
        now: () => new Date("2026-07-18T08:00:00.000Z"),
        resolveCodexState: () => ({
          executable: "/usr/bin/false",
          cwd: "/private/provider-state",
          environment: {
            HOME: "/private/provider-state",
            CODEX_HOME: "/private/provider-state/.codex",
            PATH: "/usr/bin:/bin",
          },
        }),
        async readCodexTerminal() {
          return {
            evidence: encodeCodexProviderTerminalEvidence({
              providerSessionRef: binding.providerSessionRef,
              providerTurnRef: binding.providerTurnRef,
              turnStatus: "interrupted",
              completedAt: 1_784_358_000,
            }),
            interruptSent: false,
            readAttempts: 1,
          };
        },
      });
      expect(request.observedAt).toEqual(
        timestampFromDate(new Date("2026-07-18T08:00:00.000Z")),
      );
      return canonicalProtoBytes(RecordAgentTurnProviderTerminalRequestSchema, request);
    },
  });

  await expect(cleanup.acquire("exl_predecessor", "cleanup-one"))
    .rejects.toThrow("transient cleanup transport failure");
  expect(await cleanup.acquire("exl_predecessor", "cleanup-one"))
    .toEqual(create(RecordAgentTurnProviderTerminalResponseSchema));
  expect(cleanupEnvelopes[1]).toEqual(cleanupEnvelopes[0]);
  expect(transportCalls).toBe(2);
  expect(recorded).toBe(1);
});

test("Host refuses legacy predecessor cleanup without its durable Codex seal", async () => {
  const binding = create(AgentTurnProviderBindingSchema, {
    turnUid: "trn_cleanup",
    agentSessionUid: "ags_cleanup",
    providerSessionRef: "codex-thread",
    providerTurnRef: "codex-turn",
    establishingExecutionLeaseUid: "exl_predecessor",
    providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
    providerStateRef: CODEX_PERSISTENT_PROVIDER_STATE_REF,
  });
  let transportCalls = 0;
  const ledger: ProviderTurnCleanupLedger = {
    findExecutionLease: () => ({
      lease: create(ExecutionLeaseSchema, {
        executionLeaseUid: "exl_predecessor",
        turnUid: binding.turnUid,
        agentSessionUid: binding.agentSessionUid,
      }),
      state: ExecutionLeaseState.REVOKED,
    }),
    findAgentTurnProviderBinding: () => binding,
    findAgentSession: () => create(AgentSessionSchema, {
      agentSessionUid: binding.agentSessionUid,
      harnessRef: "openai.codex-app-server",
      providerRef: "openai",
      providerSessionRef: binding.providerSessionRef,
      providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
      providerStateRef: binding.providerStateRef,
    }),
    findExecutionLeaseWorkerGenerationSeal: () => ({
      workerGeneration: 7n,
    }),
    recordAgentTurnProviderTerminal: () =>
      create(RecordAgentTurnProviderTerminalResponseSchema),
  };
  const cleanup = new NativeProviderTurnCleanup(
    ledger,
    new HostProviderTurnCleanupService(
      ledger,
      createProductionProviderTerminalEvidenceValidatorRegistry(),
    ),
    {
      cleanup() {
        transportCalls += 1;
        return new Uint8Array([1]);
      },
    },
  );

  await expect(cleanup.acquire("exl_predecessor", "cleanup-one"))
    .rejects.toThrow("provider cleanup predecessor Codex seal is unavailable");
  expect(transportCalls).toBe(0);
});

test("Host replays an already-recorded cleanup response without launching another child", async () => {
  const binding = create(AgentTurnProviderBindingSchema, {
    turnUid: "trn_cleanup",
    agentSessionUid: "ags_cleanup",
    providerSessionRef: "codex-thread",
    providerTurnRef: "codex-turn",
    establishingExecutionLeaseUid: "exl_predecessor",
    providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
    providerStateRef: CODEX_PERSISTENT_PROVIDER_STATE_REF,
  });
  const response = create(RecordAgentTurnProviderTerminalResponseSchema);
  let transportCalls = 0;
  const ledger: ProviderTurnCleanupLedger = {
    findExecutionLease: () => ({
      lease: create(ExecutionLeaseSchema, {
        executionLeaseUid: "exl_predecessor",
        turnUid: binding.turnUid,
        agentSessionUid: binding.agentSessionUid,
      }),
      state: ExecutionLeaseState.REVOKED,
    }),
    findAgentTurnProviderBinding: () => binding,
    findAgentSession: () => create(AgentSessionSchema, {
      agentSessionUid: binding.agentSessionUid,
      harnessRef: "openai.codex-app-server",
      providerRef: "openai",
      providerSessionRef: binding.providerSessionRef,
      providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
      providerStateRef: binding.providerStateRef,
    }),
    findAgentTurnProviderTerminalResponse(
      turnUid,
      predecessorExecutionLeaseUid,
      idempotencyKey,
    ) {
      expect([
        turnUid,
        predecessorExecutionLeaseUid,
        idempotencyKey,
      ]).toEqual(["trn_cleanup", "exl_predecessor", "cleanup-one"]);
      return response;
    },
    recordAgentTurnProviderTerminal: () => {
      throw new Error("replay must not record again");
    },
  };
  const cleanup = new NativeProviderTurnCleanup(
    ledger,
    new HostProviderTurnCleanupService(
      ledger,
      createProductionProviderTerminalEvidenceValidatorRegistry(),
    ),
    {
      cleanup() {
        transportCalls += 1;
        return new Uint8Array([1]);
      },
    },
  );

  expect(await cleanup.acquire("exl_predecessor", "cleanup-one")).toBe(response);
  expect(transportCalls).toBe(0);
});

test("Host rejects unknown and mismatched persistent selectors before cleanup", async () => {
  const binding = create(AgentTurnProviderBindingSchema, {
    turnUid: "trn_cleanup",
    agentSessionUid: "ags_cleanup",
    providerSessionRef: "codex-thread",
    providerTurnRef: "codex-turn",
    establishingExecutionLeaseUid: "exl_predecessor",
    providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
    providerStateRef: "spaces.provider-state.codex.caller-path.v1",
  });
  const sessionProviderStateRef = binding.providerStateRef;
  let transportCalls = 0;
  const ledger: ProviderTurnCleanupLedger = {
    findExecutionLease: () => ({
      lease: create(ExecutionLeaseSchema, {
        executionLeaseUid: "exl_predecessor",
        turnUid: binding.turnUid,
        agentSessionUid: binding.agentSessionUid,
      }),
      state: ExecutionLeaseState.REVOKED,
    }),
    findAgentTurnProviderBinding: () => binding,
    findAgentSession: () => create(AgentSessionSchema, {
      agentSessionUid: binding.agentSessionUid,
      harnessRef: "openai.codex-app-server",
      providerRef: "openai",
      providerSessionRef: binding.providerSessionRef,
      providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
      providerStateRef: sessionProviderStateRef,
    }),
    recordAgentTurnProviderTerminal: () =>
      create(RecordAgentTurnProviderTerminalResponseSchema),
  };
  const cleanup = new NativeProviderTurnCleanup(
    ledger,
    new HostProviderTurnCleanupService(
      ledger,
      createProductionProviderTerminalEvidenceValidatorRegistry(),
    ),
    {
      cleanup() {
        transportCalls += 1;
        return new Uint8Array([1]);
      },
    },
  );

  await expect(cleanup.acquire("exl_predecessor", "cleanup-one"))
    .rejects.toThrow("provider cleanup session is unavailable");
  binding.providerStateRef = CODEX_LOCAL_USER_PROVIDER_STATE_REF;
  await expect(cleanup.acquire("exl_predecessor", "cleanup-two"))
    .rejects.toThrow("provider cleanup session is unavailable");
  expect(transportCalls).toBe(0);
});

test("Host rejects nonpersistent cleanup ownership before launching a child", async () => {
  const binding = create(AgentTurnProviderBindingSchema, {
    turnUid: "trn_cleanup",
    agentSessionUid: "ags_cleanup",
    providerSessionRef: "codex-thread",
    providerTurnRef: "codex-turn",
    establishingExecutionLeaseUid: "exl_predecessor",
    providerSessionPersistence: AgentProviderSessionPersistence.EPHEMERAL,
  });
  let transportCalls = 0;
  const ledger: ProviderTurnCleanupLedger = {
    findExecutionLease: () => ({
      lease: create(ExecutionLeaseSchema, {
        executionLeaseUid: "exl_predecessor",
        turnUid: binding.turnUid,
        agentSessionUid: binding.agentSessionUid,
      }),
      state: ExecutionLeaseState.REVOKED,
    }),
    findAgentTurnProviderBinding: () => binding,
    findAgentSession: () => create(AgentSessionSchema, {
      agentSessionUid: binding.agentSessionUid,
      harnessRef: "openai.codex-app-server",
      providerRef: "openai",
      providerSessionRef: binding.providerSessionRef,
      providerSessionPersistence: AgentProviderSessionPersistence.EPHEMERAL,
    }),
    recordAgentTurnProviderTerminal: () =>
      create(RecordAgentTurnProviderTerminalResponseSchema),
  };
  const cleanup = new NativeProviderTurnCleanup(
    ledger,
    new HostProviderTurnCleanupService(
      ledger,
      createProductionProviderTerminalEvidenceValidatorRegistry(),
    ),
    {
      cleanup() {
        transportCalls += 1;
        return new Uint8Array([1]);
      },
    },
  );

  await expect(cleanup.acquire("exl_predecessor", "cleanup-one"))
    .rejects.toThrow("provider cleanup session is unavailable");
  expect(transportCalls).toBe(0);
});
