import { describe, expect, test } from "bun:test";
import {
  fstatSync,
  writeSync,
} from "node:fs";
import {
  spawnVerifiedInstalledCodex,
  VerifiedCodexSpawnError,
  type VerifiedCodexSpawnAddon,
  type VerifiedCodexSpawnResult,
  type VerifiedCodexWaitStatus,
} from "./verified-codex-spawn.ts";
import {
  cleanups,
  pipeTriple,
  providerHome,
  recordingAddon,
  sealOptions,
  sealedFile,
  sealedIdentity,
  codeDirectoryHash,
} from "./verified-codex-spawn-helpers.ts";

describe("installed Codex sealed identity handoff", () => {
test("hands the addon the Host's seal rather than a locally measured one", () => {
    const triple = pipeTriple();
    const { addon, calls } = recordingAddon(() => ({
      handle: triple.handle,
      stdin: triple.stdinFd,
      stdout: triple.stdoutFd,
      stderr: triple.stderrFd,
    }));
    const path = sealedFile();
    // A seal that deliberately does not describe the file on disk. If the wrapper measured the
    // image itself, these values could not survive to the addon.
    const identity = sealedIdentity();
    spawnVerifiedInstalledCodex({ addon, providerHome, executablePath: path, identity });

    const sent = calls[0]!.identity as Record<string, unknown>;
    expect(sent.device).toBe("18446744073709551615");
    expect(sent.inode).toBe("9007199254740993");
    expect(sent.size).toBe("9007199254740995");
    expect(sent.modificationSeconds).toBe("9007199254740997");
    expect(sent.modificationNanoseconds).toBe("999999999");
    expect([...(sent.cdhash as Uint8Array)]).toEqual([...codeDirectoryHash]);
  });

test("carries exactly the six identity fields", () => {
    const triple = pipeTriple();
    const { addon, calls } = recordingAddon(() => ({
      handle: triple.handle,
      stdin: triple.stdinFd,
      stdout: triple.stdoutFd,
      stderr: triple.stderrFd,
    }));
    spawnVerifiedInstalledCodex({ addon, providerHome, ...sealOptions() });
    expect(Object.keys(calls[0]!.identity as object).sort()).toEqual([
      "cdhash",
      "device",
      "inode",
      "modificationNanoseconds",
      "modificationSeconds",
      "size",
    ]);
  });

test("rejects a code directory hash of the wrong width", () => {
    for (const width of [0, 19, 21, 32]) {
      expect(() =>
        spawnVerifiedInstalledCodex({
          providerHome,
          executablePath: sealedFile(),
          identity: { ...sealedIdentity(), cdhash: new Uint8Array(width) },
          addon: recordingAddon(() => {
            throw new Error("must not reach the addon");
          }).addon,
        })
      ).toThrow(VerifiedCodexSpawnError);
    }
  });

test("rejects a numeric field that is not an exact uint64", () => {
    for (
      const broken of [
        { device: -1n },
        { inode: 1n << 64n },
        { size: 1.5 as unknown as bigint },
        { modificationSeconds: "12" as unknown as bigint },
      ]
    ) {
      expect(() =>
        spawnVerifiedInstalledCodex({
          providerHome,
          executablePath: sealedFile(),
          identity: { ...sealedIdentity(), ...broken },
          addon: recordingAddon(() => {
            throw new Error("must not reach the addon");
          }).addon,
        })
      ).toThrow(VerifiedCodexSpawnError);
    }
  });

test("does not stat the hinted path", () => {
    // An absent file is fine: the path is only a hint, and authority is the seal.
    const triple = pipeTriple();
    const { addon } = recordingAddon(() => ({
      handle: triple.handle,
      stdin: triple.stdinFd,
      stdout: triple.stdoutFd,
      stderr: triple.stderrFd,
    }));
    expect(() =>
      spawnVerifiedInstalledCodex({
        addon,
        providerHome,
        executablePath: "/nonexistent/codex-binary",
        identity: sealedIdentity(),
      })
    ).not.toThrow();
  });
});

