export type CodexEnrollmentErrorCode =
  | "PERMISSION_DENIED"
  | "INVALID_REQUEST"
  | "FLOW_CONFLICT"
  | "FLOW_EXPIRED"
  | "FLOW_RESTARTED"
  | "WORKER_UNAVAILABLE"
  | "INVALID_WORKER_RESPONSE"
  | "INSTALLATION_UNAVAILABLE";

export class CodexEnrollmentError extends Error {
  constructor(readonly code: CodexEnrollmentErrorCode) {
    super(code);
    this.name = "CodexEnrollmentError";
  }
}
