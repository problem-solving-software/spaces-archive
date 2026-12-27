import { afterEach, describe, expect, test } from "bun:test";
import {
  create,
} from "@bufbuild/protobuf";
import {
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  GrantDecision,
  GrantLevel as GrantLevelValue,
  GrantScopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  CreateGrantRequestSchema,
  ListGrantsRequestSchema,
  ListGrantsResponseSchema,
  RevokeGrantRequestSchema,
  RevokeGrantResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import { grantAuthorityClosers, grantAuthorityFixture } from "./host-router-grant-authority-helpers.ts";
import type {
  HostGrantRevocationController,
} from "./host-router.ts";
import {
  FIXED_DATE,
  authenticate,
  createSpaceRequest,
  enableGrantCapability,
  fixture,
  request,
  successPayload,
  timestamp,
  uid,
} from "./host-router-helpers.ts";

afterEach(() => { for (const close of grantAuthorityClosers.splice(0).reverse()) close(); });

describe("DurableHostRouter", () => {
test("serves encrypted H2-stable Grant pages through durable authority", () => {
      const values = grantAuthorityFixture(false, false, {
        adoptGrantExpiry() {},
        async deliverGrantExpiry() { return []; },
      });
      const { connection, ownerActor: actor } = values;
      const createGrant = (
        grantUid: string,
        decision: GrantDecision,
        idempotencyKey: string,
        capability = "core.grants/1",
        scope = create(GrantScopeSchema, {
          scope: { case: "hostWide", value: true },
        }),
      ) =>
        values.repository.createGrantIdempotent(
          create(CreateGrantRequestSchema, {
            capability,
            level: capability === "profile.work/1" ? GrantLevelValue.EXECUTE : GrantLevelValue.READ,
            decision,
            principalUid: actor.principalUid,
            participantUid: actor.participantUid,
            scope,
            reason: "Router Grant read test",
            idempotencyKey,
          }),
          grantUid,
          actor,
          FIXED_DATE,
        ).response.grant!;
      const firstGrant = createGrant(
        uid("grt", 807),
        GrantDecision.ALLOW,
        uid("idem", 808),
      );
      const secondGrant = createGrant(
        uid("grt", 809),
        GrantDecision.PROMPT,
        uid("idem", 810),
      );
      const spaceGrant = createGrant(
        uid("grt", 811),
        GrantDecision.DENY,
        uid("idem", 812),
        "profile.work/1",
        create(GrantScopeSchema, {
          scope: { case: "spaceUid", value: values.spaceUid },
        }),
      );

      const pageOne = anyUnpack(
        successPayload(connection.handleRequest(request(
          uid("req", 815),
          "spaces.v1.GrantService.ListGrants",
          ListGrantsRequestSchema,
          create(ListGrantsRequestSchema, { limit: 1 }),
        ))),
        ListGrantsResponseSchema,
      )!;
      expect(pageOne).toMatchObject({
        grants: [{ grantUid: firstGrant.grantUid }],
        asOfSeq: 3n,
      });
      expect(pageOne.nextCursor).toBeDefined();
      expect(pageOne.nextCursor).not.toContain(firstGrant.grantUid);
      const samePage = anyUnpack(
        successPayload(connection.handleRequest(request(
          uid("req", 828),
          "spaces.v1.GrantService.ListGrants",
          ListGrantsRequestSchema,
          create(ListGrantsRequestSchema, { limit: 1 }),
        ))),
        ListGrantsResponseSchema,
      )!;
      expect(samePage.grants).toEqual(pageOne.grants);
      expect(samePage.nextCursor).not.toBe(pageOne.nextCursor);
      const tamperedCursor = `${pageOne.nextCursor!.slice(0, -1)}${
        pageOne.nextCursor!.endsWith("A") ? "B" : "A"
      }`;
      const tampered = connection.handleRequest(request(
        uid("req", 829),
        "spaces.v1.GrantService.ListGrants",
        ListGrantsRequestSchema,
        create(ListGrantsRequestSchema, {
          limit: 1,
          cursor: tamperedCursor,
        }),
      ));
      expect(
        tampered.response.result.case === "error" &&
          tampered.response.result.value.code,
      ).toBe(ErrorCode.INVALID_ARGUMENT);

      createGrant(
        uid("grt", 816),
        GrantDecision.DENY,
        uid("idem", 817),
      );
      const pageTwo = anyUnpack(
        successPayload(connection.handleRequest(request(
          uid("req", 818),
          "spaces.v1.GrantService.ListGrants",
          ListGrantsRequestSchema,
          create(ListGrantsRequestSchema, {
            limit: 2,
            cursor: pageOne.nextCursor,
          }),
        ))),
        ListGrantsResponseSchema,
      )!;
      expect(pageTwo.asOfSeq).toBe(3n);
      expect(pageTwo.grants.map((grant) => grant.grantUid)).toEqual([
        secondGrant.grantUid,
        spaceGrant.grantUid,
      ]);
      expect(pageTwo.nextCursor).toBeUndefined();

      const scoped = anyUnpack(
        successPayload(connection.handleRequest(request(
          uid("req", 819),
          "spaces.v1.GrantService.ListGrants",
          ListGrantsRequestSchema,
          create(ListGrantsRequestSchema, {
            spaceUid: values.spaceUid,
          }),
        ))),
        ListGrantsResponseSchema,
      )!;
      expect(scoped.grants.map((grant) => grant.grantUid))
        .toEqual([spaceGrant.grantUid]);

      const changedFilter = connection.handleRequest(request(
        uid("req", 820),
        "spaces.v1.GrantService.ListGrants",
        ListGrantsRequestSchema,
        create(ListGrantsRequestSchema, {
          decisions: [GrantDecision.ALLOW],
          cursor: pageOne.nextCursor,
        }),
      ));
      expect(
        changedFilter.response.result.case === "error" &&
          changedFilter.response.result.value.code,
      ).toBe(ErrorCode.INVALID_ARGUMENT);

      const largeReason = "bounded Grant page ".repeat(30_000);
      for (const [offset, decision] of [
        [822, GrantDecision.ALLOW],
        [824, GrantDecision.PROMPT],
      ] as const) {
        values.repository.createGrantIdempotent(
          create(CreateGrantRequestSchema, {
            capability: "profile.work/1",
            level: GrantLevelValue.EXECUTE,
            decision,
            principalUid: actor.principalUid,
            participantUid: actor.participantUid,
            scope: create(GrantScopeSchema, {
              scope: { case: "spaceUid", value: values.spaceUid },
            }),
            reason: largeReason,
            idempotencyKey: uid("idem", offset + 1),
          }),
          uid("grt", offset),
          actor,
          FIXED_DATE,
        );
      }
      const frameShaped = anyUnpack(
        successPayload(connection.handleRequest(request(
          uid("req", 826),
          "spaces.v1.GrantService.ListGrants",
          ListGrantsRequestSchema,
          create(ListGrantsRequestSchema, {
            capability: "profile.work/1",
            limit: 3,
          }),
        ))),
        ListGrantsResponseSchema,
      )!;
      expect(frameShaped.grants).toHaveLength(2);
      expect(frameShaped.nextCursor).toBeDefined();

      const oversized = connection.handleRequest(request(
        uid("req", 827),
        "spaces.v1.GrantService.ListGrants",
        ListGrantsRequestSchema,
        create(ListGrantsRequestSchema, { limit: 1_001 }),
      ));
      expect(
        oversized.response.result.case === "error" &&
          oversized.response.result.value.code,
      ).toBe(ErrorCode.RESOURCE_EXHAUSTED);

  });

test("routes RevokeGrant through durable cutoff ownership before delivery", () => {
    const values = fixture(
      undefined,
      1,
      () => FIXED_DATE,
      false,
      true,
    );
    enableGrantCapability(values);
    let observedActor:
      Parameters<HostGrantRevocationController["revokeGrant"]>[1] |
        undefined;
    let deliveryCalls = 0;
    let adoptionCalls = 0;
    const controller: HostGrantRevocationController = {
      revokeGrant(input, actor) {
        observedActor = actor;
        return values.repository.revokeGrantIdempotent(
          input,
          actor,
          timestamp(5n),
          FIXED_DATE,
        );
      },
      adoptGrantRevocation() {
        adoptionCalls += 1;
      },
      adoptGrantExpiry() {},
      async deliverGrantExpiry() {
        return [];
      },
      async deliverGrantRevocation() {
        deliveryCalls += 1;
        return [];
      },
    };
    try {
      const { connection } = authenticate(
        {
          ...values.configuration,
          grantRevocationController: controller,
        },
        values.pair.privateKey,
      );
      connection.handleRequest(
        createSpaceRequest(uid("req", 831), "Grant revocation"),
      );
      const grantUid = uid("grt", 832);
      values.repository.createGrantIdempotent(
        create(CreateGrantRequestSchema, {
          capability: "test.grant/1",
          level: GrantLevelValue.READ,
          decision: GrantDecision.ALLOW,
          principalUid: values.principal.principalUid,
          participantUid: values.participant.participantUid,
          scope: create(GrantScopeSchema, {
            scope: { case: "hostWide", value: true },
          }),
          reason: "Router revoke test",
          idempotencyKey: uid("idem", 833),
        }),
        grantUid,
        {
          principalUid: values.principal.principalUid,
          participantUid: values.participant.participantUid,
        },
        FIXED_DATE,
      );
      const routed = connection.handleRequest(request(
        uid("req", 834),
        "spaces.v1.GrantService.RevokeGrant",
        RevokeGrantRequestSchema,
        create(RevokeGrantRequestSchema, {
          grantUid,
          idempotencyKey: uid("idem", 835),
        }),
      ));
      expect(anyUnpack(
        successPayload(routed),
        RevokeGrantResponseSchema,
      )?.grant).toMatchObject({
        grantUid,
        revokedByPrincipalUid: values.principal.principalUid,
      });
      expect(observedActor).toEqual({
        principalUid: values.principal.principalUid,
        participantUid: values.participant.participantUid,
      });
      expect(deliveryCalls).toBe(0);
      expect(adoptionCalls).toBe(1);
      routed.afterResponse?.();
      expect(deliveryCalls).toBe(1);
      expect(values.authorization.requests.at(-1)).toMatchObject({
        capability: "core.grants",
        level: GrantLevelValue.WRITE,
        scope: { hostWide: true },
      });
    } finally {
      values.repository.close();
    }
  });
});