describe("verified Codex spawn", () => {
test("passes the exact sealed identity and providerHome to the addon", async () => {
    const triple = pipeTriple();
    const { addon, calls } = recordingAddon(() => ({
      handle: triple.handle,
      stdin: triple.stdinFd,
      stdout: triple.stdoutFd,
      stderr: triple.stderrFd,
    }));
    const seal = sealOptions();
    const child = spawnVerifiedInstalledCodex({ addon, providerHome, ...seal });
    cleanups.push(() => child.dispose());

    expect(calls).toHaveLength(1);
    expect(calls[0]!.providerHome).toBe(providerHome);
    expect(calls[0]!.pathHint).toBe(seal.executablePath);
    // Rendered for the ABI as strict decimal strings, exactly as supplied.
    expect(calls[0]!.identity).toEqual({
      cdhash: seal.identity.cdhash,
      device: "18446744073709551615",
      inode: "9007199254740993",
      size: "9007199254740995",
      modificationSeconds: "9007199254740997",
      modificationNanoseconds: "999999999",
    });
  });

test("never forwards caller argv or environment to the addon", async () => {
    const triple = pipeTriple();
    const { addon, calls } = recordingAddon(() => ({
      handle: triple.handle,
      stdin: triple.stdinFd,
      stdout: triple.stdoutFd,
      stderr: triple.stderrFd,
    }));

    const child = spawnVerifiedInstalledCodex({ addon, providerHome, ...sealOptions() });
    cleanups.push(() => child.dispose());

    // One request object in; no seam for argv or env anywhere in it.
    expect(addon.spawnVerifiedInstalledCodex.length).toBe(1);
    const call = calls[0]!;
    expect(JSON.stringify(call)).not.toContain("PATH");
    expect(JSON.stringify(call)).not.toContain("app-server");
  });

test("rejects a malformed native result", async () => {
    for (
      const malformed of [
        undefined,
        null,
        {},
        { handle: undefined, stdin: 1, stdout: 2, stderr: 3 },
        { handle: {}, stdin: -1, stdout: 2, stderr: 3 },
        { handle: {}, stdin: 1.5, stdout: 2, stderr: 3 },
        { handle: {}, stdin: 1, stdout: "2", stderr: 3 },
        { handle: {}, stdin: 1, stdout: 2 },
        { handle: {}, stdin: 4, stdout: 4, stderr: 5 },
      ]
    ) {
      const { addon } = recordingAddon(() => malformed as VerifiedCodexSpawnResult);
      expect(() => spawnVerifiedInstalledCodex({ addon, providerHome, ...sealOptions() })).toThrow(
        VerifiedCodexSpawnError,
      );
    }
  });

test("fails closed when the addon is missing or malformed", async () => {
    expect(() =>
      spawnVerifiedInstalledCodex({
        addon: {} as VerifiedCodexSpawnAddon,
        providerHome,
        ...sealOptions(),
      })
    ).toThrow(VerifiedCodexSpawnError);
    expect(() =>
      spawnVerifiedInstalledCodex({
        addon: { spawnVerifiedInstalledCodex: 5 } as unknown as VerifiedCodexSpawnAddon,
        providerHome,
        ...sealOptions(),
      })
    ).toThrow(VerifiedCodexSpawnError);
    expect(() =>
      spawnVerifiedInstalledCodex({
        addon: {
          spawnVerifiedInstalledCodex: () => ({}) as VerifiedCodexSpawnResult,
          interrupt: () => 0,
          terminate: () => 0,
        } as unknown as VerifiedCodexSpawnAddon,
        providerHome,
        ...sealOptions(),
      })
    ).toThrow(VerifiedCodexSpawnError);
  });

test("rejects an absent or non-absolute providerHome", async () => {
    const triple = pipeTriple();
    const { addon } = recordingAddon(() => ({
      handle: triple.handle,
      stdin: triple.stdinFd,
      stdout: triple.stdoutFd,
      stderr: triple.stderrFd,
    }));
    for (const invalid of ["", "relative/home", "/has\0null"]) {
      expect(() => spawnVerifiedInstalledCodex({ addon, providerHome: invalid, ...sealOptions() })).toThrow(
        VerifiedCodexSpawnError,
      );
    }
  });

test("wraps stdout into a bounded stream that ends at EOF", async () => {
    const triple = pipeTriple();
    writeSync(triple.childStdout, "first line\nsecond line\n");
    const { addon } = recordingAddon(() => ({
      handle: triple.handle,
      stdin: triple.stdinFd,
      stdout: triple.stdoutFd,
      stderr: triple.stderrFd,
    }));

    const child = spawnVerifiedInstalledCodex({ addon, providerHome, ...sealOptions() });
    cleanups.push(() => child.dispose());

    const reader = child.stdout.getReader();
    let text = "";
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += new TextDecoder().decode(chunk.value);
    }
    expect(text).toBe("first line\nsecond line\n");
  });

test("bounds stdout so a runaway provider cannot exhaust the Worker", async () => {
    const triple = pipeTriple();
    writeSync(triple.childStdout, "x".repeat(4096));
    const { addon } = recordingAddon(() => ({
      handle: triple.handle,
      stdin: triple.stdinFd,
      stdout: triple.stdoutFd,
      stderr: triple.stderrFd,
    }));

    const child = spawnVerifiedInstalledCodex({
      addon,
      providerHome,
      ...sealOptions(),
      maximumStdoutBytes: 1024,
    });
    cleanups.push(() => child.dispose());

    const reader = child.stdout.getReader();
    await expect((async () => {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) return;
      }
    })()).rejects.toThrow(VerifiedCodexSpawnError);
  });

