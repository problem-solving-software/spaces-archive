import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { anyUnpack, TimestampSchema } from "@bufbuild/protobuf/wkt";
import { sign } from "node:crypto";

import {
  HarnessDescriptorSchema,
  HarnessState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ListHarnessesRequestSchema,
  ListHarnessesResponseSchema,
  BeginHarnessAuthenticationRequestSchema,
  BeginHarnessAuthenticationResponseSchema,
  CancelHarnessAuthenticationRequestSchema,
  CancelHarnessAuthenticationResponseSchema,
  ProbeHarnessRequestSchema,
  ProbeHarnessResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/harness_service_pb.ts";
import {
  AuthCredentialSchema,
  CapabilityRequestSchema,
  CapabilitySchema,
  ClientHelloSchema,
  ClientInfoSchema,
  KeyProofSchema,
  ServerHelloSchema,
  SessionAuthTranscriptSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { sessionAuthSigningMaterial } from "../../sdk/ts/src/session-auth.ts";
import {
  DurableHostRouter,
  PROFILE_HARNESS,
  PROFILE_HARNESS_VERSION,
} from "./host-router.ts";
import {
  fixture,
  request,
  successPayload,
  uid,
} from "./host-router-helpers.ts";

function authenticateHarness(
  router: DurableHostRouter,
  configuration: ReturnType<typeof fixture>["configuration"],
  privateKey: ReturnType<typeof fixture>["pair"]["privateKey"],
  requestHarness: boolean,
) {
  const connection = router.openConnection("loopback");
  const clientHello = create(ClientHelloSchema, {
    revision: 1,
    client: create(ClientInfoSchema, { clientType: "spaces-cli", clientVersion: "test" }),
    requestedCapabilities: requestHarness
      ? [create(CapabilityRequestSchema, { name: PROFILE_HARNESS, version: PROFILE_HARNESS_VERSION })]
      : [],
    auth: create(AuthCredentialSchema, {
      credential: {
        case: "keyProof",
        value: create(KeyProofSchema, { principalKey: configuration.serverHello.hostSigningKey }),
      },
    }),
  });
  const transcript = create(SessionAuthTranscriptSchema, {
    serverHello: connection.serverHello(),
    clientHello,
  });
  const credential = clientHello.auth!.credential;
  if (credential.case !== "keyProof") throw new Error("KeyProof missing");
  credential.value.signature = new Uint8Array(sign(
    null,
    sessionAuthSigningMaterial(transcript).signingPayload,
    privateKey,
  ));
  const result = connection.acceptClientHello(clientHello);
  if (!("welcome" in result)) throw new Error(`authentication failed: ${result.error.code} ${result.error.message}`);
  return connection;
}

test("Host registers generated HarnessService routes behind negotiated profile.harness/1", async () => {
  const values = fixture();
  const descriptor = create(HarnessDescriptorSchema, {
    harnessRef: "openai.codex-app-server",
    displayName: "ChatGPT Codex",
    versionRef: "codex.app-server/1",
    state: HarnessState.NEEDS_AUTH,
    featureRefs: ["auth.host_login"],
  });
  const harnessService = {
    isRecovered: () => true,
    listHarnesses: () => create(ListHarnessesResponseSchema, { harnesses: [descriptor] }),
    probeHarness: async () => create(ProbeHarnessResponseSchema, { harness: descriptor }),
    beginHarnessAuthentication: async () => create(BeginHarnessAuthenticationResponseSchema, {
      authenticationRef: "worker-flow-router",
      authorizationUrl: "https://auth.openai.com/authorize",
      expiresAt: create(TimestampSchema, { seconds: 100n }),
    }),
    cancelHarnessAuthentication: async () => create(CancelHarnessAuthenticationResponseSchema, {
      harness: descriptor,
    }),
    adoptGoverningGrantCutoff: () => {},
    handleGoverningGrantRevoked: async () => false,
    handleGoverningGrantExpired: async () => false,
    expireDueFlow: async () => false,
    nextExpiryDeadlineMilliseconds: () => undefined,
  };
  const configuration = {
    ...values.configuration,
    serverHello: create(ServerHelloSchema, {
        ...values.configuration.serverHello,
        capabilities: [
          ...values.configuration.serverHello.capabilities,
          create(CapabilitySchema, { name: PROFILE_HARNESS, version: PROFILE_HARNESS_VERSION }),
        ],
      }),
    harnessService,
  };
  try {
    const router = new DurableHostRouter(configuration);
    const granted = authenticateHarness(router, configuration, values.pair.privateKey, true);
    const listed = anyUnpack(successPayload(granted.handleRequest(request(
      uid("req", 990),
      "spaces.v1.HarnessService.ListHarnesses",
      ListHarnessesRequestSchema,
      create(ListHarnessesRequestSchema, { limit: 1 }),
    ))), ListHarnessesResponseSchema)!;
    expect(listed.harnesses[0]?.harnessRef).toBe("openai.codex-app-server");

    const probed = await granted.dispatchRequest(request(
      uid("req", 991),
      "spaces.v1.HarnessService.ProbeHarness",
      ProbeHarnessRequestSchema,
      create(ProbeHarnessRequestSchema, { harnessRef: "openai.codex-app-server" }),
    ), new AbortController().signal);
    expect(anyUnpack(successPayload(probed), ProbeHarnessResponseSchema)?.harness?.state)
      .toBe(HarnessState.NEEDS_AUTH);

    const begun = await granted.dispatchRequest(request(
      uid("req", 993),
      "spaces.v1.HarnessService.BeginHarnessAuthentication",
      BeginHarnessAuthenticationRequestSchema,
      create(BeginHarnessAuthenticationRequestSchema, {
        harnessRef: "openai.codex-app-server",
        modeRef: "auth.host_login",
        idempotencyKey: "router-begin",
      }),
    ), new AbortController().signal);
    expect(anyUnpack(successPayload(begun), BeginHarnessAuthenticationResponseSchema)?.authenticationRef)
      .toBe("worker-flow-router");
    const cancelled = await granted.dispatchRequest(request(
      uid("req", 994),
      "spaces.v1.HarnessService.CancelHarnessAuthentication",
      CancelHarnessAuthenticationRequestSchema,
      create(CancelHarnessAuthenticationRequestSchema, {
        harnessRef: "openai.codex-app-server",
        authenticationRef: "worker-flow-router",
      }),
    ), new AbortController().signal);
    expect(anyUnpack(successPayload(cancelled), CancelHarnessAuthenticationResponseSchema)?.harness?.harnessRef)
      .toBe("openai.codex-app-server");

    const denied = authenticateHarness(router, configuration, values.pair.privateKey, false);
    expect(denied.handleRequest(request(
      uid("req", 992),
      "spaces.v1.HarnessService.ListHarnesses",
      ListHarnessesRequestSchema,
      create(ListHarnessesRequestSchema, { limit: 1 }),
    )).response.result.case).toBe("error");
  } finally {
    values.repository.close();
  }
});

test("Host refuses permission profile without recovered construction even with a page limit", () => {
  const values = fixture();
  try {
    expect(() => new DurableHostRouter({
      ...values.configuration,
      serverHello: create(ServerHelloSchema, {
        ...values.configuration.serverHello,
        capabilities: [
          ...values.configuration.serverHello.capabilities,
          create(CapabilitySchema, {
            name: "profile.harness.permissions", version: 1,
            limits: { max_grant_page_size: 50n },
          }),
        ],
      }),
    })).toThrow("profile.harness.permissions/1 requires recovered Host construction");
  } finally {
    values.repository.close();
  }
});

test("Host cannot advertise profile.harness/1 without recovered lifecycle composition", () => {
  const values = fixture();
  const configuration = {
    ...values.configuration,
    serverHello: create(ServerHelloSchema, {
      ...values.configuration.serverHello,
      capabilities: [
        ...values.configuration.serverHello.capabilities,
        create(CapabilitySchema, { name: PROFILE_HARNESS, version: PROFILE_HARNESS_VERSION }),
      ],
    }),
    harnessService: {
      isRecovered: () => true,
      listHarnesses: () => create(ListHarnessesResponseSchema),
      probeHarness: async () => create(ProbeHarnessResponseSchema),
      beginHarnessAuthentication: async () => create(BeginHarnessAuthenticationResponseSchema),
      cancelHarnessAuthentication: async () => create(CancelHarnessAuthenticationResponseSchema),
    },
  };
  try {
    expect(() => new DurableHostRouter(configuration as never)).toThrow(
      "profile.harness/1 requires explicitly recovered enrollment runtime",
    );
  } finally {
    values.repository.close();
  }
});
