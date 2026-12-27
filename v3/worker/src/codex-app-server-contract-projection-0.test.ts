import { describe, expect, test } from "bun:test";
import {
  ABSENT_FIELD,
  CodexContractProjectionError,
  projectCodexContract,
} from "./codex-app-server-contract-projection.ts";
import {
  contract,
  projectRecorded,
  recordedSources,
} from "./codex-app-server-contract-projection-helpers.ts";

describe("pinned Codex alpha.15 protocol-shape contract", () => {
test("binds every consumed method to its exact params definition", () => {
    expect(contract["binding:ClientRequest"]).toEqual({
      "initialize": "InitializeParams",
      "thread/start": "ThreadStartParams",
      "thread/resume": "ThreadResumeParams",
      "thread/read": "ThreadReadParams",
      "turn/start": "TurnStartParams",
      "turn/interrupt": "TurnInterruptParams",
    });
    expect(contract["binding:ServerNotification"]).toEqual({
      "item/completed": "ItemCompletedNotification",
      "turn/completed": "TurnCompletedNotification",
      "thread/tokenUsage/updated": "ThreadTokenUsageUpdatedNotification",
    });
  });

test("keeps every request field the adapter sends admissible", () => {
    // `thread/start` and `thread/resume` carry the restricted posture. The
    // adapter always sets these, so optional-with-null is admissible; absent is
    // not, because an ignored posture field is a silent capability widening.
    expect(contract["request:thread/start params"]).toEqual({
      approvalPolicy: "optional AskForApproval|null",
      cwd: "optional string|null",
      ephemeral: "optional boolean|null",
      model: "optional string|null",
      modelProvider: "optional string|null",
      sandbox: "optional SandboxMode|null",
    });
    expect(contract["request:thread/resume params"]).toEqual({
      approvalPolicy: "optional AskForApproval|null",
      cwd: "optional string|null",
      model: "optional string|null",
      modelProvider: "optional string|null",
      sandbox: "optional SandboxMode|null",
      threadId: "required string",
    });
    // Provider-terminal evidence depends on non-experimental includeTurns.
    expect(contract["request:thread/read params"]).toEqual({
      includeTurns: "optional boolean",
      threadId: "required string",
    });
    expect(contract["request:turn/start params"]).toEqual({
      approvalPolicy: "optional AskForApproval|null",
      cwd: "optional string|null",
      input: "required array<UserInput>",
      sandboxPolicy: "optional SandboxPolicy|null",
      threadId: "required string",
    });
    expect(contract["request:turn/interrupt params"]).toEqual({
      threadId: "required string",
      turnId: "required string",
    });
  });

test("keeps every response field the adapter reads required", () => {
    const threadResponse = {
      approvalPolicy: "required AskForApproval",
      cwd: "required AbsolutePathBuf",
      model: "required string",
      modelProvider: "required string",
      sandbox: "required SandboxPolicy",
      thread: "required Thread",
    };
    // The adapter rejects the posture unless all six agree, so a demotion to
    // optional would let a mismatched thread pass unnoticed.
    expect(contract["response:thread/start"]).toEqual(threadResponse);
    expect(contract["response:thread/resume"]).toEqual(threadResponse);
    expect(contract["response:thread/read"]).toEqual({ thread: "required Thread" });
    expect(contract["response:turn/start"]).toEqual({ turn: "required Turn" });
    expect(contract["response:turn/interrupt"]).toEqual({});
  });

test("keeps the thread and turn shapes the adapter correlates on", () => {
    expect(contract["shape:Thread"]).toEqual({
      cwd: "required AbsolutePathBuf",
      ephemeral: "required boolean",
      id: "required string",
      turns: "required array<Turn>",
    });
    expect(contract["shape:Turn"]).toEqual({
      completedAt: "optional integer|null",
      id: "required string",
      items: "required array<ThreadItem>",
      status: "required TurnStatus",
    });
    // Terminal evidence admits exactly these three and retries on inProgress.
    expect(contract["shape:TurnStatus values"]).toEqual({
      enum: "completed|interrupted|failed|inProgress",
    });
  });

test("keeps the final-answer item shape the adapter commits", () => {
    // Projected complete, not just the fields we read: `memoryCitation` is a
    // sibling the previous hand-maintained list dropped silently.
    expect(contract["shape:AgentMessageThreadItem"]).toEqual({
      id: "required string",
      memoryCitation: "optional MemoryCitation|null",
      phase: "optional MessagePhase|null",
      text: "required string",
      type: "required string",
    });
    expect(contract["closure:v2.ThreadItem#agentMessage required"]).toEqual({
      required: "id|text|type",
    });
    // The adapter refuses any item whose phase is not exactly final_answer.
    expect(contract["shape:MessagePhase values"]).toEqual({
      enum: "commentary|final_answer",
    });
    expect(contract["notification:item/completed"]).toEqual({
      item: "required ThreadItem",
      threadId: "required string",
      turnId: "required string",
    });
    expect(contract["notification:turn/completed"]).toEqual({
      threadId: "required string",
      turn: "required Turn",
    });
  });

test("keeps the token-usage notification and correlation shape", () => {
    // The usage parser rejects any object that is not exactly these keys. The
    // closure projects every reachable definition in full, so an added
    // *optional* provider field here — a hard runtime failure — is a diff.
    expect(contract["closure:v2.ThreadTokenUsageUpdatedNotification"]).toEqual({
      threadId: "required string",
      tokenUsage: "required ThreadTokenUsage",
      turnId: "required string",
    });
    expect(contract["closure:v2.ThreadTokenUsage"]).toEqual({
      last: "required TokenUsageBreakdown",
      modelContextWindow: "optional integer|null",
      total: "required TokenUsageBreakdown",
    });
    expect(contract["closure:v2.TokenUsageBreakdown"]).toEqual({
      cacheWriteInputTokens: "optional integer",
      cachedInputTokens: "required integer",
      inputTokens: "required integer",
      outputTokens: "required integer",
      reasoningOutputTokens: "required integer",
      totalTokens: "required integer",
    });
  });

test("keeps the exact restricted posture variants the adapter names", () => {
    expect(contract["shape:ReadOnlySandboxPolicy"]).toEqual({
      networkAccess: "optional boolean",
      type: "required string",
    });
    // Complete set again: `text_elements` is a constructed-side field we do not
    // send. It is optional today, so the value we build stays valid; the point
    // of pinning it is that a promotion to required becomes a visible diff.
    expect(contract["shape:TextUserInput"]).toEqual({
      text: "required string",
      text_elements: "optional array<TextElement>",
      type: "required string",
    });
    expect(contract["closure:clientRequest.UserInput#text required"]).toEqual({
      required: "text|type",
    });
    expect(contract["closure:v2.SandboxPolicy#readOnly required"]).toEqual({
      required: "type",
    });
  });

test("projects the nested initialize shapes the handshake constructs", () => {
    // Gap this closes: initialize params were projected only one level deep, so
    // a newly required member of ClientInfo or InitializeCapabilities — both
    // values the handshake builds — was invisible.
    expect(contract["closure:clientRequest.ClientInfo"]).toEqual({
      name: "required string",
      title: "optional string|null",
      version: "required string",
    });
    expect(contract["closure:clientRequest.ClientInfo required"]).toEqual({
      required: "name|version",
    });
    expect(contract["closure:clientRequest.InitializeCapabilities"]).toEqual({
      experimentalApi: "optional boolean",
      extensions: "optional object|null",
      mcpServerOpenaiFormElicitation: "optional boolean",
      optOutNotificationMethods: "optional array<string>|null",
      requestAttestation: "optional boolean",
    });
    expect(contract["closure:clientRequest.InitializeCapabilities required"]).toEqual({
      required: "",
    });
  });

test("pins union membership for the item type the runtime gates on", () => {
    // The harness throws HARNESS_EFFECT_ITEM_FORBIDDEN for any item that is not
    // exactly agentMessage/final_answer, so a *widened* ThreadItem union is a
    // live behavioural change: new members arrive and are refused at runtime.
    //
    // These are the real unions. The previous fixture recorded ThreadItem as a
    // single-member union because it was cut from a trimmed excerpt — which
    // made the widest live risk on this surface look like the narrowest. The
    // adapter accepts exactly one of these eighteen members; the other
    // seventeen are refused at runtime today, and pinning the full membership
    // is what makes a nineteenth arrival reviewable.
    expect(contract["closure:v2.ThreadItem variants"]).toEqual({
      variants: "agentMessage|collabAgentToolCall|commandExecution|contextCompaction|" +
        "dynamicToolCall|enteredReviewMode|exitedReviewMode|fileChange|hookPrompt|" +
        "imageGeneration|imageView|mcpToolCall|plan|reasoning|sleep|subAgentActivity|" +
        "userMessage|webSearch",
    });
    expect(contract["closure:v2.SandboxPolicy variants"]).toEqual({
      variants: "dangerFullAccess|externalSandbox|readOnly|workspaceWrite",
    });
    expect(contract["closure:clientRequest.UserInput variants"]).toEqual({
      variants: "audio|image|localAudio|localImage|mention|skill|text",
    });
  });

test("pins validation strictness and provider-substituted defaults", () => {
    // Neither shows up in a property type or a required set, yet both change
    // runtime behaviour: `additionalProperties: false` rejects the values we
    // construct, and a `default` is what the provider substitutes for a field
    // we omit. The restricted posture depends on these defaults holding.
    expect(contract["closure:clientRequest.SandboxPolicy#readOnly strictness"])
      .toEqual({ defaults: "networkAccess=false" });
    // Turn.itemsView defaults to "full"; a flip to a truncated view would mean
    // thread/read evidence silently stops carrying every item.
    expect(contract["closure:v2.Turn strictness"])
      .toEqual({ defaults: 'itemsView="full"' });

    // Closed objects that genuinely exist in the schema. The trimmed fixture
    // reported none at all, so this was previously asserted as "no definition
    // refuses unknown keys" — false, and false in the unsafe direction. The
    // set is pinned instead, so one appearing on a shape we construct is a
    // diff rather than a silent rejection of our messages.
    const closed = Object.entries(contract)
      .filter(([key, shape]) =>
        key.endsWith(" strictness") && shape.additionalProperties === "false"
      )
      .map(([key]) => key.replace(/ strictness$/, ""))
      .sort();
    expect(closed).toEqual([
      "closure:clientRequest.AskForApproval#GranularAskForApproval",
      "closure:v2.AskForApproval#GranularAskForApproval",
      "closure:v2.CodexErrorInfo#ActiveTurnNotSteerableCodexErrorInfo",
      "closure:v2.CodexErrorInfo#HttpConnectionFailedCodexErrorInfo",
      "closure:v2.CodexErrorInfo#ResponseStreamConnectionFailedCodexErrorInfo",
      "closure:v2.CodexErrorInfo#ResponseStreamDisconnectedCodexErrorInfo",
      "closure:v2.CodexErrorInfo#ResponseTooManyFailedAttemptsCodexErrorInfo",
      "closure:v2.SessionSource#CustomSessionSource",
      "closure:v2.SessionSource#SubAgentSessionSource",
      "closure:v2.SubAgentSource#OtherSubAgentSource",
      "closure:v2.SubAgentSource#ThreadSpawnSubAgentSource",
    ]);
    // None of the shapes the adapter actually constructs is closed, so the
    // messages we build cannot be rejected for carrying an extra key.
    for (const shape of [
      "closure:clientRequest.ThreadStartParams",
      "closure:clientRequest.ThreadResumeParams",
      "closure:clientRequest.TurnStartParams",
      "closure:clientRequest.SandboxPolicy#readOnly",
      "closure:clientRequest.UserInput#text",
    ]) {
      expect(closed).not.toContain(shape);
    }
  });

test("records no consumed field as absent from the pinned schema", () => {
    for (const [shape, fields] of Object.entries(contract)) {
      for (const [field, token] of Object.entries(fields)) {
        expect(`${shape}.${field}=${token}`).not.toContain(ABSENT_FIELD);
      }
    }
  });

test("pins the contract to the authorized compatibility tuple", () => {
    // This fixture is retained historical alpha.15 material; the active tuple
    // is checked by codex-app-server-current-contract.test.ts.
    expect(contract).toEqual(projectRecorded("alpha15"));
  });
});

