import { clone, create } from "@bufbuild/protobuf";
import type { EventEnvelope, Thread } from "@spaceskit/protocol";
import {
  AuthCredentialSchema,
  EventEnvelopeSchema,
  FrameSchema,
  KeyProofSchema,
  ListThreadsResponseSchema,
  PublicSigningKeySchema,
  SpaceLedgerEventSchema,
  SigningAlgorithm,
  StreamSelectorSchema,
  SubscribeRequestSchema,
  ThreadSchema,
  ThreadUpdatedSchema,
} from "@spaceskit/protocol";

import { FakeHost } from "../../conformance/ts/fake-host.ts";
import { ContractClient } from "./contract-client.ts";

export type ContractAcceptanceResult = Readonly<{
  status: "pass";
  check: "gate1-contract-cli";
  checks: 6;
  spaceUid: string;
  coldStartCursor: string;
  retentionGap: string;
  replayCursor: string;
  reconnectCursor: string;
  duplicateEventsSuppressed: 2;
}>;

/** Dedicated generated-contract acceptance path; never imported by cli/src/main.ts. */
export function runContractAcceptance(): ContractAcceptanceResult {
  const host = new FakeHost();
  const client = new ContractClient();

  const clientHelloFrame = client.buildClientHelloFrame(
    host.serverHello(),
    fixtureCredential(),
  );
  assertCondition(clientHelloFrame.kind.case === "clientHello", "ClientHello frame");
  const handshake = host.acceptClientHello(clientHelloFrame.kind.value);
  assertCondition(handshake.$typeName === "spaces.v1.Welcome", "Welcome handshake");
  client.acceptHandshakeFrame(
    create(FrameSchema, {
      frameUid: "frm_018f000000007000800000000000ff10",
      kind: { case: "welcome", value: handshake },
    }),
  );

  const createFrame = client.buildCreateSpaceRequestFrame(
    "Gate 1 Contract Acceptance",
    "gate1-contract-acceptance",
  );
  assertCondition(createFrame.kind.case === "request", "CreateSpace request frame");
  const createResponse = host.handleRequest(createFrame.kind.value);
  const created = client.acceptCreateSpaceResponseFrame(
    create(FrameSchema, {
      frameUid: "frm_018f000000007000800000000000ff11",
      kind: { case: "response", value: createResponse },
    }),
  );
  assertCondition(created.$typeName === "spaces.v1.Space", "typed CreateSpace response");
  const baseThread = host.readThread(created.defaultThreadUid);
  assertCondition(baseThread !== undefined, "atomic Main Thread");

  const live = appendThreadUpdate(host, baseThread, "Live after snapshot");
  client.beginSpaceLedger(created.spaceUid);
  const buffered = client.consumeSpaceLedgerEnvelope(live);
  assertCondition(buffered.cursor === 0n && buffered.pendingSeqs[0] === 2n, "live buffer");
  const coldStart = client.spliceThreadSnapshot(
    create(ListThreadsResponseSchema, {
      threads: [baseThread],
      asOfSeq: 1n,
    }),
  );
  assertCondition(
    coldStart.cursor === 2n && coldStart.threads[0]?.title === "Live after snapshot",
    "cold-start splice",
  );

  appendThreadUpdate(host, baseThread, "Replay three");
  appendThreadUpdate(host, baseThread, "Replay four");
  appendThreadUpdate(host, baseThread, "Replay five");
  host.compactSpaceLedgerBefore(created.spaceUid, 3n);
  const [, replay] = host.subscribe(
    create(SubscribeRequestSchema, {
      streams: [
        create(StreamSelectorSchema, {
          stream: host.spaceLedgerRef(created.spaceUid),
          start: { case: "resumeFromSeq", value: 1n },
        }),
      ],
    }),
  );
  assertCondition(
    replay[0]?.event.case === "gap" &&
      replay[0].event.value.fromSeq === 1n &&
      replay[0].event.value.toSeq === 2n,
    "exact retention gap",
  );

  const replayClient = new ContractClient();
  replayClient.beginSpaceLedger(created.spaceUid);
  replayClient.consumeSpaceLedgerEnvelope(replay[0]!);
  replayClient.consumeSpaceLedgerEnvelope(replay[3]!);
  replayClient.consumeSpaceLedgerEnvelope(replay[1]!);
  const replayed = replayClient.consumeSpaceLedgerEnvelope(replay[2]!);
  assertCondition(replayed.cursor === 5n && replayed.pendingSeqs.length === 0, "out-of-order replay");

  appendThreadUpdate(host, baseThread, "Reconnect six");
  const reconnected = new ContractClient();
  reconnected.beginSpaceLedger(created.spaceUid);
  reconnected.spliceThreadSnapshot(
    create(ListThreadsResponseSchema, {
      threads: [...replayed.threads],
      asOfSeq: replayed.cursor,
    }),
  );
  const [, overlap] = host.subscribe(
    create(SubscribeRequestSchema, {
      streams: [
        create(StreamSelectorSchema, {
          stream: host.spaceLedgerRef(created.spaceUid),
          start: { case: "resumeFromSeq", value: 4n },
        }),
      ],
    }),
  );
  let resumed = reconnected.threadView();
  for (const event of overlap) resumed = reconnected.consumeSpaceLedgerEnvelope(event);
  assertCondition(
    resumed.cursor === 6n &&
      resumed.pendingSeqs.length === 0 &&
      resumed.threads[0]?.title === "Reconnect six",
    "reconnect de-duplication",
  );

  return {
    status: "pass",
    check: "gate1-contract-cli",
    checks: 6,
    spaceUid: created.spaceUid,
    coldStartCursor: coldStart.cursor.toString(),
    retentionGap: "1-2",
    replayCursor: replayed.cursor.toString(),
    reconnectCursor: resumed.cursor.toString(),
    duplicateEventsSuppressed: 2,
  };
}

function fixtureCredential() {
  return create(AuthCredentialSchema, {
    credential: {
      case: "keyProof",
      value: create(KeyProofSchema, {
        principalKey: create(PublicSigningKeySchema, {
          algorithm: SigningAlgorithm.ED25519,
          publicKey: new Uint8Array(32).fill(0x21),
        }),
        signature: new Uint8Array(64).fill(0x42),
      }),
    },
  });
}

function appendThreadUpdate(
  host: FakeHost,
  thread: Thread,
  title: string,
): EventEnvelope {
  const updated = clone(ThreadSchema, thread);
  updated.title = title;
  const result = host.appendSpaceLedgerEvent(
    thread.spaceUid,
    create(SpaceLedgerEventSchema, {
      event: {
        case: "threadUpdated",
        value: create(ThreadUpdatedSchema, { thread: updated }),
      },
    }),
  );
  assertCondition(result.$typeName === "spaces.v1.EventEnvelope", "ledger append");
  return clone(EventEnvelopeSchema, result);
}

function assertCondition(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(`Gate 1 contract CLI failed: ${label}`);
}

if (import.meta.main) {
  process.stdout.write(`${JSON.stringify(runContractAcceptance())}\n`);
}
