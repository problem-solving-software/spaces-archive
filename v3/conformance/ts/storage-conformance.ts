import { createHash } from "node:crypto";

export type Origin = {
  participantUid: string;
  turnUid?: string;
  dispatchUid?: string;
  originPath?: string;
};

export type ArtifactVersionModel = Origin & {
  version: number;
  bytes: Buffer;
  hash: string;
  evicted: boolean;
};

export type ArtifactModel = {
  uid: string;
  versions: ArtifactVersionModel[];
  archived: boolean;
};

export type MemoryModel = {
  uid: string;
  key?: string;
  tags: string[];
  archived: boolean;
  supersededBy?: string;
  expiresAt?: number;
};

type TransferModel = {
  bytes: Buffer;
  chunkSize: number;
  chunks: Buffer[];
  expectedHash: string;
};

export const baselineHpkeSuite =
  "spaces.hpke-x25519-hkdf-sha256-aes-gcm-256/1";

export class StorageHost {
  readonly artifacts = new Map<string, ArtifactModel>();
  readonly memory = new Map<string, MemoryModel>();
  readonly events: string[] = [];
  readonly spaces = new Set<string>();

  usedBytes = 0;

  private readonly transfers = new Map<string, TransferModel>();
  private readonly confirmations = new Set<string>();
  private artifactSequence = 1;
  private memorySequence = 1;
  private transferSequence = 1;

  constructor(
    readonly quotaBytes = 1_000,
    readonly maxMemoryEntryBytes = 64,
    readonly maxPageSize = 100,
    readonly now: () => number = () => 0,
  ) {}

  createArtifact(): ArtifactModel {
    const artifact = {
      uid: `art_${this.artifactSequence++}`,
      versions: [],
      archived: false,
    };
    this.artifacts.set(artifact.uid, artifact);
    this.events.push(`artifact:${artifact.uid}`);
    return artifact;
  }

  upload(
    artifactUid: string,
    bytes: Buffer,
    origin: Origin,
    declaredHash = sha256Hex(bytes),
  ): ArtifactVersionModel {
    const artifact = this.artifacts.get(artifactUid);
    if (artifact === undefined || artifact.archived) {
      throw new Error("FAILED_PRECONDITION");
    }
    if (sha256Hex(bytes) !== declaredHash) {
      throw new Error("INVALID_ARGUMENT");
    }
    if (this.usedBytes + bytes.length > this.quotaBytes) {
      throw new Error(
        `RESOURCE_EXHAUSTED:${this.quotaBytes}:${this.usedBytes}:${bytes.length}`,
      );
    }

    const version: ArtifactVersionModel = {
      version: artifact.versions.length + 1,
      bytes,
      hash: declaredHash,
      evicted: false,
      ...origin,
    };
    artifact.versions.push(version);
    this.usedBytes += bytes.length;
    this.events.push(`version:${artifactUid}:${version.version}`);
    return version;
  }

  download(artifactUid: string, version?: number): Buffer {
    const artifact = this.artifacts.get(artifactUid);
    const selected = artifact?.versions[(version ?? artifact.versions.length) - 1];
    if (selected === undefined || selected.evicted) {
      throw new Error(`FAILED_PRECONDITION:${artifactUid}:${version ?? 0}`);
    }
    return selected.bytes;
  }

  beginTransfer(bytes: Buffer, chunkSize = 2): string {
    const uid = `trf_${this.transferSequence++}`;
    this.transfers.set(uid, {
      bytes,
      chunkSize,
      chunks: [],
      expectedHash: sha256Hex(bytes),
    });
    return uid;
  }

