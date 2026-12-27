import { describe, expect, test } from "bun:test";
import { clone, create } from "@bufbuild/protobuf";

import {
  ContentPartSchema,
  ExtensionPartSchema,
  TextPartSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateDispatchRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  WorkItemSchema,
  WorkItemState,
  WorkMode,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import { transportTestUid } from "./transport-test-fixture.ts";
import {
  canonicalCreateDispatchRequestBytes,
  createWorkDispatchRequest,
  InvalidWorkDispatchIdentityError,
  workDispatchBindingSha256,
  workDispatchIdempotencyKey,
  WORK_DISPATCH_METHOD,
} from "./work-dispatch-identity.ts";

const WORK_ITEM_UID = transportTestUid("wrk", 30_000);
const WORK_ATTEMPT_UID = transportTestUid("run", 30_001);
const SPACE_UID = transportTestUid("spc", 30_002);
const THREAD_UID = transportTestUid("thr", 30_003);
const TARGET_A = transportTestUid("prt", 30_004);
const TARGET_B = transportTestUid("prt", 30_005);
const PRINCIPAL_UID = transportTestUid("pri", 30_006);
const PARTICIPANT_UID = transportTestUid("prt", 30_007);

function workItem() {
  return create(WorkItemSchema, {
    workItemUid: WORK_ITEM_UID,
    spaceUid: SPACE_UID,
    threadUid: THREAD_UID,
    title: "Dispatch identity",
    promptParts: [
      create(ContentPartSchema, {
        part: {
          case: "text",
          value: create(TextPartSchema, { text: "Perform the work" }),
        },
      }),
      create(ContentPartSchema, {
        part: {
          case: "extension",
          value: create(ExtensionPartSchema, {
            extensionUri: "dev.spaceskit.test/identity",
            payload: {
              z: { nested: 2, first: 1 },
              a: true,
            },
          }),
        },
      }),
    ],
    targetParticipantUids: [TARGET_A, TARGET_B],
    mode: WorkMode.MANUAL,
    state: WorkItemState.RUNNING,
    createdByPrincipalUid: PRINCIPAL_UID,
    createdByParticipantUid: PARTICIPANT_UID,
    executionPrincipalUid: PRINCIPAL_UID,
    executionParticipantUid: PARTICIPANT_UID,
    lastAttemptUid: WORK_ATTEMPT_UID,
    revisionCount: 2n,
  });
}

describe("Work Dispatch identity", () => {
  test("derives the exact ordinary Dispatch method and stable attempt key", () => {
    expect(WORK_DISPATCH_METHOD).toBe(
      "spaces.v1.ConversationService.CreateDispatch",
    );
    expect(workDispatchIdempotencyKey(WORK_ATTEMPT_UID)).toBe(
      `work/${WORK_ATTEMPT_UID}/dispatch`,
    );
  });

  test("derives one complete ordinary Dispatch request without sharing messages", () => {
    const item = workItem();
    const request = createWorkDispatchRequest(item, WORK_ATTEMPT_UID);
    expect(request).toMatchObject({
      spaceUid: SPACE_UID,
      threadUid: THREAD_UID,
      targetParticipantUids: [TARGET_A, TARGET_B],
      idempotencyKey: `work/${WORK_ATTEMPT_UID}/dispatch`,
    });
    expect(request.replyToTurnUid).toBeUndefined();
    expect(request.executionOverrides).toBeUndefined();
    expect(request.usageCaps).toBeUndefined();
    const requestText = request.parts[0]!.part;
    const itemText = item.promptParts[0]!.part;
    expect(requestText.case).toBe("text");
    expect(itemText.case).toBe("text");
    if (requestText.case !== "text" || itemText.case !== "text") {
      throw new Error("fixture text arm is missing");
    }
    requestText.value.text = "mutated";
    expect(itemText.value.text).toBe("Perform the work");
  });

  test("canonicalizes nested JSON independently of insertion order", () => {
    const left = createWorkDispatchRequest(
      workItem(),
      WORK_ATTEMPT_UID,
    );
    const rightItem = workItem();
    const extension = rightItem.promptParts[1]!.part;
    if (extension.case !== "extension") {
      throw new Error("fixture extension arm is missing");
    }
    extension.value.payload = {
      a: true,
      z: { first: 1, nested: 2 },
    };
    const right = createWorkDispatchRequest(
      rightItem,
      WORK_ATTEMPT_UID,
    );
    expect(canonicalCreateDispatchRequestBytes(left)).toEqual(
      canonicalCreateDispatchRequestBytes(right),
    );
  });

  test("binding digest changes with request, attempt, or authority", () => {
    const request = createWorkDispatchRequest(
      workItem(),
      WORK_ATTEMPT_UID,
    );
    const authority = new Uint8Array(32).fill(0x31);
    const policyRevision = new Uint8Array(32).fill(0x30);
    const baseline = workDispatchBindingSha256(
      WORK_ATTEMPT_UID,
      request,
      policyRevision,
      authority,
    );
    expect(baseline).toHaveLength(32);

    const changedRequest = clone(
      CreateDispatchRequestSchema,
      request,
    );
    changedRequest.targetParticipantUids.reverse();
    expect(
      workDispatchBindingSha256(
        WORK_ATTEMPT_UID,
        changedRequest,
        policyRevision,
        authority,
      ),
    ).not.toEqual(baseline);
    expect(
      (() => {
        const otherAttemptUid = transportTestUid("run", 30_008);
        const otherItem = workItem();
        otherItem.lastAttemptUid = otherAttemptUid;
        return workDispatchBindingSha256(
          otherAttemptUid,
          createWorkDispatchRequest(otherItem, otherAttemptUid),
          policyRevision,
          authority,
        );
      })(),
    ).not.toEqual(baseline);
    expect(
      workDispatchBindingSha256(
        WORK_ATTEMPT_UID,
        request,
        new Uint8Array(32).fill(0x2f),
        authority,
      ),
    ).not.toEqual(baseline);
    expect(
      workDispatchBindingSha256(
        WORK_ATTEMPT_UID,
        request,
        policyRevision,
        new Uint8Array(32).fill(0x32),
      ),
    ).not.toEqual(baseline);
  });

  test("rejects malformed ownership and incomplete binding inputs", () => {
    expect(() => workDispatchIdempotencyKey("run_bad")).toThrow(
      InvalidWorkDispatchIdentityError,
    );
    const invalid = workItem();
    invalid.targetParticipantUids = [];
    expect(() =>
      createWorkDispatchRequest(invalid, WORK_ATTEMPT_UID)
    ).toThrow(InvalidWorkDispatchIdentityError);
    const wrongOwner = workItem();
    wrongOwner.lastAttemptUid = transportTestUid("run", 30_009);
    expect(() =>
      createWorkDispatchRequest(wrongOwner, WORK_ATTEMPT_UID)
    ).toThrow(InvalidWorkDispatchIdentityError);
    const invalidExecution = workItem();
    invalidExecution.executionPrincipalUid = "pri_bad";
    expect(() =>
      createWorkDispatchRequest(invalidExecution, WORK_ATTEMPT_UID)
    ).toThrow(InvalidWorkDispatchIdentityError);
    expect(() =>
      workDispatchBindingSha256(
        WORK_ATTEMPT_UID,
        {
          ...createWorkDispatchRequest(workItem(), WORK_ATTEMPT_UID),
          idempotencyKey: "wrong",
        },
        new Uint8Array(32),
        new Uint8Array(32),
      )
    ).toThrow(InvalidWorkDispatchIdentityError);
  });
});
