import { expect, test } from "bun:test";
import { clone, create } from "@bufbuild/protobuf";
import { LimitsSchema, ServerHelloSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { DurableHostRouter } from "./host-router.ts";
import { createTransportTestFixture, signedTransportClientHello } from "./transport-test-fixture.ts";

test("connection frame ceiling is per connection and is reflected in Welcome", () => {
  const fixture = createTransportTestFixture();
  let local: ReturnType<DurableHostRouter["openConnection"]> | undefined;
  let remote: ReturnType<DurableHostRouter["openConnection"]> | undefined;
  try {
    const router = new DurableHostRouter(fixture.configuration);
    local = router.openConnection("loopback");
    remote = router.openConnection("non-loopback", 65_519);
    expect(local.serverHello().limits?.maxFrameBytes).toBe(1_048_576);
    expect(remote.serverHello().limits?.maxFrameBytes).toBe(65_519);
    const hello = signedTransportClientHello(remote.serverHello(), fixture.privateKey, {
      clientUid: fixture.clientUid,
      privateKey: fixture.clientPrivateKey,
      publicKey: fixture.clientPublicKey,
    });
    const result = remote.acceptClientHello(hello);
    expect("welcome" in result).toBe(true);
    if ("welcome" in result) expect(result.welcome.limits?.maxFrameBytes).toBe(65_519);
  } finally {
    local?.close();
    remote?.close();
    fixture.cleanup();
  }
});

test("connection ceiling never exceeds a smaller Host offer", () => {
  const fixture = createTransportTestFixture();
  let connection: ReturnType<DurableHostRouter["openConnection"]> | undefined;
  try {
    const configuration = {
      ...fixture.configuration,
      serverHello: create(ServerHelloSchema, {
        ...fixture.configuration.serverHello,
        limits: clone(LimitsSchema, fixture.configuration.serverHello.limits!),
      }),
      artifactPolicy: {
        maxArtifactBytes: 1_000_000n,
        chunkSizeBytes: 100n,
        transferLifetimeMilliseconds: 900_000,
      },
    };
    configuration.serverHello.limits!.maxFrameBytes = 50_000;
    const router = new DurableHostRouter(configuration);
    connection = router.openConnection("non-loopback", 65_519);
    expect(connection.serverHello().limits?.maxFrameBytes).toBe(50_000);
  } finally {
    connection?.close();
    fixture.cleanup();
  }
});

test("connection frame ceiling rejects nonpositive values", () => {
  const fixture = createTransportTestFixture();
  try {
    const router = new DurableHostRouter(fixture.configuration);
    expect(() => router.openConnection("non-loopback", 0)).toThrow(TypeError);
    expect(() => router.openConnection("non-loopback", Number.NaN)).toThrow(TypeError);
  } finally {
    fixture.cleanup();
  }
});
