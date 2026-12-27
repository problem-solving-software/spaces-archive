import type { ProviderModelCatalogue } from "../../shared/ts/provider-model-catalogue.ts";
import type { ClaudeCodeEnrollmentFlowOptions, CodexEnrollmentFlowOptions } from "./codex-enrollment-options.ts";
import type { CodexEnrollmentAdmission } from "./codex-enrollment-options.ts";
import type { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";
import type { HarnessEnrollmentRecoveryOwner } from "./harness-enrollment-recovery-owner.ts";
import type { CodexProfileLayout } from "../../shared/ts/codex-enrollment-state.ts";

type HarnessRuntimeAdmissionBase = Omit<CodexEnrollmentAdmission, "grant"> & {
  readonly authorizationMethodRef?: string;
};

export type HarnessAllowedAdmission = HarnessRuntimeAdmissionBase & {
  readonly grant: "allow";
  readonly governingGrantUid: string;
};

export type HarnessRuntimeAdmission = HarnessAllowedAdmission | HarnessRuntimeAdmissionBase & {
  readonly grant: "deny";
  readonly governingGrantUid?: never;
};

export interface HarnessReadAuthorizationRequest {
  readonly principalUid: string;
  readonly sessionUid: string;
  readonly clientUid?: string;
  readonly method:
    | "spaces.v1.HarnessService.ListHarnesses"
    | "spaces.v1.HarnessService.ProbeHarness"
    | "spaces.v1.HarnessService.SetHarnessAccountSource";
  readonly capability: "profile.harness";
  readonly level: "read";
  readonly hostWide: true;
}

export interface HarnessAccountSourcePreference {
  readonly read: () => string;
  readonly set: (selector: string) => void;
}

type HarnessServiceRuntimeCommonOptions = {
  readonly store: DurableHarnessEnrollmentStore;
  /** Optional shared barrier for provider runtimes using the same store. */
  readonly recoveryOwner?: HarnessEnrollmentRecoveryOwner;
  readonly sealSha256: Uint8Array;
  readonly layout: CodexProfileLayout;
  readonly installationTrusted: boolean;
  readonly now?: () => number;
  /** Production readiness truth shared with the execution gate. */
  readonly readyForExecution?: () => boolean;
  /** Fresh current-source account truth; independent of execution admission and display name. */
  readonly accountPresent?: () => boolean;
  readonly modelCatalogue?: () => ProviderModelCatalogue;
  readonly accountSource?: HarnessAccountSourcePreference;
  readonly authorizeRead: (input: HarnessReadAuthorizationRequest) => {
    readonly grant: "allow" | "deny" | "prompt";
  };
  readonly authorizeBegin: (input: {
    readonly principalUid: string;
    readonly sessionUid: string;
    readonly clientUid?: string;
    readonly requestSha256: Uint8Array;
  }) => HarnessRuntimeAdmission | Promise<HarnessRuntimeAdmission>;
  readonly authorizeCancel: (input: {
    readonly principalUid: string;
    readonly sessionUid: string;
    readonly clientUid?: string;
    readonly authenticationRef: string;
    readonly requestSha256: Uint8Array;
  }) => CodexEnrollmentAdmission | Promise<CodexEnrollmentAdmission>;
  readonly recordActivation: (record: {
    readonly generation: number;
    readonly authenticationRef: string;
    readonly accountDisplayName?: string;
  }) => Promise<{ readonly activated: boolean }>;
};

export type HarnessServiceRuntimeOptions = HarnessServiceRuntimeCommonOptions &
  (Pick<CodexEnrollmentFlowOptions, "worker"> & { readonly harnessRef?: "openai.codex-app-server" } |
    Pick<ClaudeCodeEnrollmentFlowOptions, "worker"> & { readonly harnessRef: "anthropic.claude-code" });
