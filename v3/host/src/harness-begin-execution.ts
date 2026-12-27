import { create, toBinary } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";

import {
  BeginHarnessAuthenticationResponseSchema,
  type BeginHarnessAuthenticationRequest,
  type BeginHarnessAuthenticationResponse,
} from "../../sdk/ts/src/gen/spaces/v1/harness_service_pb.ts";
import type { CodexEnrollmentViewer } from "../../shared/ts/codex-enrollment-state.ts";
import type { CodexEnrollmentFlow } from "./codex-enrollment-flow.ts";
import type { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";

export interface HarnessBeginExecutionInput {
  readonly viewer: CodexEnrollmentViewer & { readonly clientUid?: string };
  readonly request: BeginHarnessAuthenticationRequest;
}

export interface HarnessBeginExecutionOptions {
  readonly flow: CodexEnrollmentFlow;
  readonly store: DurableHarnessEnrollmentStore;
  readonly now: () => number;
  readonly localGeneration: () => number;
  readonly durableGeneration: (local: number) => number;
  readonly invalidateProbeTruth: () => void;
}

function timestamp(milliseconds: number) {
  const seconds = Math.floor(milliseconds / 1_000);
  return create(TimestampSchema, {
    seconds: BigInt(seconds),
    nanos: Math.floor((milliseconds - seconds * 1_000) * 1_000_000),
  });
}

export async function executeHarnessBegin(
  input: HarnessBeginExecutionInput,
  options: HarnessBeginExecutionOptions,
): Promise<BeginHarnessAuthenticationResponse> {
  const { request, viewer } = input;
  const snapshot = await options.flow.begin({
    principalUid: viewer.principalUid,
    sessionUid: viewer.sessionUid,
    ...(viewer.clientUid === undefined ? {} : { clientUid: viewer.clientUid }),
    harnessRef: request.harnessRef,
    modeRef: request.modeRef,
    idempotencyKey: request.idempotencyKey,
  });
  if (snapshot.authenticationRef === undefined || snapshot.expiresAt === undefined) {
    throw new Error("Harness Begin did not produce a durable response binding");
  }
  const response = create(BeginHarnessAuthenticationResponseSchema, {
    authenticationRef: snapshot.authenticationRef,
    ...(snapshot.authorizationUrl === undefined ? {} : {
      authorizationUrl: snapshot.authorizationUrl,
    }),
    expiresAt: timestamp(snapshot.expiresAt),
  });
  options.store.commitBeginResponse({
    generation: options.durableGeneration(options.localGeneration()),
    authenticationRef: response.authenticationRef,
    response: toBinary(BeginHarnessAuthenticationResponseSchema, response),
    expiresAtMilliseconds: snapshot.expiresAt,
    updatedAtMilliseconds: options.now(),
    flowPhaseRef: snapshot.authorizationUrl === undefined
      ? "verifying_account"
      : "waiting_for_user",
  });
  options.invalidateProbeTruth();
  return response;
}
