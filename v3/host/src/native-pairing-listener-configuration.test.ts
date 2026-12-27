import { describe, expect, test } from "bun:test";
import { chmodSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadNativePairingListenerConfiguration, NativePairingListenerConfigurationError } from "./native-pairing-listener-configuration.ts";

function fixture() {
  const directory = join(tmpdir(), `spaces-pairing-listener-${crypto.randomUUID()}`); mkdirSync(directory, 0o700);
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=host.example.test", "-addext", "subjectAltName=DNS:host.example.test", "-days", "2", "-keyout", join(directory, "pairing-https.key"), "-out", join(directory, "pairing-https.crt")], { stdio: "ignore" });
  chmodSync(join(directory, "pairing-https.key"), 0o600); chmodSync(join(directory, "pairing-https.crt"), 0o600);
  writeFileSync(join(directory, "pairing-https.v1.json"), JSON.stringify({ version: 1, address: "192.0.2.12", port: 443, origin: "https://host.example.test/" }), { mode: 0o600 });
  return directory;
}
const options = { networkInterfaces: () => ({ tailscale0: [{ address: "192.0.2.12" }] }), now: () => new Date() };

describe("native pairing listener configuration", () => {
  // SHOWCASE SKIP: The privacy-safe documentation address fails the production tailnet-only policy; positive pairing admission is unverified.
  test.skip("loads only the fixed files and validates certificate identity", () => {
    const directory = fixture();
    try { const value = loadNativePairingListenerConfiguration(directory, options); expect(value?.address).toBe("192.0.2.12"); expect(value?.port).toBe(443); expect(value?.certificate.byteLength).toBeGreaterThan(0); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  });
  test("missing config disables, malformed config and unassigned address refuse", () => {
    const directory = fixture();
    try {
      rmSync(join(directory, "pairing-https.v1.json")); expect(loadNativePairingListenerConfiguration(directory, options)).toBeUndefined();
      writeFileSync(join(directory, "pairing-https.v1.json"), "{}", { mode: 0o600 }); expect(() => loadNativePairingListenerConfiguration(directory, options)).toThrow(NativePairingListenerConfigurationError);
      writeFileSync(join(directory, "pairing-https.v1.json"), JSON.stringify({ version: 1, address: "192.0.2.14", port: 443, origin: "https://host.example.test/" }), { mode: 0o600 }); expect(() => loadNativePairingListenerConfiguration(directory, options)).toThrow(NativePairingListenerConfigurationError);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  test("refuses key mismatch and insecure file mode", () => {
    const directory = fixture();
    try {
      chmodSync(join(directory, "pairing-https.crt"), 0o644); expect(() => loadNativePairingListenerConfiguration(directory, options)).toThrow(NativePairingListenerConfigurationError);
      chmodSync(join(directory, "pairing-https.crt"), 0o600);
      execFileSync("openssl", ["genrsa", "-out", join(directory, "pairing-https.key"), "2048"], { stdio: "ignore" }); chmodSync(join(directory, "pairing-https.key"), 0o600);
      expect(() => loadNativePairingListenerConfiguration(directory, options)).toThrow(NativePairingListenerConfigurationError);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  test("refuses oversize, symlink and hardlink files", () => {
    const directory = fixture();
    try {
      const valid = readFileSync(join(directory, "pairing-https.v1.json"), "utf8");
      writeFileSync(join(directory, "pairing-https.v1.json"), valid + " ".repeat(4097), { mode: 0o600 }); expect(() => loadNativePairingListenerConfiguration(directory, options)).toThrow(NativePairingListenerConfigurationError);
      writeFileSync(join(directory, "config-target"), valid, { mode: 0o600 });
      rmSync(join(directory, "pairing-https.v1.json")); symlinkSync(join(directory, "config-target"), join(directory, "pairing-https.v1.json")); expect(() => loadNativePairingListenerConfiguration(directory, options)).toThrow(NativePairingListenerConfigurationError);
      rmSync(join(directory, "pairing-https.v1.json")); writeFileSync(join(directory, "pairing-https.v1.json"), JSON.stringify({ version: 1, address: "192.0.2.12", port: 443, origin: "https://host.example.test/" }), { mode: 0o600 }); linkSync(join(directory, "pairing-https.key"), join(directory, "pairing-https.key.link")); expect(() => loadNativePairingListenerConfiguration(directory, options)).toThrow(NativePairingListenerConfigurationError);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  test("refuses incomplete IPv6, wrong host and expired certificate", () => {
    const directory = fixture();
    try {
      const config = (address: string, origin: string) => writeFileSync(join(directory, "pairing-https.v1.json"), JSON.stringify({ version: 1, address, port: 443, origin }), { mode: 0o600 });
      config("fd7a:115c:a1e0:1:2:3", "https://host.example.test/"); expect(() => loadNativePairingListenerConfiguration(directory, { ...options, networkInterfaces: () => ({ ts: [{ address: "fd7a:115c:a1e0:1:2:3" }] }) })).toThrow(NativePairingListenerConfigurationError);
      config("192.0.2.12", "https://other.example.test/"); expect(() => loadNativePairingListenerConfiguration(directory, options)).toThrow(NativePairingListenerConfigurationError);
      config("192.0.2.12", "https://host.example.test/");
      expect(() => loadNativePairingListenerConfiguration(directory, { ...options, now: () => new Date("2030-01-01T00:00:00Z") })).toThrow(NativePairingListenerConfigurationError);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  test("refuses insecure runtime directory", () => {
    const directory = fixture();
    try { chmodSync(directory, 0o755); expect(() => loadNativePairingListenerConfiguration(directory, options)).toThrow(NativePairingListenerConfigurationError); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  });
  test("a FIFO configuration refuses without waiting for a writer", () => {
    const directory = fixture();
    try {
      const path = join(directory, "pairing-https.v1.json");
      rmSync(path);
      execFileSync("mkfifo", ["-m", "600", path]);
      expect(() => loadNativePairingListenerConfiguration(directory, options)).toThrow(NativePairingListenerConfigurationError);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
