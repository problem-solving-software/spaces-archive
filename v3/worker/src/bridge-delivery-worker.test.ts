import { create, fromBinary } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { beforeEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { createServer, type Socket } from "node:net";

import {
  BridgeDeliveryInvocationSchema,
  type BridgeDeliveryInvocation,
  type ReportBridgeDeliveryResultRequest,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  BridgeDestinationSchema,
  BridgeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ConsumeExecutionLeaseResponseSchema,
  WorkerLeaseExchangeRequestSchema,
  WorkerLeaseExchangeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  PublicSigningKeySchema,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { StreamRefSchema } from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import { StreamKind } from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { bridgeDeliveryOperationInputSha256 } from "../../shared/ts/bridge-delivery-contract.ts";
import {
  ProductionBridgeDeliveryWorker,
  defaultBridgeAddressPolicy,
} from "./bridge-delivery-worker.ts";

const keys = generateKeyPairSync("ed25519");
const hostSigningKey = create(PublicSigningKeySchema, {
  algorithm: SigningAlgorithm.ED25519,
  publicKey: (keys.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32),
});
const currentLeases = new Map<string, ReturnType<typeof signedLease>>();
const currentInvocations = new Map<string, BridgeDeliveryInvocation>();
let leaseCounter = 0;

beforeEach(() => {
  currentLeases.clear();
  currentInvocations.clear();
});

describe("Bridge effects remain in the authenticated Worker lease exchange", () => {
  test("command delivery uses only consumed canonical input and reports authenticated completion", async () => {
    const fixture = productionWorker();
    const frame = authorizedLease(commandInvocation(
      `body=$(cat); test "$body" = '{"seq":"1"}'`,
    ));

    await fixture.worker.executeLease(frame, new AbortController().signal);

    expect(fixture.reports).toHaveLength(1);
    expect(fixture.reports[0]!.result?.acknowledged).toBe(true);
    expect(fixture.reports[0]!.result?.commandExitCode).toBe(0);
    expect(fixture.reports[0]!.resultSha256).toHaveLength(32);
  });

  test("abort reaps an active command group and reports failure through the lease exchange", async () => {
    const fixture = productionWorker();
    const controller = new AbortController();
    const delivery = fixture.worker.executeLease(
      authorizedLease(commandInvocation("sleep 30")),
      controller.signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await delivery;
    expect(fixture.reports[0]!.result?.acknowledged).toBe(false);
    expect(fixture.reports[0]!.result?.error?.message).toBe("aborted");
  });

  test("default webhook policy rejects loopback before opening a connection", async () => {
    const fixture = productionWorker();
    const invocation = baseInvocation(create(BridgeDestinationSchema, {
      destination: { case: "webhook", value: { httpsUrl: "https://127.0.0.1/events" } },
    }));
    await fixture.worker.executeLease(authorizedLease(invocation), new AbortController().signal);
    expect(fixture.reports[0]!.result?.error?.message).toBe("destination_address_denied");
  });

  test("lease deadline aborts a webhook destination that accepts but never responds", async () => {
    let acceptedConnection: (() => void) | undefined;
    const sockets = new Set<Socket>();
    const accepted = new Promise<void>((resolve) => { acceptedConnection = resolve; });
    const server = createServer((socket) => {
      sockets.add(socket);
      acceptedConnection?.();
      socket.once("close", () => {
        sockets.delete(socket);
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("missing loopback port");
    const now = new Date("2026-07-22T10:00:00.000Z");
    const fixture = productionWorker({
      allowAddress: () => true,
      now: () => now,
    });
    const invocation = baseInvocation(create(BridgeDestinationSchema, {
      destination: {
        case: "webhook",
        value: { httpsUrl: `https://127.0.0.1:${address.port}/events` },
      },
    }));
    const controller = new AbortController();
    const delivery = fixture.worker.executeLease(
      authorizedLease(invocation, new Date(now.getTime() + 100)),
      controller.signal,
    );

    try {
      await accepted;
      const completedBeforeGuard = await Promise.race([
        delivery.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 500)),
      ]);
      expect(completedBeforeGuard).toBe(true);
      expect(fixture.reports[0]!.result?.acknowledged).toBe(false);
      expect(fixture.reports[0]!.result?.error?.message).toBe("timeout");
    } finally {
      controller.abort();
      for (const socket of sockets) socket.destroy();
      await delivery;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error === undefined ? resolve() : reject(error));
      });
    }
  });

  test("forged consumed bodies and body hashes fail before a command effect or result report", async () => {
    const fixture = productionWorker();
    const original = commandInvocation("exit 72");
    const { frame, lease } = authorized(original);
    const forgedBody = new TextEncoder().encode('{"seq":"2"}');
    currentInvocations.set(lease.executionLeaseUid, create(BridgeDeliveryInvocationSchema, {
      ...original,
      canonicalBody: forgedBody,
      bodySha256: sha256(forgedBody),
    }));
    await expect(fixture.worker.executeLease(frame, new AbortController().signal))
      .rejects.toThrow("BRIDGE_OPERATION_INPUT_MISMATCH");
    expect(fixture.reports).toHaveLength(0);

    const mismatch = commandInvocation("exit 73");
    mismatch.bodySha256 = new Uint8Array(32);
    await expect(fixture.worker.executeLease(authorizedLease(mismatch), new AbortController().signal))
      .rejects.toThrow("BRIDGE_BODY_DIGEST_MISMATCH");
    expect(fixture.reports).toHaveLength(0);
  });

  test("missing and replayed leases fail before a second command effect", async () => {
    const fixture = productionWorker();
    await expect(fixture.worker.executeLease(new Uint8Array(), new AbortController().signal))
      .rejects.toThrow("MISSING_BRIDGE_EXECUTION_LEASE");

    const frame = authorizedLease(commandInvocation("exit 0"));
    await fixture.worker.executeLease(frame, new AbortController().signal);
    await expect(fixture.worker.executeLease(frame, new AbortController().signal))
      .rejects.toThrow("EXECUTION_LEASE_REPLAYED");
    expect(fixture.reports).toHaveLength(1);
  });
});

function productionWorker(overrides: Partial<Pick<
  ConstructorParameters<typeof ProductionBridgeDeliveryWorker>[0],
  "allowAddress" | "now"
>> = {}) {
  const consumed = new Set<string>();
  const reports: ReportBridgeDeliveryResultRequest[] = [];
  const worker = new ProductionBridgeDeliveryWorker({
    maximumResponseDiagnosticBytes: 1_024,
    commandTerminationGraceMs: 50,
    allowAddress: overrides.allowAddress ?? defaultBridgeAddressPolicy,
    workerRef: "worker_bridge",
    hostSigningKey,
    leaseChannel: {
      exchange(request) {
        const exchange = fromBinary(WorkerLeaseExchangeRequestSchema, request);
        if (exchange.request.case === "consume") {
          const lease = currentLeases.get(exchange.request.value.executionLeaseUid);
          const invocation = currentInvocations.get(exchange.request.value.executionLeaseUid);
          if (lease === undefined || invocation === undefined || consumed.has(lease.executionLeaseUid)) {
            throw new Error("lease consume rejected");
          }
          consumed.add(lease.executionLeaseUid);
          return canonicalProtoBytes(WorkerLeaseExchangeResponseSchema, create(
            WorkerLeaseExchangeResponseSchema,
            { response: { case: "consume", value: create(ConsumeExecutionLeaseResponseSchema, {
              lease,
              consumedAt: timestampFromDate(new Date("2026-07-22T10:00:00.000Z")),
              state: ExecutionLeaseState.CONSUMED,
              bridgeDeliveryInvocation: invocation,
            }) } },
          ));
        }
        if (exchange.request.case !== "reportBridgeDeliveryResult") {
          throw new Error("unexpected exchange");
        }
        reports.push(exchange.request.value);
        return canonicalProtoBytes(WorkerLeaseExchangeResponseSchema, create(
          WorkerLeaseExchangeResponseSchema,
          { response: {
            case: "reportBridgeDeliveryResult",
            value: {
              bridge: create(BridgeSchema, {
                bridgeUid: exchange.request.value.bridgeUid,
                acknowledgedSeq: exchange.request.value.result?.acknowledged
                  ? exchange.request.value.seq
                  : undefined,
              }),
            },
          } },
        ));
      },
    },
    now: overrides.now ?? (() => new Date("2026-07-22T10:00:00.000Z")),
  });
  return { worker, reports };
}

function commandInvocation(command: string): BridgeDeliveryInvocation {
  return baseInvocation(create(BridgeDestinationSchema, {
    destination: {
      case: "command",
      value: { command: { command, workingDirectoryPath: "/tmp", timeoutMs: 1_000n } },
    },
  }));
}

function baseInvocation(
  destination: ReturnType<typeof create<typeof BridgeDestinationSchema>>,
): BridgeDeliveryInvocation {
  const canonicalBody = new TextEncoder().encode('{"seq":"1"}');
  return create(BridgeDeliveryInvocationSchema, {
    bridgeUid: "brg_00000000000170008000000000000000",
    source: create(StreamRefSchema, {
      scopeUid: "spc_00000000000170008000000000000000",
      kind: StreamKind.BOARD_EVENTS,
    }),
    seq: 1n,
    canonicalBody,
    bodySha256: sha256(canonicalBody),
    idempotencyKey: "40".repeat(32),
    destination,
    headers: {
      "Content-Type": "application/json",
      "Spaces-Delivery-Timestamp": "2026-07-22T10:00:00.000Z",
    },
  });
}

function authorizedLease(
  invocation: BridgeDeliveryInvocation,
  expiresAt?: Date,
): Uint8Array {
  return authorized(invocation, expiresAt).frame;
}

function authorized(invocation: BridgeDeliveryInvocation, expiresAt?: Date) {
  const lease = signedLease(invocation, expiresAt);
  currentLeases.set(lease.executionLeaseUid, lease);
  currentInvocations.set(lease.executionLeaseUid, invocation);
  return { lease, frame: canonicalProtoBytes(ExecutionLeaseSchema, lease) };
}

function signedLease(
  invocation: BridgeDeliveryInvocation,
  expiresAt = new Date("2026-07-22T10:01:00.000Z"),
) {
  const clearedManifest = create(ContextManifestSchema, { canonicalSha256: new Uint8Array() });
  const manifest = create(ContextManifestSchema, {
    ...clearedManifest,
    canonicalSha256: sha256(canonicalProtoBytes(ContextManifestSchema, clearedManifest)),
  });
  const authority = create(ExecutionAuthoritySchema);
  const purpose = invocation.destination?.destination.case === "webhook"
    ? ExecutionLeasePurpose.BRIDGE_WEBHOOK
    : ExecutionLeasePurpose.BRIDGE_COMMAND;
  const unsigned = create(ExecutionLeaseSchema, {
    executionLeaseUid: `exl_${(++leaseCounter).toString(16).padStart(32, "0")}`,
    workerRef: "worker_bridge",
    principalUid: "pri_00000000000170008000000000000000",
    participantUid: "prt_00000000000170008000000000000000",
    bridgeUid: invocation.bridgeUid,
    purpose,
    operationInputSha256: bridgeDeliveryOperationInputSha256({
      bridgeUid: invocation.bridgeUid,
      source: invocation.source!,
      seq: invocation.seq,
      purpose: purpose === ExecutionLeasePurpose.BRIDGE_WEBHOOK
        ? "BRIDGE_WEBHOOK"
        : "BRIDGE_COMMAND",
      bodySha256: invocation.bodySha256,
      idempotencyKey: invocation.idempotencyKey,
      destination: invocation.destination!,
      headers: invocation.headers,
    }),
    nonce: new Uint8Array(32).fill(0x44),
    issuedAt: timestampFromDate(new Date("2026-07-22T09:59:00.000Z")),
    expiresAt: timestampFromDate(expiresAt),
    contextManifest: manifest,
    contextManifestSha256: manifest.canonicalSha256,
    authority,
    authoritySha256: sha256(canonicalProtoBytes(ExecutionAuthoritySchema, authority)),
    hostSignature: new Uint8Array(),
  });
  return create(ExecutionLeaseSchema, {
    ...unsigned,
    hostSignature: sign(null, Buffer.concat([
      Buffer.from("spaces.v1/execution-lease\0"),
      canonicalProtoBytes(ExecutionLeaseSchema, unsigned),
    ]), keys.privateKey),
  });
}

function sha256(value: Uint8Array): Uint8Array {
  return createHash("sha256").update(value).digest();
}
