/** Codex 0.153.4 private observation normalization; no provider payload escapes.
 * Sweep keys hash (threadId, kind, updatedAt). Notification keys hash
 * (threadId, kind, turnId/itemId), or (threadId, kind, caller connectionEpoch,
 * per-connection notificationSequence). Only sweep keys promise reconnect stability.
 * Every tuple component has a four-byte big-endian UTF-8 byte-length prefix.
 */
import { createHash } from "node:crypto";
import { ObservationEvidenceKind as E, ReportedLaunchClassification as C } from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import { WorkerRuntimeError } from "./production-runtime.ts";

// The signed ingress helper accepts plain refs: worker/native/worker-observation-helper.m:24-55.
export const CODEX_OBSERVATION_PROVIDER_REF = "codex";

export function codexObservationKey(parts: readonly string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    const bytes = Buffer.from(part);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    hash.update(length).update(bytes);
  }
  return hash.digest("hex").slice(0, 32);
}

export function validCodexSessionRef(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 1024 &&
    !/\p{Cc}/u.test(value) && Buffer.from(value).toString() === value;
}

export function classifyCodexSource(value: unknown): C | null {
  validateCodexObservationShape("SessionSource", value);
  if (typeof value === "object" && value !== null && "subAgent" in value) return null;
  if (value === "cli" || value === "vscode") return C.INTERACTIVE_SURFACE;
  return value === "exec" ? C.AUTOMATION : C.UNKNOWN;
}

export function codexStatusEvidence(value: unknown): E | null {
  const status = validateCodexObservationShape("ThreadStatus", value);
  switch (status.type) {
    case "active": return (status.activeFlags as string[]).length ? E.PERMISSION_REQUESTED : E.INPUT_SUBMITTED;
    case "idle": return E.RESPONSE_STOPPED;
    default: return null;
  }
}

export function normalizeCodexThread(value: unknown, onDrop?: (error: WorkerRuntimeError) => void) {
  // Invalid refs are deliberately dropped rather than poisoning the entire page.
  if (record(value) && !validCodexSessionRef(value.id)) {
    onDrop?.(new WorkerRuntimeError("CODEX_OBSERVATION_SESSION_REF_INVALID"));
    return null;
  }
  const thread = validateCodexObservationShape("Thread", value);
  const reportedLaunchClassification = classifyCodexSource(thread.source);
  if (reportedLaunchClassification === null) return null;
  return {
    providerSessionRef: thread.id as string,
    reportedLaunchClassification,
    updatedAt: thread.updatedAt as number,
    evidenceKind: codexStatusEvidence(thread.status),
    cwd: thread.cwd as string,
    source: thread.source,
  };
}

