import { expect } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { anyPack, anyUnpack } from "@bufbuild/protobuf/wkt";
import { sign } from "node:crypto";
import { CapabilityRequestSchema, SessionAuthTranscriptSchema, type PublicSigningKey } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { CreateExecutionGrantRequestSchema, CreateExecutionGrantResponseSchema, GetExecutionGrantRequestSchema, GetExecutionGrantResponseSchema, ListExecutionGrantsRequestSchema, ListExecutionGrantsResponseSchema, RevokeExecutionGrantRequestSchema, RevokeExecutionGrantResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/harness_permission_service_pb.ts";
import { sessionAuthSigningMaterial } from "../../sdk/ts/src/session-auth.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { gate3aTestPrivateKey } from "../../shared/ts/gate3a-test-key.ts";
import { FrameInbox, encodeFrame, request, close } from "./gate3a-client.ts";
import { signedTransportClientHello } from "./transport-test-fixture.ts";

/** Uses the native runtime's real socket, repository and recovered authorization owners. */
export async function verifyNativeHarnessPermissionJourney(url: string, ownerKey: PublicSigningKey, offered: boolean): Promise<void> {
  const socket = new WebSocket(url, "spaces.v1");
  const inbox = new FrameInbox(socket);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("native permission socket failed")), { once: true });
  });
  try {
    const frame = await inbox.next("native permission ServerHello");
    if (frame.kind.case !== "serverHello") throw new Error("missing ServerHello");
    const serverHello = frame.kind.value;
    expect(serverHello.capabilities.some(cap => cap.name === "profile.harness.permissions")).toBe(offered);
    expect(serverHello.capabilities.some(cap => cap.name === "core.grants")).toBe(false);
    const hello = signedTransportClientHello(serverHello, gate3aTestPrivateKey, undefined, { principalPublicKey: ownerKey, includeBinary: false });
    hello.requestedCapabilities.push(create(CapabilityRequestSchema, { name: "profile.harness.permissions", version: 1 }));
    const proof = hello.auth!.credential;
    if (proof.case !== "keyProof") throw new Error("missing owner proof");
    proof.value.signature = new Uint8Array(sign(null, sessionAuthSigningMaterial(create(SessionAuthTranscriptSchema, { serverHello, clientHello: hello })).signingPayload, gate3aTestPrivateKey));
    socket.send(encodeFrame({ case: "clientHello", value: hello }));
    expect((await inbox.next("native permission Welcome")).kind.case).toBe("welcome");
    const list = () => request(socket, inbox, "spaces.v1.HarnessPermissionService.ListExecutionGrants", anyPack(ListExecutionGrantsRequestSchema, create(ListExecutionGrantsRequestSchema)));
    if (!offered) {
      await expect(list()).rejects.toThrow(`(${ErrorCode.CAPABILITY_UNAVAILABLE}:`);
      return;
    }
    expect(anyUnpack(await list(), ListExecutionGrantsResponseSchema)?.grants).toEqual([]);
    const created = anyUnpack(await request(socket, inbox, "spaces.v1.HarnessPermissionService.CreateExecutionGrant", anyPack(CreateExecutionGrantRequestSchema, create(CreateExecutionGrantRequestSchema, { idempotencyKey: "native-permission-review", reason: "Explicit native owner review" }))), CreateExecutionGrantResponseSchema)?.grant;
    expect(created).toBeDefined();
    const grantUid = created!.grantUid;
    const got = anyUnpack(await request(socket, inbox, "spaces.v1.HarnessPermissionService.GetExecutionGrant", anyPack(GetExecutionGrantRequestSchema, create(GetExecutionGrantRequestSchema, { grantUid }))), GetExecutionGrantResponseSchema)?.grant;
    expect(got).toEqual(created);
    const revoked = anyUnpack(await request(socket, inbox, "spaces.v1.HarnessPermissionService.RevokeExecutionGrant", anyPack(RevokeExecutionGrantRequestSchema, create(RevokeExecutionGrantRequestSchema, { grantUid, idempotencyKey: "native-permission-revoke" }))), RevokeExecutionGrantResponseSchema)?.grant;
    expect(revoked?.revokedAt).toBeDefined();
    expect(anyUnpack(await list(), ListExecutionGrantsResponseSchema)?.grants).toEqual([revoked!]);
  } finally { await close(socket); }
}
