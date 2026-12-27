import { constants, fstatSync, lstatSync, openSync, readSync, closeSync } from "node:fs";
import { join } from "node:path";
import { networkInterfaces } from "node:os";
import { isIP } from "node:net";
import { createPrivateKey, createPublicKey, X509Certificate } from "node:crypto";

export interface NativePairingListenerConfiguration {
  readonly address: string; readonly port: number; readonly origin: string;
  readonly certificate: Uint8Array; readonly privateKey: Uint8Array;
}
export class NativePairingListenerConfigurationError extends Error {
  constructor(message = "pairing listener configuration unavailable") { super(message); this.name = "NativePairingListenerConfigurationError"; }
}
type Address = { readonly address: string };
type Options = { readonly networkInterfaces?: () => Record<string, readonly Address[] | undefined>; readonly now?: () => Date };
const MAX_CONFIG = 4 * 1024, MAX_CERT = 64 * 1024, MAX_KEY = 16 * 1024;

export function loadNativePairingListenerConfiguration(runtimeDirectory: string, options: Options = {}): NativePairingListenerConfiguration | undefined {
  if (!runtimeDirectory.startsWith("/")) throw new NativePairingListenerConfigurationError();
  const configPath = join(runtimeDirectory, "pairing-https.v1.json");
  let configBytes: Uint8Array;
  try { configBytes = readOwned(runtimeDirectory, configPath, MAX_CONFIG); }
  catch (error) { if (isMissing(error)) return undefined; throw new NativePairingListenerConfigurationError(); }
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(configBytes)); } catch { throw new NativePairingListenerConfigurationError(); }
  if (!isRecord(value) || Object.keys(value).length !== 4 || value.version !== 1 || typeof value.address !== "string" || typeof value.origin !== "string") throw new NativePairingListenerConfigurationError();
  const portValue = value.port;
  const port = typeof portValue === "number" ? portValue : NaN;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new NativePairingListenerConfigurationError();
  const address = value.address;
  if (!tailnetAddress(address) || !Object.values(options.networkInterfaces?.() ?? networkInterfaces()).some(list => list?.some(item => item.address === address))) throw new NativePairingListenerConfigurationError();
  let origin: URL;
  try { origin = new URL(value.origin); } catch { throw new NativePairingListenerConfigurationError(); }
  if (origin.protocol !== "https:" || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== "/" ||
      (value.origin !== origin.origin && value.origin !== `${origin.origin}/`) ||
      Number(origin.port || 443) !== port) throw new NativePairingListenerConfigurationError();
  let certificate: Uint8Array, privateKey: Uint8Array;
  try { certificate = readOwned(runtimeDirectory, join(runtimeDirectory, "pairing-https.crt"), MAX_CERT); privateKey = readOwned(runtimeDirectory, join(runtimeDirectory, "pairing-https.key"), MAX_KEY); }
  catch { throw new NativePairingListenerConfigurationError(); }
  try {
    const cert = new X509Certificate(Buffer.from(certificate));
    const now = (options.now ?? (() => new Date()))().getTime();
    if (!Number.isFinite(now) || now < Date.parse(cert.validFrom) || now > Date.parse(cert.validTo) || cert.checkHost(origin.hostname) === undefined) throw new Error();
    const key = createPrivateKey(privateKey); const keyDer = createPublicKey(key as never).export({ type: "spki", format: "der" });
    if (!Buffer.from(keyDer).equals(cert.publicKey.export({ type: "spki", format: "der" }))) throw new Error();
  } catch { throw new NativePairingListenerConfigurationError(); }
  return { address, port, origin: origin.origin, certificate, privateKey };
}

function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function readOwned(directory: string, path: string, maximum: number): Uint8Array {
  let dir: number | undefined, fd: number | undefined;
  try {
    dir = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const ds = fstatSync(dir); if (!ds.isDirectory() || ds.uid !== process.geteuid?.() || (ds.mode & 0o777) !== 0o700) throw new Error();
    // A substituted FIFO must be rejected by fstat rather than block Host startup in open().
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = fstatSync(fd); if (!before.isFile() || before.uid !== process.geteuid?.() || (before.mode & 0o777) !== 0o600 || before.nlink !== 1 || before.size > maximum) throw new Error();
    const bytes = Buffer.allocUnsafe(maximum + 1); let offset = 0;
    while (offset < bytes.byteLength) { const count = readSync(fd, bytes, offset, bytes.byteLength - offset, null); if (count === 0) break; offset += count; }
    const after = fstatSync(fd); const named = lstatSync(path);
    if (offset > maximum || after.ino !== before.ino || after.dev !== before.dev || named.ino !== before.ino || named.dev !== before.dev) throw new Error();
    return new Uint8Array(bytes.subarray(0, offset));
  } finally { if (fd !== undefined) closeSync(fd); if (dir !== undefined) closeSync(dir); }
}
function isMissing(error: unknown): boolean { return !!error && typeof error === "object" && "code" in error && (error as { code?: string }).code === "ENOENT"; }
function tailnetAddress(value: string): boolean {
  const parts = value.split(".");
  if (parts.length === 4 && parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255)) { const n = parts.reduce((a, p) => a * 256 + Number(p), 0); return n >= 0x64400000 && n <= 0x647fffff; }
  if (isIP(value) !== 6) return false;
  const hex = value.split("::"); if (hex.length > 2 || value.includes("%")) return false;
  const left = hex[0] ? hex[0].split(":") : [], right = hex.length === 2 && hex[1] ? hex[1].split(":") : [];
  if (left.concat(right).some(h => !/^[0-9a-fA-F]{1,4}$/.test(h)) || left.length + right.length > 8) return false;
  const expanded = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  return expanded.length === 8 && expanded.slice(0, 3).map(h => h.toLowerCase()).join(":") === "fd7a:115c:a1e0";
}
