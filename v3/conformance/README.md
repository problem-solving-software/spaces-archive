# Protocol conformance

This directory contains language-neutral fixtures and deterministic test doubles for the generated
`spaces.v1` contract.

- `fixtures/v1/*.json` records the fully qualified message type, a readable semantic form, and the
  canonical protobuf binary as lowercase hexadecimal. The binary is authoritative; SDK runners
  must decode it, verify semantics, and re-encode the same bytes.
- `fixtures/v1/session-auth.json` additionally records the SHA-256 transcript digest,
  domain-separated signing payload, and test-only Ed25519/P-256 public proofs. Private key material
  is never part of the fixture. Both SDKs construct these signed bytes with their explicit Spaces
  canonical encoders, not a runtime's unspecified deterministic serializer.
- `ts/fake-host.ts` is an in-memory contract test double. It uses generated messages exclusively
  and intentionally does not model transport, authentication enforcement, persistence, or live
  queues. Its public coordination subset includes zero-target notes, annotations, Thread
  resolution, and read cursors so the same black-box cases can run against it and a real Host.
- `ts/coordination-surface-conformance.ts` contains reusable generated `Request`/`Response` cases.
  It has no Host implementation imports; endpoint adapters belong at each implementation's test
  assembly boundary.
- `ts/scoped-coordination-conformance.ts` registers the scoped spec 04/06/08/10 assertion bodies
  once and runs each through the same endpoint case wrapper. Endpoint capability failures are
  returned as structured findings, never skips or relaxed assertions.
- `ts/coordination-coverage.ts` is the machine-checked Mission S checklist inventory. A `gap`
  records an unexecuted endpoint case and is forbidden by the continuation gate; a `finding`
  records an observed durable-Host failure while preserving the passing FakeHost assertion.
- `../cli/src/contract-client.ts` is the tiny generated-SDK client used for handshake, typed RPC,
  cold-start splice, ordered replay, and reconnect cases. It is not imported by the signed Gate 0
  diagnostic entrypoint.
- `../cli/src/contract-entrypoint.ts` is the dedicated non-diagnostic Gate 1 acceptance CLI. Run it
  with `bun run contract:verify`; the signed Gate 0 payload source inventory explicitly excludes it.
- `../app/Packages/SpacesProtocol/Tests/SpacesProtocolTests/` contains the Swift runners for the
  same canonical bytes, unknown fields, gaps, out-of-order replay, and duplicate suppression.

Fixtures are additive before the v1 freeze. Never rewrite an accepted vector without recording the
wire-contract change in `spec/specs/REVIEW-LOG.md`.
