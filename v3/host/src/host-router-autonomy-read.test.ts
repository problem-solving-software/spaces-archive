import { afterEach, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import {
  GetAutonomySessionRequestSchema,
  ListAutonomySessionsRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
import { AutonomyState } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { grantAuthorityClosers, grantAuthorityFixture } from "./host-router-grant-authority-helpers.ts";
import { request, uid } from "./host-router-helpers.ts";

afterEach(() => { for (const close of grantAuthorityClosers.splice(0).reverse()) close(); });

function expiryFixture() {
  const effects: string[] = [];
  const fixture = grantAuthorityFixture(false, false, {
    adoptGrantExpiry: () => { effects.push("adopt"); },
    deliverGrantExpiry: async () => { effects.push("deliver"); return []; },
  });
  let sequence = 90_000;
  return {
    ...fixture,
    effects,
    get(uidValue = uid("aut", 90_001)) {
      return fixture.connection.handleRequest(request(uid("req", sequence++), "spaces.v1.AutonomyService.GetAutonomySession", GetAutonomySessionRequestSchema, create(GetAutonomySessionRequestSchema, { autonomySessionUid: uidValue })));
    },
    list(requestValue = create(ListAutonomySessionsRequestSchema)) {
      return fixture.connection.handleRequest(request(uid("req", sequence++), "spaces.v1.AutonomyService.ListAutonomySessions", ListAutonomySessionsRequestSchema, requestValue));
    },
  };
}

test("GetAutonomySession returns NOT_FOUND for a missing target after the durable read gate", () => {
  const f = expiryFixture();
  const result = f.get();
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("missing target was returned");
  expect(result.response.result.value.code).toBe(ErrorCode.NOT_FOUND);
  expect(f.effects).toEqual([]);
});

test("GetAutonomySession fails closed when the coordinator or expiry owner is absent", () => {
  const f = grantAuthorityFixture();
  const result = f.connection.handleRequest(request(uid("req", 90_010), "spaces.v1.AutonomyService.GetAutonomySession", GetAutonomySessionRequestSchema, create(GetAutonomySessionRequestSchema, { autonomySessionUid: uid("aut", 90_011) })));
  expect(result.response.result.case).toBe("error");
  if (result.response.result.case !== "error") throw new Error("incomplete runtime admitted");
  expect(result.response.result.value.code).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
});

test("ListAutonomySessions rejects UNSPECIFIED and duplicate states", () => {
  const f = expiryFixture();
  for (const states of [[AutonomyState.UNSPECIFIED], [AutonomyState.ACTIVE, AutonomyState.ACTIVE]]) {
    const result = f.list(create(ListAutonomySessionsRequestSchema, { states }));
    expect(result.response.result.case).toBe("error");
    if (result.response.result.case !== "error") throw new Error("invalid filters admitted");
    expect(result.response.result.value.code).toBe(ErrorCode.INVALID_ARGUMENT);
  }
});

test("ListAutonomySessions empty states uses the concrete state set", () => {
  const f = expiryFixture();
  const result = f.list();
  expect(result.response.result.case).toBe("payload");
  expect(f.effects).toEqual(["adopt"]);
});
