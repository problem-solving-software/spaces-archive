import { afterEach, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { anyPack, anyUnpack, timestampNow } from "@bufbuild/protobuf/wkt";
import {
  createPublicKey,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CreateSpaceRequestSchema,
  CreateSpaceResponseSchema,
  ListParticipantsRequestSchema,
  ListParticipantsResponseSchema,
  ListSpacesRequestSchema,
  ListSpacesResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import { ParticipantKind } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  PublicSigningKeySchema,
  SigningAlgorithm,
  type PublicSigningKey,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { ObservationEvidenceKind, ObservationFreshness, ObservedSessionSchema } from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import { SubscribeRequestSchema, StreamRefSchema, StreamSelectorSchema } from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import { StreamKind } from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import { gate3aTestPrivateKey } from "../../shared/ts/gate3a-test-key.ts";
import {
  DurableHostSecurityStore,
  type HostSigningKeyDescriptor,
  type HostSigningKeyProvider,
} from "./durable-host-security.ts";
import { close, connect, request } from "./gate3a-client.ts";
import { createNativeConversationRuntime, waitForNativeConversationTermination } from "./native-conversation-runtime.ts";
import { ensureNativeHostedCodexIdentity } from "./native-hosted-codex-identity.ts";
import { transportTestUid } from "./transport-test-fixture.ts";
import { NativeHarnessReadinessSourceOwner } from "./native-harness-readiness-source.ts";
import { serveRecoveredSpacesWebSocket } from "./host-runtime-composition.ts";
import { verifyNativeHarnessPermissionJourney } from "./native-harness-permission-test-journey.ts";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([[false, false], [true, false], [false, true], [true, true]])("native conversation runtime serves recovered routes (enrollment=%s, observation=%s)", async (withEnrollment, withObservation) => {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-native-conversation-"));
  directories.push(directory);
  const provider = new TestHostKeyProvider();
  const counters = new Map<string, number>();
  const security = new DurableHostSecurityStore({
    path: join(directory, "host-security.sqlite3"),
    keyProvider: provider,
    assertExclusiveHostOwnership: () => {},
    uid: (prefix) => {
      const next = (counters.get(prefix) ?? 900) + 1;
      counters.set(prefix, next);
      return transportTestUid(prefix, next);
    },
    verifyBootstrapEvidence: () => true,
    authorizeTrustMutation: () => false,
    preferredHostSigningAlgorithms: [SigningAlgorithm.ED25519],
  });
  const ownerPublicKey = ed25519PublicKey(gate3aTestPrivateKey);
  const identity = security.initialize({
    principalDisplayName: "Native Runtime Owner",
    participantDisplayName: "Native Runtime Owner",
    authenticationKey: ownerPublicKey,
    evidence: {
      case: "same-os-user",
      peerProcessId: process.pid,
      peerUserId: process.geteuid?.() ?? -1,
    },
  });
  const hostedCodexIdentity = ensureNativeHostedCodexIdentity(security);
  const observationReceiptAt = timestampNow();
  let observationChanged: (() => void) | undefined;
  let observedRow = create(ObservedSessionSchema, {
    observedSessionUid: transportTestUid("obs", 1),
    observationSourceUid: transportTestUid("obr", 1),
    providerRef: "codex", providerSessionRef: "session-native",
    lastEvidenceKind: ObservationEvidenceKind.PERMISSION_REQUESTED,
    lastEvidenceReceivedAt: observationReceiptAt,
    freshness: ObservationFreshness.RECENT,
  });
  const observationReader = withObservation ? {
    ownerPrincipalUid: identity.localOwnerPrincipal.principalUid,
    readRows: () => [observedRow],
    authenticatedSourceUids: () => new Set([transportTestUid("obr", 1)]),
    observeChanges: (listener: () => void) => {
      observationChanged = listener;
      return () => { observationChanged = undefined; };
    },
  } : undefined;
  const bridge = withEnrollment ? {
    requestAsync: async () => { throw new Error("unexpected enrollment bridge call"); },
    controlRequest: async () => { throw new Error("unexpected enrollment control call"); },
    codexProfileBootstrap: { state: 1, reason: 0 },
  } : {};
  const runtime = createNativeConversationRuntime({
    bridge: bridge as never,
    security,
    identity,
    factories: {
      serve: async (configuration) => {
        expect(configuration.routerConfiguration.repository.grantAuditEventMaxFrameBytes())
          .toBe(configuration.routerConfiguration.serverHello.limits!.maxFrameBytes);
        return serveRecoveredSpacesWebSocket(configuration);
      },
    },
    paths: {
      ledgerPath: join(directory, "host-ledger.sqlite3"),
      uidStatePath: join(directory, "host-uid-state.sqlite3"),
    },
    // No activation evidence: conversation remains usable and the immutable
    // hosted identity is still reconciled into every Space roster.
    hostedCodex: { identity: hostedCodexIdentity },
    ...(observationReader === undefined ? {} : { observationReader }),
    ...(withEnrollment ? {
      harnessEnrollment: {
        readinessSource: new NativeHarnessReadinessSourceOwner({
          providerStateRef: "spaces.provider-state.codex.default.v1", hostRuntimeEpoch: 1, nativeBridgeEpoch: 1, profileInvalidationEpoch: 1,
          sealSha256: new Uint8Array(32),
        }),
        revalidateActivation: () => false,
        hostRuntimeEpoch: 1, nativeBridgeEpoch: 1, profileInvalidationEpoch: 1,
      },
    } : {}),
  });

  let session: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    const address = await runtime.start();
    await verifyNativeHarnessPermissionJourney(`ws://127.0.0.1:${address.port}/`, ownerPublicKey, withEnrollment);
    session = await connect(`ws://127.0.0.1:${address.port}/`, ownerPublicKey);
    expect(session.hostUID).toBe(identity.hostUid);
    if (withObservation) {
      await request(session.socket, session.inbox, "spaces.v1.StreamControlService.Subscribe", anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
        streams: [create(StreamSelectorSchema, { stream: create(StreamRefSchema, { kind: StreamKind.ATTENTION, scopeUid: identity.hostUid }), start: { case: "fromNow", value: true } })],
      })));
      const event = await session.inbox.nextMatching((frame) => frame.kind.case === "streamEvent" && frame.kind.value.event.case === "attention", "observation attention snapshot");
      if (event.kind.case !== "streamEvent" || event.kind.value.event.case !== "attention") throw new Error("attention event malformed");
      expect(event.kind.value.event.value.observedSessions.map((row) => row.providerSessionRef)).toContain("session-native");
      const firstSequence = event.kind.value.seq;
      observedRow = create(ObservedSessionSchema, {
        ...observedRow,
        lastEvidenceKind: ObservationEvidenceKind.RESPONSE_STOPPED,
      });
      observationChanged?.();
      const updatedEvent = await session.inbox.nextMatching((frame) => frame.kind.case === "streamEvent" && frame.kind.value.event.case === "attention", "updated observation attention snapshot");
      if (updatedEvent.kind.case !== "streamEvent" || updatedEvent.kind.value.event.case !== "attention") throw new Error("updated attention event malformed");
      expect(updatedEvent.kind.value.event.value.observedSessions[0]?.providerSessionRef).toBe("session-native");
      expect(updatedEvent.kind.value.event.value.observedSessions[0]?.lastEvidenceKind).toBe(ObservationEvidenceKind.RESPONSE_STOPPED);
      expect(updatedEvent.kind.value.seq > firstSequence).toBe(true);
    }

    const payload = await request(
      session.socket,
      session.inbox,
      "spaces.v1.SpaceService.ListSpaces",
      anyPack(ListSpacesRequestSchema, create(ListSpacesRequestSchema)),
    );
    const response = anyUnpack(payload, ListSpacesResponseSchema);
    expect(response?.spaces).toEqual([]);

    const created = anyUnpack(await request(
      session.socket,
      session.inbox,
      "spaces.v1.SpaceService.CreateSpace",
      anyPack(CreateSpaceRequestSchema, create(CreateSpaceRequestSchema, {
        name: "Native Runtime",
        idempotencyKey: "native-runtime-space",
      })),
    ), CreateSpaceResponseSchema);
    expect(created?.space).toBeDefined();
    const roster = anyUnpack(await request(
      session.socket,
      session.inbox,
      "spaces.v1.SpaceService.ListParticipants",
      anyPack(ListParticipantsRequestSchema, create(ListParticipantsRequestSchema, {
        spaceUid: created!.space!.spaceUid,
        limit: 100,
      })),
    ), ListParticipantsResponseSchema);
    expect(roster?.participants.some((participant) =>
      participant.kind === ParticipantKind.HOSTED_AGENT &&
      participant.participantUid === hostedCodexIdentity.participantUid &&
      participant.agentUid === hostedCodexIdentity.agentUid
    )).toBe(true);
    if (!withEnrollment && !withObservation) {
      let closureNotifications = 0;
      security.observeClosure(() => { throw new Error("injected observer failure"); });
      security.observeClosure(() => { closureNotifications++; });
      const termination = waitForNativeConversationTermination(new Promise<void>(() => {}), runtime);
      void termination.catch(() => {});
      security.close();
      security.close();
      expect(closureNotifications).toBe(1);
      await expect(termination).rejects.toThrow("native Host security authority closed");
      const disconnected = new Promise<void>((resolve) => {
        if (session!.socket.readyState === WebSocket.CLOSED) resolve();
        else session!.socket.addEventListener("close", () => resolve(), { once: true });
      });
      await runtime.stop();
      await disconnected;
      await expect(runtime.start()).rejects.toThrow();
    }
  } finally {
    if (session !== undefined && session.socket.readyState !== WebSocket.CLOSED) await close(session.socket);
    await runtime.stop().catch(() => {});
    security.close();
  }
});

