import { afterEach, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { GrantAuditKind } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ListGrantAuditRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  grantAuthorityFixture,
  grantAuthorityClosers,
} from "./host-router-grant-authority-helpers.ts";
import { request, uid } from "./host-router-helpers.ts";

afterEach(() => {
  for (const close of grantAuthorityClosers.splice(0).reverse()) close();
});

test("ListGrantAudit rejects duplicate and unspecified kinds before authority access", () => {
  const f = grantAuthorityFixture(true, false, {
    adoptGrantExpiry() {},
    async deliverGrantExpiry() {
      return [];
    },
  });
  for (const kinds of [
    [GrantAuditKind.EVALUATION_DENIED, GrantAuditKind.EVALUATION_DENIED],
    [GrantAuditKind.UNSPECIFIED],
  ]) {
    const before = f.rows();
    const result = f.connection.handleRequest(
      request(
        uid("req", 91_000 + kinds.length),
        "spaces.v1.GrantService.ListGrantAudit",
        ListGrantAuditRequestSchema,
        create(ListGrantAuditRequestSchema, { kinds }),
      ),
    );
    expect(
      result.response.result.case === "error" &&
        result.response.result.value.code,
    ).toBe(ErrorCode.INVALID_ARGUMENT);
    expect(f.rows()).toBe(before);
  }
  const beforeLimit = f.rows();
  const overLimit = f.connection.handleRequest(
    request(
      uid("req", 91_003),
      "spaces.v1.GrantService.ListGrantAudit",
      ListGrantAuditRequestSchema,
      create(ListGrantAuditRequestSchema, { limit: 1001 }),
    ),
  );
  expect(
    overLimit.response.result.case === "error" &&
      overLimit.response.result.value.code,
  ).toBe(ErrorCode.RESOURCE_EXHAUSTED);
  expect(f.rows()).toBe(beforeLimit);
});
