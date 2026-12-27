import { describe, expect, test } from "bun:test";
import { clone, create, equals, fromBinary } from "@bufbuild/protobuf";
import type {
  EventEnvelope,
  Thread,
} from "@spaceskit/protocol";
import {
  AuthCredentialSchema,
  CreateSpaceRequestSchema,
  EventEnvelopeSchema,
  FrameSchema,
  KeyProofSchema,
  ListThreadsResponseSchema,
  PublicSigningKeySchema,
  RequestSchema,
  ResponseSchema,
  SigningAlgorithm,
  SpaceLedgerEventSchema,
  StreamGap_GapReason,
  StreamKind,
  StreamRefSchema,
  ThreadSchema,
  ThreadUpdatedSchema,
} from "@spaceskit/protocol";

import { FakeHost } from "../../conformance/ts/fake-host.ts";
import { ContractClient } from "./contract-client.ts";
import { runContractAcceptance } from "./contract-entrypoint.ts";

type TransportVector = {
  name: string;
  canonical_binary_hex: string;
};

type TransportFixture = {
  vectors: TransportVector[];
};

const fixture = (await Bun.file(
  new URL(
    "../../conformance/fixtures/v1/transport.json",
    import.meta.url,
  ),
).json()) as TransportFixture;

function fixtureBytes(name: string): Uint8Array {
  const vector = fixture.vectors.find((candidate) => candidate.name === name);
  if (vector === undefined) {
    throw new Error(`missing transport vector ${name}`);
  }
  return Uint8Array.fromHex(vector.canonical_binary_hex);
}

function fixtureAuthCredential() {
  return create(AuthCredentialSchema, {
    credential: {
      case: "keyProof",
      value: create(KeyProofSchema, {
        principalKey: create(PublicSigningKeySchema, {
          algorithm: SigningAlgorithm.ED25519,
          publicKey: new Uint8Array(32).fill(0x21),
        }),
        // Opaque deterministic fixture bytes, not a cryptographic signature.
        signature: new Uint8Array(64).fill(0x42),
      }),
    },
  });
}

function acceptFakeHostWelcome(client: ContractClient, host: FakeHost) {
  const helloFrame = client.buildClientHelloFrame(
    host.serverHello(),
    fixtureAuthCredential(),
  );
  if (helloFrame.kind.case !== "clientHello") {
    throw new Error(`unexpected ${helloFrame.kind.case}`);
  }
  const result = host.acceptClientHello(helloFrame.kind.value);
  if (result.$typeName !== "spaces.v1.Welcome") {
    throw new Error(`unexpected ${result.$typeName}`);
  }
  return client.acceptHandshakeFrame(
    create(FrameSchema, {
      frameUid: "frm_018f000000007000800000000000ff01",
      kind: { case: "welcome", value: result },
    }),
  );
}

function createSpace(host: FakeHost, key: string) {
  const result = host.createSpace(
    create(CreateSpaceRequestSchema, {
      name: "Contract Lab",
      idempotencyKey: key,
    }),
  );
  if (result.$typeName !== "spaces.v1.CreateSpaceResponse" || result.space === undefined) {
    throw new Error(`unexpected ${result.$typeName}`);
  }
  return result.space;
}

function appendThreadUpdate(
  host: FakeHost,
  spaceUid: string,
  title: string,
): EventEnvelope {
  const current = host.readSpace(spaceUid);
  const thread =
    current === undefined
      ? undefined
      : host.readThread(current.defaultThreadUid);
  if (thread === undefined) {
    throw new Error("missing Thread");
  }
  const updated = clone(ThreadSchema, thread);
  updated.title = title;
  const result = host.appendSpaceLedgerEvent(
    spaceUid,
    create(SpaceLedgerEventSchema, {
      event: {
        case: "threadUpdated",
        value: create(ThreadUpdatedSchema, { thread: updated }),
      },
    }),
  );
  if (result.$typeName !== "spaces.v1.EventEnvelope") {
    throw new Error(`unexpected ${result.$typeName}`);
  }
  return result;
}

function threadUpdateEnvelope(thread: Thread, seq: bigint, title: string) {
  const updated = clone(ThreadSchema, thread);
  updated.title = title;
  return create(EventEnvelopeSchema, {
    stream: create(StreamRefSchema, {
      scopeUid: thread.spaceUid,
      kind: StreamKind.SPACE_LEDGER,
    }),
    seq,
    event: {
      case: "ledger",
      value: create(SpaceLedgerEventSchema, {
        event: {
          case: "threadUpdated",
          value: create(ThreadUpdatedSchema, { thread: updated }),
        },
      }),
    },
  });
}

