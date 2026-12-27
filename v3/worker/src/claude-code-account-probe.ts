import { decodeClaudeCodeAccountStatus } from "./claude-code-account-protocol.ts";
import { spawnClaudeCodeAccountProbe, type ClaudeCodeAccountProbeSpawnOptions } from "./verified-claude-code-account-probe.ts";

/** Private Worker operation29 building block; native supervisor still owns the outer generation. */
export async function probeClaudeCodeAccount(
  options: ClaudeCodeAccountProbeSpawnOptions & { readonly signal?: AbortSignal },
): Promise<{ readonly accountPresent: boolean }> {
  const unavailable = () => new Error("CLAUDE_ACCOUNT_PROBE_UNAVAILABLE");
  if (options.signal?.aborted) throw unavailable();
  const child = spawnClaudeCodeAccountProbe(options);
  let finished = false;
  let rejectCutoff: (error: Error) => void = () => {};
  const cutoff = new Promise<never>((_, reject) => { rejectCutoff = reject; });
  const abort = () => rejectCutoff(unavailable());
  options.signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, 10_000);
  if (options.signal?.aborted) abort();
  try {
    child.stdin.end();
    const work = Promise.all([readBounded(child.stdout, true), readBounded(child.stderr, false), child.exited]);
    const [stdout, , code] = await Promise.race([work, cutoff]);
    const result = decodeClaudeCodeAccountStatus(stdout, code);
    finished = true;
    return result;
  } catch { throw unavailable(); }
  finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
    // No result escapes before positive reap and descriptor cleanup; uncertain cleanup fails.
    let terminationFailed = false;
    if (!finished) { try { child.terminate(); } catch { terminationFailed = true; } }
    try { await child.dispose(); } catch { throw unavailable(); }
    if (terminationFailed) throw unavailable();
  }
}

async function readBounded(stream: ReadableStream<Uint8Array>, retain: boolean): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16_384) throw new Error("CLAUDE_ACCOUNT_PROBE_UNAVAILABLE");
      if (retain) parts.push(Uint8Array.from(value));
    }
    if (!retain) return new Uint8Array();
    const result = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) { result.set(part, offset); offset += part.byteLength; }
    return result;
  } finally { reader.releaseLock(); }
}
