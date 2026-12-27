# Snapshot provenance and publication boundary

Prepared 17 November 2026. This is a new repository with no imported Git objects, submodules or remotes. The source histories contained material unsuitable for publication. No original checkout was changed.

## Source revisions

| Source | Revision |
|---|---|
| v3 Spaceskit | `dcfe11cb907c4a5a35e4713b3c0f3623aa4d7803` |
| v1 parent Spaces | `1d96e8d3b39ceda38b057e08897a48507fb373a5` |
| v1 gateway | `97272050a9c4bc798ec4bc020339f4a4e1702230` |
| v1 TypeScript client | `355eda8b8ded027326fc07fa27153f35352c172e` |
| v1 Swift client | `14b6307c462df8b85b3c99bc1fa216ed1edcde42` |
| v1 protobuf | `39fb2d673397a6e5baaa4532941b58dd108c0eaf` |

The two manifesto bodies match `spaces` commits `36b34f0` (7 March) and `9465fb0` (2 May) byte for byte. No provenance notes are prepended to either file; dates and revisions are recorded here and in the top-level README. The latter also matches the v3 manifesto. Essays retain their contemporary text after the explicitly marked privacy substitutions.

The v3 reachable-history count is 970; checkout `aa0742b`, reviewed on 5 September, has 838 reachable commits. The source history begins 10 July. These counts include merges; the final count includes subsequent archival/privacy maintenance. Source lines can be recounted with `python3 tools/count-lines.py`.

## Curatorial changes

The inherited tree was 678 MiB on disk. It contained dependencies, compiled TS output, a Swift `.build` tree, generated protobuf code and local workbench state. Those were removed. The showcase has only first-party source, fixtures, documents, decoded replay JSON, and logo/loader assets. PNG logo assets are the only retained binary format.

The v3 snapshot retains protocol, Host, Worker, CLI, conformance, shared code and TS SDK source. `spec/specs` and a narrow `app/Packages/SpacesXPCSecurity` dependency are retained because code/tests reference them; this is not a buildable distribution of the full Apple app. The v1 snapshot retains protocol, gateway packages and client source/tests. Connector CLI source scripts remain because the gateway imports their catalogs and tests their wrappers.

Removed: all source histories and Git metadata; dependencies and build output; generated protobuf SDKs; databases and WALs; local workbench reports/space state; private planning/marketing/agent configuration; evidence directories; documentation history; the v1 docs repository; the gateway bootstrap spaces tree; signing/distribution material; weights and app bundles. No vendored third-party source tree is included. Dependencies are resolved by the package managers; existing package licence notices remain.

Showcase build additions: local pinned protobuf plugin configurations, a host bundle script, install lockfiles and working-command READMEs. Unsupported original package scripts were removed from the two workspace roots. The remote original protobuf templates remain as historical configuration; use the documented local templates.

Home-path fixtures use `/Users/example`. Private-network literal examples use reserved RFC 5737 documentation addresses; tailnet examples use reserved example domains. Real provider Apple signing-team identifiers were replaced consistently with `TEAM000000` / `TEAM000001`; the old app bundle identifier in a workbench helper was neutralized. **This changes native provider admission identity: the snapshot is for source inspection and fixture testing, not an installed-provider or signed-app release.** Restoring signing policy requires deliberate configuration and verification by someone building a real distribution.

## Privacy verification

Gitleaks 8.30.1 was run against the complete source tree. Its initial 18 matches were individually reviewed: synthetic security-test strings, deterministic cryptographic fixtures/public keys, idempotency keys, an acceptance-test seed, a Swift type name and a scanner regex. `.gitleaks.toml` contains exact match and exact path exceptions for these only, using the default rules for everything else. A scan with that reviewed configuration reports no leaks. A scan without exceptions will continue to flag those fixtures; they are not live credentials.

Independent checks cover token prefixes (including Atlassian's prefix), high-entropy strings, home paths, owner contacts, client names, private/tailnet hosts, internal IP literals, signing identifiers, binary formats and excluded paths. Replay records were independently decoded and their string fields reviewed. Raw scanner reports and database copies are retained only in scratch space, outside this tree.

Build/test results are reported in [v3/README.md](v3/README.md) and [v1/README.md](v1/README.md). Builds are local fixture/source verification, not signed runtime acceptance. No application login, provider execution, deployment or publication was performed.

`tools/count-lines.py` is retained as a small, dependency-free public reproducibility tool. It contains no operational state. Replay extraction tools are likewise retained for provenance; their inputs are private copies supplied by the reader.
