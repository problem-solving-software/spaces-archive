# Spaceskit v3 source snapshot

The combined repository begun 10 July 2026: protobuf contract, durable Bun Host, provider Worker, CLI, conformance fixtures, shared code and TypeScript SDK source. The source revision has 970 reachable commits in its original history; none of that history is imported. [SNAPSHOT.md](../SNAPSHOT.md) records the revision and curatorial edits.

This is a source/fixture snapshot, not an installable signed Mac/iPhone application. Only the native security package and app-side files referenced by the retained code/tests are included. Provider signing-team constants are neutral placeholders, so installed-provider admission requires deliberate reconfiguration. Do not treat a successful source build as signed execution acceptance.

## Build and test

Verified in an independent copy on 17 November 2026 using Bun **1.4.4**, TypeScript **5.9.3**, Buf **1.75.0**, Node and Apple's local command-line tools on arm64 macOS. `packageManager` retains the original Bun 1.3.14 pin as historical metadata; the results below use the explicitly stated installed version.

From `v3`:

```sh
bun install --frozen-lockfile
bun run proto:generate
bun run typecheck
bun run build:host
bun test host
```

Buf must be on PATH. The local generation template uses pinned protobuf-es **2.12.1** and writes `sdk/ts/src/gen`. No remote Buf plugin upload is used. The original template also describes Swift generation for the full app; the showcase command generates only the TypeScript needed here.

Type checking passes. Host bundling passes: Bun bundles `host/src/native-runtime.ts` into `dist/host/native-runtime.js`. This verifies the Bun entrypoint and its imports, not signing, installed provider execution, native add-ons or application packaging.

Host suite results and failing cases are recorded below after completion. The suite deliberately retains tests that refer to historical Git commits. Those three tests cannot pass in this fresh repository because the original history is intentionally excluded.

`bun test host` is the measured scope, not `bun test` across every retained component. Worker, conformance, CLI and SDK tests are included as source, but an all-component pass is not claimed.
