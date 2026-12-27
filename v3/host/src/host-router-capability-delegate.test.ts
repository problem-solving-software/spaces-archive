import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { EmptySchema } from "@bufbuild/protobuf/wkt";

import { spacesV1ServiceDescriptors } from "../../sdk/ts/src/index.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  HOST_METHOD_CAPABILITY_POLICY,
  assertHostMethodCapabilityPolicy,
  dispositionForHostMethod,
  type HostMethodCapabilityDisposition,
} from "./host-method-capability-policy.ts";
import { capabilityDenialForHostMethod } from "./host-router-capability-delegate.ts";
import {
  authenticate,
  fixture,
  request,
  uid,
} from "./host-router-helpers.ts";

const generatedMethods = spacesV1ServiceDescriptors.flatMap((service) =>
  service.methods.map((method) => `${service.typeName}.${method.name}`)
);

const capability = (
  name: string,
): HostMethodCapabilityDisposition => ["capability", name, 1];

const mandatoryCapabilityMethods = new Map<string, readonly string[]>([
  ["core.health", [
    "spaces.v1.HealthService.GetHealth",
  ]],
  ["core.conversation", [
    "spaces.v1.SpaceService.CreateSpace",
    "spaces.v1.SpaceService.GetSpace",
    "spaces.v1.SpaceService.ListSpaces",
    "spaces.v1.SpaceService.UpdateSpace",
    "spaces.v1.SpaceService.DeleteSpace",
    "spaces.v1.SpaceService.ListParticipants",
    "spaces.v1.ConversationService.OpenConversationSnapshot",
    "spaces.v1.ConversationService.CreateThread",
    "spaces.v1.ConversationService.GetThread",
    "spaces.v1.ConversationService.ListThreads",
    "spaces.v1.ConversationService.UpdateThread",
    "spaces.v1.ConversationService.CreateDispatch",
    "spaces.v1.ConversationService.RegenerateTurn",
    "spaces.v1.ConversationService.CancelTurn",
    "spaces.v1.ConversationService.CancelDispatch",
    "spaces.v1.ConversationService.GetTurn",
    "spaces.v1.ConversationService.GetDispatch",
    "spaces.v1.ConversationService.ListTurns",
    "spaces.v1.ConversationService.ListDispatches",
    "spaces.v1.ConversationService.SetAnnotation",
    "spaces.v1.ConversationService.ListAnnotations",
    "spaces.v1.ConversationService.SetReadCursor",
    "spaces.v1.ConversationService.ListReadCursors",
  ]],
  ["core.asks", [
    "spaces.v1.AskService.RaiseAsk",
    "spaces.v1.AskService.AnswerAsk",
    "spaces.v1.AskService.CancelAsk",
    "spaces.v1.AskService.GetAsk",
    "spaces.v1.AskService.ListAsks",
  ]],
  ["core.attention", [
    "spaces.v1.AttentionService.ReportPresence",
  ]],
  ["core.grants", [
    "spaces.v1.AutonomyService.GetAutonomySession",
    "spaces.v1.AutonomyService.ListAutonomySessions",
    "spaces.v1.AutonomyService.RevokeAutonomySession",
    "spaces.v1.GrantService.ListGrants",
    "spaces.v1.GrantService.GetGrant",
    "spaces.v1.GrantService.CreateGrant",
    "spaces.v1.GrantService.RevokeGrant",
    "spaces.v1.GrantService.EvaluateGrant",
    "spaces.v1.GrantService.GetSecurityProfile",
    "spaces.v1.GrantService.ListGrantAudit",
    "spaces.v1.PrincipalService.ListPrincipals",
    "spaces.v1.PrincipalService.GetPrincipal",
    "spaces.v1.PrincipalService.AddPrincipalKey",
    "spaces.v1.PrincipalService.RemovePrincipalKey",
    "spaces.v1.PrincipalService.DisablePrincipal",
  ]],
  ["core.memory", [
    "spaces.v1.MemoryService.WriteMemoryEntry",
    "spaces.v1.MemoryService.GetMemoryEntry",
    "spaces.v1.MemoryService.QueryMemory",
    "spaces.v1.MemoryService.ArchiveMemoryEntry",
  ]],
  ["core.artifacts", [
    "spaces.v1.ArtifactService.CreateArtifact",
    "spaces.v1.ArtifactService.GetArtifact",
    "spaces.v1.ArtifactService.ListArtifacts",
    "spaces.v1.ArtifactService.ArchiveArtifact",
    "spaces.v1.ArtifactService.BeginArtifactUpload",
    "spaces.v1.ArtifactService.BeginArtifactDownload",
    "spaces.v1.ArtifactService.GetStoreStatus",
  ]],
  ["core.transfer", [
    "spaces.v1.TransferService.GetTransfer",
    "spaces.v1.TransferService.SendChunk",
    "spaces.v1.TransferService.CommitTransfer",
    "spaces.v1.TransferService.AbortTransfer",
  ]],
  ["core.bundles", [
    "spaces.v1.BundleService.ExportSpace",
    "spaces.v1.BundleService.ImportSpace",
  ]],
]);

