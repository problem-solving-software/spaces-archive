import { afterEach, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  GrantDecision,
  GrantLevel,
  GrantScopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { CreateGrantRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { uid } from "./host-router-helpers.ts";
import {
  autonomyAuthorityClosers as closers,
  autonomyAuthorityFixture,
} from "./host-router-autonomy-authority-helpers.ts";

/**
 * Spec 07 lines 459-460: expiry cutoffs committed by a read are adopted before the response and
 * delivered after handoff, even when rendering the response fails after the commit. These two
 * tests poison a proto field so the failure happens strictly during rendering, and prove that the
 * error response still carries the delivery callback (RED on e0d9e6e, GREEN on 3e18b84).
 */
afterEach(() => {
  for (const close of closers.splice(0).reverse()) close();
});

/** A row whose proto field throws only while the response is rendered, strictly after commit. */
const poison = <T extends object>(value: T): T =>
  Object.defineProperty({ ...value }, "missionSummary", {
    get(): never {
      throw new Error("presentation fault");
    },
    enumerable: true,
    configurable: true,
  });

function expiringFixture() {
  const f = autonomyAuthorityFixture();
  const sessionUid = f.startSession();
  f.grantCallerRead("hostWide");
  const due = new Date(f.clock().getTime() + 2_000);
  f.coordinator.createGrant(
    create(CreateGrantRequestSchema, {
      ...f.ownerActor,
      capability: "core.grants/1",
      level: GrantLevel.READ,
      decision: GrantDecision.ALLOW,
      scope: create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }),
      expiresAt: create(TimestampSchema, { seconds: BigInt(due.getTime() / 1_000) }),
      reason: "rendering failure delivery",
      idempotencyKey: uid("idem", 39_530),
    }),
    f.ownerActor,
    () => uid("grt", 39_531),
  );
  f.setClock(due);
  return { f, sessionUid };
}

test("GetAutonomySession rendering failure after commit retains expiry delivery", async () => {
  const { f, sessionUid } = expiringFixture();
  const original = f.coordinator.getAutonomySessionEnforced.bind(f.coordinator);
  f.coordinator.getAutonomySessionEnforced = (target, actor) => {
    const outcome = original(target, actor);
    return outcome.case === "found" ? { ...outcome, session: poison(outcome.session) } : outcome;
  };
  const result = f.get(sessionUid);
  expect(result.response.result.case === "error" && result.response.result.value.code)
    .toBe(ErrorCode.INTERNAL);
  expect(result.response.result.case === "error" && result.response.result.value.message)
    .toBe("AutonomySession read failed");
  expect(f.expiryDeliveries.length).toBe(0);
  expect(result.afterResponse).toBeDefined();
  await result.afterResponse!();
  expect(f.expiryDeliveries.length).toBe(1);
});

test("ListAutonomySessions rendering failure after commit retains expiry delivery", async () => {
  const { f } = expiringFixture();
  const original = f.coordinator.listAutonomySessionsEnforced.bind(f.coordinator);
  f.coordinator.listAutonomySessionsEnforced = (query, actor) => {
    const outcome = original(query, actor);
    return outcome.case === "page"
      ? { ...outcome, page: { ...outcome.page, sessions: outcome.page.sessions.map(poison) } }
      : outcome;
  };
  const result = f.list();
  expect(result.response.result.case === "error" && result.response.result.value.code)
    .toBe(ErrorCode.INTERNAL);
  expect(result.response.result.case === "error" && result.response.result.value.message)
    .toBe("AutonomySession list failed");
  expect(f.expiryDeliveries.length).toBe(0);
  expect(result.afterResponse).toBeDefined();
  await result.afterResponse!();
  expect(f.expiryDeliveries.length).toBe(1);
});
