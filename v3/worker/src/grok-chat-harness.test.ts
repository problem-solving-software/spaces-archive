import { afterEach, expect, test } from "bun:test";
import { create, type MessageShape } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import {
  ContentPartSchema,
  ExecutionProfile,
  TextPartSchema,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionLeaseSchema,
  MaterializedContentPartSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { ReportUsageResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  AgentTurnProviderBindingSchema,
  ExecutionInterruptionCleanupDisposition,
  ExecutionLeaseInterruptionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { createGrokChatHarness } from "./grok-chat-harness.ts";
import type { HarnessContext, InterruptionCleanupHandler } from "./production-runtime.ts";

const MODEL_REF = "grok-4";
const COMPLETION_REF = "cmpl_fixture";
const API_KEY = "fixture-key-not-a-secret";
const STOP = { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

test("success streams deltas in order, binds the completion, and reports the usage chunk", async () => {
  const usageChunk = chunk({
    choices: [],
    usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, prompt_tokens_details: { cached_tokens: 4 } },
  });
  let observedRequest: { headers: Headers; body: unknown } | undefined;
  const endpointUrl = serve(async (request) => {
    observedRequest = { headers: request.headers, body: await request.json() };
    return sse([
      chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "" } }] }),
      content("Hel"),
      ": keepalive",
      content("lo"),
      content("!"),
      chunk(STOP),
      usageChunk,
      "[DONE]",
    ]);
  });
  const fixture = setup({ reportUsage: true });
  const result = await run(endpointUrl, fixture);

  expect(result.text).toBe("Hello!");
  expect(result.finalParts).toEqual([textPart("Hello!")]);
  const usage = create(TurnUsageSchema, { promptTokenCount: 12n, completionTokenCount: 3n, cachedPromptTokenCount: 4n });
  expect(result.finalLeaseCumulativeUsage).toEqual(usage);
  expect(fixture.evidence.progress).toEqual([
    { case: "partAdded", text: "Hel", providerEventRef: `${COMPLETION_REF}#0` },
    { case: "partDelta", appendText: "lo", providerEventRef: `${COMPLETION_REF}#1` },
    { case: "partDelta", appendText: "!", providerEventRef: `${COMPLETION_REF}#2` },
  ]);
  expect(fixture.evidence.sessionBinds).toEqual([{
    providerSessionRef: COMPLETION_REF,
    idempotencyKey: "grok-session:exl_grok",
    persistence: AgentProviderSessionPersistence.EPHEMERAL,
  }]);
  expect(fixture.evidence.turnBinds).toEqual([{ providerTurnRef: COMPLETION_REF, idempotencyKey: "grok-turn:exl_grok" }]);
  const evidenceSha256 = new Uint8Array(createHash("sha256").update(usageChunk).digest());
  expect(fixture.evidence.usage).toEqual([{
    leaseCumulativeUsage: usage,
    idempotencyKey: `grok-usage:${Buffer.from(evidenceSha256).toString("hex")}`,
    sourceEvidenceSha256: evidenceSha256,
  }]);
  expect(fixture.evidence.order).toEqual(["bind-session", "bind-turn", "progress", "progress", "progress", "usage"]);

  expect(observedRequest?.body).toEqual({
    model: MODEL_REF,
    messages: [{ role: "user", content: "fixture input" }],
    stream: true,
    stream_options: { include_usage: true },
  });
  expect(observedRequest?.headers.get("authorization")).toBe(`Bearer ${API_KEY}`);
  expect(observedRequest?.headers.get("content-type")).toBe("application/json");
  expect(observedRequest?.headers.get("accept")).toBe("text/event-stream");
  for (const ambient of ["cookie", "x-api-key", "api-key", "openai-organization"]) {
    expect(observedRequest?.headers.has(ambient)).toBe(false);
  }
});

