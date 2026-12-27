import { closeSync, createReadStream, write } from "node:fs";
import { loadVerifiedSpawnAddon } from "./verified-spawn-child.ts";
const MAXIMUM_BODY_BYTES = 1_048_576;
function invalid(): never { throw new Error("ENROLLMENT_FRAME_INVALID"); }

export class InnerFrameReader {
  readonly #stream; readonly #iterator; #buffer = Buffer.alloc(0);
  constructor(fd: number) { this.#stream = createReadStream("", { fd, autoClose: fd > 2 }); this.#iterator = this.#stream[Symbol.asyncIterator](); }
  async read(): Promise<Uint8Array> {
    const header = await this.#exactly(6); const length = header.readUInt32BE(2);
    if (length > MAXIMUM_BODY_BYTES) invalid();
    return Buffer.concat([header, await this.#exactly(length)]);
  }
  close() { this.#stream.destroy(); }
  async expectEOF(): Promise<void> {
    if (this.#buffer.byteLength !== 0 || !(await this.#iterator.next()).done) invalid();
  }
  async #exactly(length: number): Promise<Buffer> {
    while (this.#buffer.byteLength < length) {
      const next = await this.#iterator.next(); if (next.done) invalid();
      const chunk = typeof next.value === "string" ? Buffer.from(next.value) : next.value;
      this.#buffer = Buffer.concat([this.#buffer, chunk]);
    }
    const result = this.#buffer.subarray(0, length); this.#buffer = this.#buffer.subarray(length); return result;
  }
}
/** Owns one serialized protocol output descriptor, including stdout. */
export class InnerFrameWriter {
  #descriptor: number | undefined;
  constructor(fd: number, private readonly closeMainOutput = closeEnrollmentMainOutput) {
    this.#descriptor = fd;
  }
  async write(bytes: Uint8Array): Promise<void> {
    const descriptor = this.#descriptor;
    if (descriptor === undefined) throw new Error("ENROLLMENT_OUTPUT_CLOSED");
    let offset = 0;
    while (offset < bytes.byteLength) {
      const count = await new Promise<number>((resolve, reject) => {
        write(descriptor, bytes, offset, bytes.byteLength - offset, null,
          (error, written) => error ? reject(error) : resolve(written));
      });
      if (count <= 0) throw new Error("ENROLLMENT_OUTPUT_INCOMPLETE");
      offset += count;
    }
  }
  async close(): Promise<void> {
    const descriptor = this.#descriptor;
    this.#descriptor = undefined;
    // Pinned Bun preserves standard descriptors even through fs.closeSync.
    // The native purpose-closed operation supplies EOF before control processing.
    if (descriptor === 1) this.closeMainOutput();
    else if (descriptor !== undefined) closeSync(descriptor);
  }
}

function closeEnrollmentMainOutput(): void {
  const addon = loadVerifiedSpawnAddon<{ closeEnrollmentMainOutput(): number }>(
    "SpacesWorkerSpawn.node", (code, cause) => new Error(code, { cause }),
  );
  if (typeof addon.closeEnrollmentMainOutput !== "function" || addon.closeEnrollmentMainOutput() !== 0)
    throw new Error("ENROLLMENT_OUTPUT_CLOSE_FAILED");
}
