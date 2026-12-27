const mode = process.argv[2] ?? "normal";
const decoder = new TextDecoder();
const reader = Bun.stdin.stream().getReader();
let buffer = new Uint8Array();

if (process.env.OPENAI_API_KEY !== undefined || process.env.ANTHROPIC_API_KEY !== undefined) {
  process.exit(90);
}

while (true) {
  const line = await nextLine();
  if (line === undefined) break;
  const message = JSON.parse(line) as Record<string, unknown>;
  if (message.method === "initialize") {
    const expectedInitialize = {
      method: "initialize",
      id: 1,
      params: {
        clientInfo: { name: "spaceskit", title: "Spaceskit Worker", version: "0.1.0" },
        capabilities: { experimentalApi: false, requestAttestation: false },
      },
    };
    if (JSON.stringify(message) !== JSON.stringify(expectedInitialize)) process.exit(92);
    if (mode === "term-resistant") process.on("SIGTERM", () => undefined);
    if (mode === "hang" || mode === "term-resistant") await new Promise(() => undefined);
    if (mode === "oversize") {
      process.stdout.write(`${"x".repeat(8_192)}\n`);
      continue;
    }
    if (mode === "duplicate-id") {
      process.stdout.write('{"id":1,"id":2,"result":{}}\n');
      continue;
    }
    if (mode === "malformed") {
      process.stdout.write('{"id":1,"result":\n');
      continue;
    }
    if (mode === "stderr-flood") process.stderr.write("x".repeat(8_192));
    if (mode === "server-request") {
      write({ id: "approval-1", method: "item/commandExecution/requestApproval", params: {} });
      const denial = JSON.parse((await nextLine()) ?? "null") as Record<string, unknown>;
      if (JSON.stringify(denial) !== JSON.stringify({
        id: "approval-1",
        error: { code: -32601, message: "disabled during capability probe" },
      })) process.exit(91);
    }
    write({
      method: "future/optionalNotification",
      params: { ignored: true },
      emittedAtMs: mode === "invalid-emitted-at" ? "now" : 1_720_000_000_000,
    });
    write({
      id: mode === "wrong-id" ? 2 : 1,
      ...(mode === "error-response"
        ? { error: { code: -32601, message: "missing" } }
        : mode === "missing-result"
        ? { result: {} }
        : {
          result: {
            userAgent: "codex-fixture/1.0.0",
            codexHome: "/isolated/.codex",
            platformFamily: "unix",
            platformOs: "macos",
          },
        }),
    });
  } else if (message.method === "initialized") {
    if (JSON.stringify(message) !== JSON.stringify({ method: "initialized" })) process.exit(93);
    if (mode === "post-handshake-flood") process.stdout.write(`${"x".repeat(8_192)}\n`);
    process.exit(0);
  }
}

function write(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

async function nextLine(): Promise<string | undefined> {
  while (true) {
    const newline = buffer.indexOf(0x0a);
    if (newline >= 0) {
      const line = decoder.decode(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      return line;
    }
    const read = await reader.read();
    if (read.done) return buffer.byteLength === 0 ? undefined : decoder.decode(buffer);
    const combined = new Uint8Array(buffer.byteLength + read.value.byteLength);
    combined.set(buffer);
    combined.set(read.value, buffer.byteLength);
    buffer = combined;
  }
}
