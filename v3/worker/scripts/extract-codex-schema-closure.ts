#!/usr/bin/env bun
/**
 * Extracts a complete, deterministic schema closure slice from a generated
 * Codex app-server schema directory and writes it as a checked-in fixture.
 *
 * Usage:
 *   bun worker/scripts/extract-codex-schema-closure.ts <release> <schema-dir> <out-file>
 *
 * `<schema-dir>` is a directory produced by the pinned Codex build's
 *   `codex app-server generate-json-schema --out <dir>`
 *
 * The written slice carries canonical digests of the full generated aggregate
 * and v2 documents used for review-time provenance. The digests do not by
 * themselves prove the excerpt's origin; the compatibility evidence records
 * independent regeneration from each release's complete schema directory,
 * while the test suite checks deterministic self-consistency of the slice.
 *
 * This reads generated schema JSON only. It spawns nothing and reaches no
 * network.
 */

import { readFileSync, writeFileSync } from "node:fs";
import {
  CODEX_SCHEMA_CLOSURE_FILES,
  canonicalSha256,
  extractCodexSchemaClosure,
  serializeCodexSchemaClosure,
  type CodexSchemaDocumentName,
  type CodexSchemaSources,
} from "../src/codex-schema-closure.ts";

const [release, schemaDirectory, outFile] = process.argv.slice(2);
if (release === undefined || schemaDirectory === undefined || outFile === undefined) {
  process.stderr.write(
    "usage: extract-codex-schema-closure.ts <release> <schema-dir> <out-file>\n",
  );
  process.exit(2);
}

/** Reads and parses one generated document from the schema directory. */
export function readSchemaDocument(directory: string, relativePath: string): unknown {
  return JSON.parse(readFileSync(`${directory}/${relativePath}`, "utf8"));
}

const sources = Object.fromEntries(
  (Object.keys(CODEX_SCHEMA_CLOSURE_FILES) as CodexSchemaDocumentName[]).map((name) => [
    name,
    readSchemaDocument(schemaDirectory, CODEX_SCHEMA_CLOSURE_FILES[name]),
  ]),
) as CodexSchemaSources;

const closure = extractCodexSchemaClosure(release, sources, {
  aggregateSha256: canonicalSha256(
    readSchemaDocument(schemaDirectory, "codex_app_server_protocol.schemas.json"),
  ),
  v2Sha256: canonicalSha256(
    readSchemaDocument(schemaDirectory, CODEX_SCHEMA_CLOSURE_FILES.v2),
  ),
});

const serialized = serializeCodexSchemaClosure(closure);
writeFileSync(outFile, serialized);

process.stdout.write(
  `${release}: ${Object.keys(closure.definitions).length} definitions, ` +
    `aggregate ${closure.source.aggregateSha256.slice(0, 12)}, ` +
    `v2 ${closure.source.v2Sha256.slice(0, 12)}, ` +
    `${serialized.length} bytes -> ${outFile}\n`,
);
