# The surviving Host ledger

Open `index.html` directly or serve this directory as static files, including on GitHub Pages. No build, network service, font, analytics, package install or external request is needed. `ledger.js` wraps the same object as `ledger.json` so playback works under `file://` without fetching JSON.

The page replays the complete recorded real activity in the surviving development Host ledgers, not the automated test suite or a simulated product session:

| Database | Events | Spaces | Participants | Turns | Dispatches | Asks |
|---|---:|---:|---:|---:|---:|---:|
| Pre-reset backup, 18 August 2026 | 6 | 3 | 3 | 1 | 1 | 2 |
| Durable database, 18 to 21 August 2026 | 31 | 2 | 4 | 12 | 7 | 2 |

Counts must not be added as unique identities: the reset reused fixture IDs. Across both databases there are five participant identities: a test owner, two synthetic askers and two echo agents. Four agent replies contain text. No other person or language model appears in these records. The 6 September review records one subsequent on-device Foundation Models turn; its database is not available here. The 21 August acceptance notes describe temporary databases that were discarded. They are not reconstructed.

The durable database's schema version is 81, with 163 application tables and 269 indexes. Fifty tables contain rows; 113 are empty at the captured state. That does not establish whether a currently empty table ever held rows. The source snapshot later evolved beyond this schema.

## Provenance and review

The data was independently reproduced from copies of the development database and its WAL, and the pre-reset backup. Neither source was opened for writes. The decoded event envelopes and projected records match the inherited JSON exactly; only explanatory metadata and date descriptions were subsequently clarified. All string fields were reviewed, including every prompt, message, option, participant and space name. There was no private message content to redact. Original protobuf record fields remain unchanged.

`tools/decode-host-db.ts` decodes using the `spaces.v1` contract and protobuf JSON mapping. `tools/build-replay-data.ts` adds database labels, event indexes, ordering and date provenance, plus table row counts. Each envelope is visible in the inspector; it is decoded protobuf JSON, not the original binary encoding. Default-valued fields can be omitted by that mapping.

The development runtime emitted a fixed timestamp, `2026-07-14T18:00:00Z`. This is not the actual run time. August dates are reconstructed from dated notes, the backup name and UUIDv7 creation times. Order within a Space follows `seq`; order between Spaces follows fixture creation order. The animation uses compressed event steps, not measured elapsed time. The inspector labels approximate times and explains their basis.

A third 18 August clean copy was independently decoded and matches the first eight durable events exactly. It contributes no additional published events. The published completeness claim concerns surviving ledgers, not deleted runs or unrecorded activity.

To repeat extraction with your own private copies (databases are deliberately not distributed), first follow the TypeScript generation steps in [v3/README.md](../v3/README.md), then from the showcase root:

```sh
bun replay/tools/decode-host-db.ts <backup-copy.sqlite3> > <scratch>/before.json
bun replay/tools/decode-host-db.ts <durable-copy.sqlite3> > <scratch>/durable.json
bun replay/tools/build-replay-data.ts <scratch>/before.json <scratch>/durable.json <durable-copy.sqlite3>
```

The first two commands and regeneration were run against copied source databases during verification. Do not publish raw database copies: they contain identity and security tables outside the reviewed conversation export.

## Controls

Play/pause, previous/next, speed and the range slider work with pointer or keyboard. Desktop also has start/end buttons. Space toggles playback; arrows step through events; Home/End jump. Selecting a log row inspects that event. `#e=32` links to a position. Theme cycles between automatic, light and dark. Reduced-motion preferences suppress the loader and event animations.

Verification covered Chromium at 1440px and 390px in light and dark, every event's raw envelope, play/pause/scrub, theme and local-file loading. No console errors, external requests or horizontal overflow were observed. Screenshot artifacts are kept outside the publishable repository.
