import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";

import { clone, create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";

import {
  ApprovalPurpose,
  ApprovalStatementSchema,
  EvaluateGrantRequestSchema,
  GrantAnswerDetailSchema,
  GrantApprovalSchema,
  GrantLevel,
  UserPresenceAssertionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  PublicSigningKeySchema,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { publicSigningKeyFingerprint } from "../../sdk/ts/src/session-auth.ts";
import {
  approvalSignaturePayload,
  approvalStatementSha256,
} from "./autonomy-approval.ts";
import {
  grantApprovalSubjectSha256,
  GrantApprovalProofError,
  prepareGrantApprovalProof,
  verifyPreparedGrantApprovalProof,
} from "./grant-approval.ts";

const now = new Date("2026-07-20T12:00:00.000Z");

describe("Grant approval proof", () => {
  test("verifies an exact Host-challenged persistent Grant approval", () => {
    const fixture = approvalFixture();
    const prepared = prepareGrantApprovalProof(fixture.context);
    expect(prepared.subjectDigestSha256).toEqual(
      grantApprovalSubjectSha256(
        fixture.approval,
        "allow_time_window",
        900_000,
      ),
    );
    expect(prepared.authorizationMethodRef)
      .toBe("spaces.user-presence/approval-key");
    expect(prepared.challengeNonceSha256).toEqual(
      new Uint8Array(createHash("sha256")
        .update(fixture.approval.challengeNonce)
        .digest()),
    );
    verifyPreparedGrantApprovalProof(
      fixture.assertion,
      fixture.publicKey,
      prepared,
    );

    const wrong = clone(UserPresenceAssertionSchema, fixture.assertion);
    wrong.signature[0] = wrong.signature[0]! ^ 0xff;
    expect(() =>
      verifyPreparedGrantApprovalProof(wrong, fixture.publicKey, prepared)
    ).toThrow(GrantApprovalProofError);
  });

  test("binds context, description, challenge, choice, and effective default duration", () => {
    const fixture = approvalFixture();
    const baseline = digest(
      fixture.approval,
      "allow_time_window",
      900_000,
    );
    const changedContext = clone(GrantApprovalSchema, fixture.approval);
    changedContext.context!.spaceUid = "spc_other";
    const changedDescription = clone(GrantApprovalSchema, fixture.approval);
    changedDescription.capabilityDescription = "Different displayed action";
    const changedChallenge = clone(GrantApprovalSchema, fixture.approval);
    changedChallenge.challengeNonce[0] =
      changedChallenge.challengeNonce[0]! ^ 1;
    for (const changed of [
      digest(changedContext, "allow_time_window", 900_000),
      digest(changedDescription, "allow_time_window", 900_000),
      digest(changedChallenge, "allow_time_window", 900_000),
      digest(fixture.approval, "allow_time_window", 600_000),
      digest(fixture.approval, "allow_always"),
    ]) {
      expect(changed).not.toBe(baseline);
    }
    expect(() =>
      grantApprovalSubjectSha256(
        fixture.approval,
        "allow_always",
        900_000,
      )
    ).toThrow("effective duration");
    expect(() =>
      grantApprovalSubjectSha256(
        fixture.approval,
        "allow_time_window",
      )
    ).toThrow("effective duration");
  });

  test("rejects purpose, identity, subject, challenge, freshness, and key drift", () => {
    const cases = [
      (fixture: ReturnType<typeof approvalFixture>) => {
        fixture.assertion.statement!.purpose = ApprovalPurpose.AUTONOMY;
      },
      (fixture: ReturnType<typeof approvalFixture>) => {
        fixture.assertion.statement!.askUid = "ask_other";
      },
      (fixture: ReturnType<typeof approvalFixture>) => {
        fixture.assertion.statement!.selectedOptionKey = "allow_always";
      },
      (fixture: ReturnType<typeof approvalFixture>) => {
        fixture.assertion.statement!.subjectDigestSha256[0] =
          fixture.assertion.statement!.subjectDigestSha256[0]! ^ 1;
      },
      (fixture: ReturnType<typeof approvalFixture>) => {
        fixture.approval.challengeNonce[0] =
          fixture.approval.challengeNonce[0]! ^ 1;
      },
      (fixture: ReturnType<typeof approvalFixture>) => {
        fixture.assertion.approvalKeyFingerprintSha256[0] =
          fixture.assertion.approvalKeyFingerprintSha256[0]! ^ 1;
      },
      (fixture: ReturnType<typeof approvalFixture>) => {
        fixture.assertion.statement!.expiresAt = timestamp(now.getTime());
        fixture.assertion.expiresAt = timestamp(now.getTime());
      },
    ];
    for (const mutate of cases) {
      const fixture = approvalFixture();
      mutate(fixture);
      expect(() => prepareGrantApprovalProof(fixture.context))
        .toThrow(GrantApprovalProofError);
    }
  });
});

function approvalFixture() {
  const pair = generateKeyPairSync("ed25519");
  const der = pair.publicKey.export({ type: "spki", format: "der" });
  const publicKey = create(PublicSigningKeySchema, {
    algorithm: SigningAlgorithm.ED25519,
    publicKey: new Uint8Array(der.subarray(der.length - 32)),
  });
  const approval = create(GrantApprovalSchema, {
    context: create(EvaluateGrantRequestSchema, {
      principalUid: "pri_delegate",
      participantUid: "prt_delegate",
      capability: "profile.work/1",
      level: GrantLevel.EXECUTE,
      spaceUid: "spc_work",
    }),
    capabilityDescription: "Start this manual Work item",
    challengeNonce: new Uint8Array(32).fill(0x61),
  });
  const statement = create(ApprovalStatementSchema, {
    purpose: ApprovalPurpose.GRANT,
    hostUid: "host_local",
    clientUid: "clt_phone",
    principalUid: "pri_owner",
    askUid: "ask_work",
    selectedOptionKey: "allow_time_window",
    subjectDigestSha256: grantApprovalSubjectSha256(
      approval,
      "allow_time_window",
      900_000,
    ),
    challengeNonce: approval.challengeNonce,
    issuedAt: timestamp(now.getTime() - 1_000),
    expiresAt: timestamp(now.getTime() + 10_000),
  });
  const approvalDigestSha256 = approvalStatementSha256(statement);
  const assertion = create(UserPresenceAssertionSchema, {
    clientUid: statement.clientUid,
    challengeNonce: statement.challengeNonce,
    approvalDigestSha256,
    issuedAt: statement.issuedAt,
    expiresAt: statement.expiresAt,
    signature: new Uint8Array(sign(
      null,
      approvalSignaturePayload(approvalDigestSha256),
      pair.privateKey,
    )),
    statement,
    approvalKeyFingerprintSha256: publicSigningKeyFingerprint(publicKey),
  });
  const context = {
    approval,
    selectedOptionKey: "allow_time_window" as const,
    effectiveValidForMs: 900_000,
    assertion,
    hostUid: statement.hostUid,
    clientUid: statement.clientUid,
    principalUid: statement.principalUid,
    askUid: statement.askUid!,
    approvalKey: publicKey,
    now,
  };
  create(GrantAnswerDetailSchema, {
    validForMs: 900_000n,
    userPresenceAssertion: assertion,
  });
  return { approval, assertion, publicKey, context };
}

function digest(
  approval: ReturnType<typeof approvalFixture>["approval"],
  choice: Parameters<typeof grantApprovalSubjectSha256>[1],
  effectiveValidForMs?: number,
): string {
  return Buffer.from(
    grantApprovalSubjectSha256(approval, choice, effectiveValidForMs),
  ).toString("hex");
}

function timestamp(milliseconds: number) {
  const seconds = Math.floor(milliseconds / 1_000);
  return create(TimestampSchema, {
    seconds: BigInt(seconds),
    nanos: (milliseconds - seconds * 1_000) * 1_000_000,
  });
}