test("writes stdin through the verified descriptor", async () => {
    const triple = pipeTriple();
    const { addon } = recordingAddon(() => ({
      handle: triple.handle,
      stdin: triple.stdinFd,
      stdout: triple.stdoutFd,
      stderr: triple.stderrFd,
    }));

    const child = spawnVerifiedInstalledCodex({ addon, providerHome, ...sealOptions() });
    cleanups.push(() => child.dispose());

    child.stdin.write('{"jsonrpc":"2.0"}\n');
    child.stdin.flush();
    // The write is asynchronous now, so the bytes land on a later tick. That is the point:
    // a synchronous write would block the event loop whenever the provider stopped draining.
    await Bun.sleep(50);
    expect(triple.readStdin()).toBe('{"jsonrpc":"2.0"}\n');
  });

test("does not truncate the final frame written before end", async () => {
    const triple = pipeTriple();
    const { addon } = recordingAddon(() => ({
      handle: triple.handle,
      stdin: triple.stdinFd,
      stdout: triple.stdoutFd,
      stderr: triple.stderrFd,
    }));

    const child = spawnVerifiedInstalledCodex({ addon, providerHome, ...sealOptions() });

    // Comfortably past the default 64KiB high-water mark, so this cannot complete synchronously.
    const bulk = "x".repeat(256 * 1024);
    const frame = `{"jsonrpc":"2.0","method":"final","params":{"bulk":"${bulk}"}}\n`;
    child.stdin.write(frame);
    child.stdin.end();

    // Awaits the flush rather than guessing at a sleep: the descriptor is released only after
    // every buffered byte has reached the pipe.
    await child.dispose();

    const written = triple.readStdin();
    expect(written.length).toBe(frame.length);
    expect(written).toBe(frame);
    // The tail specifically: truncation shows up here as a frame that never terminates.
    expect(written.endsWith('"}}\n')).toBe(true);
  });
});

