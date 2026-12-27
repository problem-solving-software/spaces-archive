import { expect, test } from "bun:test";
import { canonicalForeignSchemaSha256 } from "./codex-schema-canonicalization.ts";
import { discoverCodexAppServer, discoverCodexCandidate } from "./codex-app-server-discovery.ts";
import { discoveryFixture, isolatedCodexEnvironment, temporaryHome } from "./codex-app-server-adapter-helpers.ts";

const digest = canonicalForeignSchemaSha256(new TextEncoder().encode("{}"));
const tuple = { version: "codex-cli 0.147.0-alpha.6.5", schemaSha256: digest, v2SchemaSha256: digest };
async function fixtureOptions() {
  const home = await temporaryHome();
  return {
    executable: process.execPath,
    commandPrefix: [process.execPath, discoveryFixture, "old-version"],
    cwd: home, environment: isolatedCodexEnvironment(home),
    commandTimeoutMs: 2_000, shutdownGraceMs: 100,
  };
}

test("candidate-only discovery accepts a matching non-production fixture tuple", async () => {
  const result = await discoverCodexCandidate(await fixtureOptions(), tuple);
  expect(result.version).toBe(tuple.version);
  expect(result.schemaSha256).toBe(digest);
  expect(result.requestMethods.has("turn/start")).toBe(true);
});

test("candidate discovery refuses either wrong schema digest", async () => {
  for (const key of ["schemaSha256", "v2SchemaSha256"] as const) {
    await expect(discoverCodexCandidate(await fixtureOptions(), { ...tuple, [key]: "0".repeat(64) }))
      .rejects.toMatchObject({ code: "HARNESS_VERSION_UNSUPPORTED" });
  }
});

test("production discovery ignores an injected candidate override", async () => {
  const options = { ...await fixtureOptions(), expectedTuple: tuple };
  await expect(discoverCodexAppServer(options)).rejects.toMatchObject({ code: "HARNESS_VERSION_UNSUPPORTED" });
});
