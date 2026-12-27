import { describe, expect, test } from "bun:test";
import { createCodexEnrollmentTransport } from "./codex-enrollment-transport.ts";
import type { VerifiedCodexChild } from "./verified-codex-spawn.ts";

function fixture() {
  const output = new TransformStream<Uint8Array, Uint8Array>();
  const writes: string[] = [];
  let terminated = 0;
  let disposed = 0;
  const child: VerifiedCodexChild = {
    stdin: {
      write(value) { writes.push(typeof value === "string" ? value : new TextDecoder().decode(value)); },
      flush() {}, end() {},
    },
    stdout: output.readable,
    stderr: new ReadableStream({ start(controller) { controller.close(); } }),
    exited: new Promise(() => {}), interrupt() {},
    terminate() { terminated += 1; },
    async dispose() { disposed += 1; },
  };
  return { child, writer: output.writable.getWriter(), writes, counts: () => [terminated, disposed] };
}

describe("closed Codex enrollment transport", () => {
  test("correlates exact JSON-RPC lines and emits only notifications", async () => {
    const value = fixture();
    const transport = createCodexEnrollmentTransport(value.child);
    const events: unknown[] = [];
    transport.subscribe((event) => events.push(event));
    const pending = transport.request("account/read", { refreshToken: false });
    await Bun.sleep(0);
    expect(value.writes).toEqual([
      '{"jsonrpc":"2.0","id":1,"method":"account/read","params":{"refreshToken":false}}\n',
    ]);
    await value.writer.write(new TextEncoder().encode(
      '{"jsonrpc":"2.0","method":"account/updated","params":{"authMode":null,"planType":null}}\n' +
      '{"jsonrpc":"2.0","id":1,"result":{"account":null,"requiresOpenaiAuth":true}}\n',
    ));
    expect(await pending).toEqual({ account: null, requiresOpenaiAuth: true });
    expect(events).toEqual([{ method: "account/updated", params: { authMode: null, planType: null } }]);
  });

  test("rejects malformed/provider errors and proves shutdown reap", async () => {
    const value = fixture();
    const transport = createCodexEnrollmentTransport(value.child);
    const pending = transport.request("account/read", { refreshToken: false });
    await Bun.sleep(0);
    await value.writer.write(new TextEncoder().encode(
      '{"jsonrpc":"2.0","id":1,"error":{"code":-1,"message":"denied"}}\n',
    ));
    await expect(pending).rejects.toThrow("ENROLLMENT_PROVIDER_ERROR");
    expect(await transport.shutdown(10)).toEqual({ reaped: true });
    expect(value.counts()).toEqual([1, 1]);
  });

  test("keeps malformed provider output distinct from ordinary EOF", async () => {
    const value = fixture();
    const transport = createCodexEnrollmentTransport(value.child);
    const events: unknown[] = [];
    let eof = 0;
    transport.subscribe((event) => events.push(event));
    transport.onEof(() => { eof += 1; });
    await value.writer.write(new TextEncoder().encode("not-json\n"));
    await Bun.sleep(0);
    expect(events).toEqual([{ method: "spaces/internal/protocol-failure", params: null }]);
    expect(eof).toBe(0);
  });
});