describe("contract projection extractor", () => {
test("reproduces the checked-in contract from a generated schema directory", () => {
    // Exercised against the recorded alpha.15 generated schema so the fixture is
    // provably a projection of real provider output, not a hand-authored guess.
    expect(projectRecorded("alpha15")).toEqual(contract);
  });

test("projects both authentic releases to an identical consumed surface", () => {
    // Both slices are now genuine: alpha.9 and alpha.15 closures cut from two
    // different authentic generated directories, each bound to that release's
    // own full-schema digests. They project identically because the seven
    // definitions alpha.15 adds all sit outside the consumed closure.
    //
    // This is the readable restatement of the result. The authoritative,
    // byte-level version — which cannot miss an enum, pattern or const change
    // the way this projection can — lives in `codex-schema-closure.test.ts`.
    expect(projectRecorded("alpha9")).toEqual(projectRecorded("alpha15"));
    expect(projectRecorded("alpha15")).toEqual(contract);
  });

test("leaves no reference in the consumed closure unresolved", () => {
    // The unresolved-set acceptance is gone. Previously the recorded schemas
    // were trimmed excerpts that referenced leaf types they did not define, and
    // the projection recorded those dangling edges in a pinned "unresolved"
    // set — which meant a break inside AskForApproval, SandboxMode or
    // AbsolutePathBuf was invisible by construction while still reading as
    // covered.
    //
    // The closure slices are complete, so nothing dangles and the extractor
    // throws rather than tolerating a dangling edge.
    expect(contract["closure:membership"]!.unresolved).toBe("");
    const members = contract["closure:membership"]!.definitions!.split("|");
    // The leaf types that used to sit permanently unresolved are now genuinely
    // projected, so a newly required field on any of them is a visible diff.
    expect(members).toContain("v2.AskForApproval");
    expect(members).toContain("v2.AbsolutePathBuf");
    expect(members).toContain("clientRequest.SandboxMode");
    expect(members).toContain("clientRequest.UserInput");
    expect(members).toContain("clientRequest.SandboxPolicy");
  });

test("fails loudly when a consumed definition disappears", () => {
    const sources = recordedSources("alpha15");
    const v2 = structuredClone(sources.v2) as { definitions: Record<string, unknown> };
    delete v2.definitions.Thread;
    expect(() => projectCodexContract({ ...sources, v2 }))
      .toThrow(CodexContractProjectionError);
  });

test("fails loudly when a consumed method loses its params binding", () => {
    const sources = recordedSources("alpha15");
    const clientRequest = structuredClone(sources.clientRequest) as {
      oneOf: Array<Record<string, unknown>>;
    };
    clientRequest.oneOf = clientRequest.oneOf.filter((variant) => {
      const properties = variant.properties as Record<string, unknown> | undefined;
      const method = properties?.method as { enum?: unknown[] } | undefined;
      return method?.enum?.[0] !== "turn/interrupt";
    });
    expect(() => projectCodexContract({ ...sources, clientRequest }))
      .toThrow(CodexContractProjectionError);
  });

test("detects a requiredness demotion on a consumed field", () => {
    const sources = recordedSources("alpha15");
    const v2 = structuredClone(sources.v2) as {
      definitions: Record<string, { required?: string[] }>;
    };
    const turn = v2.definitions.Turn!;
    turn.required = (turn.required ?? []).filter((field) => field !== "status");
    const projected = projectCodexContract({ ...sources, v2 });
    expect(projected["shape:Turn"]!.status).toBe("optional TurnStatus");
    expect(projected).not.toEqual(contract);
  });

test("detects a retargeted reference on a consumed field", () => {
    const sources = recordedSources("alpha15");
    const v2 = structuredClone(sources.v2) as {
      definitions: Record<string, { properties?: Record<string, { $ref?: string }> }>;
    };
    // An in-closure target, so this exercises the retarget rather than the
    // unresolved-reference failure.
    v2.definitions.TurnCompletedNotification!.properties!.turn!.$ref =
      "#/definitions/TurnError";
    const projected = projectCodexContract({ ...sources, v2 });
    expect(projected["notification:turn/completed"]!.turn).toBe("required TurnError");
    expect(projected).not.toEqual(contract);
  });
});

