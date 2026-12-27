import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  observeCodexAppServerThroughTransport,
  type CodexCompatibilityObservation,
} from "./codex-compatibility-observation.ts";
import { discoverCodexAppServerThroughTransport } from "./codex-app-server-adapter.ts";
import { CODEX_APP_SERVER_SUPPORTED_SCHEMA } from "../../shared/ts/installed-codex-profile.ts";
import {
  analysisCountForTests,
  resetAnalysisCountForTests,
} from "./codex-schema-canonicalization.ts";

const encoder = new TextEncoder();

function schemaBodies(): readonly [Uint8Array, Uint8Array, Uint8Array, Uint8Array] {
  return [
    encoder.encode('{"definitions":{"z":1,"a":2}}'),
    encoder.encode('{"definitions":{"v2":true}}'),
    encoder.encode('{"oneOf":[{"properties":{"method":{"enum":["initialize","thread/start","thread/resume","thread/read","turn/start","turn/interrupt"]}}}]}'),
    encoder.encode('{"oneOf":[{"properties":{"method":{"enum":["initialized"]}}}]}'),
  ];
}

function transport(
  version = "codex-cli 0.149.0",
  bodies = schemaBodies(),
): Record<string, unknown> {
  return {
    runVersion: async () => ({
      stdout: encoder.encode(version.endsWith("\n") ? version : `${version}\n`),
      stderr: new Uint8Array(), exitCode: 0,
    }),
    generateSchemas: async () => ({
      stdout: new Uint8Array(), stderr: new Uint8Array(), exitCode: 0,
      schema: bodies[0], v2Schema: bodies[1], clientRequests: bodies[2],
      clientNotifications: bodies[3],
    }),
  };
}

