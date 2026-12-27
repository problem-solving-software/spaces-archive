import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { canonicalJson, validateJsonComplexity } from "./codex-schema-canonicalization.ts";

interface NumberVector { readonly input: string; readonly token: string; }
const vectors = JSON.parse(readFileSync(
  new URL("../../app/scripts/fixtures/codex-compatibility-diagnostic/json-number-vectors.json", import.meta.url),
  "utf8",
)) as NumberVector[];
const stringVectors = JSON.parse(readFileSync(
  new URL("../../app/scripts/fixtures/codex-compatibility-diagnostic/json-string-vectors.json", import.meta.url),
  "utf8",
)) as NumberVector[];
const depthVectors = JSON.parse(readFileSync(
  new URL("../../app/scripts/fixtures/codex-compatibility-diagnostic/json-depth-vectors.json", import.meta.url),
  "utf8",
)) as Array<{ depth: number; accept: boolean }>;

describe("frozen JavaScript JSON number tokens", () => {
  test.each(vectors)("canonicalizes $input at its JSON.stringify boundary", ({ input, token }) => {
    expect(canonicalJson({ n: Number(input) })).toBe(`{"n":${token}}`);
  });
  test.each(stringVectors)("canonicalizes UTF-16 keys and strings", ({ input, token }) => {
    expect(canonicalJson(JSON.parse(input))).toBe(token);
  });
  test.each(depthVectors)("applies shared depth bound at $depth", ({ depth, accept }) => {
    let value: unknown = 0;
    for (let index = 0; index < depth; index += 1) value = [value];
    if (accept) expect(() => validateJsonComplexity(value)).not.toThrow();
    else expect(() => validateJsonComplexity(value)).toThrow();
  });
});