describe("contract projection loss-of-signal negative controls", () => {
test("detects a newly required field added to a request the adapter sends", () => {
    // The adapter never sends this field, so a new *required* member of
    // ThreadStartParams means every thread/start we emit is now invalid.
    const sources = recordedSources("alpha15");
    const clientRequest = structuredClone(sources.clientRequest) as {
      definitions: Record<string, {
        properties?: Record<string, unknown>;
        required?: string[];
      }>;
    };
    const params = clientRequest.definitions.ThreadStartParams!;
    params.properties!.workspaceId = { type: "string" };
    params.required = [...(params.required ?? []), "workspaceId"];
    const projected = projectCodexContract({ ...sources, clientRequest });
    // Our own fields are untouched; the complete required-key set is what moves.
    expect(projected["request:thread/start params"]).toEqual(
      contract["request:thread/start params"],
    );
    expect(projected["closure:clientRequest.ThreadStartParams required"]!.required)
      .toContain("workspaceId");
    expect(projected).not.toEqual(contract);
  });

test("detects an added optional field on an exact-key-parsed notification", () => {
    // codex-token-usage.ts parses these params with exactRecord(), which
    // rejects *any* unexpected key. An added optional sibling is therefore a
    // hard runtime failure, not a benign addition.
    const sources = recordedSources("alpha15");
    const v2 = structuredClone(sources.v2) as {
      definitions: Record<string, { properties?: Record<string, unknown> }>;
    };
    v2.definitions.ThreadTokenUsageUpdatedNotification!.properties!.rateLimit = {
      type: "string",
    };
    const projected = projectCodexContract({ ...sources, v2 });
    expect(projected["closure:v2.ThreadTokenUsageUpdatedNotification"]!.rateLimit)
      .toBe("optional string");
    expect(projected).not.toEqual(contract);
  });

test("detects a retargeted array item reference on Turn.items", () => {
    // Turn.items stays "array" under a nested-ref retarget, so the element type
    // the harness reads as a ThreadItem could change invisibly.
    const sources = recordedSources("alpha15");
    const v2 = structuredClone(sources.v2) as {
      definitions: Record<string, {
        properties?: Record<string, { items?: { $ref?: string } }>;
      }>;
    };
    // Retargeted to a definition that is itself inside the closure, so the
    // change under test is the retarget alone rather than a dangling ref —
    // which is now fatal in its own right.
    v2.definitions.Turn!.properties!.items!.items!.$ref = "#/definitions/TurnError";
    const projected = projectCodexContract({ ...sources, v2 });
    expect(projected["shape:Turn"]!.items).toBe("required array<TurnError>");
    expect(projected).not.toEqual(contract);
  });

test("throws rather than recording a reference it cannot resolve", () => {
    // The removed acceptance, asserted directly. A `$ref` to a definition no
    // document carries used to land in a pinned "unresolved" set while the
    // projection still succeeded — so a trimmed fixture read as a contract.
    const sources = recordedSources("alpha15");
    const v2 = structuredClone(sources.v2) as {
      definitions: Record<string, { properties?: Record<string, { $ref?: string }> }>;
    };
    v2.definitions.TurnCompletedNotification!.properties!.turn!.$ref =
      "#/definitions/DefinitionThatDoesNotExist";
    expect(() => projectCodexContract({ ...sources, v2 }))
      .toThrow(CodexContractProjectionError);
  });

test("detects an added optional field on an exact-key-parsed nested shape", () => {
    // ThreadTokenUsage and TokenUsageBreakdown are parsed by the same
    // exactRecord() path, so additions there break the runtime identically.
    const sources = recordedSources("alpha15");
    const v2 = structuredClone(sources.v2) as {
      definitions: Record<string, { properties?: Record<string, unknown> }>;
    };
    v2.definitions.TokenUsageBreakdown!.properties!.audioTokens = { type: "integer" };
    const projected = projectCodexContract({ ...sources, v2 });
    expect(projected["closure:v2.TokenUsageBreakdown"]!.audioTokens).toBe("optional integer");
    expect(projected).not.toEqual(contract);
  });

test("detects a reshaped initialize request the handshake sends", () => {
    // initialize was bound by method name only; the params shape the adapter
    // fills was never projected.
    const sources = recordedSources("alpha15");
    const clientRequest = structuredClone(sources.clientRequest) as {
      definitions: Record<string, { required?: string[] }>;
    };
    const params = clientRequest.definitions.InitializeParams!;
    params.required = [...(params.required ?? []), "capabilities"];
    const projected = projectCodexContract({ ...sources, clientRequest });
    expect(projected["request:initialize params"]!.capabilities).toBe(
      "required InitializeCapabilities|null",
    );
    expect(projected).not.toEqual(contract);
  });

test("detects a newly required nested InitializeCapabilities field", () => {
    // Gap this closes: initialize params were projected one level deep only.
    // `capabilities` is a value the handshake *constructs*, so a newly required
    // member of InitializeCapabilities is a field we never send — the
    // initialize request is invalid — while the top-level params shape is
    // byte-identical. Before the closure this mutation was invisible.
    const sources = recordedSources("alpha15");
    const clientRequest = structuredClone(sources.clientRequest) as {
      definitions: Record<string, {
        properties?: Record<string, unknown>;
        required?: string[];
      }>;
    };
    const capabilities = clientRequest.definitions.InitializeCapabilities!;
    capabilities.properties!.protocolVersion = { type: "string" };
    capabilities.required = [...(capabilities.required ?? []), "protocolVersion"];
    const projected = projectCodexContract({ ...sources, clientRequest });
    // The one-level-deep view is unchanged — that is exactly the old blind spot.
    expect(projected["request:initialize params"]).toEqual(
      contract["request:initialize params"],
    );
    expect(projected["request:initialize params required"]).toEqual(
      contract["request:initialize params required"],
    );
    // The closure is what moves.
    expect(projected["closure:clientRequest.InitializeCapabilities required"]!.required)
      .toContain("protocolVersion");
    expect(projected).not.toEqual(contract);
  });

test("detects a newly required nested ClientInfo field", () => {
    // ClientInfo is likewise constructed by the handshake.
    const sources = recordedSources("alpha15");
    const clientRequest = structuredClone(sources.clientRequest) as {
      definitions: Record<string, {
        properties?: Record<string, unknown>;
        required?: string[];
      }>;
    };
    const clientInfo = clientRequest.definitions.ClientInfo!;
    clientInfo.properties!.platform = { type: "string" };
    clientInfo.required = [...(clientInfo.required ?? []), "platform"];
    const projected = projectCodexContract({ ...sources, clientRequest });
    expect(projected["request:initialize params"]).toEqual(
      contract["request:initialize params"],
    );
    expect(projected["closure:clientRequest.ClientInfo required"]!.required)
      .toContain("platform");
    expect(projected).not.toEqual(contract);
  });

test("detects a newly required TextUserInput field", () => {
    // The harness builds `input: [{ type: "text", text }]` for every turn/start.
    // A newly required member of the text variant invalidates every turn we
    // send, while the `turn/start` params shape stays "required array<UserInput>".
    const sources = recordedSources("alpha15");
    // The generator emits UserInput into both documents: `shape:TextUserInput`
    // is projected from v2, while the constructed closure entry resolves
    // against ClientRequest. A real schema change lands in both, so the control
    // mutates both — mutating one would test the projection's plumbing rather
    // than its sensitivity.
    type UnionDocument = {
      definitions: Record<string, {
        oneOf?: Array<{ properties?: Record<string, unknown>; required?: string[] }>;
      }>;
    };
    const clientRequest = structuredClone(sources.clientRequest) as UnionDocument;
    const v2 = structuredClone(sources.v2) as UnionDocument;
    for (const document of [clientRequest, v2]) {
      // Selected by discriminator value: the real UserInput union has seven
      // members and `text` is not first, so an index would hit a neighbour.
      const text = document.definitions.UserInput!.oneOf!.find(
        (variant) => (variant.properties?.type as { enum?: string[] })?.enum?.[0] === "text",
      )!;
      text.properties!.contentType = { type: "string" };
      text.required = [...(text.required ?? []), "contentType"];
    }
    const projected = projectCodexContract({ ...sources, clientRequest, v2 });
    expect(projected["request:turn/start params"]).toEqual(
      contract["request:turn/start params"],
    );
    expect(projected["shape:TextUserInput"]!.contentType).toBe("required string");
    expect(projected["closure:clientRequest.UserInput#text required"]!.required)
      .toContain("contentType");
    expect(projected).not.toEqual(contract);
  });

test("detects a newly required ReadOnlySandboxPolicy field", () => {
    // The harness constructs `{ type: "readOnly", networkAccess: false }`.
    const sources = recordedSources("alpha15");
    const v2 = structuredClone(sources.v2) as {
      definitions: Record<string, {
        oneOf?: Array<{ properties?: Record<string, unknown>; required?: string[] }>;
      }>;
    };
    // Selected by value: `readOnly` is not the first SandboxPolicy variant.
    const readOnly = v2.definitions.SandboxPolicy!.oneOf!.find(
      (variant) => (variant.properties?.type as { enum?: string[] })?.enum?.[0] === "readOnly",
    )!;
    readOnly.required = [...(readOnly.required ?? []), "networkAccess"];
    const projected = projectCodexContract({ ...sources, v2 });
    expect(projected["shape:ReadOnlySandboxPolicy"]!.networkAccess)
      .toBe("required boolean");
    expect(projected).not.toEqual(contract);
  });

test("detects a widened ThreadItem union the runtime would refuse", () => {
    // The harness throws HARNESS_EFFECT_ITEM_FORBIDDEN for any item that is not
    // exactly agentMessage/final_answer. A new union member therefore arrives on
    // item/completed and is *rejected* at runtime — a live behavioural change
    // that leaves the agentMessage variant, and so the old projection, untouched.
    const sources = recordedSources("alpha15");
    const v2 = structuredClone(sources.v2) as {
      definitions: Record<string, { oneOf?: unknown[] }>;
    };
    v2.definitions.ThreadItem!.oneOf!.push({
      title: "SpeculativeThreadItem",
      type: "object",
      properties: {
        id: { type: "string" },
        type: { enum: ["speculative"], type: "string" },
        summary: { type: "string" },
      },
      required: ["id", "type", "summary"],
    });
    const projected = projectCodexContract({ ...sources, v2 });
    // The variant we consume is untouched — the old blind spot.
    expect(projected["shape:AgentMessageThreadItem"]).toEqual(
      contract["shape:AgentMessageThreadItem"],
    );
    // Union membership is what moves.
    // The roll-up is sorted, so the new member lands in alphabetical position
    // rather than at the end — a reordered union must not churn the fixture.
    expect(projected["closure:v2.ThreadItem variants"]!.variants!.split("|"))
      .toEqual([
        ...contract["closure:v2.ThreadItem variants"]!.variants!.split("|"),
        "speculative",
      ].sort());
    expect(projected["closure:v2.ThreadItem#speculative required"]!.required)
      .toBe("id|summary|type");
    expect(projected).not.toEqual(contract);
  });

test("detects a removed ThreadItem variant the adapter depends on", () => {
    // The inverse: losing the agentMessage variant means no turn can ever
    // produce a final answer. This must fail loudly rather than project empty.
    const sources = recordedSources("alpha15");
    const v2 = structuredClone(sources.v2) as {
      definitions: Record<string, { oneOf?: unknown[] }>;
    };
    v2.definitions.ThreadItem!.oneOf = [];
    expect(() => projectCodexContract({ ...sources, v2 }))
      .toThrow(CodexContractProjectionError);
  });

test("detects a definition leaving the reachable closure", () => {
    // If a consumed response stops referencing a shape, our parsing of that
    // shape is dead code against the new schema. Membership is pinned so the
    // structural change is reviewable rather than silent.
    const sources = recordedSources("alpha15");
    const v2 = structuredClone(sources.v2) as {
      definitions: Record<string, { properties?: Record<string, unknown> }>;
    };
    // ThreadItem is reached from both item/completed and Turn.items, so both
    // edges must be cut for it to actually leave the reachable set.
    v2.definitions.ItemCompletedNotification!.properties!.item = { type: "string" };
    v2.definitions.Turn!.properties!.items = { type: "array" };
    const projected = projectCodexContract({ ...sources, v2 });
    expect(projected["closure:membership"]!.definitions).not.toContain("v2.ThreadItem");
    expect(projected).not.toEqual(contract);
  });

test("detects a closed-object constraint added to a constructed shape", () => {
    // additionalProperties:false leaves every property type and required set
    // byte-identical while making any extra key we send a rejected message.
    const sources = recordedSources("alpha15");
    const clientRequest = structuredClone(sources.clientRequest) as {
      definitions: Record<string, {
        oneOf?: Array<{ properties?: Record<string, unknown>; additionalProperties?: boolean }>;
      }>;
    };
    clientRequest.definitions.UserInput!.oneOf!.find(
      (variant) => (variant.properties?.type as { enum?: string[] })?.enum?.[0] === "text",
    )!.additionalProperties = false;
    const projected = projectCodexContract({ ...sources, clientRequest });
    expect(projected["shape:TextUserInput"]).toEqual(contract["shape:TextUserInput"]);
    expect(projected["closure:clientRequest.UserInput#text strictness"]!
      .additionalProperties).toBe("false");
    expect(projected).not.toEqual(contract);
  });

test("detects a flipped default on a posture field", () => {
    // The harness sends networkAccess explicitly and asserts the echo, so this
    // particular flip is contained — but the default is pinned because the
    // omitted-field semantics of the restricted posture depend on it.
    const sources = recordedSources("alpha15");
    const v2 = structuredClone(sources.v2) as {
      definitions: Record<string, {
        oneOf?: Array<{ properties?: Record<string, { default?: unknown }> }>;
      }>;
    };
    v2.definitions.SandboxPolicy!.oneOf!.find(
      (variant) =>
        (variant.properties?.type as { enum?: string[] } | undefined)?.enum?.[0] === "readOnly",
    )!.properties!.networkAccess!.default = true;
    const projected = projectCodexContract({ ...sources, v2 });
    expect(projected["shape:ReadOnlySandboxPolicy"])
      .toEqual(contract["shape:ReadOnlySandboxPolicy"]);
    expect(projected["closure:v2.SandboxPolicy#readOnly strictness"])
      .toEqual({ defaults: "networkAccess=true" });
    expect(projected).not.toEqual(contract);
  });
});
