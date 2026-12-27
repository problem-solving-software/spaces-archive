import { afterEach, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { anyUnpack } from "@bufbuild/protobuf/wkt";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  GetPrincipalRequestSchema, GetPrincipalResponseSchema, ListPrincipalsRequestSchema,
  ListPrincipalsResponseSchema, PrincipalLifecycleState, type ListPrincipalsRequest,
} from "../../sdk/ts/src/gen/spaces/v1/principal_service_pb.ts";
import { PrincipalKind } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { publicSigningKeyFingerprint } from "../../sdk/ts/src/session-auth.ts";
import { signingPair } from "./durable-host-security-helpers.ts";
import { grantAuthorityFixture, grantAuthorityClosers } from "./host-router-grant-authority-helpers.ts";
import { decodePrincipalCursor, encodePrincipalCursor } from "./host-router-helpers-principal.ts";
import { request, successPayload, uid } from "./host-router-helpers.ts";

afterEach(() => { for (const close of grantAuthorityClosers.splice(0).reverse()) close(); });

function fixture() {
  const f = grantAuthorityFixture(false, false, {
    adoptGrantExpiry() {}, async deliverGrantExpiry() { return []; },
  });
  let next = 40_000;
  const list = (input: Partial<Omit<ListPrincipalsRequest, "$typeName">> = {}) => f.connection.handleRequest(request(
    uid("req", next++), "spaces.v1.PrincipalService.ListPrincipals", ListPrincipalsRequestSchema,
    create(ListPrincipalsRequestSchema, input),
  ));
  const get = () => anyUnpack(successPayload(f.connection.handleRequest(request(
    uid("req", next++), "spaces.v1.PrincipalService.GetPrincipal", GetPrincipalRequestSchema,
    create(GetPrincipalRequestSchema, { principalUid: f.hosted.principalUid }),
  ))), GetPrincipalResponseSchema)!.principal!;
  return { ...f, list, get };
}

test("Principal continuation returns current added and removed keys beyond its mirror snapshot", () => {
  const f = fixture();
  const first = anyUnpack(successPayload(f.list({ limit: 1 })), ListPrincipalsResponseSchema)!;
  expect(first.principals[0]!.principalUid).toBe(f.ownerActor.principalUid);
  expect(first.nextCursor).toBeDefined();
  const head = f.repository.principalAuthorizationMirrorHead();
  const pair = signingPair();
  f.security.addPrincipalAuthenticationKey(f.hosted.principalUid, pair.publicKey, { authorizationReference: "approved" });
  const added = f.get();
  expect(added.keys).toHaveLength(1);
  expect(added.keys[0]!.removedAt).toBeUndefined();
  const second = anyUnpack(successPayload(f.list({ cursor: first.nextCursor, limit: 1 })), ListPrincipalsResponseSchema)!;
  expect(second.principals).toEqual([added]);
  expect(second.nextCursor).toBeUndefined();
  expect(f.repository.principalAuthorizationMirrorHead()).toEqual(head);
  f.security.removePrincipalAuthenticationKey(Buffer.from(publicSigningKeyFingerprint(pair.publicKey)).toString("hex"), { authorizationReference: "approved" });
  const removed = f.get();
  expect(removed.keys[0]!.removedAt).toBeDefined();
  const current = anyUnpack(successPayload(f.list({ kinds: [PrincipalKind.HOSTED_AGENT] })), ListPrincipalsResponseSchema)!;
  expect(current.principals).toEqual([removed]);
  expect(f.repository.principalAuthorizationMirrorHead()).toEqual(head);
});

test("Principal stable-key continuation reflects current lifecycle without an audit snapshot", () => {
  const f = fixture();
  const first = anyUnpack(successPayload(f.list({ limit: 1 })), ListPrincipalsResponseSchema)!;
  f.security.disablePrincipal(f.hosted.principalUid, { authorizationReference: "approved" });
  const second = anyUnpack(successPayload(f.list({ limit: 1, cursor: first.nextCursor })), ListPrincipalsResponseSchema)!;
  expect(second.principals.map((principal) => principal.principalUid)).toEqual([f.hosted.principalUid]);
  expect(second.principals[0]!.disabledAt).toBeDefined();
  expect("asOfSeq" in second).toBe(false);
  expect(second.nextCursor).toBeUndefined();
  const active = anyUnpack(successPayload(f.list({
    kinds: [PrincipalKind.HUMAN, PrincipalKind.HOSTED_AGENT], states: [PrincipalLifecycleState.ACTIVE],
  })), ListPrincipalsResponseSchema)!;
  expect(active.principals.map((principal) => principal.principalUid)).toEqual([f.ownerActor.principalUid]);
  const disabled = anyUnpack(successPayload(f.list({
    kinds: [PrincipalKind.HOSTED_AGENT], states: [PrincipalLifecycleState.ACTIVE, PrincipalLifecycleState.DISABLED],
  })), ListPrincipalsResponseSchema)!;
  expect(disabled.principals.map((principal) => principal.principalUid)).toEqual([f.hosted.principalUid]);
});

test("Principal cursor binds caller, revision and normalized filters before enforcement effects", () => {
  const f = fixture();
  const first = anyUnpack(successPayload(f.list({ limit: 1 })), ListPrincipalsResponseSchema)!;
  const token = first.nextCursor!;
  const cursor = decodePrincipalCursor(f.configuration.cursorKey, token);
  if (cursor instanceof Error) throw cursor;
  expect(token).not.toContain(f.ownerActor.principalUid);
  for (const input of [
    { cursor: encodePrincipalCursor(f.configuration.cursorKey, { ...cursor, p: f.hosted.principalUid }) },
    { cursor: encodePrincipalCursor(f.configuration.cursorKey, { ...cursor, r: cursor.r + 1 }) },
    { cursor: `${token[0] === "A" ? "B" : "A"}${token.slice(1)}` },
    { cursor: token, kinds: [PrincipalKind.HUMAN] },
  ]) {
    const before = f.rows();
    const result = f.list(input);
    expect(result.response.result.case === "error" && result.response.result.value.code).toBe(ErrorCode.INVALID_ARGUMENT);
    expect(f.rows()).toBe(before);
  }
});
