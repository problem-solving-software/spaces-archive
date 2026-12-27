import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import { ExecutionProfile } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentSessionSchema,
  ContextManifestSchema,
  ExecutionLeaseSchema,
  HarnessOptionSchema,
  MaterializedExecutionContextSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { createProductionHarnessDispatcher } from "./production-harness-dispatch.ts";
import type { HarnessContext } from "./production-runtime.ts";

const TRUE = new TextEncoder().encode("true");

test("shipping dispatch admits only the exact private acceptance identity", async () => {
  const dispatch = createProductionHarnessDispatcher();
  expect((await dispatch(context())).text).toBe("completed:trn_test");

  for (const mutation of [
    (value: HarnessContext) => { value.agentSession.providerRef = "provider.other"; },
    (value: HarnessContext) => { value.agentSession.modelRef = "model.other"; },
    (value: HarnessContext) => { value.lease.executionProfile = ExecutionProfile.RESTRICTED; },
  ]) {
    const value = context();
    mutation(value);
    await expect(dispatch(value)).rejects.toMatchObject({
      code: "ACCEPTANCE_HARNESS_IDENTITY_MISMATCH",
    });
  }
});

test("acceptance options form a closed zero-or-one set", async () => {
  const dispatch = createProductionHarnessDispatcher();
  const crash = option("spaces.acceptance.crash-after-consume.v1");
  const resume = option("spaces.acceptance.bind-progress-crash.v1");
  const forceCleanup = option("spaces.acceptance.block-until-force.v1");
  await expect(dispatch(context([crash]))).rejects.toMatchObject({
    code: "ACCEPTANCE_CRASH_AFTER_CONSUME",
  });
  let forceCleanupSettled = false;
  void Promise.resolve(dispatch(context([forceCleanup])))
    .finally(() => { forceCleanupSettled = true; });
  await Promise.resolve();
  expect(forceCleanupSettled).toBe(false);

  const malformed = option("spaces.acceptance.crash-after-consume.v1");
  malformed.valueSha256 = new Uint8Array(32);
  const malformedMedia = option("spaces.acceptance.crash-after-consume.v1");
  malformedMedia.mediaTypeRef = "application/octet-stream";
  const malformedValue = option("spaces.acceptance.crash-after-consume.v1");
  malformedValue.canonicalValue = new TextEncoder().encode("false");
  for (const options of [
    [crash, crash],
    [resume, resume],
    [forceCleanup, forceCleanup],
    [crash, resume],
    [malformed],
    [malformedMedia],
    [malformedValue],
    [option("spaces.acceptance.unknown.v1")],
  ]) {
    await expect(dispatch(context(options))).rejects.toMatchObject({
      code: "ACCEPTANCE_HARNESS_OPTIONS_INVALID",
    });
  }

  const boundCrash = context([crash]);
  boundCrash.agentSession.providerSessionRef = "unexpected";
  await expect(dispatch(boundCrash)).rejects.toMatchObject({
    code: "ACCEPTANCE_HARNESS_STATE_MISMATCH",
  });
  const wrongResume = context([resume]);
  wrongResume.agentSession.providerSessionRef = "wrong-provider-ref";
  Object.assign(wrongResume, { acknowledgedProgressSeq: 1n });
  await expect(dispatch(wrongResume)).rejects.toMatchObject({
    code: "ACCEPTANCE_HARNESS_STATE_MISMATCH",
  });
});

