import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { clone, create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";

import {
  ApprovalPurpose,
  ApprovalStatementSchema,
  AutonomyApprovalSchema,
  AutonomyApprovalVariantSchema,
  AutonomyAnswerDetailSchema,
  AutonomyEnvelopeSchema,
  AutonomyMode,
  CapabilityAllowanceSchema,
  GrantLevel,
  GrantScopeSchema,
  UserPresenceAssertionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  PublicSigningKeySchema,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { publicSigningKeyFingerprint } from "../../sdk/ts/src/session-auth.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  approvalSignaturePayload,
  approvalStatementSha256,
  autonomyApprovalSubjectSha256,
  AutonomyApprovalProofError,
  prepareAutonomyApprovalProof,
  verifyPreparedAutonomyApprovalProof,
} from "./autonomy-approval.ts";

const now = new Date("2026-07-19T12:00:00.000Z");

describe("autonomy approval proof", () => {
  test("verifies the exact purpose-bound signed approval without retaining raw proof", () => {
    const fixture = approvalFixture();
    const prepared = prepareAutonomyApprovalProof(fixture.context);
    expect(Buffer.from(prepared.subjectDigestSha256).toString("hex"))
      .toBe(Buffer.from(autonomyApprovalSubjectSha256(
        fixture.approval,
        fixture.variant,
        "approve",
      )).toString("hex"));
    expect(prepared.authorizationMethodRef)
      .toBe("spaces.user-presence/approval-key");
    expect(prepared.approvalDigestSha256).toEqual(
      fixture.assertion.approvalDigestSha256,
    );
    verifyPreparedAutonomyApprovalProof(
      fixture.assertion,
      fixture.publicKey,
      prepared,
    );

    const wrong = clone(UserPresenceAssertionSchema, fixture.assertion);
    wrong.signature[0] = wrong.signature[0]! ^ 0xff;
    expect(() =>
      verifyPreparedAutonomyApprovalProof(wrong, fixture.publicKey, prepared)
    ).toThrow(AutonomyApprovalProofError);
  });

  test("binds every complete approval component, selected variant, and outer option", () => {
    const { approval, variant } = approvalFixture();
    const baseline = digest(approval, variant, "approve");
    const mutations = [
      () => {
        const value = clone(AutonomyApprovalSchema, approval);
        value.delegatePrincipalUid = "pri_other";
        return digest(value, variant, "approve");
      },
      () => {
        const value = clone(AutonomyApprovalSchema, approval);
        value.delegateParticipantUid = "prt_other";
        return digest(value, variant, "approve");
      },
      () => {
        const value = clone(AutonomyApprovalSchema, approval);
        value.spaceUid = "spc_other";
        return digest(value, variant, "approve");
      },
      () => {
        const value = clone(AutonomyApprovalSchema, approval);
        value.threadUid = "thr_other";
        return digest(value, variant, "approve");
      },
      () => {
        const value = clone(AutonomyApprovalSchema, approval);
        value.missionDigestSha256[0] = value.missionDigestSha256[0]! ^ 1;
        return digest(value, variant, "approve");
      },
      () => {
        const value = clone(AutonomyApprovalSchema, approval);
        value.missionSummary = "A changed displayed mission";
        return digest(value, variant, "approve");
      },
      () => {
        const value = clone(AutonomyApprovalSchema, approval);
        value.challengeNonce[0] = value.challengeNonce[0]! ^ 1;
        return digest(value, variant, "approve");
      },
      () => {
        const value = clone(AutonomyApprovalSchema, approval);
        value.supersedesAutonomySessionUid = "aut_previous";
        return digest(value, variant, "approve");
      },
      () => {
        const value = clone(AutonomyApprovalSchema, approval);
        value.variants.push(clone(AutonomyApprovalVariantSchema, variant));
        value.variants[1]!.optionKey = "other";
        return digest(value, variant, "approve");
      },
      () => {
        const value = clone(AutonomyApprovalVariantSchema, variant);
        value.mode = AutonomyMode.FULL;
        return digest(approval, value, "approve");
      },
      () => {
        const value = clone(AutonomyApprovalVariantSchema, variant);
        value.envelopeDigestSha256[0] =
          value.envelopeDigestSha256[0]! ^ 1;
        return digest(approval, value, "approve");
      },
      () => digest(approval, variant, "approve-other"),
    ];
    for (const mutate of mutations) expect(mutate()).not.toBe(baseline);
  });

  test("rejects identity, subject, freshness, mirror, and key-purpose binding drift before signature", () => {
    const cases = [
      (fixture: ReturnType<typeof approvalFixture>) => {
        fixture.assertion.statement!.hostUid = "host_other";
      },
      (fixture: ReturnType<typeof approvalFixture>) => {
        fixture.assertion.statement!.selectedOptionKey = "other";
      },
      (fixture: ReturnType<typeof approvalFixture>) => {
        fixture.assertion.statement!.subjectDigestSha256[0] =
          fixture.assertion.statement!.subjectDigestSha256[0]! ^ 1;
      },
      (fixture: ReturnType<typeof approvalFixture>) => {
        fixture.assertion.challengeNonce[0] =
          fixture.assertion.challengeNonce[0]! ^ 1;
      },
      (fixture: ReturnType<typeof approvalFixture>) => {
        fixture.assertion.approvalKeyFingerprintSha256[0] =
          fixture.assertion.approvalKeyFingerprintSha256[0]! ^ 1;
      },
      (fixture: ReturnType<typeof approvalFixture>) => {
        fixture.assertion.statement!.expiresAt = timestamp(now.getTime());
        fixture.assertion.expiresAt = timestamp(now.getTime());
      },
      (fixture: ReturnType<typeof approvalFixture>) => {
        fixture.assertion.statement!.purpose = ApprovalPurpose.GRANT;
      },
    ];
    for (const mutate of cases) {
      const fixture = approvalFixture();
      mutate(fixture);
      expect(() => prepareAutonomyApprovalProof(fixture.context))
        .toThrow(AutonomyApprovalProofError);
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
  const envelope = create(AutonomyEnvelopeSchema, {
    capabilityAllowances: [create(CapabilityAllowanceSchema, {
      capability: "core.conversation",
      maximumLevel: GrantLevel.WRITE,
      scopes: [create(GrantScopeSchema, {
        scope: { case: "spaceUid", value: "spc_mission" },
      })],
    })],
    recipientRefs: ["person:owner"],
    serviceRefs: ["service:local"],
    networkDomainRefs: ["example.invalid"],
    maximumDispatchCount: 3,
    idleTimeoutMs: 60_000n,
  });
  const envelopeDigest = new Uint8Array(createHash("sha256")
    .update(canonicalProtoBytes(AutonomyEnvelopeSchema, envelope))
    .digest());
  const variant = create(AutonomyApprovalVariantSchema, {
    optionKey: "approve",
    mode: AutonomyMode.BALANCED,
    envelope,
    expiresAt: timestamp(now.getTime() + 60_000),
    envelopeDigestSha256: envelopeDigest,
  });
  const approval = create(AutonomyApprovalSchema, {
    delegatePrincipalUid: "pri_delegate",
    delegateParticipantUid: "prt_delegate",
    spaceUid: "spc_mission",
    threadUid: "thr_mission",
    missionDigestSha256: new Uint8Array(32).fill(0x11),
    missionSummary: "Complete the bounded local mission",
    variants: [variant],
    challengeNonce: new Uint8Array(32).fill(0x22),
  });
  const statement = create(ApprovalStatementSchema, {
    purpose: ApprovalPurpose.AUTONOMY,
    hostUid: "host_local",
    clientUid: "clt_phone",
    principalUid: "pri_owner",
    askUid: "ask_mission",
    selectedOptionKey: "approve",
    subjectDigestSha256: autonomyApprovalSubjectSha256(
      approval,
      variant,
      "approve",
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
    selectedVariant: variant,
    selectedOptionKey: "approve",
    assertion,
    hostUid: statement.hostUid,
    clientUid: statement.clientUid,
    principalUid: statement.principalUid,
    askUid: statement.askUid!,
    approvalKey: publicKey,
    now,
  };
  // Ensure the generated detail shape used by AnswerAsk remains constructible at this boundary.
  create(AutonomyAnswerDetailSchema, { userPresenceAssertion: assertion });
  return { approval, variant, assertion, publicKey, context };
}

function digest(
  approval: ReturnType<typeof approvalFixture>["approval"],
  variant: ReturnType<typeof approvalFixture>["variant"],
  option: string,
): string {
  return Buffer.from(
    autonomyApprovalSubjectSha256(approval, variant, option),
  ).toString("hex");
}

function timestamp(milliseconds: number) {
  const seconds = Math.floor(milliseconds / 1_000);
  return create(TimestampSchema, {
    seconds: BigInt(seconds),
    nanos: (milliseconds - seconds * 1_000) * 1_000_000,
  });
}
