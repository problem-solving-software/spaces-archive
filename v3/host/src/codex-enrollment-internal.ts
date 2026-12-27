import type {
  CodexEnrollmentBeginRequest,
  CodexEnrollmentTerminalCommitIntent,
} from "../../shared/ts/codex-enrollment-state.ts";

export interface CodexEnrollmentActiveFlow {
  readonly generation: number;
  epoch: number;
  authenticationRef: string | undefined;
  readonly request: CodexEnrollmentBeginRequest;
  expiresAt: number;
  accountVerified: boolean;
  activationSucceeded: boolean;
  reaped: boolean;
  committed: boolean;
  pendingTerminal: CodexEnrollmentTerminalCommitIntent | undefined;
}

export interface CodexEnrollmentTerminalTombstone {
  readonly generation: number;
  readonly authenticationRef: string;
  readonly principalUid: string;
  readonly intent: CodexEnrollmentTerminalCommitIntent;
}
