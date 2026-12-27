import {
  CLAUDE_CODE_HARNESS_REF,
} from "../../shared/ts/claude-code-command.ts";
import {
  DurableHostAccountSourcePreference,
} from "./durable-host-account-source-preference.ts";

export type HarnessAccountSourceProviderRef = "openai" | "anthropic";

export function accountSourceProviderRef(harnessRef: string): HarnessAccountSourceProviderRef | undefined {
  if (harnessRef === CLAUDE_CODE_HARNESS_REF) return "anthropic";
  if (harnessRef === "openai.codex-app-server") return "openai";
  return undefined;
}

export function isAllowedHarnessAccountSource(harnessRef: string, selector: string): boolean {
  const providerRef = accountSourceProviderRef(harnessRef);
  return providerRef !== undefined && DurableHostAccountSourcePreference.allowedSelectors(providerRef).includes(selector);
}

export function accountSourceOperationKey(principalUid: string, idempotencyKey: string): string {
  return `${principalUid}\0${idempotencyKey}`;
}
