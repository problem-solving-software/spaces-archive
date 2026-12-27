import {
  readFileSync,
} from "node:fs";
import {
  projectCodexContract,
  type CodexContractProjection,
} from "./codex-app-server-contract-projection.ts";

export const contract = JSON.parse(
  readFileSync(
    new URL("../fixtures/codex-app-server-alpha15-contract.json", import.meta.url),
    "utf8",
  ),
) as CodexContractProjection;
export const currentContract = JSON.parse(
  readFileSync(
    new URL("../fixtures/codex-app-server-0.153.4-contract.json", import.meta.url),
    "utf8",
  ),
) as CodexContractProjection;

export type RecordedRelease = "alpha9" | "alpha15" | "0.153.0-alpha.5" | "0.153.4";

export function recordedSources(release: RecordedRelease) {
  const closure = JSON.parse(
    readFileSync(
      new URL(`../fixtures/codex-schema-closure-${release}.json`, import.meta.url),
      "utf8",
    ),
  ) as { definitions: Record<string, unknown> };

  const documents: Record<string, Record<string, unknown>> = {
    v2: { definitions: {} },
    clientRequest: { definitions: {}, oneOf: [] },
    clientNotification: { definitions: {}, oneOf: [] },
    serverNotification: { definitions: {}, oneOf: [] },
    v1InitializeResponse: { definitions: {} },
  };
  for (const [key, node] of Object.entries(structuredClone(closure.definitions))) {
    // `<doc>#<method>` is a sliced method-binding variant, `<doc>.<Name>` a
    // definition, and a bare `<doc>` the document's own top-level schema.
    if (key.includes("#")) {
      (documents[key.slice(0, key.indexOf("#"))]!.oneOf as unknown[]).push(node);
      continue;
    }
    const dot = key.indexOf(".");
    if (dot < 0) {
      Object.assign(documents[key]!, node);
      continue;
    }
    (documents[key.slice(0, dot)]!.definitions as Record<string, unknown>)[
      key.slice(dot + 1)
    ] = node;
  }

  // The projection resolves request params against the ClientRequest document
  // and shared value types against v2. The closure keeps each document's own
  // refs self-contained, so the two maps are merged here to match how the
  // generator's full documents resolve.
  const v2Definitions = documents.v2!.definitions as Record<string, unknown>;
  const clientRequest = {
    ...documents.clientRequest,
    definitions: { ...v2Definitions, ...(documents.clientRequest!.definitions as object) },
  };
  return {
    v2: documents.v2 as unknown,
    clientRequest: clientRequest as unknown,
    serverNotification: documents.serverNotification as unknown,
    initializeResponse: documents.v1InitializeResponse as unknown,
  };
}

export function projectRecorded(release: RecordedRelease): CodexContractProjection {
  return projectCodexContract(recordedSources(release));
}

// Re-export for split test files.
export {
  describe,
  expect,
  test,
} from "bun:test";
export {
  readFileSync,
} from "node:fs";
export {
  ABSENT_FIELD,
  CodexContractProjectionError,
  projectCodexContract,
  type CodexContractProjection,
} from "./codex-app-server-contract-projection.ts";
export {
  CODEX_APP_SERVER_SUPPORTED_SCHEMA,
} from "./codex-app-server-adapter.ts";
