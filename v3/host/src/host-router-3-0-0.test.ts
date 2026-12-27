import { describe, expect, test } from "bun:test";
import {
  create,
} from "@bufbuild/protobuf";
import {
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  AutonomyState,
  SecurityProfileSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  GetHealthRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
import {
  GetAutonomySessionResponseSchema,
  ListAutonomySessionsResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
import {
  GetSecurityProfileRequestSchema,
  GetSecurityProfileResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import {
  MAXIMUM_AUTONOMY_SESSION_PAGE_CURSOR_TOKEN,
} from "./autonomy-session-page-cursor.ts";
import {
  createIncompleteGrantRouterForTesting,
} from "./host-router.ts";
import { autonomyAuthorityFixture } from "./host-router-autonomy-authority-helpers.ts";
import {
  FIXED_DATE,
  authenticate,
  databasePath,
  enableGrantCapability,
  fixture,
  request,
  successPayload,
  uid,
} from "./host-router-helpers.ts";

describe("DurableHostRouter", () => {
test("serves one canonical static security profile without Grant authorization", () => {
    const values = fixture(
      databasePath(),
      1,
      () => FIXED_DATE,
      false,
      true,
    );
    enableGrantCapability(values);
    try {
      const { connection } = authenticate(
        values.configuration,
        values.pair.privateKey,
      );
      const malformed = connection.handleRequest(request(
        uid("req", 854),
        "spaces.v1.GrantService.GetSecurityProfile",
        GetHealthRequestSchema,
        create(GetHealthRequestSchema),
      ));
      expect(
        malformed.response.result.case === "error" &&
          malformed.response.result.value.code,
      ).toBe(ErrorCode.INVALID_ARGUMENT);
      expect(values.authorization.requests).toEqual([]);

      const first = anyUnpack(
        successPayload(connection.handleRequest(request(
          uid("req", 855),
          "spaces.v1.GrantService.GetSecurityProfile",
          GetSecurityProfileRequestSchema,
          create(GetSecurityProfileRequestSchema),
        ))),
        GetSecurityProfileResponseSchema,
      )!;
      expect(first.profile).toMatchObject({
        profileRef: "sandboxed",
        displayName: "Sandboxed",
        sandboxRequired: true,
      });
      first.profile!.displayName = "mutated";
      first.profile!.hardBlockedCapabilities.push("host.shell/1");

      const second = anyUnpack(
        successPayload(connection.handleRequest(request(
          uid("req", 856),
          "spaces.v1.GrantService.GetSecurityProfile",
          GetSecurityProfileRequestSchema,
          create(GetSecurityProfileRequestSchema),
        ))),
        GetSecurityProfileResponseSchema,
      )!;
      expect(second.profile).toMatchObject({
        profileRef: "sandboxed",
        displayName: "Sandboxed",
        sandboxRequired: true,
        hardBlockedCapabilities: [],
      });
      expect(values.authorization.requests).toEqual([]);
      expect(
        values.repository.grantAuditStreamBoundary(
          values.configuration.serverHello.hostUid,
        ).lastSequence,
      ).toBe(0n);
    } finally {
      values.repository.close();
    }
  });

test("rejects an advertised security profile that cannot fit one response frame", () => {
    const values = fixture(
      databasePath(),
      1,
      () => FIXED_DATE,
      false,
      true,
    );
    enableGrantCapability(values);
    try {
      Object.defineProperty(values.repository, "grantSecurityProfile", {
        value: () =>
          create(SecurityProfileSchema, {
            profileRef: "oversized",
            displayName: "Oversized",
            platformSecurityRefs: Array.from(
              { length: 50_000 },
              (_, index) => `platform.security.${index.toString().padStart(8, "0")}`,
            ),
          }),
      });
      expect(() =>
        createIncompleteGrantRouterForTesting(values.configuration)
      ).toThrow("security profile exceeds the negotiated frame limit");
    } finally {
      values.repository.close();
    }
  });

test("serves privacy-shaped current and snapshot-stable AutonomySession reads", () => {
    const values = autonomyAuthorityFixture();
    try {
      const firstUid = values.startSession();
      const secondUid = values.startSession();
      values.endSession(secondUid);
      values.grantCallerRead("spaceUid");

      const malformedBefore = values.authorization.requests.length;
      const malformed = values.connection.handleRequest(request(
        uid("req", 905),
        "spaces.v1.AutonomyService.ListAutonomySessions",
        GetHealthRequestSchema,
        create(GetHealthRequestSchema),
      ));
      expect(malformed.response.result.case === "error" &&
        malformed.response.result.value.code).toBe(ErrorCode.INVALID_ARGUMENT);
      expect(values.authorization.requests).toHaveLength(malformedBefore);

      const point = anyUnpack(
        successPayload(values.get(secondUid)),
        GetAutonomySessionResponseSchema,
      )!.session!;
      expect(point).toMatchObject({
        autonomySessionUid: secondUid,
        state: AutonomyState.REVOKED,
      });
      expect(point.missionSummary).toContain("bounded conversation mission");

      const pageOne = anyUnpack(
        successPayload(values.list({
          spaceUid: values.spaceUid,
          delegatePrincipalUid: values.delegatePrincipalUid,
          states: [AutonomyState.REVOKED, AutonomyState.ACTIVE],
          limit: 1,
        })),
        ListAutonomySessionsResponseSchema,
      )!;
      expect(pageOne.sessions.map(({ autonomySessionUid }) => autonomySessionUid))
        .toEqual([firstUid]);
      expect(pageOne.asOfSeq).toBeGreaterThan(0n);
      expect(pageOne.nextCursor).toBeDefined();
      expect(pageOne.nextCursor).not.toContain(firstUid);
      expect(pageOne.nextCursor).toHaveLength(
        MAXIMUM_AUTONOMY_SESSION_PAGE_CURSOR_TOKEN.length,
      );

      const pageTwo = anyUnpack(
        successPayload(values.list({
          spaceUid: values.spaceUid,
          delegatePrincipalUid: values.delegatePrincipalUid,
          states: [AutonomyState.ACTIVE, AutonomyState.REVOKED],
          cursor: pageOne.nextCursor!,
        })),
        ListAutonomySessionsResponseSchema,
      )!;
      expect(pageTwo.sessions.map(({ autonomySessionUid }) => autonomySessionUid))
        .toEqual([secondUid]);
      expect(pageTwo.asOfSeq).toBe(pageOne.asOfSeq);
      expect(pageTwo.nextCursor).toBeUndefined();

      values.revokeCallerRead();
      const deniedContinuation = values.list({
        spaceUid: values.spaceUid,
        delegatePrincipalUid: values.delegatePrincipalUid,
        states: [AutonomyState.ACTIVE, AutonomyState.REVOKED],
        cursor: pageOne.nextCursor!,
      });
      expect(deniedContinuation.response.result.case === "error" &&
        deniedContinuation.response.result.value.code).toBe(ErrorCode.PERMISSION_DENIED);

      const changedFilter = values.list({
        spaceUid: values.spaceUid,
        delegatePrincipalUid: values.delegatePrincipalUid,
        states: [AutonomyState.REVOKED],
        cursor: pageOne.nextCursor!,
      });
      expect(changedFilter.response.result.case === "error" &&
        changedFilter.response.result.value.code).toBe(ErrorCode.INVALID_ARGUMENT);

      const autonomyTamperedCursor = pageOne.nextCursor!.slice(0, -1) +
        (pageOne.nextCursor!.endsWith("A") ? "B" : "A");
      const autonomyTampered = values.list({
        spaceUid: values.spaceUid,
        delegatePrincipalUid: values.delegatePrincipalUid,
        states: [AutonomyState.REVOKED, AutonomyState.ACTIVE],
        cursor: autonomyTamperedCursor,
      });
      expect(autonomyTampered.response.result.case === "error" &&
        autonomyTampered.response.result.value.code).toBe(ErrorCode.INVALID_ARGUMENT);

      const duplicateStates = values.list({
        states: [AutonomyState.ACTIVE, AutonomyState.ACTIVE],
      });
      expect(duplicateStates.response.result.case === "error" &&
        duplicateStates.response.result.value.code).toBe(ErrorCode.INVALID_ARGUMENT);
      const overLimit = values.list({ limit: 1_001 });
      expect(overLimit.response.result.case === "error" &&
        overLimit.response.result.value.code).toBe(ErrorCode.RESOURCE_EXHAUSTED);

      values.revokeCallerRead();
      const hidden = values.get(secondUid);
      const absent = values.get(firstUid);
      expect(hidden.response.result.case === "error" &&
        hidden.response.result.value.code).toBe(ErrorCode.NOT_FOUND);
      expect(absent.response.result).toEqual(hidden.response.result);

      values.grantCallerRead("hostWide");
      const hostWide = anyUnpack(
        successPayload(values.list({
          delegatePrincipalUid: values.delegatePrincipalUid,
          limit: 1,
        })),
        ListAutonomySessionsResponseSchema,
      )!;
      expect(hostWide.sessions).toHaveLength(1);
      expect(hostWide.sessions[0]?.autonomySessionUid).toBe(firstUid);
      expect(hostWide.nextCursor).toBeDefined();
      const hostWideContinuation = anyUnpack(
        successPayload(values.list({
          delegatePrincipalUid: values.delegatePrincipalUid,
          cursor: hostWide.nextCursor!,
        })),
        ListAutonomySessionsResponseSchema,
      )!;
      expect(hostWideContinuation.sessions.map(({ autonomySessionUid }) =>
        autonomySessionUid)).toEqual([secondUid]);
      expect(hostWideContinuation.asOfSeq).toBe(hostWide.asOfSeq);
      expect(hostWideContinuation.nextCursor).toBeUndefined();
    } finally {
      values.connection.close();
    }
  });
});
