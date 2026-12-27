# Spaces v1 source snapshot

March to July 2026 generation. Four of the seven original component repositories are represented here: the `spaceskit.v2` protobuf contract, Bun gateway packages, TypeScript client, and Swift client Sources/Tests. The Apple app, docs repository and dev-services are omitted. Revisions and privacy edits are in [SNAPSHOT.md](../SNAPSHOT.md).

Verified from an independent copy on 17 November 2026 with Bun 1.4.4, Node, TypeScript 5.9.3, Buf 1.75.0 and Apple Swift 6.4.2 on arm64 macOS. Install dependencies and generate contracts in your own checkout; these outputs are intentionally not committed.

## TypeScript client

From `v1/client-ts`:

```sh
bun install --frozen-lockfile
bun run build
bun test
```

The build passes; **5 tests pass, 0 fail**, across two files. These are client auth and stream-normalization tests, not a live gateway end-to-end test. This client uses its own source types and does not require protobuf generation.

## Swift client

From `v1/client-swift`:

```sh
swift build
swift test
```

Build passes. XCTest reports **105 tests, 1 skipped, 0 failures**. The skipped test requires an explicitly enabled live gateway. The package uses Apple frameworks and was verified on macOS; Linux compatibility is not claimed. No live gateway was started for the skipped test.

## Protocol and gateway

From `v1`:

```sh
cd proto
bun install --frozen-lockfile
bun run generate
cd ../gateway
bun install --frozen-lockfile
bun run build
bun test
```

Buf must be on PATH. The local generator versions reproduce the archived generated-file versions: protobuf-es 2.14.0 and connect-es 1.6.1. Generated gateway contracts go under `packages/contracts/src/generated`; they are not distributed here. The build script compiles all gateway workspace packages in dependency order.

Gateway verification results are recorded below after the full suite completes. These are historical source snapshots with known failures; they are not a release or an instruction to connect real accounts.

The gateway's CLI connector catalog source remains under `scripts/` because bootstrap imports it. Tests use fake CLI executables. Some original tests assume adjacent app/docs/tooling trees that this curated snapshot deliberately omits. Private paths, signing identity and network examples were neutralized rather than carrying a working personal environment into a public repository.
