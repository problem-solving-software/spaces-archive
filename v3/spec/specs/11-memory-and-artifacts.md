<!-- planning_classification: reference -->
<!-- planning_last_reviewed: 2026-07-14 -->

> **REVIEWED DRAFT — spec 11 of the Spaceskit protocol rewrite (P1, coordination core).
> Generated contracts, portable executable oracles, and cross-language canonical/HPKE bundle
> vectors landed on 2026-07-14. Live Host and transfer black-box acceptance remains open;
> the checklist below is not thereby claimed complete. Binding once it passes its review cycle
> (charter §9.3). RFC 2119 keywords.
> Binding context: CHARTER.md §1b.1 (design driver #1), §1c feature P4; specs 01
> (transport, binary frames §4.7, Error model), 02 (uid law; prefixes `art`, `mem`,
> `trf`), 03 (streaming; `STREAM_KIND_MEMORY_EVENTS`), 04 (ContentPart), 07 (grants).**

# Spec 11 — Memory & Artifacts

## September 5, 2026 — MVP scope amendment

Portable sharing bundles, recipient exchange and expanded memory/artifact features are retained
future modules, not prerequisites for the first attention/response loop. Existing conversation
content/artifacts and protected durable state must remain readable under ordinary authority.
Preserve all code, schema history and tests until a specific reviewed consolidation is justified;
retained optional functionality must not advertise unavailable routes or run hidden work.
When sharing is enabled its signing, encryption, inert import and authorization contracts remain
binding. MVP deferral creates no plaintext-sharing shortcut, migration from the abandoned stack,
or requirement to finish sharing before paired-device access.

This amendment governs the release scope described here; unchanged wire/security behavior below
remains binding. See [APP-PLAN](../APP-PLAN.md) and the dated REVIEW-LOG entry.

This spec answers the #1 lived pain of v1/v2 (charter §1b.1): **sharing state and outputs
between agents was a constant problem.** It defines the coordination core's two
space-scoped shared-state primitives — the **artifact store** (typed, versioned,
content-addressed outputs, fetchable over the wire from any client) and the **space
memory store** (append-mostly typed entries all participants read and write under
grants) — plus the **chunked transfer** machinery (`trf_`), the `MEMORY_EVENTS` stream,
and **feature P4: portable space bundles**. It disposes of v2's four disconnected
mini-stores and settles the `SpaceResource` question left open in REVIEW-LOG.md.

Package: `spaces.v1` (charter D1). Naming per spec 02's law.

---

## 1. Motivation: v2's four disconnected mini-stores

Agents in one v2 space had **no protocol-level way to hand each other anything.** What
existed was four stores that did not compose — verified against
`proto/proto/spaceskit/v2/` and `gateway/packages/server/src/protocol/message-types.ts`
on 2026-07-08:

1. **Artifacts that cannot be fetched.** `artifact_types.proto:48` `Artifact` links to
   `run_id = 2` / `step_id = 3` — the *scheduler's* coordinates, no turn or dispatch
   linkage: an artifact produced mid-conversation is invisible from the conversation.
   Its content is a bare local path, `string uri = 6`; the only artifact RPC in the
   protocol is `runtime_service.proto:13 ListRunArtifacts`, metadata only. **There is no
   content-fetch RPC anywhere** — the `uri` is useless from an iPhone. No content hash,
   no versioning. Cross-space sharing (`space_collaboration_messages.proto:104`
   `SharedContextRef`, `:135` `ImportedArtifactRef`) copies *references* on one host and
   re-mints ids — the translation-table pattern spec 02 bans.

2. **A library disconnected from the conversation.** `library_service.proto:46`
   `LibraryEntry` has no `space_id`, no `turn_id`, no attribution — a parallel skill/KB
   shelf with its own 12-RPC service (`message-types.ts:66–77`), plus a *second*
   host-global KB (`gateway.kb_*`, `message-types.ts:125–127`) and a *third*,
   proto-invisible per-space memory surface (`space.list_memories`, `space.delete_memory`,
   `space.update_memory_importance`, `message-types.ts:200–202`) that never got schemas.

3. **The growth-loop cluster stored as files.** `experience_types.proto:23` `Experience`
   persists as a markdown path on the host's disk (`string source_path = 11`); its
   retrieval RPC (`experience_service.proto:39 QueryRelevantExperiences`) is a
   host-internal context-assembly hook with `limit`/`offset` pagination (invariant 8
   violation); its downstream — `profile_types.proto:116 PersonalityInsight` → profile
   revisions — is agent *configuration* evolution wearing a memory costume.

4. **Space attachments with a stolen name.** `space_types.proto:153` `SpaceResource`
   calls an attached folder `resource_id` (the field name meaning "the gateway" in five
   other files — spec 02 §1), types it with a stringly enum
   (`string type = 4; // "folder" or "url"`), and stores a bare `uri` — again nothing
   fetchable.

Four stores, four id schemes, zero content transfer, zero events. "Agent A leaves a note
for agent B" — the primitive a coordination protocol exists to provide — required a
filesystem rendezvous. This spec replaces all four with one space-scoped store, one
transfer mechanism, one event stream.

---

## 2. Concepts

- **Artifact** (`art_`) — a named, typed output in exactly one space: an *identity* with
  an ordered chain of **versions**, each immutable, content-addressed (SHA-256),
  attributed to the participant and (when applicable) turn/dispatch that produced it.
  Content is **always fetchable over the wire** via a transfer.
- **MemoryEntry** (`mem_`) — one append-mostly entry in a space's shared memory: typed
  content (spec 04 `ContentPart`s), tags and an optional `key`, a supersedes chain,
  participant attribution, optional TTL. The cross-agent shared-state primitive.
- **Transfer** (`trf_`) — a resumable, chunked movement of one byte payload between
  client and host, either direction, integrity-verified against a declared SHA-256.
- **Space bundle** — a versioned, host-signed, hash-manifested container holding a
  space's portable state (P4), normally wrapped in a recipient-encrypted envelope for sharing:
  export on one conforming host, import on another, uids preserved verbatim. A signature proves
  source/integrity; it is not claimed as confidentiality.
- **Scope rule** — everything here is scoped to one `space_uid`. There is no host-global
  memory surface in the coordination core (§5.2.6).

**Capabilities declared by this spec** (spec 01 §5.2 registry; all four are coordination
core — hosts MUST offer them):

| Capability | Gates |
|---|---|
| `core.memory/1` | `MemoryService` RPCs; subscribing `STREAM_KIND_MEMORY_EVENTS` (all arms — §5.4.2) |
| `core.artifacts/1` | `ArtifactService` RPCs (metadata, versions, upload/download initiation) |
| `core.transfer/1` | `TransferService` RPCs and chunk flow, both directions |
| `core.bundles/1` | `ExportSpace` / `ImportSpace` |

Transfer is its **own capability, not part of `transport.binary/1`**: binary framing is
an *encoding* optimization (spec 01 §4.7); transfer is a *domain surface* (resumable
state, integrity, quotas) that MUST work completely over text frames (`bytes` fields,
base64 in proto-JSON), so endpoints without binary support remain fully core-conforming.
With both `core.transfer/1` and `transport.binary/1` negotiated, chunks use binary
frames; otherwise the text encoding. Same chunks, same seqs, same rules.

**Grant mapping (spec 07 §4.1 registry duty).** All four capabilities are grantable with
scope kinds `host_wide` + `space_uid` and `default_decision: DENY` (context `space_uid`
derived from the request or the named entity's space):

| Surface | Grant check |
|---|---|
| `QueryMemory`, `GetMemoryEntry`; subscribing `STREAM_KIND_MEMORY_EVENTS` | `core.memory/1` **read** on the space (the subscription sees all arms — §5.4.2) |
| `WriteMemoryEntry` (kinds other than `INSTRUCTION`, supersession of own entries), `ArchiveMemoryEntry` | `core.memory/1` **write** on the space |
| `WriteMemoryEntry` of kind `INSTRUCTION`; keyed supersession of **another** participant's entry | `core.memory/1` **execute** on the space (§5.2.7 — the instruction-poisoning guard) |
| `GetArtifact`, `ListArtifacts`, `GetStoreStatus`, `BeginArtifactDownload` | `core.artifacts/1` **read** on the space |
| `CreateArtifact`, `BeginArtifactUpload`, `ArchiveArtifact` | `core.artifacts/1` **write** on the space |
| `TransferService` RPCs and chunk flow | no grant check beyond the `core.transfer/1` session capability — a transfer is authorized by its *initiating* domain RPC's evaluation and bound to that principal (§5.3.7) |
| `ExportSpace` | `core.bundles/1` **read** on the space (§5.5.3 — the most powerful read there is) |
| `ImportSpace` | `core.bundles/1` **write**, `host_wide` (the target space does not exist yet) |

**Host-declared caps (spec 01 §5.2 capability metadata).** The registry entries publish
`max_memory_entry_bytes` (serialized `MemoryEntry` size; oversize writes fail
`RESOURCE_EXHAUSTED`) and `max_page_size` (list/query `limit` above it fails
`RESOURCE_EXHAUSTED`) — enforced by rejection, never by truncation or silent clamping.

---

## 3. Wire messages (proto sketch)

Notation only; normative schemas live in `proto/spaces/v1/`. Naming per spec 02 (N1–N15);
all list RPCs paginate by opaque `cursor` + `limit` (invariant 8); every create-style RPC
takes an `idempotency_key` (N5); errors are the spec 01 `Error` model.

```proto
syntax = "proto3";
package spaces.v1;

import "google/protobuf/timestamp.proto";

// ------------------------------ Artifacts ------------------------------

// Kind is a coarse rendering hint; media_type is precise (IANA, 02-N15 — same field
// name as spec 04's binary parts, per 02-N1). New kinds only by
// revising this registry (02-N10 — v2's stringly `artifact_type` is retired).
enum ArtifactKind {
  ARTIFACT_KIND_UNSPECIFIED = 0;
  ARTIFACT_KIND_FILE = 1;     ARTIFACT_KIND_DOCUMENT = 2;  ARTIFACT_KIND_IMAGE = 3;
  ARTIFACT_KIND_AUDIO = 4;    ARTIFACT_KIND_VIDEO = 5;     ARTIFACT_KIND_DATA = 6;
  ARTIFACT_KIND_PATCH = 7;    ARTIFACT_KIND_LOG = 8;       ARTIFACT_KIND_ARCHIVE = 9;
}

message Artifact {
  string artifact_uid = 1;                 // art_…
  string space_uid = 2;
  ArtifactKind kind = 3;
  string name = 4;                         // display name; uniqueness not required
  string description = 5;
  uint32 latest_version = 6;               // >= 1
  string created_by_participant_uid = 7;
  google.protobuf.Timestamp created_at = 8;
  optional google.protobuf.Timestamp archived_at = 9;  // presence => archived (02-N9)
}

message ArtifactVersion {
  string artifact_uid = 1;
  uint32 version = 2;                      // 1-based, contiguous, host-assigned
  string media_type = 3;
  bytes content_sha256 = 4;                // 32 raw bytes — the content address
  uint64 size_bytes = 5;
  // Origin links (charter 1b.1: addressable from every turn). Optional: client
  // uploads may not originate in a turn.
  optional string turn_uid = 6;
  optional string dispatch_uid = 7;
  string created_by_participant_uid = 8;
  google.protobuf.Timestamp created_at = 9;
  // Display/debug ONLY; never a retrieval mechanism (§5.1.4).
  optional string origin_path = 10;
  bool content_evicted = 11;               // content dropped by retention (§5.6)
}

// ArtifactService — gated by core.artifacts/1
//   CreateArtifact(space_uid, kind, name, description, idempotency_key) → Artifact
//   GetArtifact(artifact_uid) → Artifact + repeated ArtifactVersion
//   ListArtifacts(space_uid, kinds?, cursor, limit) → artifacts + as_of_seq (03 H2)
//   ArchiveArtifact(artifact_uid, idempotency_key) → Artifact
//   BeginArtifactUpload(artifact_uid, media_type, size_bytes, content_sha256,
//                       turn_uid?, dispatch_uid?, idempotency_key) → Transfer
//   BeginArtifactDownload(artifact_uid, version?, idempotency_key) → Transfer
//     (version omitted => latest; evicted → FAILED_PRECONDITION + ContentEvicted)
//   GetStoreStatus(space_uid) → StoreStatus
message StoreStatus {          // protocol-visible quota surface (§5.6)
  string space_uid = 1;
  uint64 used_bytes = 2;       // unique stored bytes (content-addressed)
  optional uint64 quota_bytes = 3;  // absent => unlimited by policy
  uint64 max_artifact_bytes = 4;
  uint64 chunk_size_bytes = 5; // the host's transfer chunk size
}

// ------------------------------ Space memory ------------------------------

enum MemoryEntryKind {
  MEMORY_ENTRY_KIND_UNSPECIFIED = 0;
  MEMORY_ENTRY_KIND_NOTE = 1;         // "agent A leaves a note agent B finds"
  MEMORY_ENTRY_KIND_INSTRUCTION = 2;  // standing space instructions; key-addressed
  MEMORY_ENTRY_KIND_FACT = 3;         // durable claim about the space's subject
  MEMORY_ENTRY_KIND_SUMMARY = 4;      // compressed narrative (absorbs v2 Experience)
  MEMORY_ENTRY_KIND_REFERENCE = 5;    // pinned link (absorbs SpaceResource URLs)
}

message MemoryEntry {
  string memory_entry_uid = 1;             // mem_…
  string space_uid = 2;
  MemoryEntryKind kind = 3;
  repeated ContentPart parts = 4;          // spec 04's typed parts — reused, not forked
  repeated string tags = 5;
  // Optional slot name, unique among non-superseded entries per space. Writing to
  // an occupied key atomically supersedes the holder (§5.2.3).
  optional string key = 6;
  optional string supersedes_memory_entry_uid = 7;
  string created_by_participant_uid = 8;
  google.protobuf.Timestamp created_at = 9;
  optional google.protobuf.Timestamp expires_at = 10;   // TTL (§5.2.5)
  optional google.protobuf.Timestamp archived_at = 11;
  optional string superseded_by_memory_entry_uid = 12;  // stamped on supersession
}

// MemoryService — gated by core.memory/1
//   WriteMemoryEntry(space_uid, kind, parts, tags, key?, supersedes_memory_entry_uid?,
//                    expires_at?, idempotency_key) → MemoryEntry
//   GetMemoryEntry(memory_entry_uid) → MemoryEntry
//   QueryMemory(space_uid, kinds?, tags? /*AND*/, keys?, include_superseded?,
//               include_archived?, created_after?, created_before?, cursor, limit)
//     → entries (recency desc) + next_cursor
//       + as_of_seq  // MEMORY_EVENTS high-water (spec 03 H2)
//   ArchiveMemoryEntry(memory_entry_uid, idempotency_key) → MemoryEntry

// ------------------------------ Chunked transfer — gated by core.transfer/1 ------------------------------

enum TransferDirection {
  TRANSFER_DIRECTION_UNSPECIFIED = 0;
  TRANSFER_DIRECTION_DOWNLOAD = 1;  // host → client
  TRANSFER_DIRECTION_UPLOAD = 2;    // client → host
}
enum TransferState {
  TRANSFER_STATE_UNSPECIFIED = 0;   TRANSFER_STATE_OPEN = 1;
  TRANSFER_STATE_COMPLETE = 2;      // committed and hash-verified
  TRANSFER_STATE_FAILED = 3;        // hash mismatch, quota, expiry, abort
}

message Transfer {
  string transfer_uid = 1;                 // trf_… (host-minted, spec 02 §4)
  TransferDirection direction = 2;
  TransferState state = 3;
  uint64 size_bytes = 4;
  bytes content_sha256 = 5;                // declared up front, both directions
  uint64 chunk_size_bytes = 6;             // host-chosen (§5.3.2)
  uint64 chunk_count = 7;
  uint64 committed_chunk_count = 8;        // upload resume point: chunks [0, this) durably
                                           //   received — the single high-water offset
                                           //   (uploads are ordered and gap-free, §5.3.4)
  google.protobuf.Timestamp expires_at = 9;  // idle transfers die (§5.3.6)
}

// TransferService
//   GetTransfer(transfer_uid) → Transfer                      // resume-point discovery
//   SendChunk(transfer_uid, chunk_index, bytes data) → Ack    // text-frame upload path
//   CommitTransfer(transfer_uid, idempotency_key)
//     → CommitTransferResponse { Transfer transfer = 1;
//                                optional ArtifactVersion created_version = 2; }
//     // upload finalize (§5.3.4); artifact uploads: the version number is assigned
//     // atomically at commit and returned here (§5.1.7)
//   AbortTransfer(transfer_uid, idempotency_key) → Transfer
// Downloads have no per-chunk RPC: chunks arrive as events on the transfer's
// stream (§5.3.3). TransferChunk is the text-frame event arm:
message TransferChunk {
  uint64 chunk_index = 1;  // seq = chunk_index + 1
  bytes data = 2;          // base64 in proto-JSON — what binary frames avoid
}

// --------------------------------------------------------------------------
// MEMORY_EVENTS payloads (spec 03 envelope arm `MemoryEvent memory = 26`)
// lossless, scope space_uid — one stream covers the whole spec-11 store
// --------------------------------------------------------------------------

message MemoryEvent {
  oneof event {
    MemoryEntry entry_created = 1;         // supersession announced here: the new
                                           // entry names supersedes_memory_entry_uid
    MemoryEntryArchived entry_archived = 2;
    Artifact artifact_created = 3;
    ArtifactVersion artifact_version_added = 4;  // supersedes prior version implicitly
    ArtifactArchived artifact_archived = 5;
    ArtifactContentEvicted artifact_content_evicted = 6;  // §5.6
  }
}
message MemoryEntryArchived {
  string memory_entry_uid = 1;
  ArchiveReason reason = 2;
  enum ArchiveReason { ARCHIVE_REASON_UNSPECIFIED = 0;
                       ARCHIVE_REASON_REQUESTED = 1;
                       ARCHIVE_REASON_EXPIRED = 2; /* TTL, §5.2.5 */
                       ARCHIVE_REASON_IMPORTED = 3; /* source reason not portable */ }
}
message ArtifactArchived { string artifact_uid = 1; }
message ArtifactContentEvicted { string artifact_uid = 1; uint32 version = 2; }

// ------------------------------ Space bundles (feature P4) — gated by core.bundles/1 ------------------------------

message BundleManifest {
  uint32 bundle_format_version = 1;        // this spec defines version 1
  string space_uid = 2;
  string exporting_host_uid = 3;
  PublicSigningKey exporting_host_key = 4; // algorithm-agile, spec 01 §5.3
  google.protobuf.Timestamp exported_at = 5;
  repeated BundleRecordDigest records = 6; // one per body record, in order
}

message BundleSignature {
  SigningAlgorithm algorithm = 1;              // spec 01 registry
  bytes signing_key_fingerprint_sha256 = 2;    // identifies manifest exporting_host_key
  bytes signature = 3;
}

message BundleRecordDigest {
  BundleRecordKind kind = 1;
  bytes sha256 = 2;                        // of the record's serialized bytes
  uint64 size_bytes = 3;
  enum BundleRecordKind {
    BUNDLE_RECORD_KIND_UNSPECIFIED = 0;
    BUNDLE_RECORD_KIND_SPACE = 1;         // Space record
    BUNDLE_RECORD_KIND_THREAD = 2;        // Thread rows before their turns (spec 04)
    BUNDLE_RECORD_KIND_PARTICIPANT = 3;   // participant rows (spec 02 §5.3)
    BUNDLE_RECORD_KIND_DISPATCH = 4;      // Dispatch/N-of-M records (spec 04)
    BUNDLE_RECORD_KIND_TURN = 5;          // ledger turns, seq order (spec 04)
    BUNDLE_RECORD_KIND_ANNOTATION = 6;    // materialized ACTIVE `Annotation` rows (spec 04
                                          //   §5.8 state, not the event history; annotations
                                          //   are composite-key state, not entities — no uid)
    BUNDLE_RECORD_KIND_MEMORY_ENTRY = 7;
    BUNDLE_RECORD_KIND_ARTIFACT = 8;      // Artifact + its ArtifactVersions
    BUNDLE_RECORD_KIND_CONTENT_BLOB = 9;  // raw bytes, addressed by sha256
  }
}

message BundleRecipient {
  string hpke_suite_ref = 1;                   // registered below; 02-N15
  bytes recipient_public_key = 2;              // suite-canonical key encoding
  bytes recipient_key_fingerprint_sha256 = 3;  // binds UI/trust ceremony to the key
}

message BundleEncryptionHeader {
  uint32 envelope_version = 1;                 // this spec defines version 1
  string hpke_suite_ref = 2;
  bytes recipient_key_fingerprint_sha256 = 3;
  bytes encapsulated_key = 4;                  // HPKE suite-canonical `enc`
  bytes wrapped_content_key = 5;               // random 256-bit bundle key, HPKE sealed
  bytes nonce_prefix = 6;                      // random 4 bytes; uint64 chunk index appended
  uint32 plaintext_chunk_size_bytes = 7;
  uint64 plaintext_size_bytes = 8;
}

message LocalPlaintextBackup {
  // Opaque, one-use, short-lived Host reference minted by an authenticated local confirmation
  // surface. It is not a client assertion that a warning was shown (§5.5.3).
  string confirmation_ref = 1;
}

message ExportSpaceRequest {
  string space_uid = 1;
  oneof export_target {
    BundleRecipient recipient = 2;
    LocalPlaintextBackup local_plaintext_backup = 3;
  }
  string idempotency_key = 4;
}
message ExportSpaceResponse { Transfer transfer = 1; }

message ImportSpaceRequest {
  uint64 size_bytes = 1;
  bytes content_sha256 = 2;
  string idempotency_key = 3;
  optional string local_plaintext_confirmation_ref = 4; // required only for `SPCB`
}
message ImportSpaceResponse { Transfer transfer = 1; }

service BundleService {
  rpc ExportSpace(ExportSpaceRequest) returns (ExportSpaceResponse);
  rpc ImportSpace(ImportSpaceRequest) returns (ImportSpaceResponse);
}
```

---

## 4. Binary encoding of transfer chunks

Registered per spec 01 §4.7 and spec 03's kind registry (this spec requests registry
row `STREAM_KIND_TRANSFER = 8` — **lossless**, scope `transfer_uid`; seam note §8):

- **Download**: each chunk is one spec 03 event on
  `(transfer_uid, STREAM_KIND_TRANSFER)` with `seq = chunk_index + 1`. With
  `transport.binary/1` negotiated it is a binary frame
  (`BinaryFrameHeader{stream, seq, content_type}` + raw payload); otherwise a text
  `EventEnvelope` with the `TransferChunk` arm. Registered `content_type`:
  `application/octet-stream` (02-N15; the real media type travels in `ArtifactVersion`).
- **Upload**: with `transport.binary/1`, a client MAY send binary frames with the same
  header layout, stream = the upload transfer — the one client→host binary flow in the
  core (spec 12 defines the other, voice). They are not `Request`s and get no per-chunk
  `Response`; commit is the correlation point (§5.3.4). Without binary framing, the
  client uses the acked `SendChunk` RPC. Identical chunks and semantics either way.
- `max_frame_bytes` (spec 01 `Limits`) bounds every chunk frame; hosts MUST choose
  `chunk_size_bytes` so a full chunk frame fits (§5.3.2).

---

## 5. Semantics

### 5.1 Artifact store

1. **Content addressing.** Every `ArtifactVersion` is identified by
   `(artifact_uid, version)`, its bytes by `content_sha256` + `size_bytes`. Hosts MUST
   verify the SHA-256 of stored bytes before creating a version (uploads: at commit;
   host-produced: at write). Equal-hash versions MAY share storage (dedup is
   wire-invisible); `StoreStatus.used_bytes` counts unique bytes.
2. **Versioning is the supersedes chain.** Versions are host-assigned, 1-based,
   contiguous; version *n* supersedes *n−1*; no branching. Versions are immutable, so
   turn references to `(artifact_uid, version)` stay valid forever (spec 02 §5.2
   dangling rules cover evicted content, §5.6).
3. **Origin attribution.** Every version carries `created_by_participant_uid`; versions
   produced during agent execution MUST carry the originating `turn_uid` (and
   `dispatch_uid` under a dispatch). Spec 04 defines the reverse direction: turn content
   parts reference `(artifact_uid, version)` via the `artifact_version` field on its
   binary parts (spec 04 §3/§5.4.4 — seam resolved 2026-07-08), making artifacts
   addressable *from* every turn.
4. **No bare filesystem URIs.** The wire carries no retrieval path. `origin_path` is
   display/debug metadata; clients MUST NOT dereference it, hosts MUST NOT require it.
   The one retrieval mechanism is `BeginArtifactDownload` → transfer. *(Kills v2's
   `Artifact.uri` — the field an iPhone could only stare at.)*
5. **Cross-client fetch is unconditional.** Any session holding `core.artifacts/1` +
   `core.transfer/1`, granted read on the space (spec 07), MUST be able to download any
   non-evicted version — regardless of platform, creating client, or filesystem access
   to the host.
6. **Archival.** Archiving hides an artifact from default listings and blocks new
   versions; downloads of retained content still work. Hard deletion is not in the v1
   surface (archival + eviction cover the need without breaking turn references);
   revisit with multi-user (D2).
7. **Version assignment is commit-atomic.** The version number is assigned atomically
   inside `CommitTransfer` (host-produced content: inside the producing write) — never at
   `BeginArtifactUpload` — and the commit response returns the final `ArtifactVersion`.
   Concurrent commits to one artifact serialize: both succeed, receiving consecutive
   version numbers (the ordering between them is the host's); when a committed payload's
   `content_sha256` equals an existing version's, the host MAY dedupe by returning that
   existing version instead of minting a new one. Turn content parts MUST reference
   `(artifact_uid, version)` only **post-commit** — before commit no version exists to
   name (spec 04 §5.4.2's late part finalization is the client-visible consequence).
8. **Empty metadata and listing.** A newly created `Artifact` has `latest_version = 0`; the field
   becomes 1 only with the first committed version. `ListArtifacts` orders `created_at` descending,
   then unmodified `artifact_uid` UTF-8 bytes ascending. Its first page pins the `MEMORY_EVENTS`
   high-water; every cursor binds that sequence, normalized kinds/include-archived filter,
   principal, Space, and revision.
9. **Origin topology.** `turn_uid` may be supplied alone and MUST resolve in the Artifact's Space.
   `dispatch_uid` requires `turn_uid`; both MUST resolve in that Space and the named Turn MUST be
   one of the Dispatch's `target_turn_uids`. Origins name already-retained execution truth and are
   never filesystem retrieval authority.

### 5.2 Space memory store

1. **Shared by construction.** Every entry is readable and writable by **all
   participants**, gated only by spec 07 grants (per-space memory read/write scopes).
   The deliberate answer to charter 1b.1: agent A's note must be *findable* by agent B
   without either knowing the other exists — retrieval is by `kind`/`tags`/`key`, not
   addressee. Writers MAY tag an audience (`for:agt_…`) by convention; the protocol
   does not enforce addressing.
2. **No per-agent private memory — decided.** Everything is space-shared. Reasons:
   (a) the lived pain is *sharing*, not hiding; (b) agents already have private channels
   needing no protocol surface (provider session, workspace files — spec 05); (c)
   private entries would demand per-entry ACLs entangled with grants and the deferred
   D2 principal model; (d) the manifesto's human-at-the-center stance argues *against*
   agent state the user's clients cannot render. If privacy returns, it arrives as a
   spec 07 grant scope over the existing `participant_uid` attribution — no schema
   change. Reserved, not built.
3. **Append-mostly.** Entry content (`kind`, `parts`, `tags`, `key`) is immutable once
   written. The only mutations are lifecycle: **supersede** (write a new entry naming
   `supersedes_memory_entry_uid`, or write to an occupied `key`; the host stamps the
   old entry's `superseded_by_memory_entry_uid` atomically with the creation) and
   **archive**. Superseding an already-superseded entry fails `FAILED_PRECONDITION` —
   chains are linear. At most one non-superseded, non-archived entry per
   `(space_uid, key)`; a keyed write is the upsert primitive for standing instructions
   (`key = "instructions"` is the conventional slot spec 05 context assembly SHOULD
   read). When a request supplies both `supersedes_memory_entry_uid` and a `key` whose current
   holder is a different entry, it fails `INVALID_ARGUMENT`: one creation cannot supersede two
   predecessors. Explicit supersession MAY change or remove the predecessor's key, provided the
   new key does not collide with another current entry.
4. **Query semantics.** Filters AND-compose; the default view excludes superseded and
   archived entries. Results are recency-ordered, opaque-cursor paginated. `as_of_seq`
   binds results to `MEMORY_EVENTS` per spec 03 H2 — computed atomically against the
   same store — so the spec 03 §4.6 cold-start handshake applies to memory exactly as
   to turns. The exact order is `created_at` descending, then unmodified
   `memory_entry_uid` UTF-8 bytes ascending. Repeated `kinds` and `keys` are OR sets within their
   dimension; `tags` is an AND set; dimensions compose with AND; duplicates have no effect.
   `created_after_at` and `created_before_at` are strict `>` and `<` bounds. The first page pins
   the memory-stream high-water and every page cursor binds that sequence, the normalized filters,
   principal, Space, and revision; later writes, archives, and expiry cannot change that traversal.
5. **TTL.** When `expires_at` passes, the host MUST archive the entry (not delete) and
   emit `entry_archived(EXPIRED)` — at latest by the next read touching the entry;
   hosts SHOULD sweep proactively. A write whose `expires_at <=` the Host's trusted current time
   is `INVALID_ARGUMENT`, avoiding a create-and-expire pair in one RPC. The expiry event's
   `emitted_at` is the retained entry's `archived_at`; because expiry is Host-driven rather than a
   participant act, its envelope omits `participant_uid`.
6. **Space-scoped only.** No host-global memory in the core. v2's global stores
   dissolve: the skill library → spec 05 (agent configuration); the `gateway.kb_*` KB →
   a plain space (a "knowledge" space's memory store *is* a KB, with grants,
   attribution, events, and export for free); cross-space experience retrieval → a
   hosting-profile context-assembly concern (spec 05) reading `QueryMemory` like any
   other client.
7. **Instruction-poisoning guard (normative).** A standing instruction steers every
   future agent turn in the space — the highest-leverage memory write there is. Writing
   an entry of kind `INSTRUCTION`, and keyed supersession of **another** participant's
   entry (any kind), require an **execute-level** `core.memory/1` grant on the space;
   ordinary entries — and superseding one's own — need write level (§2 grant table).
   Violations are ordinary spec 07 denials (`PERMISSION_DENIED` + `GrantDenial`).
8. **Archive idempotence and size.** `ArchiveMemoryEntry` against an already archived entry is a
   successful no-op returning that retained entry and emitting no event, including under a fresh
   idempotency key. `max_memory_entry_bytes` is measured as the generated known-field protobuf
   binary size of the final Host-stamped `MemoryEntry`; cap-plus-one rejects atomically before a row,
   event, or idempotency result is committed.

### 5.3 Transfer semantics

1. **Lifecycle.** A transfer is created only by an initiating domain RPC
   (`BeginArtifactUpload`, `BeginArtifactDownload`, `ExportSpace`, `ImportSpace` — never
   free-standing), is bound to the creating session's principal, and moves
   `OPEN → COMPLETE | FAILED`. Terminal states are permanent; a failed or expired
   transfer is re-initiated from the domain RPC (idempotency keys make that cheap).
2. **Chunking.** The host chooses `chunk_size_bytes` per transfer (constant for its
   life; SHOULD equal `StoreStatus.chunk_size_bytes`) so a full chunk frame ≤
   `max_frame_bytes`. Chunk *i* covers bytes
   `[i · chunk_size, min((i+1) · chunk_size, size_bytes))`; the last chunk may be
   short; `chunk_count = ceil(size / chunk_size)`. Indices are 0-based; stream
   `seq = chunk_index + 1` (seq 0 reserved, spec 03 §2.3).
3. **Download = a lossless stream.** The client subscribes
   `(transfer_uid, STREAM_KIND_TRANSFER)` per spec 03 — the content-addressed store
   *is* the ledger, so replay from any chunk is exact and `StreamGap` is impossible
   while the transfer lives. **Resume is spec 03 resume:** reconnect, subscribe with
   `resume_from_seq = last applied seq + 1`; no transfer-specific resume protocol
   exists. After the final chunk the host emits `StreamEnd("transfer_complete")`
   (02-N15) at envelope `seq = chunk_count + 1` — the final, highest seq on the stream —
   and marks the transfer `COMPLETE`. A completed transfer remains replayable (same
   chunks, same seqs, re-emitted `StreamEnd`) until the transfer entity is
   garbage-collected; that retention is host-declared in the `core.transfer/1`
   capability metadata (spec 03 §3: transfer retention is entity-lifecycle-bound). The
   client MUST verify assembled bytes
   against `content_sha256` and MUST discard the payload on mismatch.
   Because spec 03 has no entity-lifecycle retention enum, v1 advertises this truth as
   `BOUNDED` with `minimum_age` equal to the Host's completed-transfer replay lifetime; the
   reference profile uses 900 seconds. The entity MAY live longer, never shorter.
4. **Upload: ordered chunks, offset resume, commit-time integrity.** Chunks MUST be
   sent in ascending, gap-free chunk order (`SendChunk` or binary frames); the host
   acknowledges durable receipt by advancing the single high-water
   `committed_chunk_count` — no hole ever exists. A chunk below the high-water is a
   duplicate: acked idempotently if byte-identical, failing the transfer
   (`INVALID_ARGUMENT`) if conflicting; a chunk beyond the next expected index is
   rejected `INVALID_ARGUMENT`. **Resume:** after interruption, `GetTransfer` returns
   the high-water offset; the client continues from
   `chunk_index = committed_chunk_count`. `CommitTransfer` requires all chunks
   (`committed_chunk_count == chunk_count`, else `FAILED_PRECONDITION` naming the
   offset), then — atomically, in one durable transaction — re-checks the space quota
   (§5.6.1), verifies size and SHA-256 against the declared values, and applies the
   domain effect (artifact version assigned per §5.1.7 + `artifact_version_added`
   emitted; or bundle imported, §5.5.4). Mismatch → `FAILED`, `INVALID_ARGUMENT` with
   `IntegrityViolation { expected_sha256, actual_sha256, expected_size_bytes,
   actual_size_bytes }` details, **no domain effect, no partial version**.
5. **Size limits.** Declared `size_bytes` exceeding `max_artifact_bytes` or the space
   quota fails the *initiating* RPC (`RESOURCE_EXHAUSTED` + `QuotaExceeded` details,
   §5.6) — before any bytes move. This preflight is **advisory** (concurrent writers can
   consume quota mid-transfer); the binding check runs atomically inside
   `CommitTransfer` (§5.6.1). Bytes beyond the declared size fail the transfer.
6. **Expiry.** `expires_at` bounds idleness (host policy; reference default 15 min,
   refreshed by any chunk or `GetTransfer`). Expired transfers report `FAILED`; partial
   data MAY be garbage-collected.
7. **Grants.** A transfer authorizes exactly the payload it was created for; possession
   of a `transfer_uid` grants nothing further. Every transfer RPC and chunk re-checks
   the session; traffic on another principal's transfer is `PERMISSION_DENIED`.
8. **Download state and offsets.** A download is atomically prepared from immutable retained bytes
   and returned `COMPLETE` by its initiating RPC; chunks and the terminal envelope are immediately
   replayable independent of subscriber count. `committed_chunk_count` is always zero for
   downloads; it is solely the upload resume offset.
9. **Terminal calls.** An exact idempotency replay returns the stored result. With a fresh key,
   `CommitTransfer` on a completed upload is a no-op returning the same Transfer and created
   version; commit on a failed transfer is `FAILED_PRECONDITION`. `AbortTransfer` changes OPEN to
   FAILED; abort on FAILED is a no-op, while abort on COMPLETE is `FAILED_PRECONDITION`.
10. **Expiry and binary failures.** `GetTransfer` and each accepted upload chunk refresh an OPEN
    transfer's idle expiry. Accepted download replay activity extends completed-transfer retention;
    after expiry the transfer is unavailable and chunks MAY be collected. Malformed binary framing
    closes 4000. A well-formed owned upload frame applies the same domain rule as text
    `SendChunk`: a conflicting duplicate or invalid declared byte extent marks the transfer
    FAILED, while a future gap is rejected without changing its high-water. Because binary chunks
    have no request correlation, the Host emits a session `Error` frame; text `SendChunk` returns
    the same typed failure in its correlated response.

### 5.4 MEMORY_EVENTS stream

1. `STREAM_KIND_MEMORY_EVENTS` (spec 03 registry value 7) is **lossless**, scoped
   `space_uid`, carrying every store state change: `entry_created` (which also
   announces supersession — the new entry names its predecessor; clients update both),
   `entry_archived`, `artifact_created`, `artifact_version_added`,
   `artifact_archived`, `artifact_content_evicted`. Events are emitted in the same
   durable write as the state change (spec 03 §4.2.2), attributed via the envelope's
   `participant_uid`. Agents react live by subscribing exactly as UI clients do —
   agent B learns of agent A's note by event, not polling.
2. **The stream is indivisible.** Subscribing requires `core.memory/1`; subscribers
   receive *all* arms, including artifact arms, even without `core.artifacts/1`.
   Per-arm filtering would puncture lossless contiguity (spec 03 forbids
   per-subscriber holes without gaps), so the subscription is the gating unit;
   `core.artifacts/1` gates *invoking* artifact RPCs. Who may see the space at all is
   spec 07's per-space decision, applied to the subscription as a whole. **This is a
   decision, not an accident:** artifact *metadata* events (name, kind, version, hash,
   size) are space-shared context readable under `core.memory/1` by design — an agent
   deciding whether to fetch needs to see what exists. *Content* stays separately
   gated: fetching bytes requires `core.artifacts/1` (read) plus `core.transfer/1`
   (§2 grant table).
3. Chunk delivery on `STREAM_KIND_TRANSFER` is **not** mirrored here — transfers are
   plumbing, not space state; `artifact_version_added` is the observable outcome.
4. The stream uses complete-history retention in v1. A new Space begins with a legal empty
   `MEMORY_EVENTS` stream at high-water zero. Space archive first materializes every due TTL entry,
   then atomically appends `StreamEnd(reason = "space_archived")` as the final memory event beside
   the Space-ledger terminal event. Archived reads never create later expiry events; accepted
   subscribers and resume requests retain replay through the terminal event after deletion, exactly
   like the Space ledger. This freezes both lossless histories at the same lifecycle boundary.

### 5.5 Space bundles (feature P4)

1. **Signed payload and encrypted sharing envelope (version 1).** The inner signed bundle is:

   ```
   magic "SPCB" (4 bytes) | u8 container_version = 0x01
   | varint length | BundleManifest         (binary proto)
   | repeated: varint length | record bytes (order and kinds exactly as manifest.records)
   | varint length | BundleSignature        (binary proto, final record)
   ```

   `BundleSignature` covers
   `"spaces.v1/bundle" (UTF-8) || 0x00 || SHA-256(all bundle bytes from magic through
   the last body record)`, signed with the exporting host's identity key using spec 01 §5.3's
   canonical algorithm/key/signature encoding (public key embedded in the manifest). The signature's
   key fingerprint MUST equal the recomputed algorithm-bound fingerprint of
   `manifest.exporting_host_key`; mismatch fails before signature verification.

   Every proto value hashed or signed in this section uses spec 01 §4.1.1's single **Spaces
   Canonical Proto Encoding v1**. The proto repository MUST publish byte vectors before
   `core.bundles/1` can claim conformance.

   **Canonical body records and total order.** Each manifest entry binds exactly one following body
   record. `SPACE`, `THREAD`, `PARTICIPANT`, `DISPATCH`, `TURN`, `ANNOTATION`, and
   `MEMORY_ENTRY` contain the canonical encoding of the correspondingly named generated message.
   `ARTIFACT` contains canonical `BundleArtifactRecord { artifact, versions }`; `versions` is the
   complete chain, ordered by ascending `version`, beginning at 1 with no gap, and every version's
   `artifact_uid` equals the containing Artifact's uid. Before encoding, the exporter clears every
   version's `origin_path`; importing leaves it absent. That field is Host-local display/debug
   provenance and transmitting a filesystem/workspace path would be an avoidable disclosure.
   `CONTENT_BLOB` is the one deliberate
   non-proto record: its bytes are the exact artifact content, so its manifest digest is also its
   content address. It is not wrapped in a second bytes message. Unknown fields are rejected before
   canonical re-encoding; a record whose bytes are not the canonical encoding of its declared kind
   is invalid.

   Records form closed kind blocks in numeric `BundleRecordKind` order. There is exactly one
   `SPACE` record. Thread and Participant blocks sort by their uid's unmodified UTF-8 bytes.
   Dispatches sort by `(created_at, dispatch_uid)` and Turns by `(created_at, turn_uid)`, ascending;
   timestamps compare `(seconds, nanos)` and uid ties compare unmodified UTF-8 bytes. Dispatch
   target order remains inside `Dispatch.targets`; the exporting Host's numeric stream seq does
   not travel.
   Annotations sort by `(turn_uid, kind numeric value, participant_uid, reaction-or-empty)`, using
   unmodified UTF-8 bytes for string components. Memory entries and artifact records sort by uid
   bytes. Content blobs sort by their raw 32-byte SHA-256 content address. Equal sort keys,
   duplicate entity uids, duplicate annotation keys, and duplicate blob hashes are invalid.

   The manifest and body have identical cardinality and position: for every index, the manifest
   kind equals the body kind, `size_bytes` equals the exact record length, and `sha256` equals
   SHA-256 of the exact record bytes. Missing, extra, reordered, or kind-confused records fail
   `INVALID_ARGUMENT`. All records resolve inside `manifest.space_uid`: entity `space_uid` fields
   match it; Thread/Participant/Dispatch/Turn/Annotation references resolve; memory supersession
   chains are reciprocal, acyclic, and linear; artifact version chains satisfy the rule above;
   Dispatch/input/target terminal shapes and aggregates are internally consistent; and every distinct non-evicted
   artifact content address has exactly one blob whose bytes hash to that address. A blob not
   referenced by a non-evicted version, or a non-evicted version without a blob, is invalid. These
   checks admit no record kind outside the closed registry and complete before state mutation. The
   externally observable import-failure precedence remains §5.5.4; an implementation MAY perform
   side-effect-free structural work earlier but reports the first applicable ordered validation
   step.

   Recipient sharing MUST wrap the complete signed payload (sign-then-encrypt) in this streamable
   envelope:

   ```
   magic "SPCE" (4 bytes) | u8 envelope_version = 0x01
   | varint length | BundleEncryptionHeader (binary proto)
   | repeated: varint length | AEAD ciphertext chunk (authentication tag included)
   ```

   Export generates a fresh random 256-bit content key and 4-byte nonce prefix. HPKE seals the
   content key to `recipient_public_key` with info
   `"spaces.v1/bundle-content-key" || 0x00 || recipient_key_fingerprint_sha256`. The registered
   baseline suite is `spaces.hpke-x25519-hkdf-sha256-aes-gcm-256/1`: RFC 9180 Base mode
   (`mode = 0x00`), DHKEM(X25519, HKDF-SHA256) (`kem_id = 0x0020`), HKDF-SHA256
   (`kdf_id = 0x0001`), and AES-256-GCM (`aead_id = 0x0002`). Recipient public keys and
   `encapsulated_key` are exact 32-byte RFC 7748 X25519 encodings; HPKE `psk` and `psk_id` are
   empty; associated data for the wrapped content key is the canonical encoding of the header
   with `encapsulated_key` and `wrapped_content_key` cleared. The optional
   `spaces.hpke-xwing-mlkem768-x25519-hkdf-sha256-aes-gcm-256/1` name is reserved but MUST NOT be
   advertised or accepted until a reviewed immutable suite profile defines its KEM identifier,
   encodings, combiner, and vectors. Unknown or reserved-only suite refs fail
   `UNSUPPORTED_VERSION` before decryption.

   `recipient_key_fingerprint_sha256` is SHA-256 over
   `"spaces.v1/bundle-recipient-key" || 0x00 || hpke_suite_ref || 0x00 ||
   recipient_public_key`. The exporter and importer MUST recompute this value from the supplied
   suite and key bytes and reject any mismatch before HPKE processing. `plaintext_chunk_size_bytes`
   MUST be a power of two from 65,536 through
   4,194,304; `plaintext_size_bytes` MUST fit the committed Transfer size/quota and MUST NOT cause
   a whole-payload preallocation.

   The signed payload is divided into exactly `plaintext_chunk_size_bytes` chunks except the last.
   Each chunk uses AES-256-GCM under the content key with nonce
   `nonce_prefix || uint64_be(chunk_index)` and associated data
   `"spaces.v1/bundle-chunk" || 0x00 || SHA-256(canonical BundleEncryptionHeader) ||
   uint64_be(chunk_index)`. `plaintext_size_bytes` determines the exact final length; extra,
   missing, reordered, replayed, or unauthenticated chunks reject the envelope before parsing the
   inner bundle. Plain `SPCB` is permitted only for an explicitly requested local plaintext backup,
   with a local warning/confirmation; it is never the default for recipient sharing or relay use.
   Decrypted bytes may be streamed only into protected temporary storage; they create no Host state
   until every envelope, signature, digest, trust, and import check passes, and are removed on
   success, failure, or cancellation.
2. **Contents.** Exactly: the Space record, all Thread rows, the participant table (everyone ever
   attributed in the Space), all Dispatches and turns with content parts and annotations (P2), all
   memory entries (including superseded/archived — the chain is history), all artifact
   metadata + versions, and one content blob per distinct non-evicted `content_sha256`.
   **Exclusions, justified:** *grants* — capability decisions are local trust between a
   principal and a host; carrying them would let a bundle smuggle authority onto the
   importing host, violating default-deny (invariant 7; the imported space starts with
   no grants and the importing host re-decides). *Secrets/provider config* —
   hosting-profile material (spec 05), never room state, an exfiltration hazard.
   *Presence and open asks* — ephemeral interaction state, meaningless elsewhere.
   *Read cursors* (spec 04 §5.7) — keyed to the exporting host's stream seqs, which
   restart on import (§5.5.5): the values are meaningless on the importing host, so
   participants re-establish cursors there; excluded by decision, not omission.
   *Terminal scrollback* — lossy profile data. *Usage aggregates* — host accounting
   (spec 10); per-turn cost attribution lives on turns and travels with them. *WorkItems,
   schedules, provider hooks, and bridges* — executable hosting authority is intentionally not
   portable room state. Imported `INSTRUCTION` memory remains data but MUST NOT enter an agent's
   spec-05 `ContextManifest` until locally reviewed/approved.
3. **Export.** `ExportSpace` requires exactly one `export_target`, assembles and signs the inner
   bundle, then either recipient-encrypts
   it or performs the explicit local-plaintext-backup flow, and returns a download `Transfer` (all
   §5.3 rules apply). Export MUST NOT mutate the space and requires a spec 07 export grant —
   grant-wise the most powerful read there is. A recipient key MUST be bound to a trusted share
   ceremony (spec 09 when offered, otherwise an authenticated local fingerprint/QR confirmation);
   accepting arbitrary unverified key bytes is a confidentiality failure. Plaintext backup requires
   a session-bound `confirmation_ref` minted by the Host's authenticated local UI after showing the
   destination and disclosure warning. The Host atomically consumes the reference on the first
   attempt regardless of outcome. A relay or non-loopback session can never obtain or redeem it;
   a Boolean or client-authored acknowledgement is not confirmation.
   Recipient-key trust, Host-held recipient private keys, and local confirmation references are
   hosting-profile state behind a Host-internal security provider; v1 exposes no RPC that can mint,
   approve, enumerate, or export them. Confirmation references are opaque, one-use, expiry-bounded,
   and bound to the authenticated session, principal, loopback origin, and exact export/import
   operation. Implementations persist only a digest of a reference. An export reference is consumed
   after authorization on the first attempt, even if quiescence or later assembly fails.
   The Apple profile stores baseline X25519 recipient private keys as device-only Keychain secrets:
   Secure Enclave does not implement X25519. Raw private representation may exist transiently only
   inside the native cryptographic provider; protocol storage, the Host ledger, diagnostics, logs,
   support bundles, and the process bridge see an opaque handle. Random Bundle content keys remain
   process-memory handles and are destroyed on every terminal envelope path.
   Export is a portable-state snapshot, not live-execution migration. Before reading records, the
   Host MUST require every Turn and Dispatch to be terminal and every Ask to be terminal; any
   pending Ask, queued/running Turn, running/blocked Dispatch, active execution lease, transfer, or
   other registered producer that can still append to either exported stream fails
   `FAILED_PRECONDITION` without creating a download Transfer. This is required because open Asks,
   provider sessions, leases, Grants, and budgets are deliberately excluded and cannot be resumed
   or authorized on the importing Host. The producer barrier, quiescence check, and cross-stream
   high-water capture are one atomic admission operation; the barrier remains held through capture.
   The exporter then reads the immutable snapshot at that boundary.
4. **Import.** `ImportSpace` declares the exact upload size and SHA-256 and returns an upload
   `Transfer`; validation runs at
   `CommitTransfer`, in order, failing atomically with **no partial import**:
   (1) identify `SPCE` or explicit-local-backup `SPCB`; an `SPCB` upload requires a loopback
   authenticated session and a fresh Host-minted `local_plaintext_confirmation_ref`, consumed on
   first use; for `SPCE`, require a locally held
   recipient key matching the header fingerprint, unwrap/decrypt/authenticate every chunk, and
   reject the full transfer before parsing inner records on any failure;
   supplying `local_plaintext_confirmation_ref` for an `SPCE` envelope is `INVALID_ARGUMENT` and
   does not consume the reference;
   (2) parse inner container; check magic, `container_version`, `bundle_format_version`
   (unknown major → `UNSUPPORTED_VERSION`);
   (3) verify the algorithm-agile signature against the embedded `PublicSigningKey`;
   (4) apply **trust policy**: the signing key MUST be trusted — a known key from a separately
   negotiated Host-trust profile or explicit operator approval. An untrusted key is **not** an
   unconditional rejection: the commit fails `FAILED_PRECONDITION` with
   `UntrustedBundle` details (algorithm-bound key fingerprint + bundle summary). Because the
   destination Space does not exist yet, approval is a local authenticated confirmation before
   retrying the import, not a Space Ask (spec 06 §7.1). Approval trusts
   the key, and re-initiating the import (cheap under idempotency keys) then passes this step;
   approval applies to the exact public key retained as a bounded, expiry-limited local candidate.
   The retry uses a new `ImportSpace` idempotency key and new upload Transfer; a failed Transfer is
   never revived. Candidate state contains only the public key and bounded manifest summary, never
   decrypted body records or secret key material;
   (5) verify every record digest, and every content blob's SHA-256 against its digest
   **and** the artifact versions referencing it; missing, extra, or mismatched records
   ⇒ partial/tampered bundle ⇒ `INVALID_ARGUMENT`;
   (6) `space_uid` already present (live, archived, or tombstoned) ⇒ `ALREADY_EXISTS`
   — **no merge, no re-mint, no rename in v1**;
   (7) insert everything in one transaction, **all uids preserved verbatim** (spec 02
   global uniqueness is what makes translation tables unnecessary — the point of P4).
   The import transaction **writes the ledger**: every imported Thread, Dispatch, turn, annotation,
   memory entry, and artifact fact is materialized as ordinary events (spec 04
   `SpaceLedgerEvent`s on the new Space's ledger stream, `MemoryEvent`s on its memory
   stream) with fresh contiguous seqs assigned during the atomic import. Because the
   space is new (step 6's `ALREADY_EXISTS` rule), no subscriber can exist mid-import;
   anyone subscribing after creation replays these events normally, and H2 holds —
   list RPCs and replay agree by construction.

   **Deterministic restoration events.** Space and Participant rows are inserted first as
   transaction prerequisites; neither has a Space-ledger event carrier. The Host then constructs
   both event histories without exposing intermediate state:

   - Threads and Dispatch graphs form a dependency DAG: a Thread depends on its optional origin
     Turn; a Dispatch depends on its Thread, reply/input ancestry, and the Dispatch that originally
     created a reused input Turn. Stable topological order uses `(created_at, uid UTF-8 bytes)` for
     ready nodes. `ThreadCreated` carries the final Thread snapshot because pre-import update
     history does not travel.
   - `DispatchCreated` carries immutable Dispatch provenance and the exact completed input Turn,
     but normalizes a nonempty Dispatch to `RUNNING` with every target mirror and target Turn
     `QUEUED`, no `ask_uid`, and no `completed_at`. A zero-target Dispatch is created in its exact
     terminal `COMPLETED` state. Targets then restore in `Dispatch.targets` order. A started target
     emits `TurnStarted` with its exact attribution/provider/model/start time but no parts or closing
     fields, followed by one `TurnPartAdded` per final part. The exact target terminal event follows:
     `TurnCompleted`, `TurnFailed`, `TurnCancelled`, or spec 04 `TurnRejected`; it embeds the current
     `DispatchStatusChanged` target/aggregate snapshot so the Turn and aggregate change at one seq.
     A failed Turn's retained guardrail is first restored with `GuardrailRaised`. No delta, retry,
     historical tool-update, or separate terminal aggregate event is fabricated.
   - Every bundled annotation emits `AnnotationChanged(active = true)` after its Turn exists.
     Conversation restoration envelopes omit participant attribution because the original event
     actor is not retained; provenance remains in the payload records and the importer is not
     silently admitted to the preserved roster. Per spec 03 this closed set uses a trusted internal
     import path and cannot be submitted through the ordinary participant-authorized append path.
   - Memory entries restore predecessor before successor. `entry_created` clears
     `archived_at` and `superseded_by_memory_entry_uid`; successor creation establishes the
     reciprocal link, then archived rows emit `entry_archived(IMPORTED)`. Artifacts emit
     `artifact_created` with `latest_version = 0` and no `archived_at`, followed by ascending
     `artifact_version_added` events with `content_evicted = false`, then required
     `artifact_content_evicted` and `artifact_archived` transitions. Archive envelopes use the
     retained `archived_at`; artifact archive replay stamps that field from
     `EventEnvelope.emitted_at`. Other restoration events use their retained creation/completion
     time, or the import commit time where the final model retains no event time. Memory/Artifact
     restoration envelopes likewise omit participant attribution; creator provenance remains in
     each full creation payload.

   The phase order above is normative. Ready Thread/Dispatch graph nodes use `(created_at, uid
   UTF-8 bytes)`; a selected Dispatch emits its target chains contiguously in target order before
   the next graph node; annotations follow all graph nodes in their canonical body order. The
   Memory stream emits predecessor-ready entries by `(created_at, memory_entry_uid)`, then archives
   by `(archived_at, memory_entry_uid)`, then Artifact records in canonical uid order with each
   record's create/version/evict/archive chain contiguous. Each new stream independently receives
   contiguous seqs from 1; seqs across streams are never compared. The two streams, final
   projections, blobs, and pinned heads commit atomically. Replaying either complete history must
   reproduce every bundled row exactly.
5. **Post-import fixups.** Participant rows import verbatim; a `participant_uid`
   already known through a separately negotiated future Host-sync profile is the same participant —
   reconciled by identity, not duplicated. `hosted_agent` participants whose `agent_uid` is absent on
   the importing host remain valid ledger identities with a dangling agent binding
   (legal per spec 02 §5.2); rebinding is spec 05's concern. The imported space's streams
   begin at the seqs the import transaction assigned (§5.5.4 step 7); the exporting
   host's seqs never travel between hosts (spec 03 seqs are per-host stream state, not
   entity data) — which is also why read cursors are excluded (§5.5.2).
   No imported instruction, memory, annotation, or other record may directly create a grant,
   execution lease, WorkItem, schedule, hook, bridge, or Control-broker authorization.
6. **Round-trip law.** Export → import on a conforming host yields a space whose turns,
   annotations, participants, memory entries, artifacts, versions, and content bytes
   are **equal field-for-field** (timestamps included) and uid-for-uid to the source,
   differing only in host-local state (grants, seq spaces, quotas, and the deliberately cleared
   `ArtifactVersion.origin_path`). This is the P4
   conformance anchor (§6 M14).

### 5.6 Retention & quota

1. **Quota surface.** Hosts MAY cap per-space artifact storage (`StoreStatus`). Writes
   that would exceed it fail `RESOURCE_EXHAUSTED` with
   `QuotaExceeded { space_uid, quota_bytes, used_bytes, requested_bytes }` details —
   protocol-visible, so agents and clients can react (free space, supersede, or
   surface an Ask via P3's budget machinery). The binding check runs **atomically
   inside `CommitTransfer`**, before version creation; the §5.3.5 preflight is
   advisory. Two commits racing one remaining quota slice resolve deterministically
   **first-commit-wins**: the winner's version exists; the loser fails
   `RESOURCE_EXHAUSTED` + `QuotaExceeded` reflecting the post-winner numbers.
2. **Eviction hooks.** Reclamation policy is the host's (LRU over superseded versions,
   age-based, operator-driven — unspecified), but its *effects* are protocol-visible
   and constrained: hosts MUST NOT evict metadata (artifacts, versions, hashes stay
   listable forever); MUST NOT evict the latest version of a non-archived artifact;
   MUST set `content_evicted`, emit the event, and fail subsequent downloads with
   `FAILED_PRECONDITION` + `ContentEvicted { artifact_uid, version }` — never a silent
   404, never silently different bytes.
3. Memory entries are text-scale and exempt from byte quotas in v1; hosts MAY cap
   entry count per space (same error pattern). TTL (§5.2.5) is the decay tool.

---

## 6. Conformance checklist

The generated-contract phase provides typed RPC/event/error surfaces, a deterministic in-memory
oracle for M1–M21, and shared TypeScript/Swift vectors for every canonical body-record kind,
manifest bytes, the signed payload digest, the Ed25519 signature, and the complete M17b baseline
suite. The body fixture includes a deliberately reverse-constructed nested `Struct` map; explicit
canonical writers in the proof sort its keys and reproduce the same bytes without relying on either
runtime's incidental map serializer. TypeScript performs
deterministic RFC 9180 Base-mode encapsulation; Swift CryptoKit independently decapsulates the
result, authenticates the wrapped content key and bundle chunk, and reproduces the final signed
plaintext. Private test bytes are derived transiently from public test-only labels and are never
stored. These proofs freeze the portable wire inputs and complete M17b, but they do **not** check
off the remaining black-box Host requirements below.

Each item is an executable conformance-suite case (invariant 11).

**Artifacts & content addressing**
- [ ] M1. A created artifact appears in `ListArtifacts` with `as_of_seq`; `GetArtifact`
      returns contiguous 1-based versions; every declared hash/size matches the
      downloadable bytes.
- [ ] M2. **Cross-client fetch:** an artifact uploaded by client A (binary framing) is
      downloaded byte-identical by client B on a text-only session — the base64
      fallback proves no filesystem or binary dependency.
- [ ] M3. Upload with a wrong declared hash: commit fails `INVALID_ARGUMENT` with
      integrity details; no version created, no event emitted.
- [ ] M4. A version created during agent execution carries `turn_uid` (+ `dispatch_uid`
      under a dispatch) and a resolving `created_by_participant_uid`.
- [ ] M5. No RPC or event exposes a retrievable filesystem path; the suite never
      dereferences `origin_path` and completes every case.

**Transfer resume**
- [ ] M6. Download interrupted mid-transfer: resubscribing with
      `resume_from_seq = cursor + 1` yields exactly the remaining chunks, in order, no
      duplicates; assembled bytes hash-verify. Fuzzed across cut points including the
      final chunk boundary.
- [ ] M7. Upload interrupted: `GetTransfer` reports the exact `committed_chunk_count`;
      resuming from that offset then committing succeeds; committing before all chunks
      landed fails `FAILED_PRECONDITION` naming the offset; a byte-identical duplicate
      below the high-water is acked idempotently, a conflicting one fails the transfer,
      and a chunk beyond the next expected index is rejected `INVALID_ARGUMENT`.
- [ ] M8. Binary and text chunk encodings interleave on one transfer (spec 01
      conformance 21 applied to `STREAM_KIND_TRANSFER`): one cursor, strict seq order.

**Memory store**
- [ ] M9. Round-trip: participant A writes a NOTE; B's `QueryMemory` by tag finds it;
      B's live subscription received `entry_created` consistent with `as_of_seq`.
- [ ] M10. Keyed upsert: two writes to one `key` leave exactly one current entry; the
      old carries `superseded_by_memory_entry_uid`; default query returns only the new,
      `include_superseded` both; superseding the *old* uid again fails
      `FAILED_PRECONDITION`.
- [ ] M11. TTL: an expired entry is archived, not deleted; `entry_archived(EXPIRED)` is
      emitted; `GetMemoryEntry` still returns it.
- [ ] M12. The spec 03 §4.6 cold-start handshake over `MEMORY_EVENTS` +
      `QueryMemory.as_of_seq` applies every event exactly once under concurrent
      writers (spec 03 C10 on this stream).

**Bundles**
- [ ] M13. A bundle contains no grant, secret, provider-config, WorkItem, schedule, hook, or bridge
      record (schema-level scan of manifest kinds and record contents); importing instruction
      memory creates no lease or executable authority.
- [ ] M14. **Round-trip equality:** recipient-encrypted export from host X, import to host Y
      (recipient and signing keys trusted):
      every turn, annotation, participant, memory entry, artifact, version, and
      content blob equal field-for-field and uid-for-uid per §5.5.6.
- [ ] M15. Tampering/confidentiality: flipping any ciphertext, header, inner body, or signature
      byte; dropping/reordering/replaying an encrypted or manifest-listed chunk; using the wrong
      recipient key; or signing with an untrusted key each rejects with zero partial state. An
      untrusted relay can identify only envelope metadata and cannot recover signed payload bytes.
- [ ] M16. Importing a bundle whose `space_uid` exists (including tombstoned) fails
      `ALREADY_EXISTS`; importing the same bundle twice fails the second time.
- [ ] M17. Unknown envelope version/HPKE suite or `bundle_format_version` major fails
      `UNSUPPORTED_VERSION` before trust or content processing at the corresponding layer.
- [ ] M17a. A recipient-sharing export never emits plaintext `SPCB`; local plaintext export
      requires the explicit backup mode, a loopback authenticated session, and a one-use Host-minted
      local confirmation reference. Plaintext import has the same local-session/reference gate; a
      relay/non-loopback attempt and a replayed reference fail.
- [x] M17b. Baseline-suite vectors reproduce the exact recipient fingerprint, HPKE `enc`, wrapped
      content key, canonical header hash, per-chunk AAD/ciphertext, and final plaintext. A supplied
      fingerprint mismatch and the reserved X-Wing suite fail before key agreement.

**Quota & eviction**
- [ ] M18. A write exceeding the configured quota fails `RESOURCE_EXHAUSTED` with
      `QuotaExceeded` details; `StoreStatus.used_bytes` is accurate before and after.
- [ ] M19. Evicted content: metadata still listed, `content_evicted` set, the event
      emitted, downloads fail with `ContentEvicted` details; the latest version of a
      non-archived artifact is never evicted.
- [ ] M20. **Caps enforced, not degraded:** a `WriteMemoryEntry` exceeding the published
      `max_memory_entry_bytes`, and a query `limit` above `max_page_size`, each fail
      `RESOURCE_EXHAUSTED` (nothing persisted, nothing truncated); at exactly the cap
      they succeed.
- [ ] M21. **Version race:** two concurrent uploads to one artifact both commit
      successfully with consecutive version numbers, each returned in its own
      `CommitTransfer` response; with identical content the host either mints two
      versions or dedupes to one — never interleaves or loses a commit. Two commits
      racing the last quota slice: exactly one version exists afterward, the loser got
      `RESOURCE_EXHAUSTED` + `QuotaExceeded` (first-commit-wins, §5.6.1).

---

## 7. Disposition matrix (charter traceability rule)

| v2 concept (verified source) | Disposition | v3 mapping |
|---|---|---|
| `Artifact` (`artifact_types.proto:48`): `run_id`/`step_id` linkage, bare `uri`, stringly `artifact_type`, no hash, no versions, no fetch RPC | **Redesign** | §3 `Artifact` + `ArtifactVersion`: `art_` uid, `turn_uid`/`dispatch_uid` origin (run linkage flips direction — spec 08 runs reference `artifact_uid`s), `ArtifactKind` + `media_type`, SHA-256 addressing, contiguous versions, fetch via `trf_`. `uri` → dropped; `origin_path` survives as non-retrieval metadata. |
| `ArtifactProvenance` (`artifact_types.proto:12`): trust level, source space/agent/gateway, human-review flags | **Redesign (split)** | Attribution → `created_by_participant_uid` + origin uids. Cross-host provenance → the bundle's signed `exporting_host_uid` + spec 09 sync provenance. Human-review/trust workflow → not core; expressible as spec 04 annotations (P2 resolve); revisit if the sharing profile needs it. |
| `ContentEnvelope`/`ContentPart` (`artifact_types.proto:27,38`): stringly `type`, parallel `text`/`data`/`uri` fields | **Redesign → spec 04** | Spec 04 owns the typed `ContentPart` (oneof arms, invariant 4); this spec reuses it verbatim in `MemoryEntry.parts` and imposes the seam that it stay turn-agnostic. |
| `LibraryService` skills (`library_service.proto:8`, `message-types.ts:66–77`): `LibraryEntry`, `SkillDraft`, scan/import/enable | **Redesign → spec 05** | Skills are agent configuration, not room memory: catalog, drafts, and scanning move to spec 05 (`skill_uid` per spec 02). The storage lesson (no attribution, no space link, no events) is answered here for actual memory. |
| `gateway.kb_*` host-global KB (`message-types.ts:125–127`) | **Drop (absorbed)** | A knowledge base is a space: `FACT`/`REFERENCE` memory entries in a dedicated space (§5.2.6) — grants, attribution, events, and export for free. No second store. |
| Proto-invisible space memories (`space.list_memories`/`delete_memory`/`update_memory_importance`, `message-types.ts:200–202`) | **Redesign** | The `mem_` store is the schema'd successor. `importance` (a mutable score on an immutable record) → dropped; ranking is recency + tags/keys; curators supersede or archive instead. |
| `SpaceMemoryPolicy`/`GatewayMemoryDefaults` (`space_types.proto:61,66`) | **Redesign (split)** | Auto-capture of summaries into memory → spec 05 host/agent config. Privacy mode → subsumed by spec 07 grants on memory read. No "memory policy" object survives in core. |
| `ExperienceService` + `Experience` (`experience_service.proto`, `experience_types.proto:23`): reflections as disk files (`source_path = 11`), review states | **Redesign (split)** | The reflection ("what happened here") → a `SUMMARY` memory entry in the space (attributed, evented, exportable). Review flow → supersedes chain + spec 04 annotations. Cross-space relevance retrieval (`experience_service.proto:39`) → hosting-profile context assembly (spec 05) reading `QueryMemory`; semantic scoring is host implementation, not wire contract. |
| `PersonalityInsight` + profile revisions (`profile_types.proto:116,37,76`): the growth loop | **Redesign → spec 05** | The loop's *output* is agent configuration; insights/revisions belong with the spec 05 profile surface (accept/reject becomes a spec 06 Ask). Its *input* — space reflections — lives here as memory entries, so the loop consumes the store over the protocol instead of reading files. |
| `SpaceResource` (`space_types.proto:153`): folder/URL attachments, `resource_id` name collision, stringly type | **Redesign (split) — decided (was open in REVIEW-LOG)** | **Folders → a context binding on the space's workspace (spec 05).** A folder is a live, mutable, host-local capability — the *opposite* of content-addressed store data; it configures where hosted agents execute (v2 `SpaceWorkspaceBinding`'s successor) and must interact with filesystem grants, not artifact semantics. **URLs → `REFERENCE` memory entries** (a spec 04 link part), *not* link-kind artifacts: the artifact invariant is "fetchable, hash-verified bytes" (§5.1) and a URL has no stored bytes — a zero-content artifact kind would break M1/M2 for one field's convenience. A pinned link is standing space context, exactly what memory models (supersedable, attributed, evented). A host feature that *snapshots* a URL produces a real artifact linked from the entry. The `resource` name is retired protocol-wide (spec 02 §7). |
| `checkpoint_id` (`space_template_messages.proto:171`) | **Drop (superseded)** | Assigned here by spec 02's matrix; disposed: provider-session resumption is spec 05's `session_ref` (foreign `_ref`, 02-N4) — nothing store-like about it. Durable space-state capture, the other reading of "checkpoint", is the P4 bundle. No checkpoint entity exists in v3. |
| `ShareSpaceContext`/`PullSharedContext` (`space_collaboration_messages.proto:104,135`): same-host copy, id re-minting | **Redesign** | Cross-space handoff = download + re-upload (or a spec 09 host-side copy), uids never re-minted; the accept/deny workflow → spec 06 Asks + spec 07 grants. `transfer_id` → `transfer_uid` (`trf_`), now a real chunked-transfer entity rather than a status record. |
| `library.*`/`*experience*`/`*insight*`/`*memor*` message strings (spec 01 §10.2 rows pointing here) | **Redesign** | Land as the generated `MemoryService`/`ArtifactService`/`TransferService`/`BundleService` RPCs (§3); the four parallel mini-stores collapse into one. |

---

## 8. Open questions (for review)

1. **`core.bundles/1` as required core** — *resolved 2026-07-14:* P4 is charter-normative. The
   algorithm-agile Host signing identity is core-owned by spec 01; a core-only Host can perform
   authenticated recipient-key confirmation or explicit one-use local-backup confirmation.
2. **`STREAM_KIND_TRANSFER = 8`** — *resolved 2026-07-08:* registered in spec 03 §3
   (lossless, scope `transfer_uid`, retention = transfer lifetime) with an explicit note
   that short-lived transfer scopes are the normal case, plus the `TransferChunk`
   envelope arm (27).
3. **Canonical proto encoding** — *resolved at the spec layer 2026-07-14:* §5.5.1 defines Spaces
   Canonical Proto Encoding v1. The generated `BundleArtifactRecord`, total body order, and shared
   TypeScript/Swift every-kind byte vectors now close the record-layer delivery requirement.
   Black-box Host export/import remains required before M14/M15 can pass.
4. **Search** — `QueryMemory` is tag/key/recency only; full-text/semantic search stays
   out of the wire contract (host/app concern — A1's ⌘K palette indexes client-side).
   Confirm this stays out of core.
5. **Upload flow-control** — binary upload chunks ride raw socket backpressure; ordered
   gap-free chunks with the host's high-water ack (§5.3.4) bound any re-send to the
   unacked tail. If P3 conformance still shows pathological re-sends, add an optional
   windowed ack. Deferred until measured.
