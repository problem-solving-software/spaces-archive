import { create } from "@bufbuild/protobuf";
import { expect, test } from "bun:test";
import { ModelDescriptorSchema } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { ParticipantKind, ParticipantSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { webSocketConfiguration } from "./native-conversation-server-configuration.ts";

test("production dispatch admission accepts only catalogued reasoning effort", () => {
  const participant = create(ParticipantSchema, {
    participantUid: "prt_codex",
    kind: ParticipantKind.HOSTED_AGENT,
    agentUid: "agt_codex",
  });
  const configuration = webSocketConfiguration(
    {
      identity: { hostUid: "hst_test", localOwnerPrincipal: { principalUid: "pri_owner" } },
      security: { serverHello: (template: unknown) => template },
      hostedCodex: { identity: { agentUid: "agt_codex" } },
    } as never,
    { askStorageLimits: () => ({ maxPendingAsksPerSpace: 1, maxPendingAsksHostWide: 1, maxAskPageSize: 1 }), maxGrantPageSize: () => 1 } as never,
    {} as never,
    {} as never,
    () => new Date(0),
    {
      supportsModel: () => true,
      listHarnesses: () => ({
        harnesses: [{
          harnessRef: "openai.codex-app-server",
          models: [create(ModelDescriptorSchema, {
            providerRef: "openai",
            modelRef: "model.selected",
            reasoningEffortRefs: ["low", "high"],
          })],
        }],
      }),
    } as never,
  ).routerConfiguration;

  expect(configuration.admitDispatchModel?.("model.selected", [participant], "high")).toBe(true);
  expect(configuration.admitDispatchModel?.("model.selected", [participant], "unknown")).toBe(false);
});
