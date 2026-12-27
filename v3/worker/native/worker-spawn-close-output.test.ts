import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "bun:test";
import { buildWorkerSpawnTestAddon } from "./worker-spawn-test-build.ts";

test("closes stdout once and rejects caller descriptors", async () => {
  const root = mkdtempSync(join(Bun.env.TMPDIR ?? "/tmp", "spaces-worker-close-output-"));
  const addonPath = join(root, "SpacesWorkerSpawn.node");
  try {
    buildWorkerSpawnTestAddon({ nativeDirectory: import.meta.dir, modulePath: addonPath });
    const script = [
      "const fs=require('node:fs');const m={exports:{}};process.dlopen(m,process.argv[1]);",
      "let extra='';try{m.exports.closeEnrollmentMainOutput(1)}catch(e){extra=e.code||e.message}",
      "const first=m.exports.closeEnrollmentMainOutput();",
      "const reused=fs.openSync('/dev/null','w');if(reused!==1)throw new Error('stdout was not reused');",
      "const second=m.exports.closeEnrollmentMainOutput();",
      "const mode=fs.fstatSync(1).mode;const written=fs.writeSync(1,Buffer.from('x'));",
      "process.stderr.write(JSON.stringify({extra,first,second,reused,mode,written}));",
    ].join("");
    const child = Bun.spawn([process.execPath, "-e", script, addonPath], {
      stdout: "pipe", stderr: "pipe",
    });
    const [stderr, status] = await Promise.all([
      new Response(child.stderr).text(), child.exited,
    ]);
    if (status !== 0) throw new Error(`close output child exited ${status}: ${stderr}`);
    const observed = JSON.parse(stderr) as {
      extra: string; first: number; second: number; reused: number; mode: number; written: number;
    };
    if (observed.extra !== "SPAWN_REQUEST_INVALID" || observed.first !== 0 || observed.second !== 0 ||
        observed.reused !== 1 || observed.mode === 0 || observed.written !== 1) {
      throw new Error(`unexpected close output result: ${stderr}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