describe("Codex compatibility observation", () => {
  test("keeps the explicit production version equality guard", () => {
    const source = readFileSync(
      new URL("./codex-app-server-transport-discovery.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain(
      "observation.version !== CODEX_APP_SERVER_SUPPORTED_SCHEMA.version",
    );
  });

  test("maps deep and node-limit failures to output-limit errors end to end", async () => {
    let deep = "0";
    for (let index = 0; index < 130; index += 1) deep = `[${deep}]`;
    await expect(observeCodexAppServerThroughTransport({
      transport: transport("codex-cli 0.149.0", [encoder.encode(deep), ...schemaBodies().slice(1)] as never) as never,
    })).rejects.toMatchObject({ code: "HARNESS_OUTPUT_LIMIT_EXCEEDED" });
    const many = `[${"0,".repeat(1_000_000)}0]`;
    await expect(observeCodexAppServerThroughTransport({
      transport: transport("codex-cli 0.149.0", [encoder.encode(many), ...schemaBodies().slice(1)] as never) as never,
    })).rejects.toMatchObject({ code: "HARNESS_OUTPUT_LIMIT_EXCEEDED" });
    await expect(discoverCodexAppServerThroughTransport({
      transport: transport("codex-cli 0.149.0", [encoder.encode(deep), ...schemaBodies().slice(1)] as never) as never,
    })).rejects.toMatchObject({ code: "HARNESS_OUTPUT_LIMIT_EXCEEDED" });
  });

  test("production analyzes each of the four bodies exactly once", async () => {
    resetAnalysisCountForTests();
    await expect(discoverCodexAppServerThroughTransport({
      transport: transport("codex-cli 0.148.0-alpha.15") as never,
    })).rejects.toBeInstanceOf(Error);
    expect(analysisCountForTests()).toBe(4);
  });


  test("observes an unpinned 0.149 candidate and returns all four bodies and digests", async () => {
    const observed = await observeCodexAppServerThroughTransport({
      transport: transport() as never,
    });
    expect(observed.version).toBe("codex-cli 0.149.0");
    expect(observed.bodies.map((body) => new TextDecoder().decode(body))).toEqual(
      schemaBodies().map((body) => new TextDecoder().decode(body)),
    );
    expect(observed.digests).toHaveLength(4);
    expect(observed.digests.every((digest) => /^[0-9a-f]{64}$/.test(digest))).toBe(true);
  });

  test("production discovery still rejects the unpinned candidate", async () => {
    await expect(discoverCodexAppServerThroughTransport({
      transport: transport() as never,
    })).rejects.toMatchObject({
      code: "HARNESS_VERSION_UNSUPPORTED",
      cause: { code: "VERSION_PIN_MISMATCH" },
    });
  });

  test("production rejects a pinned-schema candidate when only version changes", async () => {
    await expect(discoverCodexAppServerThroughTransport({
      transport: transport("codex-cli 0.149.0", schemaBodies()) as never,
    })).rejects.toMatchObject({ code: "HARNESS_VERSION_UNSUPPORTED" });
  });

  test("reports the typed schema pin mismatch after a matching version", async () => {
    await expect(discoverCodexAppServerThroughTransport({
      transport: transport(CODEX_APP_SERVER_SUPPORTED_SCHEMA.version, schemaBodies()) as never,
    })).rejects.toMatchObject({
      code: "HARNESS_VERSION_UNSUPPORTED",
      cause: { code: "SCHEMA_PIN_MISMATCH" },
    });
  });

  test.each([
    "codex-cli 0.149.0\nextra",
    "codex-cli 0.149.0\r\n",
    "codex-cli 0.149.0\t",
    "codex-cli 0.149.0\0",
    "codex-cli 0.149.0 é",
  ])("rejects non-grammar version output %j", async (version) => {
    await expect(observeCodexAppServerThroughTransport({
      transport: transport(version) as never,
    })).rejects.toMatchObject({ code: "HARNESS_VERSION_UNSUPPORTED" });
  });

  test("accepts only the documented terminal newline form", async () => {
    await expect(observeCodexAppServerThroughTransport({
      transport: transport("codex-cli 0.149.0\n") as never,
    })).resolves.toMatchObject({ version: "codex-cli 0.149.0" });
  });

  test("rejects raw version stdout without terminal LF", async () => {
    const raw = transport("codex-cli 0.149.0") as never as {
      runVersion: () => Promise<Record<string, unknown>>;
    };
    raw.runVersion = async () => ({
      stdout: encoder.encode("codex-cli 0.149.0"),
      stderr: new Uint8Array(), exitCode: 0,
    });
    await expect(observeCodexAppServerThroughTransport({ transport: raw as never }))
      .rejects.toMatchObject({ code: "HARNESS_VERSION_UNSUPPORTED" });
  });

  test("preserves nonzero version exit as not installed", async () => {
    const raw = transport() as never as {
      runVersion: () => Promise<Record<string, unknown>>;
    };
    raw.runVersion = async () => ({
      stdout: new Uint8Array(), stderr: new Uint8Array(), exitCode: 127,
    });
    await expect(discoverCodexAppServerThroughTransport({ transport: raw as never }))
      .rejects.toMatchObject({ code: "HARNESS_NOT_INSTALLED" });
  });

  test.each([
    ["missing body", [schemaBodies()[0], schemaBodies()[1], schemaBodies()[2], undefined]],
    ["empty body", [schemaBodies()[0], schemaBodies()[1], schemaBodies()[2], new Uint8Array()]],
    ["invalid UTF-8", [new Uint8Array([0xff]), schemaBodies()[1], schemaBodies()[2], schemaBodies()[3]]],
    ["non-JSON", [encoder.encode("not-json"), schemaBodies()[1], schemaBodies()[2], schemaBodies()[3]]],
  ] as const)("rejects %s schema evidence", async (_label, bodies) => {
    await expect(observeCodexAppServerThroughTransport({
      transport: transport("codex-cli 0.149.0", bodies as never) as never,
    })).rejects.toMatchObject({ code: expect.any(String) });
  });

  test("rejects duplicate JSON keys and oversized schema evidence", async () => {
    await expect(observeCodexAppServerThroughTransport({
      transport: transport("codex-cli 0.149.0", [
        encoder.encode('{"a":1,"a":2}'), ...schemaBodies().slice(1),
      ] as never) as never,
    })).rejects.toMatchObject({ code: expect.any(String) });
    await expect(observeCodexAppServerThroughTransport({
      transport: transport("codex-cli 0.149.0", [
        encoder.encode(`{"x":"${"x".repeat(100)}"}`), ...schemaBodies().slice(1),
      ] as never) as never,
      maximumSchemaBytes: 32,
    })).rejects.toMatchObject({ code: "HARNESS_OUTPUT_LIMIT_EXCEEDED" });
  });

  test("rejects credential, path, and authority fields from transport results", async () => {
    const hostile = transport() as { runVersion: () => Promise<Record<string, unknown>> };
    hostile.runVersion = async () => ({
      stdout: encoder.encode("codex-cli 0.149.0\n"), stderr: new Uint8Array(), exitCode: 0,
      providerHome: "/Users/example/.codex", credential: "secret", executable: "/tmp/codex",
    });
    await expect(observeCodexAppServerThroughTransport({
      transport: hostile as never,
    })).rejects.toMatchObject({ code: "HARNESS_TRANSPORT_RESULT_INVALID" });
  });

  test("uses deterministic canonical digests and exposes no authority fields", async () => {
    const first = await observeCodexAppServerThroughTransport({ transport: transport() as never });
    const reordered = Array.from(schemaBodies()) as [
      Uint8Array, Uint8Array, Uint8Array, Uint8Array,
    ];
    reordered[0] = encoder.encode('{"definitions":{"a":2,"z":1}}');
    const second = await observeCodexAppServerThroughTransport({
      transport: transport("codex-cli 0.149.0", reordered) as never,
    });
    expect(second.digests).toEqual(first.digests);
    expect(Object.keys(first).sort()).toEqual(["bodies", "digests", "version"]);
    const candidate: CodexCompatibilityObservation = first;
    expect("path" in candidate).toBe(false);
    expect("credentials" in candidate).toBe(false);
    expect("authority" in candidate).toBe(false);
  });
});
