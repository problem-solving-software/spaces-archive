import { expect, test } from "bun:test";
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fromBinary, toBinary } from "@bufbuild/protobuf";
import { ContextManifestSchema, ExecutionLeaseSchema } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { RequestAgentTurnAskRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";

test("spec 05 canonical manifest digest and Ed25519 lease signature", () => {
  const fixture = JSON.parse(readFileSync(join(import.meta.dir, "../fixtures/v1/execution-lease.json"), "utf8"));
  const manifest = fixture.context_manifest; const lease = fixture.execution_lease;
  const manifestBytes = Buffer.from(manifest.canonical_binary_with_digest_hex, "hex");
  expect(toBinary(ContextManifestSchema, fromBinary(ContextManifestSchema, manifestBytes))).toEqual(manifestBytes);
  expect(createHash("sha256").update(Buffer.from(manifest.cleared_binary_hex, "hex")).digest("hex")).toBe(manifest.canonical_sha256_hex);
  const cleared = Buffer.from(lease.cleared_signature_binary_hex, "hex");
  expect(toBinary(ExecutionLeaseSchema, fromBinary(ExecutionLeaseSchema, cleared))).toEqual(cleared);
  const payload = Buffer.concat([Buffer.from("spaces.v1/execution-lease\0"), cleared]);
  expect(payload.toString("hex")).toBe(lease.signing_payload_hex);
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(lease.test_only_ed25519_public_key_hex, "hex")]);
  const key = createPublicKey({ key: spki, format: "der", type: "spki" });
  expect(verify(null, payload, key, Buffer.from(lease.signature_hex, "hex"))).toBe(true);
  const changed = Buffer.from(payload); changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
  expect(verify(null, changed, key, Buffer.from(lease.signature_hex, "hex"))).toBe(false);
});

test("spec 05 canonical Worker Ask request preserves content-only mediation", () => {
  const fixture = JSON.parse(
    readFileSync(
      join(import.meta.dir, "../fixtures/v1/worker-ask.json"),
      "utf8",
    ),
  );
  const bytes = Buffer.from(
    fixture.request_agent_turn_ask.binary_hex,
    "hex",
  );
  const request = fromBinary(RequestAgentTurnAskRequestSchema, bytes);
  expect(request.$typeName).toBe(fixture.request_agent_turn_ask.type);
  expect(request.executionLeaseUid).toBe("exl_test");
  expect(request.acknowledgedProgressSeq).toBe(7n);
  expect(request.intent?.prompt).toBe("Choose a path");
  expect(request.intent?.options.map((option) => option.optionKey))
    .toEqual(["continue"]);
  expect(request.idempotencyKey).toBe("worker-ask-1");
  expect(toBinary(RequestAgentTurnAskRequestSchema, request)).toEqual(bytes);
});