export function validateCodexObservationShape(name: string, value: unknown): Record<string, unknown> {
  let remainingNodes = 20000;
  function matches(schema: unknown, input: unknown, depth = 0): boolean {
    if (--remainingNodes < 0 || depth > 64) throw new WorkerRuntimeError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
    if (schema === true) return true;
    if (!record(schema)) return false;
    if (typeof schema.$ref === "string") return matches(shapes[schema.$ref.split("/").at(-1)!], input, depth + 1);
    for (const keyword of ["allOf", "anyOf", "oneOf"] as const) {
      const choices = schema[keyword];
      if (Array.isArray(choices)) {
        const count = choices.filter(choice => matches(choice, input, depth + 1)).length;
        if (keyword === "allOf" ? count !== choices.length : keyword === "oneOf" ? count !== 1 : count === 0) return false;
      }
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(input)) return false;
    const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
    if (types.length && !types.some(type => {
      switch (type) {
        case "null": return input === null;
        case "object": return record(input);
        case "array": return Array.isArray(input);
        case "integer": return Number.isSafeInteger(input);
        case "number": return typeof input === "number" && Number.isFinite(input);
        default: return typeof input === type;
      }
    })) return false;
    if (typeof input === "number" && typeof schema.minimum === "number" && input < schema.minimum) return false;
    if (typeof input === "string" && Buffer.from(input).toString() !== input) return false;
    if (Array.isArray(input) && schema.items !== undefined && !input.every(item => matches(schema.items, item, depth + 1))) return false;
    if (record(input)) {
      if (Array.isArray(schema.required) && !schema.required.every(key => typeof key === "string" && Object.hasOwn(input, key))) return false;
      const properties = record(schema.properties) ? schema.properties : {};
      for (const [key, item] of Object.entries(input)) {
        if (Object.hasOwn(properties, key)) {
          if (!matches(properties[key], item, depth + 1)) return false;
        } else if (schema.additionalProperties === false) return false;
        else if (record(schema.additionalProperties) && !matches(schema.additionalProperties, item, depth + 1)) return false;
      }
    }
    return true;
  }
  if (!Object.hasOwn(shapes, name) || !matches(shapes[name], value)) throw new WorkerRuntimeError("HARNESS_PROTOCOL_MALFORMED");
  return value as Record<string, unknown>;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Pinned schema validation closure, derived from 0.153.4; documentation-only keys omitted.
const shapes: Record<string, unknown> = {
"Thread": {"properties":{"agentNickname":{"type":["string","null"]},"agentRole":{"type":["string","null"]},"cliVersion":{"type":"string"},"createdAt":{"format":"int64","type":"integer"},"cwd":{"allOf":[{"$ref":"#/definitions/AbsolutePathBuf"}]},"ephemeral":{"type":"boolean"},"forkedFromId":{"type":["string","null"]},"gitInfo":{"anyOf":[{"$ref":"#/definitions/GitInfo"},{"type":"null"}]},"historyMode":{"allOf":[{"$ref":"#/definitions/ThreadHistoryMode"}]},"id":{"type":"string"},"model":{"type":["string","null"]},"modelProvider":{"type":"string"},"name":{"type":["string","null"]},"parentThreadId":{"type":["string","null"]},"path":{"type":["string","null"]},"preview":{"type":"string"},"projectId":{"type":["string","null"]},"reasoningEffort":{"anyOf":[{"$ref":"#/definitions/ReasoningEffort"},{"type":"null"}]},"recencyAt":{"format":"int64","type":["integer","null"]},"section":{"anyOf":[{"$ref":"#/definitions/ThreadSection"},{"type":"null"}]},"sectionEnteredAt":{"format":"int64","type":["integer","null"]},"sessionId":{"type":"string"},"source":{"allOf":[{"$ref":"#/definitions/SessionSource"}]},"status":{"allOf":[{"$ref":"#/definitions/ThreadStatus"}]},"threadSource":{"anyOf":[{"$ref":"#/definitions/ThreadSource"},{"type":"null"}]},"turns":{"items":{"$ref":"#/definitions/Turn"},"type":"array"},"updatedAt":{"format":"int64","type":"integer"}},"required":["cliVersion","createdAt","cwd","ephemeral","id","modelProvider","preview","projectId","sessionId","source","status","turns","updatedAt"],"type":"object"},
"AbsolutePathBuf": {"type":"string"},
"GitInfo": {"properties":{"branch":{"type":["string","null"]},"originUrl":{"type":["string","null"]},"sha":{"type":["string","null"]}},"type":"object"},
"ThreadHistoryMode": {"enum":["legacy","paginated"],"type":"string"},
"ReasoningEffort": {"minLength":1,"type":"string"},
"ThreadSection": {"properties":{"appearance":{"anyOf":[{"$ref":"#/definitions/ThreadSectionAppearance"},{"type":"null"}]},"id":{"type":"string"},"name":{"type":"string"}},"required":["id","name"],"type":"object"},
"ThreadSectionAppearance": {"properties":{"color":{"type":["string","null"]},"icon":{"type":["string","null"]}},"type":"object"},
"SessionSource": {"oneOf":[{"enum":["cli","vscode","exec","appServer","unknown"],"type":"string"},{"additionalProperties":false,"properties":{"custom":{"type":"string"}},"required":["custom"],"type":"object"},{"additionalProperties":false,"properties":{"subAgent":{"$ref":"#/definitions/SubAgentSource"}},"required":["subAgent"],"type":"object"}]},
"SubAgentSource": {"oneOf":[{"enum":["review","compact","memory_consolidation"],"type":"string"},{"additionalProperties":false,"properties":{"thread_spawn":{"properties":{"agent_nickname":{"type":["string","null"]},"agent_path":{"anyOf":[{"$ref":"#/definitions/AgentPath"},{"type":"null"}]},"agent_role":{"type":["string","null"]},"depth":{"format":"int32","type":"integer"},"parent_thread_id":{"$ref":"#/definitions/ThreadId"}},"required":["depth","parent_thread_id"],"type":"object"}},"required":["thread_spawn"],"type":"object"},{"additionalProperties":false,"properties":{"other":{"type":"string"}},"required":["other"],"type":"object"}]},
"AgentPath": {"type":"string"},
"ThreadId": {"type":"string"},
"ThreadStatus": {"oneOf":[{"properties":{"type":{"enum":["notLoaded"],"type":"string"}},"required":["type"],"type":"object"},{"properties":{"type":{"enum":["idle"],"type":"string"}},"required":["type"],"type":"object"},{"properties":{"type":{"enum":["systemError"],"type":"string"}},"required":["type"],"type":"object"},{"properties":{"activeFlags":{"items":{"$ref":"#/definitions/ThreadActiveFlag"},"type":"array"},"type":{"enum":["active"],"type":"string"}},"required":["activeFlags","type"],"type":"object"}]},
"ThreadActiveFlag": {"enum":["waitingOnApproval","waitingOnUserInput"],"type":"string"},
"ThreadSource": {"type":"string"},
"Turn": {"properties":{"completedAt":{"format":"int64","type":["integer","null"]},"durationMs":{"format":"int64","type":["integer","null"]},"error":{"anyOf":[{"$ref":"#/definitions/TurnError"},{"type":"null"}]},"id":{"type":"string"},"items":{"items":{"$ref":"#/definitions/ThreadItem"},"type":"array"},"itemsView":{"allOf":[{"$ref":"#/definitions/TurnItemsView"}]},"startedAt":{"format":"int64","type":["integer","null"]},"status":{"$ref":"#/definitions/TurnStatus"}},"required":["id","items","status"],"type":"object"},
"TurnError": {"properties":{"additionalDetails":{"type":["string","null"]},"codexErrorInfo":{"anyOf":[{"$ref":"#/definitions/CodexErrorInfo"},{"type":"null"}]},"message":{"type":"string"},"misalignment":{"anyOf":[{"$ref":"#/definitions/MisalignmentErrorDetails"},{"type":"null"}]}},"required":["message"],"type":"object"},
"CodexErrorInfo": {"oneOf":[{"enum":["contextWindowExceeded","sessionBudgetExceeded","usageLimitExceeded","rateLimitExceeded","serverOverloaded","cyberPolicy","misalignmentPolicyViolation","internalServerError","unauthorized","badRequest","threadRollbackFailed","sandboxError","other"],"type":"string"},{"additionalProperties":false,"properties":{"httpConnectionFailed":{"properties":{"httpStatusCode":{"format":"uint16","minimum":0,"type":["integer","null"]}},"type":"object"}},"required":["httpConnectionFailed"],"type":"object"},{"additionalProperties":false,"properties":{"responseStreamConnectionFailed":{"properties":{"httpStatusCode":{"format":"uint16","minimum":0,"type":["integer","null"]}},"type":"object"}},"required":["responseStreamConnectionFailed"],"type":"object"},{"additionalProperties":false,"properties":{"responseStreamDisconnected":{"properties":{"httpStatusCode":{"format":"uint16","minimum":0,"type":["integer","null"]}},"type":"object"}},"required":["responseStreamDisconnected"],"type":"object"},{"additionalProperties":false,"properties":{"responseTooManyFailedAttempts":{"properties":{"httpStatusCode":{"format":"uint16","minimum":0,"type":["integer","null"]}},"type":"object"}},"required":["responseTooManyFailedAttempts"],"type":"object"},{"additionalProperties":false,"properties":{"activeTurnNotSteerable":{"properties":{"turnKind":{"$ref":"#/definitions/NonSteerableTurnKind"}},"required":["turnKind"],"type":"object"}},"required":["activeTurnNotSteerable"],"type":"object"}]},
"NonSteerableTurnKind": {"enum":["review","compact"],"type":"string"},
"MisalignmentErrorDetails": {"properties":{"detailedExplanation":{"type":["string","null"]},"errorType":{"type":["string","null"]},"steer":{"anyOf":[{"$ref":"#/definitions/MisalignmentSteer"},{"type":"null"}]}},"type":"object"},
"MisalignmentSteer": {"properties":{"message":{"type":"string"}},"required":["message"],"type":"object"},
"ThreadItem": {"oneOf":[{"properties":{"clientId":{"type":["string","null"]},"content":{"items":{"$ref":"#/definitions/UserInput"},"type":"array"},"id":{"type":"string"},"type":{"enum":["userMessage"],"type":"string"}},"required":["content","id","type"],"type":"object"},{"properties":{"fragments":{"items":{"$ref":"#/definitions/HookPromptFragment"},"type":"array"},"id":{"type":"string"},"type":{"enum":["hookPrompt"],"type":"string"}},"required":["fragments","id","type"],"type":"object"},{"properties":{"delivery":{"anyOf":[{"$ref":"#/definitions/AgentMessageDelivery"},{"type":"null"}]},"id":{"type":"string"},"memoryCitation":{"anyOf":[{"$ref":"#/definitions/MemoryCitation"},{"type":"null"}]},"phase":{"anyOf":[{"$ref":"#/definitions/MessagePhase"},{"type":"null"}]},"questions":{"items":{"$ref":"#/definitions/AsyncUserInputQuestion"},"type":["array","null"]},"text":{"type":"string"},"type":{"enum":["agentMessage"],"type":"string"}},"required":["id","text","type"],"type":"object"},{"properties":{"id":{"type":"string"},"name":{"type":"string"},"namespace":{"type":["string","null"]},"output":{"$ref":"#/definitions/FunctionCallOutputBody"},"type":{"enum":["functionCallOutput"],"type":"string"}},"required":["id","name","output","type"],"type":"object"},{"properties":{"id":{"type":"string"},"text":{"type":"string"},"type":{"enum":["plan"],"type":"string"}},"required":["id","text","type"],"type":"object"},{"properties":{"content":{"items":{"type":"string"},"type":"array"},"id":{"type":"string"},"summary":{"items":{"type":"string"},"type":"array"},"type":{"enum":["reasoning"],"type":"string"}},"required":["id","type"],"type":"object"},{"properties":{"aggregatedOutput":{"type":["string","null"]},"command":{"type":"string"},"commandActions":{"items":{"$ref":"#/definitions/CommandAction"},"type":"array"},"cwd":{"allOf":[{"$ref":"#/definitions/LegacyAppPathString"}]},"durationMs":{"format":"int64","type":["integer","null"]},"exitCode":{"format":"int32","type":["integer","null"]},"id":{"type":"string"},"pluginId":{"type":["string","null"]},"processId":{"type":["string","null"]},"scriptPath":{"type":["string","null"]},"source":{"allOf":[{"$ref":"#/definitions/CommandExecutionSource"}]},"status":{"$ref":"#/definitions/CommandExecutionStatus"},"type":{"enum":["commandExecution"],"type":"string"}},"required":["command","commandActions","cwd","id","status","type"],"type":"object"},{"properties":{"changes":{"items":{"$ref":"#/definitions/FileUpdateChange"},"type":"array"},"id":{"type":"string"},"status":{"$ref":"#/definitions/PatchApplyStatus"},"type":{"enum":["fileChange"],"type":"string"}},"required":["changes","id","status","type"],"type":"object"},{"properties":{"appContext":{"anyOf":[{"$ref":"#/definitions/McpToolCallAppContext"},{"type":"null"}]},"arguments":true,"durationMs":{"format":"int64","type":["integer","null"]},"error":{"anyOf":[{"$ref":"#/definitions/McpToolCallError"},{"type":"null"}]},"id":{"type":"string"},"mcpAppResourceUri":{"type":["string","null"]},"pluginId":{"type":["string","null"]},"readOnlyHint":{"type":["boolean","null"]},"result":{"anyOf":[{"$ref":"#/definitions/McpToolCallResult"},{"type":"null"}]},"server":{"type":"string"},"status":{"$ref":"#/definitions/McpToolCallStatus"},"tool":{"type":"string"},"type":{"enum":["mcpToolCall"],"type":"string"}},"required":["arguments","id","server","status","tool","type"],"type":"object"},{"properties":{"arguments":true,"contentItems":{"items":{"$ref":"#/definitions/DynamicToolCallOutputContentItem"},"type":["array","null"]},"durationMs":{"format":"int64","type":["integer","null"]},"id":{"type":"string"},"namespace":{"type":["string","null"]},"status":{"$ref":"#/definitions/DynamicToolCallStatus"},"success":{"type":["boolean","null"]},"tool":{"type":"string"},"type":{"enum":["dynamicToolCall"],"type":"string"}},"required":["arguments","id","status","tool","type"],"type":"object"},{"properties":{"agentsStates":{"additionalProperties":{"$ref":"#/definitions/CollabAgentState"},"type":"object"},"id":{"type":"string"},"model":{"type":["string","null"]},"prompt":{"type":["string","null"]},"reasoningEffort":{"anyOf":[{"$ref":"#/definitions/ReasoningEffort"},{"type":"null"}]},"receiverThreadIds":{"items":{"type":"string"},"type":"array"},"senderThreadId":{"type":"string"},"status":{"allOf":[{"$ref":"#/definitions/CollabAgentToolCallStatus"}]},"tool":{"allOf":[{"$ref":"#/definitions/CollabAgentTool"}]},"type":{"enum":["collabAgentToolCall"],"type":"string"}},"required":["agentsStates","id","receiverThreadIds","senderThreadId","status","tool","type"],"type":"object"},{"properties":{"agentPath":{"type":"string"},"agentThreadId":{"type":"string"},"id":{"type":"string"},"kind":{"$ref":"#/definitions/SubAgentActivityKind"},"type":{"enum":["subAgentActivity"],"type":"string"}},"required":["agentPath","agentThreadId","id","kind","type"],"type":"object"},{"properties":{"action":{"anyOf":[{"$ref":"#/definitions/WebSearchAction"},{"type":"null"}]},"id":{"type":"string"},"query":{"type":"string"},"results":{"items":true,"type":["array","null"]},"type":{"enum":["webSearch"],"type":"string"}},"required":["id","query","type"],"type":"object"},{"properties":{"id":{"type":"string"},"path":{"$ref":"#/definitions/LegacyAppPathString"},"type":{"enum":["imageView"],"type":"string"}},"required":["id","path","type"],"type":"object"},{"properties":{"durationMs":{"format":"uint64","minimum":0,"type":"integer"},"id":{"type":"string"},"type":{"enum":["sleep"],"type":"string"}},"required":["durationMs","id","type"],"type":"object"},{"properties":{"failure":{"anyOf":[{"$ref":"#/definitions/ImageGenerationFailure"},{"type":"null"}]},"id":{"type":"string"},"result":{"type":"string"},"revisedPrompt":{"type":["string","null"]},"savedPath":{"anyOf":[{"$ref":"#/definitions/AbsolutePathBuf"},{"type":"null"}]},"status":{"type":"string"},"transparentBackground":{"type":["boolean","null"]},"type":{"enum":["imageGeneration"],"type":"string"}},"required":["id","result","status","type"],"type":"object"},{"properties":{"id":{"type":"string"},"review":{"type":"string"},"type":{"enum":["enteredReviewMode"],"type":"string"}},"required":["id","review","type"],"type":"object"},{"properties":{"id":{"type":"string"},"review":{"type":"string"},"type":{"enum":["exitedReviewMode"],"type":"string"}},"required":["id","review","type"],"type":"object"},{"properties":{"id":{"type":"string"},"type":{"enum":["contextCompaction"],"type":"string"}},"required":["id","type"],"type":"object"}]},
"UserInput": {"oneOf":[{"properties":{"text":{"type":"string"},"text_elements":{"items":{"$ref":"#/definitions/TextElement"},"type":"array"},"type":{"enum":["text"],"type":"string"}},"required":["text","type"],"type":"object"},{"properties":{"detail":{"anyOf":[{"$ref":"#/definitions/ImageDetail"},{"type":"null"}]},"type":{"enum":["image"],"type":"string"},"url":{"type":"string"}},"required":["type","url"],"type":"object"},{"properties":{"detail":{"anyOf":[{"$ref":"#/definitions/ImageDetail"},{"type":"null"}]},"path":{"type":"string"},"type":{"enum":["localImage"],"type":"string"}},"required":["path","type"],"type":"object"},{"properties":{"type":{"enum":["audio"],"type":"string"},"url":{"type":"string"}},"required":["type","url"],"type":"object"},{"properties":{"path":{"type":"string"},"type":{"enum":["localAudio"],"type":"string"}},"required":["path","type"],"type":"object"},{"properties":{"name":{"type":"string"},"path":{"type":"string"},"type":{"enum":["skill"],"type":"string"}},"required":["name","path","type"],"type":"object"},{"properties":{"name":{"type":"string"},"path":{"type":"string"},"type":{"enum":["mention"],"type":"string"}},"required":["name","path","type"],"type":"object"}]},
"TextElement": {"properties":{"byteRange":{"allOf":[{"$ref":"#/definitions/ByteRange"}]},"placeholder":{"type":["string","null"]}},"required":["byteRange"],"type":"object"},
"ByteRange": {"properties":{"end":{"format":"uint","minimum":0,"type":"integer"},"start":{"format":"uint","minimum":0,"type":"integer"}},"required":["end","start"],"type":"object"},
"ImageDetail": {"enum":["auto","low","high","original"],"type":"string"},
"HookPromptFragment": {"properties":{"hookRunId":{"type":"string"},"text":{"type":"string"}},"required":["hookRunId","text"],"type":"object"},
"AgentMessageDelivery": {"enum":["async"],"type":"string"},
"MemoryCitation": {"properties":{"entries":{"items":{"$ref":"#/definitions/MemoryCitationEntry"},"type":"array"},"threadIds":{"items":{"type":"string"},"type":"array"}},"required":["entries","threadIds"],"type":"object"},
"MemoryCitationEntry": {"properties":{"lineEnd":{"format":"uint32","minimum":0,"type":"integer"},"lineStart":{"format":"uint32","minimum":0,"type":"integer"},"note":{"type":"string"},"path":{"type":"string"}},"required":["lineEnd","lineStart","note","path"],"type":"object"},
"MessagePhase": {"oneOf":[{"enum":["commentary"],"type":"string"},{"enum":["final_answer"],"type":"string"}]},
"AsyncUserInputQuestion": {"additionalProperties":false,"properties":{"options":{"items":{"type":"string"},"type":["array","null"]},"title":{"type":"string"}},"required":["title"],"type":"object"},
"FunctionCallOutputBody": {"anyOf":[{"type":"string"},{"items":{"$ref":"#/definitions/FunctionCallOutputContentItem"},"type":"array"}]},
"FunctionCallOutputContentItem": {"oneOf":[{"properties":{"text":{"type":"string"},"type":{"enum":["input_text"],"type":"string"}},"required":["text","type"],"type":"object"},{"properties":{"detail":{"anyOf":[{"$ref":"#/definitions/ImageDetail"},{"type":"null"}]},"image_url":{"type":"string"},"type":{"enum":["input_image"],"type":"string"}},"required":["image_url","type"],"type":"object"},{"properties":{"audio_url":{"type":"string"},"type":{"enum":["input_audio"],"type":"string"}},"required":["audio_url","type"],"type":"object"},{"properties":{"encrypted_content":{"type":"string"},"type":{"enum":["encrypted_content"],"type":"string"}},"required":["encrypted_content","type"],"type":"object"}]},
"CommandAction": {"oneOf":[{"properties":{"command":{"type":"string"},"name":{"type":"string"},"path":{"$ref":"#/definitions/LegacyAppPathString"},"type":{"enum":["read"],"type":"string"}},"required":["command","name","path","type"],"type":"object"},{"properties":{"command":{"type":"string"},"path":{"type":["string","null"]},"type":{"enum":["listFiles"],"type":"string"}},"required":["command","type"],"type":"object"},{"properties":{"command":{"type":"string"},"path":{"type":["string","null"]},"query":{"type":["string","null"]},"type":{"enum":["search"],"type":"string"}},"required":["command","type"],"type":"object"},{"properties":{"command":{"type":"string"},"type":{"enum":["unknown"],"type":"string"}},"required":["command","type"],"type":"object"}]},
"LegacyAppPathString": {"type":"string"},
"CommandExecutionSource": {"enum":["agent","userShell","unifiedExecStartup","unifiedExecInteraction"],"type":"string"},
"CommandExecutionStatus": {"enum":["inProgress","completed","failed","declined"],"type":"string"},
"FileUpdateChange": {"properties":{"diff":{"type":"string"},"kind":{"$ref":"#/definitions/PatchChangeKind"},"path":{"type":"string"}},"required":["diff","kind","path"],"type":"object"},
"PatchChangeKind": {"oneOf":[{"properties":{"type":{"enum":["add"],"type":"string"}},"required":["type"],"type":"object"},{"properties":{"type":{"enum":["delete"],"type":"string"}},"required":["type"],"type":"object"},{"properties":{"move_path":{"type":["string","null"]},"type":{"enum":["update"],"type":"string"}},"required":["type"],"type":"object"}]},
"PatchApplyStatus": {"enum":["inProgress","completed","failed","declined"],"type":"string"},
"McpToolCallAppContext": {"properties":{"actionName":{"type":["string","null"]},"appName":{"type":["string","null"]},"connectorId":{"type":"string"},"linkId":{"type":["string","null"]},"resourceUri":{"type":["string","null"]}},"required":["connectorId"],"type":"object"},
"McpToolCallError": {"properties":{"message":{"type":"string"}},"required":["message"],"type":"object"},
"McpToolCallResult": {"properties":{"_meta":true,"content":{"items":true,"type":"array"},"structuredContent":true},"required":["content"],"type":"object"},
"McpToolCallStatus": {"enum":["inProgress","completed","failed"],"type":"string"},
"DynamicToolCallOutputContentItem": {"oneOf":[{"properties":{"text":{"type":"string"},"type":{"enum":["inputText"],"type":"string"}},"required":["text","type"],"type":"object"},{"properties":{"imageUrl":{"type":"string"},"type":{"enum":["inputImage"],"type":"string"}},"required":["imageUrl","type"],"type":"object"},{"properties":{"audioUrl":{"type":"string"},"type":{"enum":["inputAudio"],"type":"string"}},"required":["audioUrl","type"],"type":"object"}]},
"DynamicToolCallStatus": {"enum":["inProgress","completed","failed"],"type":"string"},
"CollabAgentState": {"properties":{"message":{"type":["string","null"]},"status":{"$ref":"#/definitions/CollabAgentStatus"}},"required":["status"],"type":"object"},
"CollabAgentStatus": {"enum":["pendingInit","running","interrupted","completed","errored","shutdown","notFound"],"type":"string"},
"CollabAgentToolCallStatus": {"enum":["inProgress","completed","failed","interrupted"],"type":"string"},
"CollabAgentTool": {"enum":["spawnAgent","sendInput","resumeAgent","wait","closeAgent","sendMessage","followupTask","interruptAgent","listAgents"],"type":"string"},
"SubAgentActivityKind": {"enum":["started","interacted","interrupted","completed"],"type":"string"},
"WebSearchAction": {"oneOf":[{"properties":{"queries":{"items":{"type":"string"},"type":["array","null"]},"query":{"type":["string","null"]},"type":{"enum":["search"],"type":"string"}},"required":["type"],"type":"object"},{"properties":{"type":{"enum":["openPage"],"type":"string"},"url":{"type":["string","null"]}},"required":["type"],"type":"object"},{"properties":{"pattern":{"type":["string","null"]},"type":{"enum":["findInPage"],"type":"string"},"url":{"type":["string","null"]}},"required":["type"],"type":"object"},{"properties":{"type":{"enum":["other"],"type":"string"}},"required":["type"],"type":"object"}]},
"ImageGenerationFailure": {"oneOf":[{"properties":{"limitId":{"type":"string"},"resetsAt":{"format":"int64","type":["integer","null"]},"type":{"enum":["usageLimitExceeded"],"type":"string"}},"required":["limitId","type"],"type":"object"}]},
"TurnItemsView": {"oneOf":[{"enum":["notLoaded"],"type":"string"},{"enum":["summary"],"type":"string"},{"enum":["full"],"type":"string"}]},
"TurnStatus": {"enum":["completed","interrupted","failed","inProgress"],"type":"string"},
"ThreadLoadedListResponse": {"properties":{"data":{"items":{"type":"string"},"type":"array"},"nextCursor":{"type":["string","null"]}},"required":["data"],"type":"object"},
"ThreadListResponse": {"properties":{"backwardsCursor":{"type":["string","null"]},"data":{"items":{"$ref":"#/definitions/Thread"},"type":"array"},"nextCursor":{"type":["string","null"]}},"required":["data"],"type":"object"},
"ThreadReadResponse": {"properties":{"thread":{"$ref":"#/definitions/Thread"}},"required":["thread"],"type":"object"},
"ThreadStartedNotification": {"properties":{"thread":{"$ref":"#/definitions/Thread"}},"required":["thread"],"type":"object"},
"ThreadStatusChangedNotification": {"properties":{"status":{"$ref":"#/definitions/ThreadStatus"},"threadId":{"type":"string"}},"required":["status","threadId"],"type":"object"},
"ThreadQueueChangedNotification": {"properties":{"threadId":{"type":"string"}},"required":["threadId"],"type":"object"},
"TurnStartedNotification": {"properties":{"threadId":{"type":"string"},"turn":{"$ref":"#/definitions/Turn"}},"required":["threadId","turn"],"type":"object"},
"TurnCompletedNotification": {"properties":{"threadId":{"type":"string"},"turn":{"$ref":"#/definitions/Turn"}},"required":["threadId","turn"],"type":"object"},
"ItemStartedNotification": {"properties":{"item":{"$ref":"#/definitions/ThreadItem"},"startedAtMs":{"format":"int64","type":"integer"},"threadId":{"type":"string"},"turnId":{"type":"string"}},"required":["item","startedAtMs","threadId","turnId"],"type":"object"},
"ItemCompletedNotification": {"properties":{"completedAtMs":{"format":"int64","type":"integer"},"item":{"$ref":"#/definitions/ThreadItem"},"threadId":{"type":"string"},"turnId":{"type":"string"}},"required":["completedAtMs","item","threadId","turnId"],"type":"object"},
"ThreadClosedNotification": {"properties":{"threadId":{"type":"string"}},"required":["threadId"],"type":"object"},
"ThreadArchivedNotification": {"properties":{"threadId":{"type":"string"}},"required":["threadId"],"type":"object"},
"ThreadListParams": {"properties":{"archived":{"type":["boolean","null"]},"cursor":{"type":["string","null"]},"cwd":{"anyOf":[{"$ref":"#/definitions/ThreadListCwdFilter"},{"type":"null"}]},"limit":{"format":"uint32","minimum":0,"type":["integer","null"]},"modelProviders":{"items":{"type":"string"},"type":["array","null"]},"searchTerm":{"type":["string","null"]},"sectionId":{"type":["string","null"]},"sortDirection":{"anyOf":[{"$ref":"#/definitions/SortDirection"},{"type":"null"}]},"sortKey":{"anyOf":[{"$ref":"#/definitions/ThreadSortKey"},{"type":"null"}]},"sourceKinds":{"items":{"$ref":"#/definitions/ThreadSourceKind"},"type":["array","null"]},"useStateDbOnly":{"type":"boolean"}},"type":"object"},
"ThreadListCwdFilter": {"anyOf":[{"type":"string"},{"items":{"type":"string"},"type":"array"}]},
"SortDirection": {"enum":["asc","desc"],"type":"string"},
"ThreadSortKey": {"enum":["created_at","updated_at","recency_at","section_position"],"type":"string"},
"ThreadSourceKind": {"enum":["cli","vscode","exec","appServer","subAgent","subAgentReview","subAgentCompact","subAgentThreadSpawn","subAgentOther","unknown"],"type":"string"},
"InitializeResponse": {"properties":{"codexHome":{"allOf":[{"$ref":"#/definitions/v2/AbsolutePathBuf"}]},"platformFamily":{"type":"string"},"platformOs":{"type":"string"},"userAgent":{"type":"string"}},"required":["codexHome","platformFamily","platformOs","userAgent"],"type":"object"},
};
