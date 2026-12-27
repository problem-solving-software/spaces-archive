import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWorkerSpawnTestAddon } from "../native/worker-spawn-test-build.ts";

let directory: string;
let addonPath: string;
beforeAll(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), "spaces-enrollment-io-")));
  addonPath = join(directory, "SpacesWorkerSpawn.node");
  buildWorkerSpawnTestAddon({
    nativeDirectory: new URL("../native/", import.meta.url).pathname,
    modulePath: addonPath,
  });
});
afterAll(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });

test("start response supplies EOF while the Worker stays alive for control", async () => {
  const source = `
    import { InnerFrameWriter } from ${JSON.stringify(new URL("./enrollment-inner-io.ts", import.meta.url).pathname)};
    const addon = { exports: {} }; process.dlopen(addon, ${JSON.stringify(addonPath)});
    const writer = new InnerFrameWriter(1, () => {
      if (addon.exports.closeEnrollmentMainOutput() !== 0) throw new Error("close failed");
    });
    await writer.write(new Uint8Array([0, 28, 0, 0, 0, 1, 42]));
    await writer.close();
    await writer.close();
    await new Promise(resolve => setTimeout(resolve, 15000));
  `;
  const child = Bun.spawn([process.execPath, "-e", source], {
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const bytes = await Promise.race([
      new Response(child.stdout).bytes(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("response EOF missing while Worker alive")), 2000);
      }),
    ]);
    expect([...bytes]).toEqual([0, 28, 0, 0, 0, 1, 42]);
    expect(child.exitCode).toBeNull();
  } finally {
    clearTimeout(timer);
    child.kill();
    await child.exited;
  }
});
