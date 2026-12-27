import { describe, expect, test } from "bun:test";
import {
  create,
} from "@bufbuild/protobuf";
import {
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  caseSpec04D3DispatchReplay,
  caseSpec04D10,
  caseSpec04D11,
} from "../../conformance/ts/coordination-surface-conformance.ts";
import {
  runScopedCoordinationCases,
} from "../../conformance/ts/scoped-coordination-conformance.ts";
import {
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  GetUsageAttributionRequestSchema,
  GetUsageAttributionResponseSchema,
  GetUsageTotalsRequestSchema,
  GetUsageTotalsResponseSchema,
  ListUsageAttributionsRequestSchema,
  ListUsageAttributionsResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  UsageAccountingSource,
  UsageAttributionRevisionSchema,
  UsageQueryScopeSchema,
  UsageTotalsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import {
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  CapabilitySchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  DurableHostRouter,
} from "./host-router.ts";
import {
  FIXED_DATE,
  authenticate,
  completeAskRuntime,
  createSpaceRequest,
  enableAskCapability,
  enableBudgetCapability,
  fixture,
  request,
  successPayload,
  timestamp,
  uid,
} from "./host-router-helpers.ts";

describe("usage accounting reads", () => {
test("gates empty reads behind profile.usage/1 and validates query limits", () => {
    const values = fixture();
    try {
      const { connection } = authenticate(values.configuration, values.pair.privateKey);
      const list = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 201),
        "spaces.v1.UsageService.ListUsageAttributions",
        ListUsageAttributionsRequestSchema,
        create(ListUsageAttributionsRequestSchema, {
          scope: create(UsageQueryScopeSchema, {
            subject: { case: "hostWide", value: true },
          }),
        }),
      ))), ListUsageAttributionsResponseSchema)!;
      expect(list.attributions).toEqual([]);
      expect(list.nextCursor).toBeUndefined();

      const totals = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 202),
        "spaces.v1.UsageService.GetUsageTotals",
        GetUsageTotalsRequestSchema,
        create(GetUsageTotalsRequestSchema, {
          scope: create(UsageQueryScopeSchema, {
            subject: { case: "hostWide", value: true },
          }),
        }),
      ))), GetUsageTotalsResponseSchema)!;
      expect(totals.totals).toEqual(create(UsageTotalsSchema));

      const zeroLimit = connection.handleRequest(request(
        uid("req", 203),
        "spaces.v1.UsageService.ListUsageAttributions",
        ListUsageAttributionsRequestSchema,
        create(ListUsageAttributionsRequestSchema, {
          scope: create(UsageQueryScopeSchema, {
            subject: { case: "hostWide", value: true },
          }),
          limit: 0,
        }),
      ));
      expect(
        zeroLimit.response.result.case === "error" &&
          zeroLimit.response.result.value.code,
      ).toBe(ErrorCode.INVALID_ARGUMENT);

      const absent = connection.handleRequest(request(
        uid("req", 204),
        "spaces.v1.UsageService.GetUsageAttribution",
        GetUsageAttributionRequestSchema,
        create(GetUsageAttributionRequestSchema, { turnUid: uid("trn", 204) }),
      ));
      expect(
        absent.response.result.case === "error" && absent.response.result.value.code,
      ).toBe(ErrorCode.NOT_FOUND);
    } finally {
      values.repository.close();
    }

    const unavailable = fixture();
    try {
      unavailable.configuration.serverHello.capabilities.splice(
        unavailable.configuration.serverHello.capabilities.findIndex((capability) =>
          capability.name === "profile.usage"
        ),
        1,
      );
      const { connection } = authenticate(
        unavailable.configuration,
        unavailable.pair.privateKey,
      );
      const result = connection.handleRequest(request(
        uid("req", 205),
        "spaces.v1.UsageService.GetUsageTotals",
        GetUsageTotalsRequestSchema,
        create(GetUsageTotalsRequestSchema, {
          scope: create(UsageQueryScopeSchema, {
            subject: { case: "hostWide", value: true },
          }),
        }),
      ));
      expect(
        result.response.result.case === "error" && result.response.result.value.code,
      ).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
    } finally {
      unavailable.repository.close();
    }

    const invalidMetadata = fixture();
    try {
      const capability = invalidMetadata.configuration.serverHello.capabilities.find(
        (candidate) => candidate.name === "profile.usage",
      )!;
      delete capability.limits.max_usage_page_size;
      expect(() => new DurableHostRouter(invalidMetadata.configuration))
        .toThrow("profile.usage/1 requires bounded");
      capability.limits.max_usage_page_size = 100n;
      capability.limits.max_usage_report_bytes = 65_536n;
      expect(() => new DurableHostRouter(invalidMetadata.configuration))
        .toThrow("profile.usage/1 requires bounded");
    } finally {
      invalidMetadata.repository.close();
    }
  });