test("Codex and unknown refs fail closed without deterministic or option fallback", async () => {
  let calls = 0;
  const codex = async () => {
    calls += 1;
    return { text: "codex" };
  };
  const configured = createProductionHarnessDispatcher({ codexAppServer: codex });
  const unconfigured = createProductionHarnessDispatcher();
  const codexContext = context();
  codexContext.agentSession.harnessRef = "openai.codex-app-server";
  codexContext.agentSession.providerStateRef = "spaces.provider-state.codex.default.v1";
  codexContext.lease.executionProfile = ExecutionProfile.RESTRICTED;
  await expect(unconfigured(codexContext)).rejects.toMatchObject({ code: "HARNESS_NOT_CONFIGURED" });
  expect((await configured(codexContext)).text).toBe("codex");
  expect(calls).toBe(1);

  codexContext.lease.contextManifest!.harnessOptions = [
    option("spaces.acceptance.crash-after-consume.v1"),
  ];
  await expect(configured(codexContext)).rejects.toMatchObject({
    code: "HARNESS_OPTIONS_UNSUPPORTED",
  });
  expect(calls).toBe(1);

  const unknown = context();
  unknown.agentSession.harnessRef = "harness.unknown";
  unknown.lease.contextManifest!.harnessOptions = [
    option("spaces.acceptance.crash-after-consume.v1"),
  ];
  await expect(configured(unknown)).rejects.toMatchObject({ code: "HARNESS_NOT_CONFIGURED" });
  expect(calls).toBe(1);
});

test.each([
  ["managed restricted", "spaces.provider-state.codex.default.v1", ExecutionProfile.RESTRICTED, true],
  ["managed provider-governed", "spaces.provider-state.codex.default.v1", ExecutionProfile.PROVIDER_GOVERNED, false],
  ["managed unspecified", "spaces.provider-state.codex.default.v1", ExecutionProfile.UNSPECIFIED, false],
  ["managed native", "spaces.provider-state.codex.default.v1", ExecutionProfile.NATIVE, false],
  ["managed isolated", "spaces.provider-state.codex.default.v1", ExecutionProfile.ISOLATED, false],
  ["local restricted", "spaces.provider-state.codex.local-user.v1", ExecutionProfile.RESTRICTED, false],
  ["local provider-governed", "spaces.provider-state.codex.local-user.v1", ExecutionProfile.PROVIDER_GOVERNED, true],
  ["local unspecified", "spaces.provider-state.codex.local-user.v1", ExecutionProfile.UNSPECIFIED, false],
  ["local native", "spaces.provider-state.codex.local-user.v1", ExecutionProfile.NATIVE, false],
  ["local isolated", "spaces.provider-state.codex.local-user.v1", ExecutionProfile.ISOLATED, false],
  ["unknown restricted", "spaces.provider-state.codex.other.v1", ExecutionProfile.RESTRICTED, false],
  ["unknown provider-governed", "spaces.provider-state.codex.other.v1", ExecutionProfile.PROVIDER_GOVERNED, false],
] as const)("Codex selector/profile matrix: %s", async (_name, providerStateRef, profile, admitted) => {
  let calls = 0;
  const dispatch = createProductionHarnessDispatcher({
    codexAppServer: async () => ({ text: String(++calls) }),
  });
  const value = context();
  value.agentSession.harnessRef = "openai.codex-app-server";
  value.agentSession.providerRef = "openai";
  value.agentSession.providerStateRef = providerStateRef;
  value.lease.executionProfile = profile;
  if (admitted) {
    expect((await dispatch(value)).text).toBe("1");
  } else {
    await expect(dispatch(value)).rejects.toMatchObject({ code: "WORKER_PROVIDER_PROFILE_INVALID" });
  }
});

test("Grok chat dispatch mirrors Codex: RESTRICTED only, zero options, configured only", async () => {
  let calls = 0;
  const grokChat = async () => {
    calls += 1;
    return { text: "grok" };
  };
  const configured = createProductionHarnessDispatcher({ grokChat });
  const unconfigured = createProductionHarnessDispatcher({ codexAppServer: grokChat });
  const grokContext = context();
  grokContext.agentSession.harnessRef = "xai.grok-chat";
  grokContext.lease.executionProfile = ExecutionProfile.RESTRICTED;
  await expect(unconfigured(grokContext)).rejects.toMatchObject({ code: "HARNESS_NOT_CONFIGURED" });
  expect((await configured(grokContext)).text).toBe("grok");
  expect(calls).toBe(1);

  const native = context();
  native.agentSession.harnessRef = "xai.grok-chat";
  await expect(configured(native)).rejects.toMatchObject({
    code: "HARNESS_EXECUTION_PROFILE_UNSUPPORTED",
  });

  const withOptions = context([option("spaces.acceptance.crash-after-consume.v1")]);
  withOptions.agentSession.harnessRef = "xai.grok-chat";
  withOptions.lease.executionProfile = ExecutionProfile.RESTRICTED;
  await expect(configured(withOptions)).rejects.toMatchObject({
    code: "HARNESS_OPTIONS_UNSUPPORTED",
  });

  const codexContext = context();
  codexContext.agentSession.harnessRef = "openai.codex-app-server";
  codexContext.agentSession.providerStateRef = "spaces.provider-state.codex.default.v1";
  codexContext.lease.executionProfile = ExecutionProfile.RESTRICTED;
  await expect(configured(codexContext)).rejects.toMatchObject({ code: "HARNESS_NOT_CONFIGURED" });
  expect(calls).toBe(1);
});