describe("verified Codex lifecycle", () => {
function lifecycleChild(overrides: Partial<VerifiedCodexSpawnAddon> = {}) {
    const triple = pipeTriple();
    const { addon, calls } = recordingAddon(() => ({
      handle: triple.handle,
      stdin: triple.stdinFd,
      stdout: triple.stdoutFd,
      stderr: triple.stderrFd,
    }), overrides);
    const child = spawnVerifiedInstalledCodex({ addon, providerHome, ...sealOptions() });
    // `dispose` deliberately no longer swallows a failed reap, and several tests below induce
    // exactly that failure on purpose. Absorbing it here keeps the teardown from masking the
    // assertion the test already made.
    cleanups.push(() => child.dispose().catch(() => undefined));
    return { child, addon, calls, triple };
  }

test("routes interrupt, terminate, and wait to the addon handle", async () => {
    const seen: string[] = [];
    const handles: unknown[] = [];
    const { child } = lifecycleChild({
      interrupt: (handle) => {
        seen.push("interrupt");
        handles.push(handle);
        return 0;
      },
      terminate: (handle) => {
        seen.push("terminate");
        handles.push(handle);
        return 0;
      },
      wait: (handle) => {
        seen.push("wait");
        handles.push(handle);
        return { exited: true, code: 7, signal: 0 };
      },
    });

    child.interrupt();
    child.terminate();
    expect(await child.exited).toBe(7);
    expect(seen).toEqual(["interrupt", "terminate", "wait"]);
    expect(new Set(handles).size).toBe(1);
  });

test("exposes no kill seam, so no JS caller can signal a pid or group", () => {
    const { child } = lifecycleChild();
    expect((child as unknown as { kill?: unknown }).kill).toBeUndefined();
    expect((child as unknown as { pid?: unknown }).pid).toBeUndefined();
  });

test("is idempotent across repeated interrupt, terminate, and wait", async () => {
    let interrupts = 0;
    let terminates = 0;
    let waits = 0;
    const { child } = lifecycleChild({
      interrupt: () => {
        interrupts += 1;
        return 0;
      },
      terminate: () => {
        terminates += 1;
        return 0;
      },
      wait: () => {
        waits += 1;
        return { exited: true, code: 0, signal: 0 };
      },
    });

    child.interrupt();
    child.interrupt();
    child.terminate();
    child.terminate();
    expect(await child.exited).toBe(0);
    expect(await child.exited).toBe(0);
    expect(interrupts).toBe(1);
    expect(terminates).toBe(1);
    expect(waits).toBe(1);
  });

test("closes each verified descriptor exactly once", async () => {
    const closed: number[] = [];
    const triple = pipeTriple();
    const { addon } = recordingAddon(() => ({
      handle: triple.handle,
      stdin: triple.stdinFd,
      stdout: triple.stdoutFd,
      stderr: triple.stderrFd,
    }));
    const child = spawnVerifiedInstalledCodex({
      addon,
      providerHome,
      ...sealOptions(),
      closeDescriptor: (fd) => {
        closed.push(fd);
      },
    });

    await child.dispose();
    await child.dispose();
    // stdin is deliberately absent: the write stream owns that descriptor and closes it on
    // `finish`, after the last buffered frame has actually been written. Closing it here as
    // well would be a double close — and closing it *instead* would truncate that final frame.
    expect(closed.sort()).toEqual([triple.stdoutFd, triple.stderrFd].sort());
    // Owned once and released once: the stream closed it, so the fd is no longer valid.
    expect(() => fstatSync(triple.stdinFd)).toThrow();
  });

test("reports a provider crash through the wait exit code", async () => {
    const { child } = lifecycleChild({ wait: () => ({ exited: true, code: 139, signal: 0 }) });
    expect(await child.exited).toBe(139);
  });

test("surfaces a native lifecycle failure as a verified spawn error", async () => {
    const { child } = lifecycleChild({
      wait: () => {
        throw new Error("native wait failed");
      },
    });
    await expect(child.exited).rejects.toThrow(VerifiedCodexSpawnError);
  });

test("rejects a non-integer native wait result", async () => {
    const { child } = lifecycleChild({ wait: () => "0" as unknown as VerifiedCodexWaitStatus });
    await expect(child.exited).rejects.toThrow(VerifiedCodexSpawnError);
  });

test("treats a non-zero interrupt or terminate return as a failure", () => {
    const interruptChild = lifecycleChild({ interrupt: () => 1 });
    expect(() => interruptChild.child.interrupt()).toThrow(VerifiedCodexSpawnError);
    const terminateChild = lifecycleChild({ terminate: () => 1 });
    expect(() => terminateChild.child.terminate()).toThrow(VerifiedCodexSpawnError);
  });
});