describe("Host method capability policy", () => {
  test("is explicit and total over the exact generated method surface", () => {
    expect(generatedMethods).toHaveLength(140);
    expect(Object.keys(HOST_METHOD_CAPABILITY_POLICY).sort())
      .toEqual([...generatedMethods].sort());
    expect(() => assertHostMethodCapabilityPolicy(
      HOST_METHOD_CAPABILITY_POLICY,
      generatedMethods,
    )).not.toThrow();
  });

  test("rejects a policy with a generated method removed", () => {
    const policy: Record<string, HostMethodCapabilityDisposition> = {
      ...HOST_METHOD_CAPABILITY_POLICY,
    };
    delete policy[generatedMethods[0]!];
    expect(() => assertHostMethodCapabilityPolicy(policy, generatedMethods))
      .toThrow("missing generated method");
  });

  test("rejects a policy with an invented method", () => {
    const policy = {
      ...HOST_METHOD_CAPABILITY_POLICY,
      "spaces.v1.InventedService.Invented": ["deny"] as const,
    };
    expect(() => assertHostMethodCapabilityPolicy(policy, generatedMethods))
      .toThrow("unknown method");
  });

  test("rejects a mandatory coordination-core method changed to deny", () => {
    const policy = {
      ...HOST_METHOD_CAPABILITY_POLICY,
      "spaces.v1.ConversationService.GetTurn": ["deny"] as const,
    };
    expect(() => assertHostMethodCapabilityPolicy(policy, generatedMethods))
      .toThrow("mandatory capability");
  });

  test("pins every mandatory coordination-core method to its exact capability", () => {
    for (const [name, methods] of mandatoryCapabilityMethods) {
      for (const method of methods) {
        expect(dispositionForHostMethod(method)).toEqual(capability(name));
      }
    }
  });

  test("reserves control disposition only for Subscribe and Unsubscribe", () => {
    expect(Object.entries(HOST_METHOD_CAPABILITY_POLICY)
      .filter(([, disposition]) => disposition[0] === "control")
      .map(([method]) => method)
      .sort()).toEqual([
        "spaces.v1.StreamControlService.Subscribe",
        "spaces.v1.StreamControlService.Unsubscribe",
      ]);
  });

  test("fails closed for fabricated, private, and unavailable methods", () => {
    for (const method of ["ListExecutionGrants", "GetExecutionGrant", "CreateExecutionGrant", "RevokeExecutionGrant"]) {
      const name = `spaces.v1.HarnessPermissionService.${method}`;
      expect(dispositionForHostMethod(name)).toEqual(["capability", "profile.harness.permissions", 1]);
      expect(capabilityDenialForHostMethod(name, () => false))
        .toBe("profile.harness.permissions/1 was not granted");
    }
    expect(dispositionForHostMethod("spaces.v1.InventedService.Invented"))
      .toEqual(["deny"]);
    expect(dispositionForHostMethod(
      "spaces.v1.WorkerLeaseService.ConsumeExecutionLease",
    )).toEqual(["private"]);
    expect(dispositionForHostMethod(
      "spaces.v1.AgentExecutionService.ListAgentSessions",
    )).toEqual(["unavailable"]);
    expect(dispositionForHostMethod(
      "spaces.v1.PairingClaimService.SubmitPairingClaim",
    )).toEqual(["deny"]);
    expect(dispositionForHostMethod(
      "spaces.v1.PairingService.BeginPairing",
    )).toEqual(["unavailable"]);
  });

  test("fails totality when a newly generated method has no policy entry", () => {
    expect(() => assertHostMethodCapabilityPolicy(
      HOST_METHOD_CAPABILITY_POLICY,
      [...generatedMethods, "spaces.v1.FutureService.NewMethod"],
    )).toThrow("missing generated method");
  });

  test("derives neutral admission denials from every disposition", () => {
    const granted = (name: string, version: number) =>
      name === "core.conversation" && version === 1;
    expect(capabilityDenialForHostMethod(
      "spaces.v1.StreamControlService.Subscribe",
      () => false,
    )).toBeUndefined();
    expect(capabilityDenialForHostMethod(
      "spaces.v1.ConversationService.GetTurn",
      granted,
    )).toBeUndefined();
    expect(capabilityDenialForHostMethod(
      "spaces.v1.HarnessService.ListHarnesses",
      granted,
    )).toBe("profile.harness/1 was not granted");
    for (const method of [
      "spaces.v1.WorkerLeaseService.ConsumeExecutionLease",
      "spaces.v1.AgentExecutionService.ListAgentSessions",
      "spaces.v1.PairingClaimService.SubmitPairingClaim",
      "spaces.v1.InventedService.Invented",
    ]) {
      expect(capabilityDenialForHostMethod(method, granted))
        .toBe("Host method is unavailable on this route");
    }
  });

  test("router denies ungranted public and non-public routes before dispatch", () => {
    const values = fixture();
    try {
      const { connection } = authenticate(
        values.configuration,
        values.pair.privateKey,
      );
      const methods = [
        "spaces.v1.HarnessService.ListHarnesses",
        "spaces.v1.WorkerLeaseService.ConsumeExecutionLease",
        "spaces.v1.AgentExecutionService.ListAgentSessions",
        "spaces.v1.PairingClaimService.SubmitPairingClaim",
        "spaces.v1.InventedService.Invented",
      ];
      for (const [index, method] of methods.entries()) {
        const result = connection.handleRequest(request(
          uid("req", 900 + index),
          method,
          EmptySchema,
          create(EmptySchema),
        ));
        expect(result.response.result.case === "error" && {
          code: result.response.result.value.code,
          message: result.response.result.value.message,
        }).toEqual({
          code: ErrorCode.CAPABILITY_UNAVAILABLE,
          message: index === 0
            ? "profile.harness/1 was not granted"
            : "Host method is unavailable on this route",
        });
      }
    } finally {
      values.repository.close();
    }
  });
});
