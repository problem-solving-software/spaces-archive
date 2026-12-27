import { create } from "@bufbuild/protobuf";
import { GrantDecision, GrantLevel, SecurityProfileSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { DurableGrantEvaluatorAuthority } from "./durable-ledger-types.ts";

/** Fixed native Host ceiling; provider execution still requires an explicit live Grant. */
export function nativeHarnessGrantAuthority(localOwnerPrincipalUid: string): DurableGrantEvaluatorAuthority {
  return {
    localOwnerPrincipalUid,
    securityProfile: create(SecurityProfileSchema, {
      profileRef: "sandboxed",
      displayName: "Sandboxed",
      sandboxRequired: true,
      hardBlockedCapabilities: [
        "host.shell", "host.mcp", "host.model_custom", "host.plugin_dynamic_load", "host.multi",
      ],
    }),
    capabilityRegistry: [{
      // Internal management authority; the complete public core.grants offer remains fenced.
      capability: "core.grants/1", grantable: true,
      levels: [GrantLevel.READ, GrantLevel.WRITE],
      scopeKinds: ["hostWide", "spaceUid"], defaultDecision: GrantDecision.DENY,
    }, {
      // Retained durable Work evidence requires its registry entry; this does not offer WorkService.
      capability: "profile.work/1", grantable: true,
      levels: [GrantLevel.READ, GrantLevel.WRITE, GrantLevel.EXECUTE],
      scopeKinds: ["hostWide", "spaceUid"], defaultDecision: GrantDecision.DENY,
    }, {
      capability: "profile.harness", grantable: true,
      levels: [GrantLevel.READ, GrantLevel.EXECUTE], scopeKinds: ["hostWide"],
      defaultDecision: GrantDecision.DENY,
    }],
  };
}
