import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { productionEntrypointCommand } from "./production-entrypoint-dispatch.ts";
import { CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF } from
  "../../shared/ts/installed-claude-code-profile.ts";

test("admits the fixed non-provider compatibility classifier command only as a sole argument", () => {
  expect(productionEntrypointCommand(["--codex-compatibility-classifier"]))
    .toBe("--codex-compatibility-classifier");
  expect(productionEntrypointCommand([
    "--codex-compatibility-classifier", "/caller/path",
  ])).toBeUndefined();
});

test("admits the supervised Codex observer only as an exact sole argument", () => {
  expect(productionEntrypointCommand(["--codex-app-server-observer"]))
    .toBe("--codex-app-server-observer");
  expect(productionEntrypointCommand(["--codex-app-server-observer", "secret"]))
    .toBeUndefined();
});

test("Claude profile without its installed-image seal fails before lease input", async () => {
  const child = Bun.spawn([process.execPath, new URL("./production-entrypoint.ts", import.meta.url).pathname], {
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      SPACES_WORKER_REF: "spaces.worker.runtime-v1",
      SPACES_HOST_SIGNING_ALGORITHM: "ed25519",
      SPACES_HOST_PUBLIC_KEY_HEX: "01".repeat(32),
      SPACES_WORKER_GENERATION: "1",
      SPACES_CLAUDE_CODE_PROVIDER_STATE_REF: CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
      SPACES_CLAUDE_CODE_PROVIDER_HOME: "/fixture/provider",
      SPACES_CLAUDE_CODE_PROVIDER_TMPDIR: "/fixture/provider/tmp",
    },
  });
  child.stdin.end();
  expect(await child.exited).toBe(1);
  expect(await new Response(child.stderr).text()).toBe("SEAL_ABSENT\n");
});

test("classifier dispatch carries only fixed descriptors and the transaction nonce", () => {
  const source = readFileSync(new URL("./production-entrypoint.ts", import.meta.url), "utf8");
  const diagnosticSource = readFileSync(
    new URL("./codex-compatibility-diagnostic.ts", import.meta.url),
    "utf8",
  );
  expect(source).toContain("codexCompatibilityClassificationMain");
  expect(diagnosticSource).toContain("SPACES_CODEX_ARTIFACT_FD");
  expect(diagnosticSource).toContain("SPACES_CODEX_RECEIPT_FD");
  expect(diagnosticSource).toContain("SPACES_CODEX_RELEASE_CONTEXT_FD");
  expect(diagnosticSource).toContain("SPACES_WORKER_DIAGNOSTIC_FD");
  expect(diagnosticSource).toContain("SPACES_CODEX_TRANSACTION_NONCE_HEX");
  expect(diagnosticSource).not.toContain("SPACES_CODEX_CLASSIFICATION_INPUT_FD");
  for (const forbidden of [
    "SPACES_CODEX_CLASSIFIER_PATH", "SPACES_CODEX_CLASSIFIER_COMMAND",
    "SPACES_CODEX_CLASSIFIER_PROFILE", "SPACES_CODEX_CLASSIFIER_PROVIDER",
  ]) expect(`${source}\n${diagnosticSource}`).not.toContain(forbidden);
});

test("production derives Codex launch posture from the lease and local selector only", () => {
  const source = readFileSync(new URL("./production-entrypoint.ts", import.meta.url), "utf8");
  expect(source).toContain("CODEX_LOCAL_USER_PROVIDER_STATE_REF");
  expect(source).toContain("context.lease.contextManifest?.workspacePathPrefixes[0]");
  expect(source).toContain("...(localAccount ? {} : { LC_ALL: \"C\" })");
  expect(source).not.toContain("SPACES_CODEX_EXECUTION_PROFILE");
  expect(source).not.toContain("SPACES_EXECUTION_PROFILE");
});

test("Claude probe command is exact and rejects malformed framing without starting a provider", async () => {
  expect(productionEntrypointCommand(["--claude-code-account-probe"])).toBe("--claude-code-account-probe");
  expect(productionEntrypointCommand(["--claude-code-account-probe", "--path=/tmp/provider"])).toBeUndefined();
  const child = Bun.spawn([process.execPath, new URL("./production-entrypoint.ts", import.meta.url).pathname,
    "--claude-code-account-probe"], { stdin: "pipe", stdout: "pipe", stderr: "pipe",
    env: { PATH: "/usr/bin:/bin", SPACES_WORKER_GENERATION: "1" } });
  child.stdin.write(new Uint8Array([0, 29, 0, 0, 0, 0]));
  child.stdin.end();
  expect(await child.exited).toBe(1);
  expect(await new Response(child.stdout).text()).toBe("");
  expect(await new Response(child.stderr).text()).toBe("WORKER_RUNTIME_INTERNAL\n");
});


test("Claude local account probe is a separate exact command with no extra arguments", async () => {
  expect(productionEntrypointCommand(["--claude-code-local-account-probe"]))
    .toBe("--claude-code-local-account-probe");
  // The account source is the lane, never a flag a caller could add to the managed lane.
  for (const invocation of [
    ["--claude-code-local-account-probe", "--local"],
    ["--claude-code-account-probe", "--local-user"],
    ["--claude-code-local-account-probe", "--home=/Users/example"],
  ]) expect(productionEntrypointCommand(invocation)).toBeUndefined();
  const child = Bun.spawn([process.execPath, new URL("./production-entrypoint.ts", import.meta.url).pathname,
    "--claude-code-local-account-probe"], { stdin: "pipe", stdout: "pipe", stderr: "pipe",
    env: { PATH: "/usr/bin:/bin", SPACES_WORKER_GENERATION: "1" } });
  child.stdin.write(new Uint8Array([0, 29, 0, 0, 0, 0]));
  child.stdin.end();
  expect(await child.exited).toBe(1);
  expect(await new Response(child.stdout).text()).toBe("");
  expect(await new Response(child.stderr).text()).toBe("WORKER_RUNTIME_INTERNAL\n");
});

test("Claude enrollment command is exact and rejects malformed framing before provider start", async () => {
  expect(productionEntrypointCommand(["--claude-code-enrollment"])).toBe("--claude-code-enrollment");
  expect(productionEntrypointCommand(["--claude-code-enrollment", "--mode=api_key"])).toBeUndefined();
  const child = Bun.spawn([process.execPath, new URL("./production-entrypoint.ts", import.meta.url).pathname,
    "--claude-code-enrollment"], { stdin: "pipe", stdout: "pipe", stderr: "pipe",
    env: { PATH: "/usr/bin:/bin", SPACES_WORKER_GENERATION: "1" } });
  child.stdin.write(new Uint8Array([0, 28, 0, 0, 0, 0]));
  child.stdin.end();
  expect(await child.exited).toBe(1);
  expect(await new Response(child.stdout).text()).toBe("");
  expect(await new Response(child.stderr).text()).toBe("WORKER_RUNTIME_INTERNAL\n");
});
