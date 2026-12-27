import { describe, expect, test } from "bun:test";
import {
  create,
} from "@bufbuild/protobuf";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  GetHealthRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
import {
  authenticate,
  fixture,
  request,
  uid,
} from "./host-router-helpers.ts";

describe("DurableHostRouter", () => {
test("rejects Grant reads before payload parsing when core.grants/1 was not granted", () => {
    const values = fixture();
    try {
      const { connection } = authenticate(
        values.configuration,
        values.pair.privateKey,
      );
      const result = connection.handleRequest(request(
        uid("req", 805),
        "spaces.v1.GrantService.GetGrant",
        GetHealthRequestSchema,
        create(GetHealthRequestSchema),
      ));
      expect(
        result.response.result.case === "error" &&
          result.response.result.value.code,
      ).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
      expect(values.authorization.requests).toEqual([]);
      const revoke = connection.handleRequest(request(
        uid("req", 804),
        "spaces.v1.GrantService.RevokeGrant",
        GetHealthRequestSchema,
        create(GetHealthRequestSchema),
      ));
      expect(
        revoke.response.result.case === "error" &&
          revoke.response.result.value.code,
      ).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
      const createResult = connection.handleRequest(request(
        uid("req", 803),
        "spaces.v1.GrantService.CreateGrant",
        GetHealthRequestSchema,
        create(GetHealthRequestSchema),
      ));
      expect(
        createResult.response.result.case === "error" &&
          createResult.response.result.value.code,
      ).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
      const profile = connection.handleRequest(request(
        uid("req", 802),
        "spaces.v1.GrantService.GetSecurityProfile",
        GetHealthRequestSchema,
        create(GetHealthRequestSchema),
      ));
      expect(
        profile.response.result.case === "error" &&
          profile.response.result.value.code,
      ).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
      const autonomyPoint = connection.handleRequest(request(
        uid("req", 801),
        "spaces.v1.AutonomyService.GetAutonomySession",
        GetHealthRequestSchema,
        create(GetHealthRequestSchema),
      ));
      expect(
        autonomyPoint.response.result.case === "error" &&
          autonomyPoint.response.result.value.code,
      ).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
      const autonomyPage = connection.handleRequest(request(
        uid("req", 800),
        "spaces.v1.AutonomyService.ListAutonomySessions",
        GetHealthRequestSchema,
        create(GetHealthRequestSchema),
      ));
      expect(
        autonomyPage.response.result.case === "error" &&
          autonomyPage.response.result.value.code,
      ).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
      const autonomyStop = connection.handleRequest(request(
        uid("req", 798),
        "spaces.v1.AutonomyService.RevokeAutonomySession",
        GetHealthRequestSchema,
        create(GetHealthRequestSchema),
      ));
      expect(
        autonomyStop.response.result.case === "error" &&
          autonomyStop.response.result.value.code,
      ).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
      for (const [offset, method] of [
        [797, "spaces.v1.PrincipalService.GetPrincipal"],
        [796, "spaces.v1.PrincipalService.ListPrincipals"],
      ] as const) {
        const principalRead = connection.handleRequest(request(
          uid("req", offset),
          method,
          GetHealthRequestSchema,
          create(GetHealthRequestSchema),
        ));
        expect(
          principalRead.response.result.case === "error" &&
            principalRead.response.result.value.code,
        ).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
      }
      const auditPage = connection.handleRequest(request(
        uid("req", 799),
        "spaces.v1.GrantService.ListGrantAudit",
        GetHealthRequestSchema,
        create(GetHealthRequestSchema),
      ));
      expect(
        auditPage.response.result.case === "error" &&
          auditPage.response.result.value.code,
      ).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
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
});
