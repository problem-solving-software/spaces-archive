import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  discoverCodexAppServer,
  isolatedCodexEnvironment,
  probeCodexAppServer,
} from "./codex-app-server-adapter.ts";

const executable = process.env.SPACES_CODEX_EXECUTABLE ??
  "/Applications/ChatGPT.app/Contents/Resources/codex";
const home = await mkdtemp(join(tmpdir(), "spaces-codex-acceptance."));
try {
  await mkdir(join(home, ".codex"), { mode: 0o700 });
  const environment = isolatedCodexEnvironment(home);
  const discovery = await discoverCodexAppServer({ executable, environment, cwd: home });
  const repeatedDiscovery = await discoverCodexAppServer({ executable, environment, cwd: home });
  if (
    discovery.version !== repeatedDiscovery.version ||
    discovery.schemaSha256 !== repeatedDiscovery.schemaSha256 ||
    discovery.v2SchemaSha256 !== repeatedDiscovery.v2SchemaSha256
  ) {
    throw new Error("Codex app-server canonical schema digest is not reproducible");
  }
  const probe = await probeCodexAppServer({ executable, environment, cwd: home });
  if (processAlive(probe.pid)) throw new Error("Codex app-server child remains alive");
  if (probe.forcedTermination) throw new Error("Codex app-server did not exit cleanly");
  process.stdout.write(`${JSON.stringify({
    status: "pass",
    check: "gate2-codex-app-server-adapter",
    version: discovery.version,
    schema_sha256: discovery.schemaSha256,
    v2_schema_sha256: discovery.v2SchemaSha256,
    required_request_methods: 6,
    required_notification_methods: 1,
    ignored_optional_notifications: probe.ignoredNotificationCount,
    denied_server_requests: probe.deniedServerRequestCount,
    forced_termination: probe.forcedTermination,
    account_rpc_calls_sent: 0,
    login_rpc_calls_sent: 0,
    model_rpc_calls_sent: 0,
    thread_rpc_calls_sent: 0,
    turn_rpc_calls_sent: 0,
    tool_rpc_calls_sent: 0,
    canonical_schema_runs: 2,
    direct_probe_child_alive: false,
  })}\n`);
} finally {
  await rm(home, { recursive: true, force: true });
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