test("a response without usage completes with zero usage only when nothing obliges a report", async () => {
  const endpointUrl = serve(() => sse([content("ok"), chunk(STOP), "[DONE]"]));
  const unobliged = setup({ reportUsage: false });
  const result = await run(endpointUrl, unobliged);
  expect(result.text).toBe("ok");
  expect(result.finalLeaseCumulativeUsage).toEqual(create(TurnUsageSchema));
  expect(unobliged.evidence.usage).toEqual([]);

  const obliged = setup({ reportUsage: true });
  await expectFailure(run(endpointUrl, obliged), "HARNESS_USAGE_MISSING", "provider_protocol_violation");
  expect(obliged.evidence.progress.length).toBe(1);

  const withUsage = serve(() => sse([
    content("ok"),
    chunk(STOP),
    chunk({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
    "[DONE]",
  ]));
  const unauthorized = setup({ reportUsage: false });
  await expectFailure(run(withUsage, unauthorized), "HARNESS_USAGE_AUTHORITY_MISSING", "provider_protocol_violation");
  expect(unauthorized.evidence.usage).toEqual([]);
});

test("non-2xx statuses fail closed with typed codes and never touch the stream", async () => {
  for (const [status, code, reasonRef] of [
    [401, "HARNESS_HTTP_UNAUTHORIZED", "harness_capability_missing"],
    [403, "HARNESS_HTTP_UNAUTHORIZED", "harness_capability_missing"],
    [429, "HARNESS_HTTP_RATE_LIMITED", "provider_unresponsive"],
    [500, "HARNESS_HTTP_SERVER_ERROR", "provider_unresponsive"],
    [404, "HARNESS_HTTP_REJECTED", "provider_protocol_violation"],
  ] as const) {
    const endpointUrl = serve(() => new Response(
      JSON.stringify({ error: { message: "rejected" } }),
      { status, headers: { "content-type": "application/json" } },
    ));
    const fixture = setup({ reportUsage: true });
    const failure = await expectFailure(run(endpointUrl, fixture), code, reasonRef);
    expect(failure.phaseRef).toBe("session");
    expect(fixture.evidence.order).toEqual([]);
  }
});

test("malformed SSE, malformed JSON, and a non-SSE content type fail closed", async () => {
  const cases: Array<[Response | string[], string]> = [
    [["event: message", chunk({ choices: [] })], "HARNESS_STREAM_MALFORMED"],
    [["{not json"], "HARNESS_CHUNK_MALFORMED"],
    [[chunk({ choices: [] }).replace("chat.completion.chunk", "chat.completion")], "HARNESS_CHUNK_MALFORMED"],
    [[chunk(STOP), "[DONE]", chunk({ choices: [] })], "HARNESS_STREAM_MALFORMED"],
    [[chunk(STOP), content("late")], "HARNESS_STREAM_MALFORMED"],
    [[chunk({ id: "cmpl_a", choices: [] }), chunk({ id: "cmpl_b", choices: [] })], "HARNESS_STREAM_MALFORMED"],
    [new Response("{}", { status: 200, headers: { "content-type": "application/json" } }), "HARNESS_STREAM_MALFORMED"],
  ];
  for (const [body, code] of cases) {
    const endpointUrl = serve(() => body instanceof Response ? body : sse(body));
    const fixture = setup({ reportUsage: true });
    await expectFailure(run(endpointUrl, fixture), code, "provider_protocol_violation");
    expect(fixture.evidence.usage).toEqual([]);
  }
});

test("a truncated stream never completes the turn", async () => {
  for (const body of [[content("partial")], [content("partial"), "[DONE]"], [chunk(STOP)]]) {
    const endpointUrl = serve(() => sse(body));
    const failure = await expectFailure(
      run(endpointUrl, setup({ reportUsage: false })),
      "HARNESS_STREAM_TRUNCATED",
      "provider_protocol_violation",
    );
    expect(failure.phaseRef).toBe("turn");
  }
  const dropped = serve(() => streamed((controller) => {
    controller.enqueue(`data: ${content("half")}\n\ndata: {"id`);
    setTimeout(() => servers.at(-1)?.stop(true), 10);
  }));
  await expectFailure(
    run(dropped, setup({ reportUsage: false })),
    "HARNESS_STREAM_TRUNCATED",
    "provider_protocol_violation",
  );
});

test("oversize output, oversize response, and too many events fail closed", async () => {
  const chunks = Array.from({ length: 6 }, () => content("abcd"));
  const endpointUrl = serve(() => sse([...chunks, chunk(STOP), "[DONE]"]));

  const smallOutput = setup({ reportUsage: false, maximumOutputBytes: 10 });
  const outputFailure = await expectFailure(
    run(endpointUrl, smallOutput),
    "HARNESS_OUTPUT_LIMIT_EXCEEDED",
    "output_limit_exceeded",
  );
  expect(outputFailure.resourceLimitRef).toBe("maximum_output_bytes");
  expect(smallOutput.evidence.progress.length).toBe(2);

  await expectFailure(
    run(endpointUrl, setup({ reportUsage: false }), { maximumResponseBytes: 300 }),
    "HARNESS_RESPONSE_LIMIT_EXCEEDED",
    "output_limit_exceeded",
  );

  const fewEvents = setup({ reportUsage: false });
  await expectFailure(
    run(endpointUrl, fewEvents, { maximumProgressEvents: 3 }),
    "HARNESS_PROGRESS_LIMIT_EXCEEDED",
    "output_limit_exceeded",
  );
  expect(fewEvents.evidence.progress.length).toBe(3);
});

test("a stalled provider times out within the configured bound", async () => {
  const endpointUrl = serve(() => streamed((controller) => {
    controller.enqueue(`data: ${content("slow")}\n\n`);
  }));
  const fixture = setup({ reportUsage: false });
  const startedAt = Date.now();
  const failure = await expectFailure(
    run(endpointUrl, fixture, { timeoutMs: 100 }),
    "HARNESS_REQUEST_TIMEOUT",
    "provider_unresponsive",
  );
  expect(Date.now() - startedAt).toBeLessThan(5_000);
  expect(failure.phaseRef).toBe("turn");
  expect(fixture.evidence.progress.length).toBe(1);

  await expectFailure(
    run(endpointUrl, setup({ reportUsage: false, maximumWallTimeMs: 50n }), { timeoutMs: 60_000 }),
    "HARNESS_REQUEST_TIMEOUT",
    "provider_unresponsive",
  );
});

test("interruption aborts the fetch and cleanup acknowledges after settlement", async () => {
  let firstChunkSent: () => void = () => undefined;
  const sent = new Promise<void>((resolve) => { firstChunkSent = resolve; });
  const endpointUrl = serve(() => streamed((controller) => {
    controller.enqueue(`data: ${content("first")}\n\n`);
    firstChunkSent();
  }));
  const fixture = setup({ reportUsage: false });
  let settled = false;
  const outcome = run(endpointUrl, fixture).then(
    () => { throw new Error("unreachable"); },
    (error: unknown) => { settled = true; return error; },
  );
  await sent;
  while (fixture.evidence.progress.length === 0) await Bun.sleep(1);
  expect(fixture.evidence.interruptionCleanup).toBeDefined();
  const disposition = fixture.evidence.interruptionCleanup!(create(ExecutionLeaseInterruptionSchema));
  const error = await outcome;
  expect(settled).toBe(true);
  expect(await disposition).toBe(ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED);
  expect(error).toMatchObject({ reasonRef: "execution_cancelled", cause: { code: "HARNESS_INTERRUPTED" } });

  const alreadyInterrupted = setup({ reportUsage: false });
  alreadyInterrupted.interruption.abort();
  await expectFailure(run(endpointUrl, alreadyInterrupted), "HARNESS_INTERRUPTED", "execution_cancelled");
  expect(alreadyInterrupted.evidence.order).toEqual([]);
});

test("tool calls, extra choices, a foreign model echo, and non-stop finishes are rejected", async () => {
  const finish = (finish_reason: string) => chunk({ choices: [{ index: 0, delta: {}, finish_reason }] });
  const cases: Array<[string[], string, string]> = [
    [
      [chunk({ choices: [{ index: 0, delta: { tool_calls: [{ id: "call_1", type: "function" }] } }] })],
      "HARNESS_TOOL_CALLS_UNSUPPORTED",
      "provider_protocol_violation",
    ],
    [
      [chunk({ choices: [{ index: 0, delta: { content: "a" } }, { index: 1, delta: { content: "b" } }] })],
      "HARNESS_MULTIPLE_CHOICES",
      "provider_protocol_violation",
    ],
    [[chunk({ model: "grok-3", choices: [] })], "HARNESS_MODEL_MISMATCH", "provider_protocol_violation"],
    [[content("x"), finish("length")], "HARNESS_FINISH_REASON_LENGTH", "token_limit_exceeded"],
    [[finish("tool_calls")], "HARNESS_FINISH_REASON_TOOL_CALLS", "provider_protocol_violation"],
    [[finish("end_turn")], "HARNESS_FINISH_REASON_UNKNOWN", "provider_protocol_violation"],
  ];
  for (const [body, code, reasonRef] of cases) {
    const endpointUrl = serve(() => sse(body));
    await expectFailure(run(endpointUrl, setup({ reportUsage: false })), code, reasonRef);
  }
});

test("endpoint, credential, and profile preconditions fail before any request", async () => {
  for (const endpointUrl of [
    "not a url",
    "http://api.x.ai/v1/chat/completions",
    "ftp://127.0.0.1/x",
    "https://user:pw@api.x.ai/v1",
  ]) {
    expect(() => createGrokChatHarness({ endpointUrl, readApiKey })).toThrow(
      expect.objectContaining({ code: "HARNESS_ENDPOINT_INVALID" }),
    );
  }
  expect(() => createGrokChatHarness({ endpointUrl: "https://api.x.ai/v1/chat/completions", readApiKey, timeoutMs: 0 }))
    .toThrow(expect.objectContaining({ code: "HARNESS_LIMIT_INVALID" }));

  let requests = 0;
  const endpointUrl = serve(() => { requests += 1; return sse(["[DONE]"]); });
  await expectFailure(
    run(endpointUrl, setup({ reportUsage: false }), { readApiKey: async () => "" }),
    "HARNESS_CREDENTIAL_MISSING",
    "harness_capability_missing",
  );
  const native = setup({ reportUsage: false });
  native.context.lease.executionProfile = ExecutionProfile.NATIVE;
  const bound = setup({ reportUsage: false });
  bound.context.agentSession.providerSessionRef = "cmpl_previous";
  for (const fixture of [native, bound]) {
    await expectFailure(
      run(endpointUrl, fixture),
      "HARNESS_EXECUTION_PROFILE_UNSUPPORTED",
      "harness_compatibility_mismatch",
    );
  }
  const twoTurns = setup({ reportUsage: false });
  twoTurns.context.materializedContext.turns.push(twoTurns.context.materializedContext.turns[0]!);
  const contextFailure = await expectFailure(
    run(endpointUrl, twoTurns),
    "HARNESS_CONTEXT_UNSUPPORTED",
    "context_limit_exceeded",
  );
  expect(contextFailure.resourceLimitRef).toBe("maximum_context_bytes");
  expect(requests).toBe(0);
});

async function readApiKey(): Promise<string> {
  return API_KEY;
}

function run(
  endpointUrl: string,
  fixture: ReturnType<typeof setup>,
  overrides: Partial<Parameters<typeof createGrokChatHarness>[0]> = {},
) {
  return Promise.resolve(createGrokChatHarness({ endpointUrl, readApiKey, ...overrides })(fixture.context));
}

async function expectFailure(execution: Promise<unknown>, code: string, reasonRef: string) {
  const error: unknown = await execution.then(
    () => { throw new Error(`expected ${code}`); },
    (value: unknown) => value,
  );
  expect(error).toMatchObject({ name: "HarnessExecutionFailure", reasonRef, cause: { code } });
  return error as { reasonRef: string; phaseRef: string; resourceLimitRef?: string };
}

function serve(handler: (request: Request) => Response | Promise<Response>): string {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
  servers.push(server);
  return `http://127.0.0.1:${server.port}/v1/chat/completions`;
}

/** Events are `data:` payloads unless they already carry an SSE field or comment prefix. */
function sse(events: readonly string[]): Response {
  const body = events
    .map((event) => /^(:|event:|id:|retry:)/.test(event) ? `${event}\n\n` : `data: ${event}\n\n`)
    .join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function streamed(start: (controller: ReadableStreamDefaultController<string>) => void): Response {
  return new Response(new ReadableStream<string>({ start }), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function chunk(fields: Record<string, unknown>): string {
  return JSON.stringify({
    id: COMPLETION_REF,
    object: "chat.completion.chunk",
    created: 1_700_000_000,
    model: MODEL_REF,
    ...fields,
  });
}

function content(text: string): string {
  return chunk({ choices: [{ index: 0, delta: { content: text } }] });
}

function textPart(text: string) {
  return create(ContentPartSchema, { part: { case: "text", value: create(TextPartSchema, { text }) } });
}

function setup(options: {
  readonly reportUsage: boolean;
  readonly maximumOutputBytes?: number;
  readonly maximumWallTimeMs?: bigint;
}) {
  const evidence = {
    order: [] as string[],
    progress: [] as Array<Record<string, unknown>>,
    sessionBinds: [] as Array<Record<string, unknown>>,
    turnBinds: [] as Array<Record<string, unknown>>,
    usage: [] as Array<{
      leaseCumulativeUsage: MessageShape<typeof TurnUsageSchema>;
      idempotencyKey: string;
      sourceEvidenceSha256: Uint8Array;
    }>,
    interruptionCleanup: undefined as InterruptionCleanupHandler | undefined,
  };
  const interruption = new AbortController();
  const lease = create(ExecutionLeaseSchema, {
    executionLeaseUid: "exl_grok",
    agentSessionUid: "ags_grok",
    turnUid: "trn_output",
    participantUid: "prt_agent",
    executionProfile: ExecutionProfile.RESTRICTED,
    contextManifest: create(ContextManifestSchema, { turnUids: ["trn_input"] }),
    authority: create(ExecutionAuthoritySchema, {
      resources: {
        maximumOutputBytes: 4_096n,
        maximumContextBytes: 4_096n,
        ...(options.maximumWallTimeMs === undefined ? {} : { maximumWallTimeMs: options.maximumWallTimeMs }),
      },
      obligations: { reportUsage: options.reportUsage },
    }),
  });
  const agentSession = create(AgentSessionSchema, {
    agentSessionUid: "ags_grok",
    agentUid: "agt_grok",
    spaceUid: "spc_grok",
    threadUid: "thr_grok",
    harnessRef: "xai.grok-chat",
    providerRef: "xai",
    modelRef: MODEL_REF,
  });
  const materializedContext = create(MaterializedExecutionContextSchema, {
    inputTurnUid: "trn_input",
    turns: [create(MaterializedTurnSchema, {
      turnUid: "trn_input",
      participantUid: "prt_owner",
      threadUid: "thr_grok",
      spaceUid: "spc_grok",
      contentParts: [create(MaterializedContentPartSchema, { partIndex: 0, part: textPart("fixture input") })],
    })],
  });
  const context: HarnessContext = {
    lease,
    agentSession,
    materializedContext,
    environment: {},
    maximumOutputBytes: options.maximumOutputBytes ?? 1_024,
    acknowledgedProgressSeq: 0n,
    interruptionSignal: interruption.signal,
    registerInterruptionCleanup(handler) { evidence.interruptionCleanup = handler; },
    requireLeaseLive() {},
    async bindAgentSessionProvider(providerSessionRef, idempotencyKey, persistence) {
      evidence.order.push("bind-session");
      evidence.sessionBinds.push({ providerSessionRef, idempotencyKey, persistence });
      return create(AgentSessionSchema, { ...agentSession, providerSessionRef });
    },
    async bindAgentTurnProvider(providerTurnRef, idempotencyKey) {
      evidence.order.push("bind-turn");
      evidence.turnBinds.push({ providerTurnRef, idempotencyKey });
      return create(AgentTurnProviderBindingSchema, { turnUid: "trn_output", providerTurnRef });
    },
    async reportProgress(progress) {
      evidence.order.push("progress");
      const value = progress.progress;
      evidence.progress.push({
        case: value.case,
        ...(value.case === "partAdded" && value.value.part?.part.case === "text"
          ? { text: value.value.part.part.value.text }
          : {}),
        ...(value.case === "partDelta" ? { appendText: value.value.appendText } : {}),
        providerEventRef: progress.providerEventRef,
      });
      return BigInt(evidence.progress.length);
    },
    async reportProviderUsage(leaseCumulativeUsage, idempotencyKey, sourceEvidenceSha256) {
      evidence.order.push("usage");
      evidence.usage.push({
        leaseCumulativeUsage: create(TurnUsageSchema, leaseCumulativeUsage),
        idempotencyKey,
        sourceEvidenceSha256: new Uint8Array(sourceEvidenceSha256),
      });
      return create(ReportUsageResponseSchema);
    },
  };
  return { context, evidence, interruption };
}
