import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CODEX_APP_SERVER_SUPPORTED_SCHEMA } from "../../shared/ts/installed-codex-profile.ts";
import { projectRecorded } from "./codex-app-server-contract-projection-helpers.ts";

describe("current installed Codex 0.153.4 contract", () => {
  test("binds the reviewed active tuple and fixture digests", () => {
    expect(CODEX_APP_SERVER_SUPPORTED_SCHEMA).toEqual({
      version: "codex-cli 0.153.4",
      schemaSha256: "e59f6d85b90aea65fc9ccae4cd0c477b6e02ac8afff9987c10667e69cd9a5aa7",
      v2SchemaSha256: "34e30a06f1be8f98dccfb6d47e08ef2237fb07a616f2140ccd86071227d6c403",
    });
    const closure = JSON.parse(readFileSync(new URL("../fixtures/codex-schema-closure-0.153.4.json", import.meta.url), "utf8"));
    expect(closure.release).toBe("0.153.4");
    expect(closure.source).toEqual({ aggregateSha256: CODEX_APP_SERVER_SUPPORTED_SCHEMA.schemaSha256, v2Sha256: CODEX_APP_SERVER_SUPPORTED_SCHEMA.v2SchemaSha256 });
    expect(projectRecorded("0.153.4")).toEqual(JSON.parse(readFileSync(new URL("../fixtures/codex-app-server-0.153.4-contract.json", import.meta.url), "utf8")));
  });
});
