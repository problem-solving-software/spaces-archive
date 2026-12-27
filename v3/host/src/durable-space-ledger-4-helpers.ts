



// Re-export for split test files.
export {
  describe,
  expect,
  test,
} from "bun:test";
export {
  Database,
} from "bun:sqlite";
export {
  create,
} from "@bufbuild/protobuf";
export {
  AskState,
  EvaluateGrantResponse_DenyCause,
  GrantDecision,
  GrantLevel,
  GrantScopeSchema,
  UserPresenceAssertionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  AnswerAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
export {
  CreateGrantRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
export {
  ParticipantKind,
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
export {
  StartWorkItemRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
export {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
export {
  transportTestUid,
} from "./transport-test-fixture.ts";
export {
  grantApprovalSubjectSha256,
  type VerifiedGrantApprovalReceipt,
} from "./grant-approval.ts";
export {
  FIXED_DATE,
  createExplicitWorkPromptFixture,
  manualWorkRequest,
  sha256,
  tamperImmutableRow,
  timestamp,
} from "./durable-space-ledger-helpers.ts";