  downloadChunks(transferUid: string, afterChunkIndex?: number): Buffer[] {
    const transfer = this.transfer(transferUid);
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < transfer.bytes.length; offset += transfer.chunkSize) {
      chunks.push(transfer.bytes.subarray(offset, offset + transfer.chunkSize));
    }
    return chunks.slice((afterChunkIndex ?? -1) + 1);
  }

  sendChunk(transferUid: string, index: number, data: Buffer): void {
    const transfer = this.transfer(transferUid);
    if (index < transfer.chunks.length) {
      if (!transfer.chunks[index]?.equals(data)) {
        throw new Error("INVALID_ARGUMENT");
      }
      return;
    }
    if (index !== transfer.chunks.length) {
      throw new Error("INVALID_ARGUMENT");
    }
    transfer.chunks.push(data);
  }

  commitTransfer(transferUid: string): Buffer {
    const transfer = this.transfer(transferUid);
    const expectedChunks = Math.ceil(transfer.bytes.length / transfer.chunkSize);
    if (transfer.chunks.length !== expectedChunks) {
      throw new Error(`FAILED_PRECONDITION:${transfer.chunks.length}`);
    }
    const bytes = Buffer.concat(transfer.chunks);
    if (sha256Hex(bytes) !== transfer.expectedHash) {
      throw new Error("INVALID_ARGUMENT");
    }
    return bytes;
  }

  writeMemory(
    content: string,
    tags: string[],
    key?: string,
    expiresAt?: number,
  ): MemoryModel {
    if (Buffer.byteLength(content) > this.maxMemoryEntryBytes) {
      throw new Error("RESOURCE_EXHAUSTED");
    }
    const previous = key
      ? [...this.memory.values()].find(
          (entry) =>
            entry.key === key && !entry.supersededBy && !entry.archived,
        )
      : undefined;
    const entry: MemoryModel = {
      uid: `mem_${this.memorySequence++}`,
      tags,
      archived: false,
      ...(key === undefined ? {} : { key }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
    };
    if (previous !== undefined) {
      previous.supersededBy = entry.uid;
    }
    this.memory.set(entry.uid, entry);
    this.events.push(`memory:${entry.uid}`);
    return entry;
  }

  queryMemory(tags: string[], limit: number): MemoryModel[] {
    if (limit > this.maxPageSize) {
      throw new Error("RESOURCE_EXHAUSTED");
    }
    return [...this.memory.values()]
      .filter(
        (entry) =>
          !entry.archived && tags.every((tag) => entry.tags.includes(tag)),
      )
      .slice(0, limit);
  }

  sweepExpiredMemory(): void {
    for (const entry of this.memory.values()) {
      if (
        !entry.archived &&
        entry.expiresAt !== undefined &&
        entry.expiresAt <= this.now()
      ) {
        entry.archived = true;
        this.events.push(`expired:${entry.uid}`);
      }
    }
  }

  importSpaceAtomically(
    spaceUid: string,
    options: { valid: boolean; suite?: string } = { valid: true },
  ): void {
    if (options.suite !== undefined && options.suite !== baselineHpkeSuite) {
      throw new Error("UNSUPPORTED_VERSION");
    }
    if (!options.valid) {
      throw new Error("INVALID_ARGUMENT");
    }
    if (this.spaces.has(spaceUid)) {
      throw new Error("ALREADY_EXISTS");
    }
    this.spaces.add(spaceUid);
  }

  mintLocalConfirmation(reference: string): void {
    this.confirmations.add(reference);
  }

  consumeLocalConfirmation(reference: string, loopback: boolean): void {
    if (!loopback || !this.confirmations.delete(reference)) {
      throw new Error("PERMISSION_DENIED");
    }
  }

  evict(artifactUid: string, version: number): void {
    const artifact = this.artifacts.get(artifactUid);
    const selected = artifact?.versions[version - 1];
    if (artifact === undefined || selected === undefined) {
      throw new Error("NOT_FOUND");
    }
    if (!artifact.archived && version === artifact.versions.length) {
      throw new Error("FAILED_PRECONDITION");
    }
    selected.evicted = true;
    selected.bytes = Buffer.alloc(0);
    this.events.push(`evicted:${artifactUid}:${version}`);
  }

  private transfer(uid: string): TransferModel {
    const transfer = this.transfers.get(uid);
    if (transfer === undefined) {
      throw new Error("NOT_FOUND");
    }
    return transfer;
  }
}

export const sha256Hex = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");
