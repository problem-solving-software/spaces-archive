import { createNativePhoneRuntime } from "./native-phone-runtime.ts";
import { NativePairingRuntime } from "./native-pairing-runtime.ts";
import { NativePairingHTTPSListener } from "./native-pairing-https-listener.ts";
import { NativeObservationRuntime } from "./native-observation-runtime.ts";
import { create } from "@bufbuild/protobuf";
import {
  closeSync,
  existsSync,
  openSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { createPublicKey, randomBytes, verify } from "node:crypto";
import { dirname, join } from "node:path";

import {
  PublicSigningKeySchema,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import type { DurableHostSecurityConfiguration } from "./durable-host-security.ts";
import {
  DurableHostSecurityStore,
  HostSecurityInvariantError,
} from "./durable-host-security.ts";
import {
  NativeHostBridgeClient,
  NativeHostSigningKeyProvider,
} from "./native-host-bridge.ts";
import { NativeHostIntelligenceBridge } from "./native-host-intelligence-bridge.ts";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import {
  ensureNativeLocalOwnerIdentity,
} from "./native-host-bootstrap-identity.ts";
import { createNativeHostedProviderConfiguration } from "./native-hosted-provider-configuration.ts";
import {
  createNativeConversationRuntime,
  stopNativeConversationAndWithdrawEndpoint,
  type NativeConversationRuntime,
  waitForNativeConversationTermination,
} from "./native-conversation-runtime.ts";
import { NativeHostEndpointRecord } from "./native-host-endpoint-record.ts";
import {
  hostWorkerAcceptanceScenarios,
  runNativeHostWorkerAcceptance,
  type HostWorkerAcceptanceScenario,
} from "./native-host-worker-acceptance.ts";
import {
  nativeBridgeFailureExitCode,
  productionStartupFailureExitCode,
} from "./native-runtime-startup-failure.ts";

const verificationArgument = "--verify-native-host-bridge";
const lifecycleVerificationArgument = "--verify-native-host-bridge-lifecycle";
const hostWorkerVerificationArgument = "--verify-host-worker";
const arguments_ = Bun.argv.slice(2);
const verification = arguments_.length === 1 && arguments_[0] === verificationArgument;
const lifecycleVerification = arguments_.length === 1 &&
  arguments_[0] === lifecycleVerificationArgument;
const hostWorkerScenario = arguments_.length === 2 &&
    arguments_[0] === hostWorkerVerificationArgument &&
    hostWorkerAcceptanceScenarios.includes(arguments_[1] as HostWorkerAcceptanceScenario)
  ? arguments_[1] as HostWorkerAcceptanceScenario
  : undefined;
const boundedVerification = verification || hostWorkerScenario !== undefined;

if (!boundedVerification && !lifecycleVerification && arguments_.length !== 0) process.exit(64);

let firstStore: DurableHostSecurityStore | undefined;
let observationRuntime: NativeObservationRuntime | undefined;
let pairingRuntime: NativePairingRuntime | undefined;
let pairingListener: NativePairingHTTPSListener | undefined;
let restartedStore: DurableHostSecurityStore | undefined;
let ed25519Store: DurableHostSecurityStore | undefined;
let bridge: NativeHostBridgeClient | undefined;
let conversationRuntime: NativeConversationRuntime | undefined;
let endpointRecord: NativeHostEndpointRecord | undefined;
let readySent = false;
let runtimeStage = "connect";
try {
  bridge = NativeHostBridgeClient.connect();
  if (lifecycleVerification) {
    bridge.assertOwnership();
    bridge.localOwnerBootstrapKey();
    bridge.sendReady();
    bridge.waitForParentClosure();
    process.exit(0);
  }
  runtimeStage = "store-open";
  const provider = new NativeHostSigningKeyProvider(bridge);
  const configuration = hostSecurityConfiguration(bridge, provider);
  firstStore = new DurableHostSecurityStore(configuration);
  if (hostWorkerScenario !== undefined) {
    runtimeStage = `host-worker-${hostWorkerScenario}-initialize`;
    ensureNativeLocalOwnerIdentity(firstStore, bridge);
    runtimeStage = `host-worker-${hostWorkerScenario}`;
    await runNativeHostWorkerAcceptance(hostWorkerScenario, bridge, firstStore);
  } else if (verification) {
    runtimeStage = "p256-initialize";
    const identity = ensureNativeLocalOwnerIdentity(firstStore, bridge);
    if (
      identity.activeSigningKey.algorithm !== SigningAlgorithm.P256_SHA256 ||
      identity.activeSigningKey.publicKey.byteLength !== 65
    ) {
      throw new Error("native Host P-256 identity is invalid");
    }
    const bundlePayload = testBundleSigningPayload();
    runtimeStage = "p256-sign";
    const p256Signature = firstStore.signWithHostIdentity(bundlePayload);
    if (
      p256Signature.byteLength !== 64 ||
      !verifyP256(identity.activeSigningKey.publicKey, bundlePayload, p256Signature)
    ) {
      throw new Error("native Host signature is invalid");
    }
    runtimeStage = "ed25519-open";
    ed25519Store = new DurableHostSecurityStore({
      ...configuration,
      path: `${bridge.databasePath}.ed25519-proof`,
      preferredHostSigningAlgorithms: [SigningAlgorithm.ED25519],
    });
    runtimeStage = "ed25519-initialize";
    const ed25519 = ed25519Store.initialize({
      principalDisplayName: "Native Bridge Ed25519 Test Owner",
      participantDisplayName: "Native Bridge Ed25519 Test Owner",
      authenticationKey: create(PublicSigningKeySchema, {
        algorithm: SigningAlgorithm.ED25519,
        publicKey: Uint8Array.from({ length: 32 }, (_, index) => 0x60 + index),
      }),
      evidence: {
        case: "same-os-user",
        peerProcessId: process.ppid,
        peerUserId: process.geteuid?.() ?? -1,
      },
    });
    runtimeStage = "ed25519-sign";
    const ed25519Signature = ed25519Store.signWithHostIdentity(bundlePayload);
    if (
      ed25519.activeSigningKey.algorithm !== SigningAlgorithm.ED25519 ||
      !verifyEd25519(
        ed25519.activeSigningKey.publicKey,
        bundlePayload,
        ed25519Signature,
      )
    ) {
      throw new Error("native Ed25519 path is invalid");
    }
    ed25519Store.close();
    ed25519Store = undefined;
    runtimeStage = "sandbox-files";
    proveSandboxFileAccess(bridge.databasePath);
    if (
      firstStore.integrityCheck() !== "ok" ||
      !existsSync(bridge.databasePath) ||
      !existsSync(`${bridge.databasePath}-wal`) ||
      !existsSync(`${bridge.databasePath}-shm`)
    ) {
      throw new Error("native Host SQLite WAL proof failed");
    }
    runtimeStage = "restart";
    firstStore.close();
    firstStore = undefined;
    restartedStore = new DurableHostSecurityStore(configuration);
    const restartedIdentity = ensureNativeLocalOwnerIdentity(restartedStore, bridge);
    if (
      restartedIdentity.hostUid !== identity.hostUid ||
      restartedIdentity.activeSigningKeyFingerprint.byteLength !== 32 ||
      restartedStore.integrityCheck() !== "ok"
    ) {
      throw new Error("native Host restart identity is invalid");
    }
  } else {
    runtimeStage = "identity-bootstrap";
    const identity = ensureNativeLocalOwnerIdentity(firstStore, bridge);
    const runtimeDirectory = dirname(bridge.databasePath);
    const providers = createNativeHostedProviderConfiguration({
      bridge, security: firstStore, runtimeDirectory,
      stage: (value) => { runtimeStage = value; },
    });
    endpointRecord = new NativeHostEndpointRecord(runtimeDirectory);
    endpointRecord.remove();
    runtimeStage = "observation-compose";
    observationRuntime = new NativeObservationRuntime({
      runtimeDirectory,
      ownerPrincipalUid: identity.localOwnerPrincipal.principalUid,
      assertExclusiveHostOwnership: () => bridge!.assertOwnership(),
    });
    const phone = createNativePhoneRuntime({ runtimeDirectory, security: firstStore, bridge,
      unavailable: () => console.error("SPACES_PAIRING_HTTPS_UNAVAILABLE") });
    pairingRuntime = phone.pairing; pairingListener = phone.listener;
    runtimeStage = "conversation-compose";
    conversationRuntime = createNativeConversationRuntime({
      remoteSessions: phone.remoteSessions,
      pairingHealth: () => pairingListener?.health(),
      bridge,
      security: firstStore,
      identity,
      observationReader: observationRuntime.reader,
      paths: {
        ledgerPath: join(runtimeDirectory, "host-ledger.sqlite3"),
        uidStatePath: join(runtimeDirectory, "host-uid-state.sqlite3"),
      },
      ...providers,
      intelligenceBridge: new NativeHostIntelligenceBridge(bridge),
    });
    runtimeStage = "conversation-start";
    const address = await conversationRuntime.start();
    runtimeStage = "endpoint-publish";
    endpointRecord.publish(address.port);
  }
  runtimeStage = "ready-send";
  bridge.sendReady();
  readySent = true;
  const readyBridge = bridge;
  observationRuntime?.start(readyBridge, () => {
    console.error("SPACES_OBSERVATION_UNAVAILABLE");
    readyBridge.close();
  });
  pairingRuntime?.start();
  pairingListener?.start();
  runtimeStage = "ready-parent-close";
  if (conversationRuntime === undefined) bridge.waitForParentClosure();
  else {
    await waitForNativeConversationTermination(
      bridge.waitForParentClosureAsync(),
      conversationRuntime,
    );
  }
  pairingRuntime?.stop(); pairingRuntime = undefined;
  pairingListener?.stop(); pairingListener = undefined;
  runtimeStage = "conversation-stop";
  if (conversationRuntime !== undefined && endpointRecord !== undefined) {
    await stopNativeConversationAndWithdrawEndpoint(conversationRuntime, endpointRecord);
  }
  conversationRuntime = undefined;
  runtimeStage = "ready-store-close";
  observationRuntime?.close();
  observationRuntime = undefined;
  restartedStore?.close();
  ed25519Store?.close();
  firstStore?.close();
  process.exit(0);
} catch (error) {
  pairingListener?.stop(); pairingListener = undefined;
  try { pairingRuntime?.stop(); } catch { /* Preserve primary failure. */ }
  pairingRuntime = undefined;
  if (hostWorkerScenario !== undefined && bridge !== undefined) {
    writeHostWorkerAcceptanceFailure(bridge.databasePath, error);
  }
  if (conversationRuntime !== undefined && endpointRecord !== undefined) {
    await stopNativeConversationAndWithdrawEndpoint(
      conversationRuntime,
      endpointRecord,
    ).catch(() => {});
  } else {
    await conversationRuntime?.stop().catch(() => {});
  }
  conversationRuntime = undefined;
  try { observationRuntime?.close(); } catch { /* Preserve primary failure. */ }
  observationRuntime = undefined;
  if (endpointRecord !== undefined) {
    try {
      endpointRecord.remove();
    } catch {
      // Preserve the primary runtime failure; stale discovery fails closed on
      // the next startup before a replacement endpoint is published.
    }
  }
  if (readySent) {
    try {
      bridge?.sendFatal();
    } catch {
      // FATAL is best-effort; readiness is authoritatively withdrawn by EOF.
    }
  }
  restartedStore?.close();
  ed25519Store?.close();
  firstStore?.close();
  process.exit(
    hostWorkerScenario !== undefined && error instanceof Error
      ? hostWorkerAcceptanceFailureExitCode(error)
      : boundedVerification && error instanceof Error && error.message.includes("native-addon")
      ? 81
      : boundedVerification && error instanceof NativeHostBridgeError
        ? nativeBridgeFailureExitCode(error)
        : boundedVerification && error instanceof HostSecurityInvariantError
          ? hostInvariantFailureExitCode(error)
        : boundedVerification ? verificationExitCode(runtimeStage)
        : !lifecycleVerification && !readySent
        ? productionStartupFailureExitCode(error, runtimeStage) : 70,
  );
}

function writeHostWorkerAcceptanceFailure(databasePath: string, error: unknown): void {
  const messages: string[] = [];
  let current: unknown = error;
  while (current instanceof Error && messages.length < 8) {
    messages.push(`${current.name}:${current.message}`.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 256));
    current = current.cause;
  }
  const path = join(dirname(databasePath), "host-worker-runtime-failure.json");
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, "wx", 0o600);
    writeSync(descriptor, JSON.stringify({
      schema_version: 1,
      stage: runtimeStage,
      errors: messages,
    }));
  } catch {
    // Diagnostics must never replace the bounded acceptance result.
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function hostWorkerAcceptanceFailureExitCode(error: Error): number {
  if (error.message.includes("WORKER_FORCE_CLEANUP_NOT_DUE")) return 108;
  if (error.message.includes("WORKER_FORCE_CLEANUP_FAILED")) return 109;
  if (error.message.includes("INVALID_WORKER_FORCE_CLEANUP_PROOF")) return 110;
  if (error.message.includes("E13_FORCED_CLEANUP_RESULT_INVALID")) return 111;
  if (error.message.includes("E13_FORCED_CLEANUP_DURABLE_TRUTH_INVALID")) return 112;
  if (error.message.includes("E13_FORCED_CLEANUP_REPLAY_INVALID")) return 113;
  if (error.message.includes("E13_CONSUME_TIMEOUT")) return 114;
  if (error instanceof NativeHostBridgeError) return nativeBridgeFailureExitCode(error);
  if (error instanceof HostSecurityInvariantError) return hostInvariantFailureExitCode(error);
  return verificationExitCode(runtimeStage);
}

function hostInvariantFailureExitCode(error: HostSecurityInvariantError): number {
  if (error.message.includes("cleanup")) return 90;
  if (error.message.includes("provider")) return 91;
  if (error.message.includes("public signing key")) return 92;
  if (error.message.includes("fingerprint")) return 93;
  if (error.message.includes("_uid is invalid")) return 94;
  if (error.message.includes("bootstrap evidence")) return 95;
  if (error.message.includes("signing preferences")) return 96;
  return 99;
}

function verificationExitCode(stage: string): number {
  return {
    connect: 71,
    "store-open": 72,
    "p256-initialize": 73,
    "p256-sign": 74,
    "ed25519-open": 75,
    "ed25519-initialize": 76,
    "ed25519-sign": 77,
    "sandbox-files": 78,
    restart: 79,
    "host-worker-success-initialize": 100,
    "host-worker-success": 101,
    "host-worker-crash-initialize": 102,
    "host-worker-crash": 103,
    "host-worker-resume-initialize": 117,
    "host-worker-resume": 118,
    "host-worker-protocol-initialize": 104,
    "host-worker-protocol": 105,
    "host-worker-cancel-initialize": 115,
    "host-worker-cancel": 116,
    "ready-send": 80,
    "ready-parent-close": 106,
    "ready-store-close": 107,
  }[stage] ?? 70;
}

function hostSecurityConfiguration(
  bridge: NativeHostBridgeClient,
  provider: NativeHostSigningKeyProvider,
): DurableHostSecurityConfiguration {
  return {
    path: bridge.databasePath,
    keyProvider: provider,
    assertExclusiveHostOwnership: () => bridge.assertOwnership(),
    uid: (prefix) => `${prefix}_${uuidV7Hex()}`,
    verifyBootstrapEvidence: (evidence) =>
      evidence.case === "same-os-user" &&
      evidence.peerProcessId === process.ppid &&
      evidence.peerUserId === (process.geteuid?.() ?? -1),
    authorizeTrustMutation: () => false,
    preferredHostSigningAlgorithms: [
      SigningAlgorithm.P256_SHA256,
      SigningAlgorithm.ED25519,
    ],
  };
}

function uuidV7Hex(): string {
  const bytes = randomBytes(16);
  let milliseconds = BigInt(Date.now());
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = Number(milliseconds & 0xffn);
    milliseconds >>= 8n;
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return bytes.toString("hex");
}

function verifyEd25519(
  publicKey: Uint8Array,
  payload: Uint8Array,
  signature: Uint8Array,
): boolean {
  if (publicKey.byteLength !== 32 || signature.byteLength !== 64) return false;
  const prefix = Buffer.from("302a300506032b6570032100", "hex");
  const key = createPublicKey({
    key: Buffer.concat([prefix, Buffer.from(publicKey)]),
    format: "der",
    type: "spki",
  });
  return verify(null, payload, key, signature);
}

function verifyP256(
  publicKey: Uint8Array,
  payload: Uint8Array,
  signature: Uint8Array,
): boolean {
  if (publicKey.byteLength !== 65 || signature.byteLength !== 64) return false;
  const prefix = Buffer.from(
    "3059301306072a8648ce3d020106082a8648ce3d030107034200",
    "hex",
  );
  const key = createPublicKey({
    key: Buffer.concat([prefix, Buffer.from(publicKey)]),
    format: "der",
    type: "spki",
  });
  return verify("sha256", payload, { key, dsaEncoding: "ieee-p1363" }, signature);
}

function testBundleSigningPayload(): Uint8Array {
  const domain = new TextEncoder().encode("spaces.v1/bundle\0");
  const payload = new Uint8Array(domain.byteLength + 32);
  payload.set(domain);
  return payload;
}

function proveSandboxFileAccess(databasePath: string): void {
  const path = join(dirname(databasePath), ".native-host-bridge-stage-proof");
  const descriptor = openSync(path, "wx", 0o600);
  try {
    const value = new TextEncoder().encode("bounded-test-only-proof");
    if (writeSync(descriptor, value) !== value.byteLength) {
      throw new Error("native Host stage proof write failed");
    }
  } finally {
    closeSync(descriptor);
    unlinkSync(path);
  }
}