test("binds snapshot cursors and hides exact attributions without a Space grant", () => {
    const values = fixture();
    try {
      const { connection } = authenticate(values.configuration, values.pair.privateKey);
      const space = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 211), "usage-space"),
      )), CreateSpaceResponseSchema)!.space!;
      const first = create(UsageAttributionRevisionSchema, {
        turnUid: uid("trn", 211),
        usageRevisionCount: 1,
        spaceUid: space.spaceUid,
        threadUid: space.defaultThreadUid,
        participantUid: values.participant.participantUid,
        providerRef: "provider.codex",
        modelRef: "gpt-5",
        cumulativeUsage: create(TurnUsageSchema, { promptTokenCount: 10n }),
        tokenSource: UsageAccountingSource.PROVIDER_REPORTED,
        occurredAt: timestamp(10n),
        accountedAt: timestamp(11n),
      });
      const second = create(UsageAttributionRevisionSchema, {
        ...first,
        turnUid: uid("trn", 212),
        occurredAt: timestamp(12n),
        accountedAt: timestamp(13n),
      });
      Object.defineProperty(values.repository, "latestUsageAttribution", {
        value: () => {
          if (values.authorization.deniedSpaceUids.has(space.spaceUid)) {
            throw new Error("denied attribution must not be decoded");
          }
          return first;
        },
      });
      Object.defineProperty(values.repository, "findTurnSpaceUid", {
        value: () => space.spaceUid,
      });
      Object.defineProperty(values.repository, "listUsageAttributions", {
        value: (query: {
          snapshotSequence?: bigint;
          after?: { turnUid: string };
        }) => query.after === undefined
          ? {
            attributions: [first],
            snapshotSequence: 7n,
            next: {
              occurredSeconds: 10n,
              occurredNanos: 0,
              turnUid: first.turnUid,
              revisionCount: 1,
            },
          }
          : {
            attributions: [second],
            snapshotSequence: query.snapshotSequence!,
          },
      });

      const exact = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 216),
        "spaces.v1.UsageService.GetUsageAttribution",
        GetUsageAttributionRequestSchema,
        create(GetUsageAttributionRequestSchema, { turnUid: first.turnUid }),
      ))), GetUsageAttributionResponseSchema)!;
      expect(exact.attribution).toEqual(first);

      const scope = create(UsageQueryScopeSchema, {
        subject: { case: "spaceUid", value: space.spaceUid },
        providerRef: "provider.codex",
      });
      const pageOne = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 212),
        "spaces.v1.UsageService.ListUsageAttributions",
        ListUsageAttributionsRequestSchema,
        create(ListUsageAttributionsRequestSchema, { scope, limit: 1 }),
      ))), ListUsageAttributionsResponseSchema)!;
      expect(pageOne.attributions).toEqual([first]);
      expect(pageOne.nextCursor).toBeDefined();
      const pageTwo = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 213),
        "spaces.v1.UsageService.ListUsageAttributions",
        ListUsageAttributionsRequestSchema,
        create(ListUsageAttributionsRequestSchema, {
          scope,
          limit: 1,
          cursor: pageOne.nextCursor,
        }),
      ))), ListUsageAttributionsResponseSchema)!;
      expect(pageTwo.attributions).toEqual([second]);

      const changedFilter = connection.handleRequest(request(
        uid("req", 214),
        "spaces.v1.UsageService.ListUsageAttributions",
        ListUsageAttributionsRequestSchema,
        create(ListUsageAttributionsRequestSchema, {
          scope: create(UsageQueryScopeSchema, {
            subject: { case: "spaceUid", value: space.spaceUid },
            providerRef: "provider.other",
          }),
          limit: 1,
          cursor: pageOne.nextCursor,
        }),
      ));
      expect(
        changedFilter.response.result.case === "error" &&
          changedFilter.response.result.value.code,
      ).toBe(ErrorCode.INVALID_ARGUMENT);

      values.authorization.deniedSpaceUids.add(space.spaceUid);
      const changedGrant = connection.handleRequest(request(
        uid("req", 217),
        "spaces.v1.UsageService.ListUsageAttributions",
        ListUsageAttributionsRequestSchema,
        create(ListUsageAttributionsRequestSchema, {
          scope,
          limit: 1,
          cursor: pageOne.nextCursor,
        }),
      ));
      expect(
        changedGrant.response.result.case === "error" &&
          changedGrant.response.result.value.code,
      ).toBe(ErrorCode.INVALID_ARGUMENT);
      const hidden = connection.handleRequest(request(
        uid("req", 215),
        "spaces.v1.UsageService.GetUsageAttribution",
        GetUsageAttributionRequestSchema,
        create(GetUsageAttributionRequestSchema, { turnUid: first.turnUid }),
      ));
      expect(
        hidden.response.result.case === "error" && hidden.response.result.value.code,
      ).toBe(ErrorCode.NOT_FOUND);
    } finally {
      values.repository.close();
    }
  });
});