describe("verified Codex addon loading", () => {
test("resolves the addon adjacent to the Bun executable", async () => {
    const loaded: string[] = [];
    expect(() =>
      spawnVerifiedInstalledCodex({
        providerHome,
        ...sealOptions(),
        loadAddon: (path) => {
          loaded.push(path);
          throw new Error("not present in this test environment");
        },
      })
    ).toThrow(VerifiedCodexSpawnError);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.endsWith("/SpacesWorkerSpawn.node")).toBe(true);
    expect(loaded[0]!.startsWith("/")).toBe(true);
  });

test("fails closed when the addon file cannot be loaded", () => {
    expect(() =>
      spawnVerifiedInstalledCodex({
        providerHome,
        ...sealOptions(),
        loadAddon: () => {
          throw new Error("dlopen failed");
        },
      })
    ).toThrow(VerifiedCodexSpawnError);
  });

test("requires the exact native descriptor naming", async () => {
    // The native half settled on stdin/stdout/stderr. Tolerating alternate spellings would mean
    // the wrapper could not tell a renamed field from an addon returning the wrong shape — and
    // by then a credentialed child is already running.
    const triple = pipeTriple();
    let terminated = 0;
    const addon = {
      spawnVerifiedInstalledCodex: () => ({
        handle: triple.handle,
        stdinFd: triple.stdinFd,
        stdoutFd: triple.stdoutFd,
        stderrFd: triple.stderrFd,
      }),
      interrupt: () => 0,
      terminate: () => {
        terminated += 1;
        return 0;
      },
      wait: () => ({ exited: true, code: 0, signal: 0 }),
    } as unknown as VerifiedCodexSpawnAddon;

    expect(() =>
      spawnVerifiedInstalledCodex({ addon, providerHome, ...sealOptions() })
    ).toThrow(VerifiedCodexSpawnError);
    // A rejected result must not leak a resumed child: it is terminated and reaped.
    expect(terminated).toBe(1);
  });
});

describe("verified Codex asynchronous lifecycle", () => {
function delayedWaitAddon(triple: ReturnType<typeof pipeTriple>, delayMs: number) {
    return {
      spawnVerifiedInstalledCodex: () => ({
        handle: triple.handle,
        stdin: triple.stdinFd,
        stdout: triple.stdoutFd,
        stderr: triple.stderrFd,
      }),
      interrupt: () => 0,
      terminate: () => 0,
      wait: async () => {
        await Bun.sleep(delayMs);
        return { exited: true, code: 0, signal: 0 };
      },
    } as unknown as VerifiedCodexSpawnAddon;
  }

test("keeps the event loop live while the reap is outstanding", async () => {
    const triple = pipeTriple();
    const child = spawnVerifiedInstalledCodex({
      addon: delayedWaitAddon(triple, 200),
      providerHome,
      ...sealOptions(),
    });

    // The decisive assertion: a timer must keep firing during the wait. A blocking reap would
    // starve it and this count would be zero.
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 10);
    const code = await child.exited;
    clearInterval(timer);

    expect(code).toBe(0);
    expect(ticks).toBeGreaterThan(3);
  });

test("does not treat stdout EOF as exit authority", async () => {
    const triple = pipeTriple();
    let reaped = false;
    const addon = {
      spawnVerifiedInstalledCodex: () => ({
        handle: triple.handle,
        stdin: triple.stdinFd,
        stdout: triple.stdoutFd,
        stderr: triple.stderrFd,
      }),
      interrupt: () => 0,
      terminate: () => 0,
      wait: async () => {
        // The provider outlives its own stdout: EOF arrives long before the reap resolves.
        await Bun.sleep(150);
        reaped = true;
        return { exited: true, code: 3, signal: 0 };
      },
    } as unknown as VerifiedCodexSpawnAddon;

    const child = spawnVerifiedInstalledCodex({ addon, providerHome, ...sealOptions() });

    // Drain stdout to its EOF. The temp-file stand-in is already at end of data.
    const reader = child.stdout.getReader();
    while (true) {
      const { done } = await reader.read();
      if (done) break;
    }
    // EOF has been observed and the child is still unreaped: EOF is not exit.
    expect(reaped).toBe(false);

    expect(await child.exited).toBe(3);
    expect(reaped).toBe(true);
  });

test("a failed reap is never swallowed by dispose", async () => {
    const triple = pipeTriple();
    const addon = {
      spawnVerifiedInstalledCodex: () => ({
        handle: triple.handle,
        stdin: triple.stdinFd,
        stdout: triple.stdoutFd,
        stderr: triple.stderrFd,
      }),
      interrupt: () => 0,
      terminate: () => 0,
      // The addon fenced itself: it cannot account for the child it created.
      wait: async () => {
        throw new Error("SPAWN_WAIT_FAILED");
      },
    } as unknown as VerifiedCodexSpawnAddon;

    const child = spawnVerifiedInstalledCodex({ addon, providerHome, ...sealOptions() });
    // Releasing a slot here would invite a second credentialed provider alongside one nobody
    // can prove is gone, so dispose must surface the failure rather than absorb it.
    await expect(child.dispose()).rejects.toThrow(VerifiedCodexSpawnError);
  });
});
