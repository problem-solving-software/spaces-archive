import { expect, test } from "bun:test";
import {
  CLAUDE_CODE_ARGUMENT_VECTOR_DOMAIN,
  claudeCodeArgumentVectorSha256,
  claudeCodeCommand,
} from "./claude-code-command.ts";

test("builds distinct fresh and resumed commands with one shared digest domain", () => {
  const fresh = claudeCodeCommand({ executablePath: "/bin/claude", modelRef: "model", persistent: true });
  const resumed = claudeCodeCommand({
    executablePath: "/bin/claude", modelRef: "model", persistent: true, resumeSessionRef: "provider-session",
  });
  expect(resumed).toEqual([...fresh, "--resume", "provider-session"]);
  expect(fresh).toEqual([
    "/bin/claude", "--print", "--input-format", "stream-json", "--output-format", "stream-json",
    "--verbose", "--replay-user-messages", "--permission-prompt-tool", "stdio",
    "--permission-mode", "default", "--strict-mcp-config", "--disable-slash-commands",
    "--setting-sources", "user", "--safe-mode", "--model", "model",
  ]);
  expect(claudeCodeArgumentVectorSha256(fresh)).not.toEqual(claudeCodeArgumentVectorSha256(resumed));
  expect(new TextDecoder().decode(CLAUDE_CODE_ARGUMENT_VECTOR_DOMAIN)).toBe("spaces.v1/process-argument-vector/v1\0");
});

test("admits an empty argument but rejects an empty or malformed vector", () => {
  expect(claudeCodeArgumentVectorSha256(["a", ""])).toHaveLength(32);
  expect(() => claudeCodeArgumentVectorSha256([])).toThrow(
    "HARNESS_EXECUTABLE_INVALID",
  );
  expect(() => claudeCodeArgumentVectorSha256(["bad\0"])).toThrow(
    "HARNESS_EXECUTABLE_INVALID",
  );
});

test("shares the normative v1 argument-vector digest domain with the Codex helper", async () => {
  const { processArgumentVectorSha256 } = await import("./installed-codex-profile.ts");
  const vector = ["/opt/homebrew/Caskroom/claude-code/2.1.236/claude", "--print", "--model", "m"];
  expect(Buffer.from(claudeCodeArgumentVectorSha256(vector)).toString("hex"))
    .toBe(Buffer.from(processArgumentVectorSha256(vector)).toString("hex"));
});
