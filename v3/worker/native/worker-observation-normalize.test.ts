import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const cases = await Bun.file(new URL("../src/fixtures/claude-observation-cases.json", import.meta.url)).json() as Array<{
  name: string; input?: unknown; rawInput?: string; repeatInput?: { text: string; count: number }; output: unknown;
}>;
describe.skipIf(process.platform !== "darwin" || process.arch !== "arm64")("native Claude normalization corpus", () => {
  let directory: string;
  let executable: string;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), "spaces-observation-normalize-"));
    executable = join(directory, "normalize");
    const harness = join(directory, "main.m");
    writeFileSync(harness, `#import <Foundation/Foundation.h>
#import "worker-observation-normalize.h"
int main(void) { @autoreleasepool {
 NSData *input = [[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
 NSError *error = nil;
 NSDictionary *result = SpacesWorkerNormalizeClaudeObservation(input, &error);
 NSDictionary *output = error ? @{ @"error": error.code == 2 ? @"too_large" : @"malformed" }
   : result ? @{ @"observation": result } : @{ @"ignored": @YES };
 NSData *encoded = [NSJSONSerialization dataWithJSONObject:output options:0 error:nil];
 [[NSFileHandle fileHandleWithStandardOutput] writeData:encoded];
 return 0;
}}
`);
    execFileSync("clang", ["-arch", "arm64", "-fobjc-arc", "-Wall", "-Wextra", "-Werror", "-Os",
      "-framework", "Foundation", "-I", import.meta.dir, "-o", executable, harness,
      join(import.meta.dir, "worker-observation-normalize.m")]);
  });
  afterAll(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });
  for (const fixture of cases) test(fixture.name, () => {
    const input = fixture.rawInput ?? (fixture.repeatInput
      ? fixture.repeatInput.text.repeat(fixture.repeatInput.count) : JSON.stringify(fixture.input));
    const result = spawnSync(executable, { input, encoding: "utf8", timeout: 3000 });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0); expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual(fixture.output);
  });
});