class TestHostKeyProvider implements HostSigningKeyProvider {
  readonly #keys = new Map<string, {
    readonly privateKey: KeyObject;
    readonly publicKey: PublicSigningKey;
  }>();
  #next = 1;

  reserveHandle(): string {
    return `native-conversation-test-key-${this.#next++}`;
  }

  createAt(
    handle: string,
    preferredAlgorithms: readonly SigningAlgorithm[],
  ): HostSigningKeyDescriptor {
    if (!preferredAlgorithms.includes(SigningAlgorithm.ED25519)) {
      throw new Error("native conversation test requires Ed25519");
    }
    const pair = generateKeyPairSync("ed25519");
    const publicKey = ed25519PublicKey(pair.privateKey);
    this.#keys.set(handle, { privateKey: pair.privateKey, publicKey });
    return { handle, publicKey, protection: "test-only-memory" };
  }

  publicKey(handle: string): PublicSigningKey | undefined {
    return this.#keys.get(handle)?.publicKey;
  }

  sign(handle: string, payload: Uint8Array): Uint8Array {
    const key = this.#keys.get(handle);
    if (key === undefined) throw new Error("native conversation test key is missing");
    return new Uint8Array(sign(null, payload, key.privateKey));
  }

  destroy(handle: string): void {
    this.#keys.delete(handle);
  }
}

function ed25519PublicKey(privateKey: KeyObject): PublicSigningKey {
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });
  const der = createPublicKey(privatePem).export({ type: "spki", format: "der" });
  return create(PublicSigningKeySchema, {
    algorithm: SigningAlgorithm.ED25519,
    publicKey: new Uint8Array(der.subarray(der.length - 32)),
  });
}