test("Claude Code dispatches only a configured RESTRICTED, option-free lease", async () => {
  let calls = 0;
  const claudeCode = async () => {
    calls += 1;
    return { text: "claude" };
  };
  const configured = createProductionHarnessDispatcher({ claudeCode });
  const unconfigured = createProductionHarnessDispatcher({ codexAppServer: claudeCode });
  const claudeContext = context();
  claudeContext.agentSession.harnessRef = "anthropic.claude-code";
  claudeContext.lease.executionProfile = ExecutionProfile.RESTRICTED;
  await expect(unconfigured(claudeContext)).rejects.toMatchObject({
    code: "HARNESS_NOT_CONFIGURED",
  });
  expect(calls).toBe(0);
  expect((await configured(claudeContext)).text).toBe("claude");
  expect(calls).toBe(1);

  const native = context();
  native.agentSession.harnessRef = "anthropic.claude-code";
  await expect(configured(native)).rejects.toMatchObject({
    code: "HARNESS_EXECUTION_PROFILE_UNSUPPORTED",
  });

  claudeContext.lease.contextManifest!.harnessOptions = [
    option("spaces.acceptance.crash-after-consume.v1"),
  ];
  await expect(configured(claudeContext)).rejects.toMatchObject({
    code: "HARNESS_OPTIONS_UNSUPPORTED",
  });
  const noManifest = context();
  noManifest.agentSession.harnessRef = "anthropic.claude-code";
  noManifest.lease.executionProfile = ExecutionProfile.RESTRICTED;
  noManifest.lease.contextManifest = undefined;
  await expect(configured(noManifest)).rejects.toMatchObject({
    code: "HARNESS_OPTIONS_UNSUPPORTED",
  });
  expect(calls).toBe(1);
});

test("the fixture ref is not advertised by the production dispatcher", async () => {
  const value = context();
  value.agentSession.harnessRef = "opencode.acp-fixture";
  value.lease.executionProfile = ExecutionProfile.RESTRICTED;
  await expect(createProductionHarnessDispatcher()(value)).rejects.toMatchObject({
    code: "HARNESS_NOT_CONFIGURED",
  });
});

function context(options = [] as ReturnType<typeof option>[]): HarnessContext {
  const agentSession = create(AgentSessionSchema, {
    agentSessionUid: "ags_test",
    harnessRef: "harness.acceptance",
    providerRef: "provider.acceptance",
    modelRef: "model.acceptance",
  });
  return {
    lease: create(ExecutionLeaseSchema, {
      executionLeaseUid: "exl_test",
      agentSessionUid: "ags_test",
      turnUid: "trn_test",
      executionProfile: ExecutionProfile.NATIVE,
      contextManifest: create(ContextManifestSchema, { harnessOptions: options }),
    }),
    agentSession,
    materializedContext: create(MaterializedExecutionContextSchema),
    environment: {},
    maximumOutputBytes: 4_096,
    acknowledgedProgressSeq: 0n,
    interruptionSignal: new AbortController().signal,
    registerInterruptionCleanup() {},
    requireLeaseLive() {},
    async bindAgentSessionProvider() { return agentSession; },
    async bindAgentTurnProvider() { throw new Error("unreachable"); },
    async reportProgress() { return 1n; },
  };
}

function option(optionRef: string) {
  return create(HarnessOptionSchema, {
    optionRef,
    mediaTypeRef: "application/json",
    canonicalValue: TRUE,
    valueSha256: createHash("sha256").update(TRUE).digest(),
  });
}