describe("DurableHostRouter", () => {
test("runs every scoped coordination case through the durable Host endpoint", async () => {
    const values = fixture(undefined, 1, () => FIXED_DATE, true);
    enableAskCapability(values);
    enableBudgetCapability(values);
    const { connection } = authenticate(
      completeAskRuntime(values.configuration),
      values.pair.privateKey,
    );
    try {
      const results = await runScopedCoordinationCases({
        request: async (wireRequest) => (await connection.dispatchRequest(
          wireRequest,
          new AbortController().signal,
        )).response,
      });
      expect(results.size).toBe(56);
      expect([...results].filter(([, result]) => result.status === "pass")
        .map(([id]) => id).sort()).toEqual([
          "06-C7", "10-U14",
        ].sort());
      expect([...results.values()].filter((result) => result.status === "finding"))
        .toHaveLength(54);
    } finally {
      connection.close();
      values.repository.close();
    }
  });

test("conformance spec 04 D10: annotations and Thread resolution", async () => {
    const values = fixture();
    const { connection } = authenticate(values.configuration, values.pair.privateKey);
    try {
      await caseSpec04D10({
        request: (wireRequest) => connection.handleRequest(wireRequest).response,
      });
    } finally {
      connection.close();
      values.repository.close();
    }
  });

test("conformance spec 04 D3: CreateDispatch idempotent replay", async () => {
    const values = fixture();
    const { connection } = authenticate(values.configuration, values.pair.privateKey);
    try {
      await caseSpec04D3DispatchReplay({
        request: (wireRequest) => connection.handleRequest(wireRequest).response,
      });
    } finally {
      connection.close();
      values.repository.close();
    }
  });

test("conformance spec 04 D11: read cursor clamp and future rejection", async () => {
    const values = fixture();
    const { connection } = authenticate(values.configuration, values.pair.privateKey);
    try {
      await caseSpec04D11({
        request: (wireRequest) => connection.handleRequest(wireRequest).response,
      });
    } finally {
      connection.close();
      values.repository.close();
    }
  });

test("refuses to advertise profile.bridges/1 without its durable RPC runtime", () => {
    const values = fixture();
    try {
      values.configuration.serverHello.capabilities.push(create(CapabilitySchema, {
        name: "profile.bridges",
        version: 1,
        limits: {
          max_page_size: 100n,
          max_bridges_per_space: 32n,
          max_bridge_filter_values: 32n,
          max_bridge_payload_bytes: 1_048_576n,
          max_command_timeout_ms: 60_000n,
          bridge_backoff_initial_ms: 1_000n,
          bridge_backoff_max_ms: 60_000n,
        },
      }));
      expect(() => new DurableHostRouter(values.configuration))
        .toThrow("profile.bridges/1 requires the durable Bridge runtime");
    } finally {
      values.repository.close();
    }
  });
});
