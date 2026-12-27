

import {
  CORE_TRANSFER,
  CORE_TRANSFER_VERSION,
  HostRouterConfiguration,
  MAX_UINT64,
  TRANSFER_FRAME_OVERHEAD_BYTES,
  TRANSPORT_BINARY,
  TRANSPORT_BINARY_VERSION,
} from "./host-router.ts";

export function validateArtifactPolicy(configuration: HostRouterConfiguration): void {
  const transfer = configuration.serverHello.capabilities.find((capability) =>
    capability.name === CORE_TRANSFER && capability.version === CORE_TRANSFER_VERSION
  );
  if (transfer === undefined) return;
  const policy = configuration.artifactPolicy ?? {
    maxArtifactBytes: 67_108_864n,
    chunkSizeBytes: 65_536n,
    transferLifetimeMilliseconds: 900_000,
  };
  if (
    policy.maxArtifactBytes < 1n || policy.maxArtifactBytes > MAX_UINT64 ||
    policy.chunkSizeBytes < 1n || policy.chunkSizeBytes > policy.maxArtifactBytes ||
    (policy.quotaBytes !== undefined &&
      (policy.quotaBytes < 1n || policy.quotaBytes > MAX_UINT64)) ||
    !Number.isSafeInteger(policy.transferLifetimeMilliseconds) ||
    policy.transferLifetimeMilliseconds <= 0
  ) throw new TypeError("Artifact policy bounds are invalid");

  const maxFrameBytes = BigInt(configuration.serverHello.limits!.maxFrameBytes);
  const binaryFrameBytes = policy.chunkSizeBytes + 5n + BigInt(TRANSFER_FRAME_OVERHEAD_BYTES);
  const base64Bytes = ((policy.chunkSizeBytes + 2n) / 3n) * 4n;
  const textFrameBytes = base64Bytes + BigInt(TRANSFER_FRAME_OVERHEAD_BYTES);
  const binaryOffered = configuration.serverHello.capabilities.some((capability) =>
    capability.name === TRANSPORT_BINARY && capability.version === TRANSPORT_BINARY_VERSION
  );
  if ((binaryOffered && binaryFrameBytes > maxFrameBytes) || textFrameBytes > maxFrameBytes) {
    throw new TypeError("Artifact chunk size cannot fit the negotiated frame limit");
  }

  const minimumAge = transfer.streams[0]?.retentionFloor?.minimumAge;
  if (
    minimumAge === undefined || minimumAge.nanos < 0 ||
    minimumAge.nanos > 999_999_999
  ) throw new TypeError("Transfer retention lifetime is missing");
  const minimumAgeMilliseconds = minimumAge.seconds * 1_000n +
    BigInt(Math.ceil(minimumAge.nanos / 1_000_000));
  if (BigInt(policy.transferLifetimeMilliseconds) < minimumAgeMilliseconds) {
    throw new TypeError("Transfer lifetime is shorter than advertised retention");
  }
}

export type ThreadPageCursor = {
  readonly v: 1;
  readonly k: "threads";
  readonly p: string;
  readonly s: string;
  readonly r: number;
  readonly q: string;
  readonly x: string;
  readonly f: string;
  readonly l: string;
};

export type TurnPageCursor = {
  readonly v: 1;
  readonly k: "turns";
  readonly p: string;
  readonly s: string;
  readonly r: number;
  readonly q: string;
  readonly x: string;
  readonly f: string;
  readonly n: string;
  readonly o: number;
  readonly l: string;
};

export type DispatchPageCursor = {
  readonly v: 1;
  readonly k: "dispatches";
  readonly p: string;
  readonly s: string;
  readonly r: number;
  readonly q: string;
  readonly x: string;
  readonly f: string;
  readonly n: string;
  readonly l: string;
};

export type ArtifactPageCursor = {
  readonly v: 1;
  readonly k: "artifacts";
  readonly p: string;
  readonly s: string;
  readonly r: number;
  readonly q: string;
  readonly f: string;
  readonly t: string;
  readonly n: number;
  readonly l: string;
};
