import { expect, test } from "bun:test";
import { chmod, symlink } from "node:fs/promises";
import { join } from "node:path";
import { CodexAppServerUnixTransport } from "./codex-app-server-unix-transport.ts";
import { WorkerRuntimeError } from "./production-runtime.ts";
import { eventually, observerFixture } from "./fixtures/codex-app-server-observer-fixture.ts";

test("socket guard rejects relative, symlinked and world/group writable paths before connect", async () => {
  const fixture = await observerFixture(() => {});
  try {
    const link = join(fixture.directory, "link.sock");
    await symlink(fixture.path, link);
    for (const endpoint of ["unix://relative", `unix://${link}`, "tcp://localhost:1"]) {
      await expect(new CodexAppServerUnixTransport({ endpoint }).connect()).rejects.toBeInstanceOf(WorkerRuntimeError);
    }
    for (const mode of [0o777, 0o770]) {
      await chmod(fixture.directory, mode);
      await expect(new CodexAppServerUnixTransport({ endpoint: fixture.endpoint }).connect()).rejects.toMatchObject({ code: "CODEX_OBSERVATION_SOCKET_UNSAFE" });
    }
    expect(fixture.messages).toHaveLength(0);
  } finally { await fixture.dispose(); }
});

test("request correlation and immediate server request decline preserve exact ids", async () => {
  const fixture = await observerFixture((message, send) => {
    if (message.method) send({ id: message.id, result: { ok: message.method } });
  });
  const transport = new CodexAppServerUnixTransport({ endpoint: fixture.endpoint });
  try {
    await transport.connect();
    expect(await Promise.all([transport.request("one", {}), transport.request("two", {})])).toEqual([{ ok: "one" }, { ok: "two" }]);
    for (const id of [42, "42", "request-exact"]) fixture.send({ id, method: "item/commandExecution/requestApproval", params: {} });
    await eventually(() => fixture.messages.filter(message => message.error).length === 3);
    expect(fixture.messages.filter(message => message.error).map(message => message.id)).toEqual([42, "42", "request-exact"]);
  } finally { transport.close(); await fixture.dispose(); }
});

test("request timeout is typed and closes socket", async () => {
  const fixture = await observerFixture(() => {});
  const transport = new CodexAppServerUnixTransport({ endpoint: fixture.endpoint, requestTimeoutMs: 20 });
  try {
    await transport.connect();
    await expect(transport.request("thread/list", {})).rejects.toMatchObject({ code: "HARNESS_REQUEST_TIMEOUT" });
    await eventually(() => fixture.closeCount === 1);
  } finally { transport.close(); await fixture.dispose(); }
});

test("oversize line closes with typed error, including unterminated lines", async () => {
  const fixture = await observerFixture(() => {});
  let failure: WorkerRuntimeError | undefined;
  const transport = new CodexAppServerUnixTransport({ endpoint: fixture.endpoint, maximumLineBytes: 64, onClose: error => { failure = error; } });
  try {
    await transport.connect();
    fixture.raw("x".repeat(65));
    await eventually(() => failure !== undefined && fixture.closeCount === 1);
    expect(failure?.code).toBe("HARNESS_OUTPUT_LIMIT_EXCEEDED");
  } finally { transport.close(); await fixture.dispose(); }
});

test("malformed JSON and unexpected peer close reject pending requests", async () => {
  for (const malformed of [true, false]) {
    const fixture = await observerFixture(() => {});
    const transport = new CodexAppServerUnixTransport({ endpoint: fixture.endpoint });
    try {
      await transport.connect();
      const pending = transport.request("thread/list", {});
      if (malformed) fixture.raw("{bad}\n"); else fixture.disconnect();
      await expect(pending).rejects.toBeInstanceOf(WorkerRuntimeError);
    } finally { transport.close(); await fixture.dispose(); }
  }
});

test("fragmented UTF-8 lines parse once and cumulative bytes are bounded", async () => {
  const fixture = await observerFixture(() => {});
  const notifications: unknown[] = [];
  let failure: WorkerRuntimeError | undefined;
  const transport = new CodexAppServerUnixTransport({ endpoint: fixture.endpoint, maximumStdoutBytes: 160, onNotification: message => { notifications.push(message); }, onClose: error => { failure = error; } });
  try {
    await transport.connect();
    fixture.raw('{"method":"test","params":"');
    fixture.raw('é"}\n');
    await eventually(() => notifications.length === 1);
    expect(notifications[0]).toMatchObject({ method: "test", params: "é" });
    for (let index = 0; index < 10; index++) fixture.send({ method: "test" });
    await eventually(() => failure !== undefined);
    expect(failure?.code).toBe("HARNESS_OUTPUT_LIMIT_EXCEEDED");
  } finally { transport.close(); await fixture.dispose(); }
});

test("uncorrelated responses, provider errors and duplicate keys fail closed", async () => {
  for (const response of ['{"id":999,"result":{}}\n', '{"id":1,"error":{"code":-1,"message":"fixture"}}\n', '{"id":1,"id":1,"result":{}}\n']) {
    const fixture = await observerFixture(() => {});
    const transport = new CodexAppServerUnixTransport({ endpoint: fixture.endpoint });
    try {
      await transport.connect();
      const result = transport.request("test", {});
      fixture.raw(response);
      await expect(result).rejects.toBeInstanceOf(WorkerRuntimeError);
      await eventually(() => fixture.closeCount === 1);
    } finally { transport.close(); await fixture.dispose(); }
  }
});

test("initialize handshake times out at five seconds", async () => {
  const fixture = await observerFixture(() => {});
  const transport = new CodexAppServerUnixTransport({ endpoint: fixture.endpoint });
  try {
    await transport.connect();
    const begin = Date.now();
    await expect(transport.request("initialize", {}, 5000)).rejects.toMatchObject({ code: "HARNESS_HANDSHAKE_TIMEOUT" });
    expect(Date.now() - begin).toBeGreaterThanOrEqual(4900);
    await eventually(() => fixture.closeCount === 1);
  } finally { transport.close(); await fixture.dispose(); }
}, 7000);
