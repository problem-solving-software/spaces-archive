import {
  expect,
  pipeTriple,
  providerHome,
  recordingAddon,
  sealOptions,
  spawnVerifiedInstalledCodex,
  test,
} from "./verified-codex-spawn-helpers.ts";

test("adds only the explicit provider-governed marker and leaves managed requests unchanged", () => {
  const managedTriple = pipeTriple();
  const managed = recordingAddon(() => ({
    handle: managedTriple.handle, stdin: managedTriple.stdinFd,
    stdout: managedTriple.stdoutFd, stderr: managedTriple.stderrFd,
  }));
  spawnVerifiedInstalledCodex({ addon: managed.addon, providerHome, ...sealOptions() });
  expect(Object.keys(managed.calls[0]!).sort()).toEqual(["identity", "pathHint", "providerHome"]);

  const localTriple = pipeTriple();
  const local = recordingAddon(() => ({
    handle: localTriple.handle, stdin: localTriple.stdinFd,
    stdout: localTriple.stdoutFd, stderr: localTriple.stderrFd,
  }));
  spawnVerifiedInstalledCodex({
    addon: local.addon, providerHome, executionProfile: "provider_governed", ...sealOptions(),
  });
  expect(local.calls[0]).toMatchObject({ executionProfile: "provider_governed" });
});
