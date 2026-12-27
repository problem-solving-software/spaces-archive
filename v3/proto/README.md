# Spaces protocol schemas

`proto/spaces/v1` is the canonical `spaces.v1` wire contract. TypeScript and Swift contract
types are generated from these files; handwritten wire models are outside the package boundary.

The toolchain is deliberately pinned and reproducible:

- Buf CLI `1.71.0`, installed by `scripts/bootstrap-proto-tools.sh` with release-asset SHA-256
  verification.
- Protobuf-ES `2.12.1` revision 1.
- SwiftProtobuf generator/runtime `1.38.1` revision 1.

From the repository root:

```sh
export PATH="$(scripts/bootstrap-proto-tools.sh):$PATH"
bun run proto:generate
bun run proto:verify
```

`proto:verify` enforces formatting, Buf `STANDARD` lint, the spec-02 naming law, deterministic
generation with no tracked-output drift, and compatibility against `origin/main` (or
`PROTO_BASELINE_REF`). Generated files are committed under `sdk/ts/src/gen` and
`app/Packages/SpacesProtocol/Sources/SpacesProtocol/Generated`.
