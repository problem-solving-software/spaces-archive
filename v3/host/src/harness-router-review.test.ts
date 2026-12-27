import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";

import {
  ProbeHarnessRequestSchema,
  SetHarnessAccountSourceRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/harness_service_pb.ts";
import { routeHarnessAsync, type HarnessRoutingService } from "./harness-router-delegate.ts";
import { HarnessServiceRuntimeError } from "./harness-service-runtime.ts";
import type { AuthenticatedSession } from "./host-router.ts";
import { request, uid } from "./host-router-helpers.ts";

test("operation-22 exhaustion routes a bounded retryable retry-after", async () => {
  const unavailable = async () => {
    throw new HarnessServiceRuntimeError(
      "RESOURCE_EXHAUSTED",
      "account probe launch limit exhausted",
      3_210,
    );
  };
  const service = {
    isRecovered: () => true,
    listHarnesses: () => { throw new Error("not exercised"); },
    probeHarness: unavailable,
    beginHarnessAuthentication: unavailable,
    cancelHarnessAuthentication: unavailable,
  } as unknown as HarnessRoutingService;
  const session = {
    sessionUid: "ses_0198f400-0000-7000-8000-000000000001",
    principal: { principalUid: "prn_0198f400-0000-7000-8000-000000000002" },
  } as AuthenticatedSession;
  const routed = await routeHarnessAsync(service, session, request(
    uid("req", 996),
    "spaces.v1.HarnessService.ProbeHarness",
    ProbeHarnessRequestSchema,
    create(ProbeHarnessRequestSchema, { harnessRef: "openai.codex-app-server" }),
  ));
  const result = routed.response.result;
  if (result.case !== "error") throw new Error("expected routed error");
  expect(result.value.retryable).toBe(true);
  expect(result.value.retryAfter?.seconds).toBe(3n);
  expect(result.value.retryAfter?.nanos).toBe(210_000_000);
  expect(result.value.details).toHaveLength(0);
});

test("account source route refuses a non-owner before provider dispatch", async () => {
  let dispatched = false;
  const service = {
    isRecovered: () => true,
    listHarnesses: () => { throw new Error("not exercised"); },
    probeHarness: async () => { throw new Error("not exercised"); },
    beginHarnessAuthentication: async () => { throw new Error("not exercised"); },
    cancelHarnessAuthentication: async () => { throw new Error("not exercised"); },
    setHarnessAccountSource: async () => { dispatched = true; throw new Error("not exercised"); },
  } as unknown as HarnessRoutingService;
  const session = {
    sessionUid: "ses_0198f400-0000-7000-8000-000000000001",
    principal: { principalUid: "prn_0198f400-0000-7000-8000-000000000002", localOwner: false },
    participant: { principalUid: "prn_0198f400-0000-7000-8000-000000000002" },
  } as AuthenticatedSession;
  const routed = await routeHarnessAsync(service, session, request(
    uid("req", 997),
    "spaces.v1.HarnessService.SetHarnessAccountSource",
    SetHarnessAccountSourceRequestSchema,
    create(SetHarnessAccountSourceRequestSchema, {
      harnessRef: "openai.codex-app-server",
      accountSourceRef: "spaces.provider-state.codex.local-user.v1",
      idempotencyKey: "source-1",
    }),
  ));
  const result = routed.response.result;
  if (result.case !== "error") throw new Error("expected routed error");
  expect(result.value.code).toBe(ErrorCode.PERMISSION_DENIED);
  expect(dispatched).toBe(false);
});
