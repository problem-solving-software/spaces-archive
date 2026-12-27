import { create, toBinary, type MessageShape } from "@bufbuild/protobuf";
import { AnySchema } from "@bufbuild/protobuf/wkt";
import {
  HarnessFailureDetailSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";

export const HARNESS_FAILURE_DETAIL_TYPE_URL =
  "type.googleapis.com/spaces.v1.HarnessFailureDetail";

export type HarnessFailureReasonRef =
  | "harness_not_installed"
  | "harness_capability_missing"
  | "provider_process_spawn_failed"
  | "provider_process_exited"
  | "provider_unresponsive"
  | "provider_protocol_violation"
  | "harness_compatibility_mismatch"
  | "server_request_declined"
  | "wall_deadline_exceeded"
  | "execution_cancelled"
  | "output_limit_exceeded"
  | "context_limit_exceeded"
  | "token_limit_exceeded"
  | "cleanup_failed"
  | "provider_session_not_found"
  | "provider_session_resume_rejected";

export type HarnessExecutionPhaseRef =
  | "discovery"
  | "spawn"
  | "initialize"
  | "session"
  | "turn"
  | "completion"
  | "cleanup";

interface FailureMapping {
  readonly code: ErrorCode;
  readonly message: string;
  readonly retryable: boolean;
}

const FAILURE_MAPPINGS: Readonly<Record<HarnessFailureReasonRef, FailureMapping>> = {
  harness_not_installed: {
    code: ErrorCode.CAPABILITY_UNAVAILABLE,
    message: "Codex is unavailable",
    retryable: false,
  },
  harness_capability_missing: {
    code: ErrorCode.CAPABILITY_UNAVAILABLE,
    message: "Codex capability is unavailable",
    retryable: false,
  },
  provider_process_spawn_failed: {
    code: ErrorCode.UNAVAILABLE,
    message: "Execution harness process could not start",
    retryable: true,
  },
  provider_process_exited: {
    code: ErrorCode.UNAVAILABLE,
    message: "Execution harness process exited",
    retryable: true,
  },
  provider_unresponsive: {
    code: ErrorCode.DEADLINE_EXCEEDED,
    message: "Execution harness did not respond in time",
    retryable: true,
  },
  provider_protocol_violation: {
    code: ErrorCode.FAILED_PRECONDITION,
    message: "Execution harness violated its protocol",
    retryable: false,
  },
  harness_compatibility_mismatch: {
    code: ErrorCode.UNSUPPORTED_VERSION,
    message: "Codex version is unsupported",
    retryable: false,
  },
  server_request_declined: {
    code: ErrorCode.CAPABILITY_UNAVAILABLE,
    message: "Execution harness request was declined",
    retryable: false,
  },
  wall_deadline_exceeded: {
    code: ErrorCode.DEADLINE_EXCEEDED,
    message: "Execution wall deadline was exceeded",
    retryable: false,
  },
  execution_cancelled: {
    code: ErrorCode.CANCELLED,
    message: "Execution was cancelled",
    retryable: false,
  },
  output_limit_exceeded: {
    code: ErrorCode.RESOURCE_EXHAUSTED,
    message: "Execution output limit was exceeded",
    retryable: false,
  },
  context_limit_exceeded: {
    code: ErrorCode.RESOURCE_EXHAUSTED,
    message: "Execution context limit was exceeded",
    retryable: false,
  },
  token_limit_exceeded: {
    code: ErrorCode.RESOURCE_EXHAUSTED,
    message: "Execution token limit was reached",
    retryable: false,
  },
  cleanup_failed: {
    code: ErrorCode.INTERNAL,
    message: "Execution harness cleanup failed",
    retryable: false,
  },
  provider_session_not_found: {
    code: ErrorCode.NOT_FOUND,
    message: "Provider session was not found",
    retryable: false,
  },
  provider_session_resume_rejected: {
    code: ErrorCode.FAILED_PRECONDITION,
    message: "Provider session could not be resumed",
    retryable: false,
  },
};

const HARNESS_EXECUTION_FAILURE = Symbol("spaces.worker.harness-execution-failure");

/** A bounded adapter-owned fact suitable for durable failed-Turn completion. */
export class HarnessExecutionFailure extends Error {
  readonly [HARNESS_EXECUTION_FAILURE] = true;

  constructor(
    readonly reasonRef: HarnessFailureReasonRef,
    readonly phaseRef: HarnessExecutionPhaseRef,
    readonly resourceLimitRef?: "maximum_output_bytes" | "maximum_context_bytes" |
      "maximum_token_count",
    readonly childExitCode?: number,
    options?: ErrorOptions,
  ) {
    super(reasonRef, options);
    this.name = "HarnessExecutionFailure";
  }

  static providerProcessExited(
    phaseRef: HarnessExecutionPhaseRef,
    childExitCode?: number,
  ): HarnessExecutionFailure {
    return new HarnessExecutionFailure(
      "provider_process_exited",
      phaseRef,
      undefined,
      // The Host ledger invariant rejects childExitCode 0; an unexpected
      // clean exit is reported without an exit-code detail.
      childExitCode === 0 ? undefined : childExitCode,
    );
  }

  protocolError(
    harnessRef: string,
    agentSessionUid: string,
  ): MessageShape<typeof ErrorSchema> {
    const mapping = FAILURE_MAPPINGS[this.reasonRef];
    const detail = create(HarnessFailureDetailSchema, {
      failureReasonRef: this.reasonRef,
      harnessRef,
      agentSessionUid,
      executionPhaseRef: this.phaseRef,
      resourceLimitRef: this.resourceLimitRef,
      childExitCode: this.childExitCode,
    });
    return create(ErrorSchema, {
      ...mapping,
      details: [create(AnySchema, {
        typeUrl: HARNESS_FAILURE_DETAIL_TYPE_URL,
        value: toBinary(HarnessFailureDetailSchema, detail),
      })],
    });
  }
}

export function isHarnessExecutionFailure(
  value: unknown,
): value is HarnessExecutionFailure {
  return value instanceof HarnessExecutionFailure &&
    value[HARNESS_EXECUTION_FAILURE] === true;
}