describe("generated-contract CLI client", () => {
  test("runs the dedicated non-diagnostic Gate 1 contract entrypoint", () => {
    expect(runContractAcceptance()).toMatchObject({
      status: "pass",
      check: "gate1-contract-cli",
      checks: 6,
      coldStartCursor: "2",
      retentionGap: "1-2",
      replayCursor: "5",
      reconnectCursor: "6",
      duplicateEventsSuppressed: 2,
    });
  });

  test("negotiates generated ClientHello and accepts Welcome", () => {
    const host = new FakeHost();
    const client = new ContractClient();
    const serverHello = host.serverHello();
    const auth = fixtureAuthCredential();
    const frame = client.buildClientHelloFrame(serverHello, auth);

    expect(frame.frameUid).toMatch(/^frm_[0-9a-f]{32}$/);
    expect(frame.sentAt?.seconds).toBeGreaterThan(0n);
    expect(frame.kind.case).toBe("clientHello");
    if (frame.kind.case !== "clientHello") {
      throw new Error(`unexpected ${frame.kind.case}`);
    }
    expect(frame.kind.value.client?.clientType).toBe("spaces-cli");
    expect(frame.kind.value.requestedCapabilities.map(({ name }) => name)).toEqual(
      serverHello.capabilities.map(({ name }) => name),
    );
    const receivedAuth = frame.kind.value.auth;
    expect(receivedAuth).toBeDefined();
    if (receivedAuth === undefined) {
      throw new Error("ClientHello omitted AuthCredential");
    }
    expect(
      equals(AuthCredentialSchema, receivedAuth, auth),
    ).toBe(true);

    const accepted = acceptFakeHostWelcome(new ContractClient(), host);
    expect(accepted.$typeName).toBe("spaces.v1.Welcome");
  });

  test("packs a generated CreateSpace Request into Any", () => {
    const host = new FakeHost();
    const client = new ContractClient();
    acceptFakeHostWelcome(client, host);

    const frame = client.buildCreateSpaceRequestFrame(
      "Contract Lab",
      "create-contract-lab",
    );
    expect(frame.kind.case).toBe("request");
    expect(frame.sentAt?.seconds).toBeGreaterThan(0n);
    if (frame.kind.case !== "request") {
      throw new Error(`unexpected ${frame.kind.case}`);
    }
    expect(frame.kind.value.method).toBe(
      "spaces.v1.SpaceService.CreateSpace",
    );
    expect(frame.kind.value.payload?.typeUrl).toBe(
      "type.googleapis.com/spaces.v1.CreateSpaceRequest",
    );
    const packed = fromBinary(
      CreateSpaceRequestSchema,
      frame.kind.value.payload?.value ?? new Uint8Array(),
      { readUnknownFields: false },
    );
    expect({ name: packed.name, key: packed.idempotencyKey }).toEqual({
      name: "Contract Lab",
      key: "create-contract-lab",
    });
    const response = host.handleRequest(frame.kind.value);
    expect(response.requestUid).toBe(frame.kind.value.requestUid);
    const result = client.acceptCreateSpaceResponseFrame(
      create(FrameSchema, {
        frameUid: "frm_018f000000007000800000000000ff03",
        kind: { case: "response", value: response },
      }),
    );
    expect(result.$typeName).toBe("spaces.v1.Space");
    if (result.$typeName !== "spaces.v1.Space") {
      throw new Error(`unexpected ${result.$typeName}`);
    }
    expect(result.name).toBe("Contract Lab");
  });

  test("splices a cold-start snapshot before buffered live events", () => {
    const host = new FakeHost();
    const space = createSpace(host, "cold-start");
    const snapshotThread = host.readThread(space.defaultThreadUid);
    if (snapshotThread === undefined) {
      throw new Error("missing snapshot Thread");
    }
    const live = appendThreadUpdate(host, space.spaceUid, "Live update");
    const client = new ContractClient();
    client.beginSpaceLedger(space.spaceUid);

    const buffered = client.consumeSpaceLedgerEnvelope(live);
    expect(buffered.cursor).toBe(0n);
    expect(buffered.pendingSeqs).toEqual([2n]);

    const spliced = client.spliceThreadSnapshot(
      create(ListThreadsResponseSchema, {
        threads: [snapshotThread],
        asOfSeq: 1n,
      }),
    );
    expect(spliced.cursor).toBe(2n);
    expect(spliced.pendingSeqs).toEqual([]);
    expect(spliced.threads.map(({ title }) => title)).toEqual(["Live update"]);
  });

  test("buffers 43 before 42 and reduces Thread state contiguously", () => {
    const host = new FakeHost();
    const space = createSpace(host, "out-of-order");
    const base = host.readThread(space.defaultThreadUid);
    if (base === undefined) {
      throw new Error("missing base Thread");
    }
    const event42 = threadUpdateEnvelope(base, 42n, "Forty two");
    const event43 = threadUpdateEnvelope(base, 43n, "Forty three");
    const client = new ContractClient();
    client.beginSpaceLedger(space.spaceUid);
    client.spliceThreadSnapshot(
      create(ListThreadsResponseSchema, {
        threads: [base],
        asOfSeq: 41n,
      }),
    );

    const buffered = client.consumeSpaceLedgerEnvelope(event43);
    expect(buffered.cursor).toBe(41n);
    expect(buffered.pendingSeqs).toEqual([43n]);
    expect(buffered.threads[0]?.title).toBe("Main");

    const drained = client.consumeSpaceLedgerEnvelope(event42);
    expect(drained.cursor).toBe(43n);
    expect(drained.pendingSeqs).toEqual([]);
    expect(drained.threads[0]?.title).toBe("Forty three");
  });

  test("applies the exact initial RETENTION gap before replay", () => {
    const gap = fromBinary(
      EventEnvelopeSchema,
      fixtureBytes("event-initial-retention-gap"),
      { readUnknownFields: false },
    );
    const replay42 = fromBinary(
      EventEnvelopeSchema,
      fixtureBytes("event-replay-seq-42"),
      { readUnknownFields: false },
    );
    const replay43 = fromBinary(
      EventEnvelopeSchema,
      fixtureBytes("event-replay-seq-43"),
      { readUnknownFields: false },
    );
    if (gap.stream === undefined) {
      throw new Error("fixture gap has no StreamRef");
    }
    const client = new ContractClient();
    client.beginSpaceLedger(gap.stream.scopeUid);

    const afterGap = client.consumeSpaceLedgerEnvelope(gap);
    expect(afterGap.cursor).toBe(41n);
    expect(afterGap.resumeFromSeq).toBe(42n);
    expect(afterGap.gaps).toHaveLength(1);
    expect(afterGap.gaps[0]?.fromSeq).toBe(1n);
    expect(afterGap.gaps[0]?.toSeq).toBe(41n);
    expect(afterGap.gaps[0]?.reason).toBe(StreamGap_GapReason.RETENTION);

    client.consumeSpaceLedgerEnvelope(replay43);
    const replayed = client.consumeSpaceLedgerEnvelope(replay42);
    expect(replayed.cursor).toBe(43n);
    expect(replayed.pendingSeqs).toEqual([]);
  });

  test("suppresses replay duplicates after restoring a reconnect cursor", () => {
    const host = new FakeHost();
    const space = createSpace(host, "reconnect");
    const base = host.readThread(space.defaultThreadUid);
    if (base === undefined) {
      throw new Error("missing base Thread");
    }
    const event42 = threadUpdateEnvelope(base, 42n, "Forty two");
    const event43 = threadUpdateEnvelope(base, 43n, "Forty three");
    const client = new ContractClient();
    client.beginSpaceLedger(space.spaceUid);
    client.spliceThreadSnapshot(
      create(ListThreadsResponseSchema, {
        threads: [base],
        asOfSeq: 41n,
      }),
    );
    client.consumeSpaceLedgerEnvelope(event42);
    const saved = client.consumeSpaceLedgerEnvelope(event43);

    const reconnected = new ContractClient();
    reconnected.beginSpaceLedger(space.spaceUid);
    reconnected.spliceThreadSnapshot(
      create(ListThreadsResponseSchema, {
        threads: [...saved.threads],
        asOfSeq: saved.cursor,
      }),
    );
    reconnected.consumeSpaceLedgerEnvelope(event42);
    const deduplicated = reconnected.consumeSpaceLedgerEnvelope(event43);

    expect(deduplicated.cursor).toBe(43n);
    expect(deduplicated.resumeFromSeq).toBe(44n);
    expect(deduplicated.pendingSeqs).toEqual([]);
    expect(deduplicated.threads[0]?.title).toBe("Forty three");
  });

  test("accepts the shared retryable Error without flattening it", () => {
    const response = fromBinary(
      ResponseSchema,
      fixtureBytes("response-retryable-error"),
      { readUnknownFields: false },
    );
    if (response.result.case !== "error") {
      throw new Error(`unexpected ${response.result.case}`);
    }
    const client = new ContractClient();
    const accepted = client.acceptHandshakeFrame(
      create(FrameSchema, {
        frameUid: "frm_018f000000007000800000000000ff02",
        kind: { case: "error", value: response.result.value },
      }),
    );

    expect(accepted.$typeName).toBe("spaces.v1.Error");
    expect(client.phase).toBe("failed");
    expect(client.rejectedError?.retryable).toBe(true);
    expect(client.rejectedError?.retryAfter?.seconds).toBe(2n);
    expect(client.rejectedError?.retryAfter?.nanos).toBe(500_000_000);
  });

  test("returns a generated Error for its outstanding CreateSpace request", () => {
    const host = new FakeHost();
    const client = new ContractClient();
    acceptFakeHostWelcome(client, host);
    const frame = client.buildCreateSpaceRequestFrame(
      "Contract Lab",
      "create-error-round-trip",
    );
    if (frame.kind.case !== "request") {
      throw new Error(`unexpected ${frame.kind.case}`);
    }
    const unavailable = clone(RequestSchema, frame.kind.value);
    unavailable.method = "spaces.v1.UnavailableService.Missing";
    const response = host.handleRequest(unavailable);

    const result = client.acceptCreateSpaceResponseFrame(
      create(FrameSchema, {
        frameUid: "frm_018f000000007000800000000000ff04",
        kind: { case: "response", value: response },
      }),
    );

    expect(result.$typeName).toBe("spaces.v1.Error");
    if (result.$typeName !== "spaces.v1.Error") {
      throw new Error(`unexpected ${result.$typeName}`);
    }
    expect(result.message).toBe(
      "method is unavailable: spaces.v1.UnavailableService.Missing",
    );
    expect(result.retryable).toBe(false);
  });
});
