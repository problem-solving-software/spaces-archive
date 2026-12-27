<!-- planning_classification: reference -->
<!-- planning_last_reviewed: 2026-07-14 -->

> **DRAFT — Spaceskit Protocol v3, Spec 01. Not yet reviewed. Normative language is
> aspirational until this document passes its review cycle (charter §9.3).**

# Spec 01 — Transport & Sessions

## September 5, 2026 — MVP scope amendment

The September 5 reference-product release scope is defined by APP-PLAN §§2/7, not by completion
of every optional service. Authentication, generated frames, capability negotiation and the single
stream model remain mandatory. A disabled module MUST NOT advertise its optional capability,
accept its operations, or run its effectful background jobs. This does not make a mandatory core
capability optional or authorize a partial implementation; changing capability granularity requires
an explicit registry/owning-spec amendment before implementation. Hosted enrollment requirements
remain enforced, but independent authorized observation/push work need not await hosted enrollment.
No private bridge operation, generic ingestion RPC or alternative sequencing scheme is introduced
by this release decision. Existing native signing/custody and secret boundaries remain unchanged.

This amendment governs the release scope described here; unchanged wire/security behavior below
remains binding. See [APP-PLAN](../APP-PLAN.md) and the dated REVIEW-LOG entry.

Defines the WebSocket transport: frame envelope, session handshake (one-time version,
capability, and authentication exchange), request/response correlation, backpressure classes,
connection lifecycle, and the envelope-level error model. Companion specs: 02 (identity/uid
law), 03 (stream semantics), 07 (grants).

Schemas are protobuf under package root `spaces.v1`; the wire encoding over WebSocket text
frames is canonical proto-JSON. Binary frames are reserved for negotiated high-volume
streams (§4.7). Key words MUST, SHOULD, MAY are to be interpreted as in RFC 2119.

---

## 1. Motivation

Every rule in this spec traces to a verified failure in the v2 (`spaceskit.v2`) transport:

1. **The envelope was hand-written and untyped.** v2's entire transport contract was
   `interface GatewayMessage<T = unknown> { type: string; id; replyTo?; ts; payload: T }`
   (`envelope.ts`). `payload` was `unknown`; every handler re-validated (or didn't) by hand.
2. **262 hand-typed message strings.** `message-types.ts` enumerated 262 string constants with
   no generated binding from string to payload shape. Adding a message meant editing the
   string table, the server handler, the TS interface, and a hand-mirrored Swift struct —
   four chances to drift, zero compile-time checks across them.
3. **`api_version` was stamped 283× and validated 0×.** Nearly every payload carried
   `apiVersion`; no code path ever read it. Cost on every message, protection on none.
4. **`ws.send` return values were ignored.** The send path (`gateway-server.ts:
   ws.send(JSON.stringify(msg))`) and pub/sub broadcast never checked backpressure. A slow
   subscriber silently buffered unbounded or silently lost data, with no wire signal either way.
5. **Errors had no single shape.** One transport `ErrorPayload` plus at least four ad-hoc
   error shapes (auth `reason` strings, capability errors, orchestrator failures, HTTP-side
   errors). Clients could not write one error handler.
6. **Responses reused the request's `type`.** A `subscribe` response came back typed
   `"subscribe"`, distinguishable from a request only by the presence of `replyTo`. Frame
   direction was a convention, not a type.
7. **Authentication was sound but unspecified.** Ed25519 challenge-response worked in code,
   but the trust model — which keys are accepted, how a second user would ever exist — lived
   nowhere, and the signature covered only the bare nonce, binding it to no host and no
   protocol context.

This spec replaces that with: one generated `Frame` envelope with a `oneof` kind; RPC identity
derived from proto service definitions, not a string table; a handshake that negotiates
version and capabilities once (invariant 2); one `Error` message (invariant 5); and explicit,
class-based backpressure (invariant 9).

---

## 2. Concepts

- **Host** — the daemon that owns spaces, the turn ledger, agents, and grants. Identified by a
  globally unique `host_uid` (uid law: spec 02) and carrying the algorithm-agile core signing
  identity defined in §5.3.1.
- **Client** — anything that opens a connection to a host: the flagship app, a CLI, another
  host in paired mode, or (future) an external agent participant.
- **Connection** — one WebSocket. Carries exactly one session after a successful handshake.
- **Session** — the authenticated context created by the handshake: a negotiated protocol
  version, a granted capability set, and a bound **principal**. Sessions do not survive the
  connection; *streams* do, individually, via `resume_from_seq` (spec 03). There is
  deliberately no session-resume mechanism at the transport layer.
- **Principal** — the authenticated identity a session acts as. v1 deployments have one
  implicit local-owner principal per host, but the wire carries `principal_uid` everywhere
  from day one (charter D2/D5), so multi-user and external-agent principals slot in without a
  breaking change.
- **Capability** — a named, versioned protocol surface a host offers and a session may use,
  e.g. `core.conversation/1`, `profile.terminal/1`, `transport.binary/1`. The discovery and
  extension mechanism (invariant 10). Coordination-core capabilities are mandatory for
  conforming hosts; profile capabilities are optional.
- **Frame** — the single top-level wire message. Every WebSocket text frame contains exactly
  one proto-JSON-encoded `spaces.v1.Frame`.
- **RPC** — a unary request/response defined as a method on a proto `service`. The wire method
  name is the proto full name (`spaces.v1.SpaceService.CreateSpace`). There is no hand-written
  method registry; the registry *is* the generated descriptor set.
- **Stream** — a server-to-client sequence of events identified by `(scope_uid, stream_kind)`
  with a monotonic `seq` and a declared **delivery class** (lossless / lossy / snapshot — all
  defined in spec 03). This spec defines only the frame slot streams ride in and the
  transport-level backpressure duties (§6.2).

---

## 3. Connection establishment

1. The client opens a WebSocket offering subprotocol token `spaces.v1` in
   `Sec-WebSocket-Protocol`. The token pins the **major** version; an incompatible future
   protocol is a new token (`spaces.v2`), never a flag inside this one.
2. The host MUST select and echo `spaces.v1` or fail the upgrade with `426 Upgrade Required`,
   listing supported tokens in the response body.
3. After the upgrade the **server speaks first**: `ServerHello` → `ClientHello` → `Welcome`,
   or rejection via an `Error` frame followed by close 4002/4003 (§8.3).
4. Until `Welcome` is sent, the host MUST reject every frame other than `ClientHello` (and
   `Ping`/`Pong`) with error code `UNAUTHENTICATED`.

TLS is a deployment concern: loopback MAY be plaintext (`ws://`); any non-loopback listener
MUST require TLS (`wss://`) or an equivalent authenticated tunnel. The reference remote-control
profile (spec 09) additionally requires a pinned end-to-end application channel through its blind
relay; hop TLS alone does not satisfy that profile.

---

## 4. Wire messages

All sketches are illustrative proto; the normative schemas live in the protocol repo's
`proto/spaces/v1/` tree. Field numbers shown here are stable once the spec is versioned.

### 4.1 The Frame envelope

```proto
syntax = "proto3";
package spaces.v1;

// Exactly one Frame per WebSocket text frame, encoded as proto-JSON.
message Frame {
  string frame_uid = 1;                      // sender-generated unique id (uid law, spec 02)
  google.protobuf.Timestamp sent_at = 2;     // informational; never used for ordering

  oneof kind {
    ServerHello  server_hello = 10;
    ClientHello  client_hello = 11;
    Welcome      welcome      = 12;
    Request      request      = 13;
    Response     response     = 14;
    EventEnvelope stream_event = 15; // exact streaming envelope owned by spec 03
    Ping         ping         = 16;
    Pong         pong         = 17;
    GoAway       go_away      = 18;
    // Connection-level failures not attributable to a request
    // (handshake rejection, protocol violation notice before close).
    Error        error        = 19;
  }
}
```

There is no `type: string` and no per-message `api_version`. Frame kind is the `oneof`;
protocol version is a handshake fact (§4.2–4.4); payload types are generated.

**Proto-JSON acceptance boundary.** “Canonical proto-JSON” names the standard protobuf JSON
mapping for the generated `Frame`; it does not make JSON text a signature or digest encoding.
Senders emit lower-camel field names, symbolic enum names, standard padded base64, omitted default
fields, and one compact JSON value. Receivers MUST use a protobuf-aware parser over the original
text, reject duplicate keys/aliases, unknown fields/enums, unresolved `Any` types, multiple or
unset `oneof` arms, and trailing JSON values, and MAY accept the other equivalent spellings that
the standard protobuf JSON mapping permits. Receivers MUST NOT parse through a generic JSON object
model that has already discarded duplicate keys. The byte-canonical encoding in §4.1.1 applies
only where a digest or signature explicitly names it.

#### 4.1.1 Spaces Canonical Proto Encoding v1

Whenever a Spaceskit digest or signature names `canonical_proto(...)` or
`deterministic_proto(...)`, it means this single binary encoding: unknown fields are rejected;
fields are emitted once in ascending field-number order; default scalar values without explicit
presence and absent optionals are omitted, while a selected oneof or present optional scalar is
emitted even when it equals its scalar default; varints use their shortest encoding; fixed-width
values use protobuf little-endian encoding; strings are unmodified valid UTF-8; bytes are exact;
repeated-field order is preserved;
and map keys are sorted by their encoded key bytes. `google.protobuf.Any.value` is a bytes field and
therefore remains exact rather than being recursively decoded or canonicalized. The value being
hashed specifies which digest/signature fields are cleared before encoding. Implementations MUST
NOT substitute a runtime's
unspecified “deterministic serialization” mode. The proto repository publishes cross-language byte
vectors for every signed value.

### 4.2 ServerHello

```proto
message ServerHello {
  string host_uid = 1;                  // globally unique host identity (spec 02)
  string host_display_name = 2;
  // Handshake revision range accepted. Additive spec revisions bump `revision`;
  // the major version lives in the package / subprotocol token.
  uint32 max_revision = 3;
  uint32 min_revision = 4;
  repeated Capability capabilities = 5; // offered (before grant filtering)
  bytes auth_challenge = 6;             // random nonce to sign; >= 32 bytes, single-use
  Limits limits = 7;
  repeated SigningAlgorithm auth_signing_algorithms = 8; // non-empty; client chooses one
  PublicSigningKey host_signing_key = 9; // current core Host signing identity (§5.3.1);
                                         // discovery is not trust bootstrap
}

message Capability {
  string name = 1;                         // namespaced: "core.conversation",
                                           // "profile.terminal"; vendor extensions
                                           // reverse-dns: "com.example.widgets"
  uint32 version = 2;                      // capability-local version
  repeated StreamCapability streams = 3;  // complete contracts for gated stream kinds
  map<string, uint64> limits = 4;          // registered positive implementation caps (§5.2)
}

// A client requests identity/version only. Stream class, retention, and queue bounds
// are Host declarations, never client-selected negotiation inputs.
message CapabilityRequest {
  string name = 1;
  uint32 version = 2;
}

message Limits {
  uint32 max_frame_bytes = 1;                       // default 1 MiB; applies to text AND binary frames
  google.protobuf.Duration ping_interval = 2;       // keepalive cadence
  google.protobuf.Duration handshake_deadline = 3;  // ClientHello due within this
  uint32 max_inflight_requests = 4;                 // per session
  uint32 max_subscriptions = 5;                     // per session; excess → RESOURCE_EXHAUSTED
}
```

### 4.3 ClientHello

```proto
message ClientInfo {
  string client_type = 1;               // Registry: spaces-macos, spaces-ios, spaces-ipados,
                                        // spaces-watchos, spaces-cli; extensions use reverse-DNS.
  string client_version = 2;            // non-empty product version; not protocol revision
}

message ClientHello {
  uint32 revision = 1;                 // chosen from [min_revision, max_revision]
  ClientInfo client = 2;               // client_type ("spaces-macos", ...) + client_version
  repeated CapabilityRequest requested_capabilities = 3;
  AuthCredential auth = 4;
}

message AuthCredential {
  oneof credential {
    KeyProof key_proof = 1;            // v1: locally-issued algorithm-agile signing key
    // Reserved arms for future principal types (charter D2/D5):
    //   PairedHostProof, PrincipalToken, ExternalAgentJoin ...
  }
}

enum SigningAlgorithm {
  SIGNING_ALGORITHM_UNSPECIFIED = 0;
  SIGNING_ALGORITHM_ED25519 = 1;       // portable mandatory-to-implement baseline
  SIGNING_ALGORITHM_P256_SHA256 = 2;   // Apple Secure Enclave-compatible preference
}
message PublicSigningKey {
  SigningAlgorithm algorithm = 1;
  bytes public_key = 2;                // canonical encoding defined in §5.3
}

message KeyProof {
  PublicSigningKey principal_key = 1;
  bytes signature = 2;                 // over the canonical signing payload (§5.3)
  // Client identity (spec 02: Client subsumes v2's "device"): required for
  // non-loopback origins (§5.4).
  optional string client_uid = 3;
  optional PublicSigningKey client_key = 4;
  optional bytes client_signature = 5; // same signing payload, client key
}

// Canonical value object used only to construct the session-auth signing payload (§5.3).
// It is not sent as a third handshake frame.
message SessionAuthTranscript {
  ServerHello server_hello = 1;         // exact value sent on this connection
  ClientHello client_hello = 2;         // exact value received, signatures cleared
}
```

`ClientInfo.client_type` is an N15 registry-coded string because independent protocol clients may
extend the set without a core-schema revision. The five `spaces-*` values above are reserved for
the reference products. Other values MUST use a reverse-DNS namespace. `client_version` is required
non-empty diagnostic/display data and MUST NOT participate in protocol revision negotiation.

### 4.4 Welcome

```proto
message Welcome {
  string session_uid = 1;
  uint32 revision = 2;                 // the revision now in force
  Principal principal = 3;             // always present, even single-user
  // Intersection of requested and offered, filtered by grants (spec 07).
  repeated Capability granted_capabilities = 4;
  Limits limits = 5;                   // effective (may tighten ServerHello values)
}

enum PrincipalKind {
  PRINCIPAL_KIND_UNSPECIFIED = 0;
  PRINCIPAL_KIND_HUMAN = 1;
  PRINCIPAL_KIND_HOSTED_AGENT = 2;
  PRINCIPAL_KIND_EXTERNAL_AGENT = 3; // reserved until the external-agent join profile ships
  PRINCIPAL_KIND_PAIRED_HOST = 4;    // reserved for future Host-sync, not spec-09 Clients
}

message Principal {
  string principal_uid = 1;
  PrincipalKind kind = 2;              // HUMAN (v1: the local owner) |
                                       // HOSTED_AGENT, EXTERNAL_AGENT (reserved, D5) |
                                       // PAIRED_HOST (reserved, spec 09)
  string display_name = 3;
}
```

### 4.5 Request / Response

```proto
message Request {
  string request_uid = 1;              // client-generated, unique in session
  string method = 2;                   // proto full name: "spaces.v1.SpaceService.CreateSpace"
  google.protobuf.Any payload = 3;     // the method's request message; proto-JSON Any
                                       // carries "@type", verified by generated routers
  google.protobuf.Duration deadline = 4;  // optional; DEADLINE_EXCEEDED after it
}

message Response {
  string request_uid = 1;              // echoes the Request
  oneof result {
    google.protobuf.Any payload = 2;   // the method's declared output type
    Error error = 3;                   // the single Error model, §7
  }
}
```

### 4.6 Ping / Pong / GoAway

```proto
message Ping { uint64 nonce = 1; }
message Pong { uint64 nonce = 1; }        // echoes Ping.nonce
message GoAway {
  string reason = 1;                        // free-form: human-readable drain context
  google.protobuf.Duration retry_after = 2; // reconnect backoff hint
  bool drain = 3;                           // true: in-flight requests will complete
}
```

### 4.7 Binary frames (reserved)

WebSocket **text** frames always carry proto-JSON `Frame`s. WebSocket **binary** frames are
reserved for high-volume streams (terminal output, audio) and are only legal after the session
negotiated the `transport.binary/1` capability. Layout:

```
byte 0        : format version, 0x01
bytes 1..4    : big-endian u32 = header length H
bytes 5..5+H  : spaces.v1.BinaryFrameHeader (binary proto):
                { StreamRef stream = 1; uint64 seq = 2; string content_type = 3; }
                // StreamRef = (scope_uid, stream_kind), defined in spec 03
remainder     : opaque payload bytes
```

A binary frame belongs to exactly one stream and uses that stream's `seq` space and
delivery class. **A binary frame IS an event envelope, alternatively encoded:** it is
semantically equivalent to an `EventEnvelope` whose domain payload carries the bytes, and it
obeys the identical seq-ordering, cursor, and gap rules (spec 03) — a subscriber's cursor
advances over binary and text events in one sequence, interleaved by `seq`. Control frames
(`StreamGap`, `StreamEnd`) are always text-encoded. Defensive limits: `max_frame_bytes`
applies to the whole binary frame; header length `H` MUST NOT exceed 4 KiB; `content_type`
values are declared per stream kind by the owning domain spec (registry-coded, 02-N15);
violations close 4000. Hosts without `transport.binary/1` remain fully conforming for the
coordination core; they carry the same streams as `bytes` fields in text-frame events (base64
in proto-JSON — the cost that motivates this frame type).

---

## 5. Semantics — handshake, versioning, authentication

### 5.1 Handshake

- The server MUST send `ServerHello` as its first frame, immediately after the upgrade.
- The client MUST send `ClientHello` within `limits.handshake_deadline` (default 10 s); on
  expiry the host MUST send `Error(UNAUTHENTICATED)` and close 4001.
- The server MUST answer `ClientHello` with exactly one of `Welcome`, or an `Error` frame
  followed by close 4002 (version) / 4003 (auth) / 4008 (policy).
- Version and capability negotiation happen **here and only here**. No message after `Welcome`
  carries protocol version information; receivers MUST reject unknown envelope kinds rather
  than inspect payloads for version hints.
- A `revision` outside `[min_revision, max_revision]`, or a client-mandatory capability the
  host lacks, fails the connection at the handshake — not at first use, three screens deep.

### 5.2 Capability negotiation

- `Welcome.granted_capabilities` is authoritative: a client MUST NOT invoke a method or open a
  stream outside it; hosts MUST reject such requests with `CAPABILITY_UNAVAILABLE`.
- Hosts MUST offer every coordination-core capability (specs 02–04, 06, 07, 11). Profile
  capabilities (05, 08, 09, 12) MAY be absent.
- **The mapping is normative, not implied:** every domain spec MUST declare, for each of its
  proto services/methods, stream kinds, and binary content types, the capability that gates it;
  the union of these declarations is the capability registry. A method or stream kind with no
  declared capability is unreachable by definition — hosts MUST NOT serve it. Registry entries
  additionally carry the grant metadata defined in spec 07 §4.1 (grantable, levels, accepted
  scope kinds, `default_decision`, context derivation) — the extended registry schema is
  spec 07's.
- Every capability that gates a stream kind MUST carry exactly one `StreamCapability` declaration
  for that kind. Spec 03 owns the typed `StreamCapability`, `StreamDeliveryClass`, and
  `StreamRetentionFloor` messages and the fixed class registry. Generated schemas place those
  dependency-neutral declarations where both the transport and streaming protos can import them;
  duplicating them or replacing an enum with a string/number is non-conforming.
- `Capability.limits` is the typed scalar capability-metadata channel used by domain-owned
  implementation caps such as `max_page_size`. Keys are lower-snake-case names registered by the
  owning capability spec (third-party keys use reverse-DNS names); values MUST be nonzero. A Host
  MUST publish every limit its advertised methods require, MUST reject an internally inconsistent
  capability instead of offering it, and MUST enforce the published value without silent
  clamping. Unknown keys are ignored by clients. These limits are part of the field-for-field copied
  capability declaration and the authenticated hello transcript; they are not client-selected.
- `ServerHello.capabilities` publishes the complete stream contract: fixed delivery class,
  retention-floor guarantee, and fixed per-subscriber event/byte queue bounds. A stream kind MUST
  appear under exactly one offered capability. Missing metadata, duplicate declarations, zero or
  internally inconsistent bounds, or a delivery class that differs from spec 03's registry is a
  protocol error; the Host MUST NOT offer or serve that capability.
- `ClientHello.requested_capabilities` contains only `(name, version)`. A client cannot request a
  smaller queue, weaker retention, or different delivery class. For each granted capability,
  `Welcome.granted_capabilities` MUST copy the matching `ServerHello` declaration field-for-field,
  including the identical limit key/value entries; protobuf map wire order is not significant;
  capabilities omitted by grant filtering are omitted whole. Stream metadata is fixed for the
  session. A Host change requires a new handshake (and a capability-version or protocol-revision
  change when compatibility changes), never a mid-session downgrade.
- Delivery class is a protocol law, not a quality-of-service offer. In particular, a Host MUST NOT
  advertise or operate a lossless kind as lossy, turn a snapshot kind into deltas, or substitute
  `StreamGap` for required lossless replay. Retention compaction and overflow behavior remain
  exactly those allowed by spec 03 for the declared class.
- Bare capability names (`core.*`, `profile.*`, `transport.*`) are reserved for this spec
  series; third-party extensions MUST use reverse-DNS names. Unrecognized requested
  capabilities MUST be silently omitted from the grant, never an error.

### 5.3 Authentication — locally-issued algorithm-agile keys (v1 credential)

The v1 credential is a signing keypair generated **by the client** and held in platform-secure
storage. Hosts and clients MUST implement Ed25519. They MAY implement P-256/SHA-256; an Apple
security-profile implementation MUST implement it and SHOULD generate the private key in the
Secure Enclave when hardware and OS policy allow. Apple fallback keys live in the Keychain. The
host maintains a local trust store of authorized public keys. **Trust bootstrap has a
protocol-level floor** (not mere host policy — a bare "first loopback key wins" would let any
local process seize a fresh host): before auto-trusting a first key, the host MUST verify the
connecting process belongs to the same OS user via a platform peer-credential check (e.g.
`SO_PEERCRED`/`LOCAL_PEERPID`-class mechanisms on a loopback/UNIX socket), or obtain explicit
out-of-band approval, or consume a pairing token (spec 09). A host that skips all three is the
non-conforming dev mode (§5.3 last bullet). Subsequent keys always require approval or a
pairing invite.

- The principal and Client signatures MUST cover the same domain-separated canonical signing
  payload, byte-concatenated:

  ```
  "spaces.v1/session-auth-transcript/1" (UTF-8)
    || 0x00
    || SHA-256(canonical SessionAuthTranscript bytes)
  ```

  The transcript contains the **exact `ServerHello` value the Host sent on this connection** and
  the exact `ClientHello` value it received, except `KeyProof.signature` and
  `KeyProof.client_signature` are cleared to empty bytes and therefore omitted before serialization. Unknown fields in
  either Hello are rejected before authentication and therefore never enter a transcript.
  "Canonical" means Spaces Canonical Proto Encoding v1 (§4.1.1). The Host reconstructs from its retained sent Hello; it MUST
  NOT accept a client-supplied ServerHello copy. This binds the challenge, Host uid and signing key,
  revision range/selection, capabilities, limits, Client identity, credential arm, and advertised
  signing algorithms. Altering either side of the negotiation invalidates both proofs.
- **Canonical encodings:** Ed25519 public keys are 32 raw bytes and signatures are 64 raw bytes.
  P-256 public keys are 65-byte SEC1/X9.63 uncompressed points and ECDSA signatures are fixed
  64-byte big-endian `r || s` over SHA-256 of the signing payload; DER is forbidden. Trust-store
  identity and fingerprints are SHA-256 of the Spaces Canonical Proto Encoding v1 bytes of the
  complete `PublicSigningKey` message (`algorithm` plus `public_key`), never key bytes alone.
- `ServerHello.auth_signing_algorithms` MUST be non-empty. The client chooses one offered
  algorithm; presenting any other algorithm or non-canonical key/signature length is
  `UNAUTHENTICATED`. Algorithm agility is negotiated here, never inferred from byte length.
- Challenges MUST be ≥ 32 random bytes, MUST expire no later than `handshake_deadline` (and
  on connection close), and MUST be **atomically consumed on first `ClientHello` presenting
  them — regardless of whether that auth succeeds or fails**. A challenge from a dropped
  handshake is dead; reconnect always obtains a fresh one. Reuse yields `UNAUTHENTICATED`.
- On success the host binds the session to the principal owning the public key and returns it
  in `Welcome.principal`. One session, one principal, immutable for the session's lifetime; a
  client acting as a different principal opens a new connection.
- `AuthCredential` is a `oneof` precisely so pairing tokens, OS-user principals, and
  external-agent join proofs (D2/D5) become new credential arms — new handshake code, zero
  changes to any post-handshake message, because everything downstream already speaks
  `principal_uid`.
- A development host MAY support a no-auth mode; it MUST be off by default, loopback-only, and
  MUST still mint a session and principal (v2's `skipAuth` skipped *identity*, not just the
  challenge, leaking undefined principals into audit trails).

#### 5.3.1 Core Host signing identity

Every conforming Host owns an algorithm-agile signing identity independent of Client/principal
authentication. It is the key used by core signed artifacts such as spec 11 bundles and by carrier
profiles such as spec 09 pairing. A Host MUST generate and persist it with `host_uid` at first boot,
MUST implement Ed25519, and MAY additionally use P-256/SHA-256. An Apple security-profile Host MUST
implement P-256/SHA-256 and SHOULD keep the active private key in the Secure Enclave when available;
fallback state is explicit in diagnostics. Private keys never enter protocol storage, logs, or
support bundles.

For the Apple profile, routine Host signing is unattended: the Secure Enclave key uses private-key
usage protection without a per-signature user-presence or current-biometry requirement. It is a
different key and purpose from spec-07 high-risk approval proofs. Secure Enclave signatures are
converted to the canonical 64-byte raw `r || s` form before crossing the provider boundary. If
Secure Enclave creation or restoration is unavailable, the Host uses a device-only Keychain P-256
key and reports `keychain` rather than `secure-enclave` protection. The mandatory Ed25519 path is
also device-only Keychain state on Apple platforms. Only an opaque provider handle, the public key,
algorithm, fingerprint, and protection class may leave the native provider. Secure Enclave
unavailability during new-key creation selects the Keychain fallback; loss or restoration failure
for an already-persisted active key fails closed and requires authorized recovery/rotation rather
than silently changing the public key behind the Host identity.

Apple Keychain records in this profile MUST use the Data Protection Keychain. The signed sandboxed
SpacesMac and HostAgent therefore each carry a separate Apple-issued Developer ID provisioning
profile authorizing its exact `TEAM.dev.spaceskit.Spaces.mac` or
`TEAM.dev.spaceskit.Spaces.host-agent` application identifier, the same team identifier, the
registered `group.dev.spaceskit.shared` App Group used for Host state, and the dedicated
`TEAM.dev.spaceskit.local-owner-bootstrap` Keychain access group. HostAgent additionally carries
its private `TEAM.dev.spaceskit.Spaces.host-agent` Keychain group for Host Noise static custody;
SpacesMac and other components must not receive that group. The App Group identifier is
not a source of signing-team identity: release tooling carries and validates `TEAM` separately for
the application and team entitlements, launch constraints, and code requirements. Release tooling MUST
validate each profile against its exact bundle identifier and embed it only in the corresponding
bundle before signing. Manually self-asserting these
restricted entitlements without their authorizing profile, broadening them to another component,
or falling back to the legacy file Keychain is forbidden. The profile is public authorization
metadata, not a private key or bearer credential, and its source path is never committed.

`ServerHello.host_signing_key` exposes the current public key and algorithm so core consumers can
address it, but the field is **discovery, not proof of trust**: receiving a self-asserted key in an
unauthenticated Hello MUST NOT pin it or authorize the Host. Trust comes from an authenticated local
confirmation or an owning carrier/profile ceremony. Spec 09 remains the owner of remote carriage,
pinning, pairing, revocation propagation, and rotation cutover across paired Clients.

The active Host signing key survives restart, update, and data migration. Rotation keeps the same
`host_uid`, stops use of the retired private key for new signatures, and retains the retired public
key/fingerprint for verification and audit while signed material may reference it. A replacement key
does not inherit remote trust merely because `host_uid` is unchanged; the applicable trust ceremony
or authenticated continuity policy must approve it. Factory reset destroys the old private-key
material and mints both a new `host_uid` and a new signing identity. Trust-store fingerprints bind
`SigningAlgorithm || public_key`, never key bytes alone.

Persistent-key creation and retirement are crash-safe operations. Before creating private material,
the Host MUST durably journal a caller-reserved opaque handle; the provider then creates the key at
exactly that handle. The metadata transaction that activates a replacement MUST clear its creation
journal and enqueue the retired handle for destruction atomically. Startup destroys uncommitted
creations and queued retirements idempotently before identity validation or service readiness, and
deletes a journal row only after the provider confirms destruction. A pending cleanup that cannot
be confirmed fails closed. A journal entry naming the active key is corruption and MUST never cause
that key to be destroyed. One kernel-held Host-instance lock MUST cover opening and recovering this
state so two Host processes cannot reconcile each other's in-flight operations. The Apple profile
uses one persistent `HostRuntime/.host-instance.lock` inode beneath its protected App Group root,
opened through pinned no-follow directory descriptors and held with nonblocking BSD `flock`. It is
never unlinked during ordinary release or recovery. While ownership is held, the Host MUST retain
the protected-container and runtime-directory descriptors and fail closed if either the runtime
directory name or lock-file name no longer resolves to the pinned inode. The HostAgent initially
owns the open-file description; before a production payload can open Host state, the supervisor MUST
explicitly share that same lock description with the child. All unrelated descriptors are
close-on-exec by default.

#### 5.3.2 Apple native Host-key bridge

The Bun Host never loads Apple private-key representation. The packaged Apple profile uses a
separate `SpacesHostRuntime` production child; the hash-pinned `SpacesHost` diagnostic executable
remains a distinct artifact and retains its closed diagnostic source/import boundary. Adding the
production child raises the release manifest from eight to nine executables. Both Host payloads are
signed and constrained to the HostAgent parent, but only `SpacesHostRuntime` receives native
capabilities.

HostAgent creates two fresh unnamed `AF_UNIX` socket pairs for every production launch. It maps the
main child endpoint to descriptor 3, a duplicate of the held Host-instance lock's same open-file
description to descriptor 4, and the independent Worker-interruption control endpoint to descriptor
5. `POSIX_SPAWN_CLOEXEC_DEFAULT` remains enabled; standard I/O plus these three declared mappings
are the complete inherited descriptor set. The unnamed socket capabilities, the exact spawned PID,
same-user credentials, and dynamic validation of the signed
`dev.spaceskit.Spaces.host-runtime` child form the local authentication decision. No bearer secret
is placed in arguments, environment, filesystem, or logs.

This channel is private implementation IPC, not `spaces.v1` wire behavior. Its v1 frame is an
unsigned 32-bit big-endian payload length followed by this fixed header and an operation-specific
body:

```
magic "SPNB" (4) | version u16 | kind u8 | flags u8
launch_nonce (16) | request_id u64 | operation u16 | status u16 | body
```

The payload length includes the 36-byte header. Key and lifecycle operations are at most 4096 bytes,
except operation 25, whose request and response frames carry the exact maxima stated in its rows;
Worker operations are bounded as specified below and the absolute maximum is 1,048,620 bytes.
Version is 1 and flags are zero. Kinds are `HELLO`, `HELLO_ACK`, `REQUEST`, `RESPONSE`, `READY`,
and `FATAL`. The 16-byte launch nonce is random and first appears in the parent's `HELLO`. Request
ids are zero for lifecycle frames and strictly increase from one independently on each
request-bearing channel. Descriptor 5 may have more than one request in flight: requests are
received in increasing id order, responses may complete out of order, and the child correlates
them only by their exact request id. Descriptor 3 remains a single ordered exchange. Text and byte
fields use an unsigned 16-bit
big-endian length followed by exact bytes; text is strict UTF-8. There are no maps, implicit
defaults, runtime serializers, or unknown kinds, operations, statuses, fields, or trailing bytes.
Malformed, oversized, replayed, out-of-order, timed-out, or truncated input closes the channel and
withdraws readiness. Before `READY`, the main channel also closes after five seconds without forward
read or write progress, including while waiting between complete frames and while receiving or
sending a partial frame. Descriptor 5 has no bootstrap frame and may remain fully idle while the
main handshake progresses, but receipt of its first frame byte starts the same five-second partial-
frame bound. A fully framed idle channel may remain open indefinitely after `READY`; receipt of the
first byte of another frame restores the five-second progress bound for the rest of that frame.
Request id `UInt64.max` is terminal and MUST NOT wrap.

After `READY`, parent-closure observation MUST NOT consume bytes from descriptor 3: its
ordered request/response exchange remains the sole reader of reply frames. The native descriptor
addon may inspect socket hangup/error status without reading data; ordinary readable data alone
is not parent closure. Observation stops when the bridge closes and uses a bounded polling
interval so an idle Host still detects parent withdrawal. This does not add an operation or lane.

The v1 numeric and body registry is exact. Integers below are unsigned big-endian; `text` and
`bytes` mean the length-prefixed forms above. Algorithm 1 is Ed25519, algorithm 2 is
P-256/SHA-256, protection 1 is Secure Enclave, and protection 2 is device-only Keychain. Status 0
is `OK`, 1 `NOT_FOUND`, 2 `INVALID`, 3 `UNAVAILABLE`, and 4 `FAILURE`. Every non-`OK` response has
an empty body; operation 25 therefore reports provider outcomes inside its `OK` body and reserves
non-`OK` statuses for transport and validation failures. Opaque Worker bodies are the raw
remaining frame bytes, not the length-prefixed `bytes` form.

| Kind / operation | Code | Exact body |
|---|---:|---|
| `HELLO` | kind 1, operation 0 | lock device u64, inode u64, euid u32, permissions u16, link-count u16, parent PID u32, child PID u32, database-path text (max 1024 bytes), Codex profile state u8, Codex profile reason u8, Claude profile state u8, Claude profile reason u8 |
| `HELLO_ACK` | kind 2, operation 0 | the same five lock-identity fields, byte-for-byte equal to `HELLO` |
| `REQUEST ASSERT_OWNERSHIP` | operation 1 | empty |
| `REQUEST RESERVE_HOST_HANDLE` | operation 2 | empty |
| `REQUEST CREATE_HOST_KEY_AT` | operation 3 | handle text (max 128), algorithm-count u8 (1 or 2), that many algorithm u8 values |
| `REQUEST HOST_PUBLIC_KEY` | operation 4 | handle text (max 128) |
| `REQUEST SIGN_BUNDLE` | operation 5 | handle text (max 128), payload bytes (exactly 49) |
| `REQUEST DESTROY_HOST_KEY` | operation 6 | handle text (max 128) |
| successful `ASSERT_OWNERSHIP` / `DESTROY_HOST_KEY` response | matching operation | empty |
| successful `RESERVE_HOST_HANDLE` response | operation 2 | handle text (max 128) |
| successful `CREATE_HOST_KEY_AT` / `HOST_PUBLIC_KEY` response | matching operation | handle text, algorithm u8, protection u8, public-key bytes (32 for Ed25519; 65-byte uncompressed SEC1 for P-256) |
| successful `SIGN_BUNDLE` response | operation 5 | signature bytes (exactly 64) |
| `REQUEST WORKER_START` | operation 7 | generation u64 (nonzero), opaque canonical generated body (1..1,048,576 bytes) |
| `REQUEST WORKER_ADVANCE` | operation 8 | opaque canonical generated body (1..1,048,576 bytes) |
| `REQUEST WORKER_ABORT` | operation 9 | opaque canonical generated body (1..1,048,576 bytes) |
| `REQUEST SIGN_EXECUTION_LEASE` | operation 10 | handle text (max 128), domain-valid signing payload bytes (max 4000) |
| `REQUEST WORKER_FINISH` on descriptor 5 | operation 11 | opaque canonical generated body (1..1,048,576 bytes) |
| `REQUEST WORKER_INTERRUPT` on descriptor 5 | operation 12 | generation u64 (nonzero), opaque canonical generated interruption body (1..1,048,576 bytes) |
| `REQUEST WORKER_FORCE_CLEANUP` on descriptor 5 | operation 13 | generation u64 (nonzero), interruption SHA-256 (exactly 32 bytes) |
| `REQUEST WORKER_PROVE_ABSENCE` on descriptor 5 | operation 14 | generation u64 (nonzero) |
| `REQUEST WORKER_PROVIDER_CLEANUP` | operation 15 | private envelope containing exact predecessor seal (60 bytes) plus opaque canonical cleanup command (1..1,048,576 bytes) |
| `REQUEST WORKER_RECOVERY_SUCCESSOR_TEARDOWN` on descriptor 5 | operation 16 | generation u64 (nonzero), recovery-successor cancellation-request SHA-256 (exactly 32 bytes) |
| `REQUEST WORKER_START_PERSISTENT_CODEX` | operation 17 | generation u64 (nonzero), selector length u16 + exact strict-UTF-8 selector `spaces.provider-state.codex.default.v1`, 32-byte seal SHA-256 digest, opaque canonical public lease body (1..1,048,504 bytes); whole frame at most 1,048,620 bytes. The body maximum is 1,048,504 rather than 1,048,576 precisely so that the 36-byte header plus 8 generation bytes, 2 selector-length bytes, 38 selector bytes, and 32 digest bytes still fit inside the absolute frame maximum |
| `REQUEST LOCAL_OWNER_BOOTSTRAP_KEY` | operation 18 | empty |
| `REQUEST CODEX_PREFLIGHT` | operation 19 | empty |
| `REQUEST WORKER_BEGIN_CODEX_ENROLLMENT` | operation 20 | canonical generated `WorkerHarnessAuthenticationStartRequest` (exact fixed harness/provider-state/mode, nonzero generation, 32-byte operation-19 seal SHA-256) |
| `REQUEST WORKER_CANCEL_HARNESS_ENROLLMENT` on descriptor 5 | operation 21 | canonical generated `WorkerHarnessAuthenticationCancelRequest` (nonzero generation; normally exact nonempty Worker-adapter-minted foreign authentication ref, max 128 UTF-8 bytes; ref absent only for restart recovery of a durably allocated generation whose op20 or op28 response never committed) |
| `REQUEST WORKER_PROBE_CODEX_ACCOUNT` | operation 22 | canonical generated `WorkerHarnessAccountProbeRequest` (exact fixed harness/provider-state, nonzero generation, 32-byte operation-19 seal SHA-256) |
| `REQUEST CONSUME_LOCAL_HARNESS_AUTHENTICATION_PRESENCE` | operation 23 | canonical generated `LocalHarnessAuthenticationPresenceConsumeRequest` with exact authenticated Host/Principal/session, optional session Client, and 32-byte canonical Begin request SHA-256 |
| `REQUEST WORKER_POLL_HARNESS_AUTHENTICATION` on descriptor 5 | operation 24 | canonical generated `WorkerHarnessAuthenticationStatusRequest` with nonzero generation, exact nonempty Worker-adapter-minted foreign authentication ref (max 128 UTF-8 bytes), and `acknowledge_terminal` Boolean |
| `REQUEST INTELLIGENCE_PROMPT` on descriptor 5 | operation 25 | turn uid text (max 128 bytes), model ref text (max 128 bytes), then the prompt as the raw remaining frame bytes (1..65,536 bytes, strict UTF-8); whole frame at most 65,900 bytes |
| `REQUEST WORKER_START_PERSISTENT_CLAUDE_CODE` | operation 26 | generation u64 (nonzero), selector length u16 + exact strict-UTF-8 selector `spaces.provider-state.claude-code.default.v1`, 32-byte seal SHA-256 digest, opaque canonical public lease body (1..1,048,498 bytes); whole frame at most 1,048,620 bytes. The body maximum is 1,048,498 rather than 1,048,576 precisely so that the 36-byte header plus 8 generation bytes, 2 selector-length bytes, 44 selector bytes, and 32 digest bytes still fit inside the absolute frame maximum |
| `REQUEST CLAUDE_CODE_PREFLIGHT` | operation 27 | empty |
| `REQUEST WORKER_BEGIN_CLAUDE_CODE_ENROLLMENT` | operation 28 | canonical generated `WorkerHarnessAuthenticationStartRequest` (exact fixed harness/provider-state/mode, nonzero generation, 32-byte operation-27 seal SHA-256) |
| `REQUEST WORKER_PROBE_CLAUDE_CODE_ACCOUNT` | operation 29 | canonical generated `WorkerHarnessAccountProbeRequest` (exact fixed harness/provider-state, nonzero generation, 32-byte operation-27 seal SHA-256) |
| `REQUEST OBSERVATION_NEXT` on descriptor 5 | operation 33 | empty; success is presence u8 (0 alone, or 1 followed by the receipt below) |
| `REQUEST OBSERVATION_ACKNOWLEDGE` on descriptor 5 | operation 34 | exact receipt bytes; success is empty |
| `REQUEST OBSERVATION_CONFIG_NEXT` on descriptor 5 | operation 35 | empty; success is presence u8 (0 alone, or 1 then nonzero handle u64, action u8, provider text max 256) |
| `REQUEST OBSERVATION_CONFIG_ACKNOWLEDGE` on descriptor 5 | operation 36 | nonzero handle u64, status u8 (0/1), source snapshot; success is empty |
| `REQUEST OBSERVATION_SOURCES_SYNCHRONIZE` on descriptor 5 | operation 37 | source snapshot; success is empty |
| `REQUEST HOST_NOISE_STATIC_KEY` on descriptor 3 | operation 38 | mode u8 (0=load, 1=explicit create), Host uid text (max 37 bytes), then EOF; success is exactly the raw 32-byte X25519 public key for `Noise_XX_25519_ChaChaPoly_SHA256` |
| `REQUEST INTELLIGENCE_AVAILABILITY` on descriptor 5 | operation 39 | empty; success is exactly state u8 (1=available, 2=provider unavailable, 3=device not eligible, 4=Apple Intelligence not enabled, 5=model not ready), then EOF |
| `REQUEST PAIRING_NEXT` on descriptor 5 | operation 40 | empty; success is the native pairing event below |
| `REQUEST PAIRING_ISSUE` on descriptor 5 | operation 41 | connection u64, request u64, ceremony uid text (max 36), expiry Unix milliseconds u64; success is exactly 32 raw challenge-digest bytes |
| `REQUEST PAIRING_DELIVER_QR` on descriptor 5 | operation 42 | connection u64, request u64, payload bytes (1..65,535); success is empty |
| `REQUEST PAIRING_ACKNOWLEDGE_CLOSURE` on descriptor 5 | operation 43 | connection u64; success is empty |
| `REQUEST PAIRING_CLOSE` on descriptor 5 | operation 44 | connection u64; success is empty |
| `REQUEST PAIRING_BIND_TRANSCRIPT` on descriptor 5 | operation 45 | connection u64, canonical PairingTranscript bytes (1..16,384); success is exactly 32 raw transcript-digest bytes |
| `REQUEST PAIRING_COMPLETE_APPROVAL` on descriptor 5 | operation 46 | connection u64, request u64, approved u8 (0 or 1); success is empty |
| `REQUEST HOST_NOISE_SESSION` on descriptor 5 | operation 47 | action u8 and bounded session body below; maximum body 65,546 bytes |
| successful `WORKER_START` / `WORKER_START_PERSISTENT_CODEX` / `WORKER_START_PERSISTENT_CLAUDE_CODE` / `WORKER_ADVANCE` response | matching operation | opaque canonical generated body (1..1,048,576 bytes) |
| successful `WORKER_ABORT` / `WORKER_FINISH` response | matching operation | empty |
| successful `SIGN_EXECUTION_LEASE` response | operation 10 | signature bytes (exactly 64) |
| successful `WORKER_INTERRUPT` response on descriptor 5 | operation 12 | opaque canonical generated `WorkerLeaseExchangeRequest` carrying `acknowledge_interruption` (1..1,048,576 bytes) |
| successful `WORKER_FORCE_CLEANUP` response on descriptor 5 | operation 13 | exact request body echoed only after trusted process-group reap proof |
| successful `WORKER_PROVE_ABSENCE` response on descriptor 5 | operation 14 | exact request body echoed only for a cached positively reaped generation |
| successful `WORKER_PROVIDER_CLEANUP` response | operation 15 | opaque canonical cleanup result (1..1,048,576 bytes) |
| successful `WORKER_RECOVERY_SUCCESSOR_TEARDOWN` response on descriptor 5 | operation 16 | exact request body echoed only after exact-generation process-group teardown or exact cached replay |
| successful `LOCAL_OWNER_BOOTSTRAP_KEY` response | operation 18 | algorithm u8 (must be 1 / Ed25519), public-key bytes (exactly 32); total body is exactly 33 bytes |
| successful `CODEX_PREFLIGHT` response | operation 19 | canonical executable path text (max 1024 bytes), signing identifier text (max 128 bytes), team identifier text (max 128 bytes), hardened-runtime u8 (0 or 1), version text (max 256 bytes), schema SHA-256 bytes (exactly 32), v2 schema SHA-256 bytes (exactly 32), CDHash bytes (exactly 20), device u64, inode u64, size u64, modification time seconds u64, modification time nanoseconds u32 (less than 1,000,000,000); all text and byte fields use the length-prefixed forms and all text is non-empty strict UTF-8 |
| successful `WORKER_BEGIN_CODEX_ENROLLMENT` response | operation 20 | canonical generated `WorkerHarnessAuthenticationStartResponse` containing a Worker-adapter-minted opaque foreign authentication ref (max 128 bytes), effective expiry, and exactly one closed outcome: `WAITING_FOR_USER` requires a bounded HTTPS authorization URL and forbids account display; `ACCOUNT_ALREADY_PRESENT` is emitted only after the initial authoritative `account/read` proves an account, forbids URL, and permits one bounded display-only account name (max 256 bytes); no provider login id, path, environment, raw account object, or credential field |
| successful `WORKER_CANCEL_HARNESS_ENROLLMENT` response on descriptor 5 | operation 21 | canonical generated `WorkerHarnessAuthenticationCancelResponse` with exact generation/ref and `reaped = true`, emitted only after the matching login flow has settled or been abandoned, its provider process has been terminated, and the exact generation has been positively reaped; exact replay returns the cached response |
| successful `WORKER_PROBE_CODEX_ACCOUNT` response | operation 22 | canonical generated `WorkerHarnessAccountProbeResponse` with account-present Boolean plus optional bounded display-only account name (max 256 bytes); emitted only after authoritative `account/read`, clean app-server shutdown, and positive exact-generation reap |
| successful `CONSUME_LOCAL_HARNESS_AUTHENTICATION_PRESENCE` response | operation 23 | canonical generated `LocalHarnessAuthenticationPresenceConsumeResponse` with exact 32-byte nonce, issued/expiry timestamps no more than 30 seconds apart, exact method `local_authentication.device_owner/1`, and 32-byte verified SpacesMac audit-token/code-identity digest |
| successful `WORKER_POLL_HARNESS_AUTHENTICATION` response on descriptor 5 | operation 24 | canonical generated `WorkerHarnessAuthenticationStatusResponse` with exact generation/ref, closed state, bounded optional display name/failure reason, account-present Boolean, and reap Boolean; `COMPLETED` is dispatched by the harness that owns the named generation and requires, for Codex, either matching successful provider completion followed by authoritative account-read presence (the operation-22 `account/read` path) or operation 20's correlated `ACCOUNT_ALREADY_PRESENT` authoritative-read outcome, and, for Claude Code, either matching successful provider completion followed by operation 29's authoritative `claude auth status --json` account-present read or operation 28's correlated `ACCOUNT_ALREADY_PRESENT` authoritative-read outcome; no cross-harness substitution is admitted, and `COMPLETED` always carries `reaped = true`; every other terminal state is unchanged and also requires `reaped = true` |
| successful `INTELLIGENCE_PROMPT` response on descriptor 5 | operation 25 | outcome u8 (1 `COMPLETED`, 2 `PROVIDER_UNAVAILABLE`, 3 `RATE_LIMITED`, 4 `DEADLINE_EXCEEDED`, 5 `INTERNAL`), usage-present u8 (0 or 1), input tokens u64, output tokens u64 (both zero and ignored when usage-present is 0; absent usage is never reported as zero), then the completed text as the raw remaining frame bytes (strict UTF-8; 1..262,144 bytes for `COMPLETED`, exactly zero bytes otherwise); whole frame at most 262,400 bytes. The inference wait between a complete request frame and its response is bounded by the Host's Turn wall bound, not by the five-second partial-frame rule |
| successful `CLAUDE_CODE_PREFLIGHT` response | operation 27 | canonical executable path text (max 1024 bytes), signing identifier text (max 128 bytes), team identifier text (max 128 bytes), hardened-runtime u8 (0 or 1), version text (max 256 bytes), CDHash bytes (exactly 20), device u64, inode u64, size u64, modification time seconds u64, modification time nanoseconds u32 (less than 1,000,000,000); all text and byte fields use the length-prefixed forms and all text is non-empty strict UTF-8. Field order is exactly that of the operation-19 row with the two schema SHA-256 members removed, because Claude Code publishes no schema artefact; no other member is added, reordered, or rebounded |
| successful `WORKER_BEGIN_CLAUDE_CODE_ENROLLMENT` response | operation 28 | canonical generated `WorkerHarnessAuthenticationStartResponse` containing a Worker-adapter-minted opaque foreign authentication ref (max 128 bytes), effective expiry, and exactly one closed outcome: `WAITING_FOR_USER` requires a bounded HTTPS authorization URL and forbids account display; `ACCOUNT_ALREADY_PRESENT` is emitted only after the initial authoritative account status read proves an account, forbids URL, and permits one bounded display-only account name (max 256 bytes); no provider login id, path, environment, raw account object, or credential field |
| successful `WORKER_PROBE_CLAUDE_CODE_ACCOUNT` response | operation 29 | canonical generated `WorkerHarnessAccountProbeResponse` with account-present Boolean plus optional bounded display-only account name (max 256 bytes); emitted only after the authoritative account status read, clean provider-child shutdown, and positive exact-generation reap |
| `READY` | kind 5, operation 0 | empty, status `OK` |
| `FATAL` | kind 6, operation 0 | empty, status `FAILURE`; optional best-effort pre-close notice only |

The final four `HELLO` bytes are two parent-to-child-only projections obtained fresh before every
HostRuntime launch or respawn: Codex state/reason, then Claude state/reason. Profile state is `0 UNKNOWN`, `1 ABSENT`, `2 PARTIAL`, `3 UNSAFE`,
or `4 READY`; reason is `0 NONE`, `1 OWNER`, `2 MODE`, `3 SYMLINK`, `4 ANCESTOR`, or
`5 NONEMPTY_PARTIAL`. The only valid pairs are unknown/none, absent/none, partial/none,
ready/none, and unsafe with one nonzero reason. Unknown values, invalid pairs, or trailing bytes
are protocol failure and withhold readiness. `HELLO_ACK` is unchanged and does not echo the
projection. HostAgent obtains the projection through the authenticated, peer-restricted
HostAgent-to-WorkerXPC channel using only the fixed selector
`spaces.provider-state.codex.default.v1` for Codex preparation. Claude uses the read-only request
`spaces.worker.observe-claude-profile.v1`, exact selector
`spaces.provider-state.claude-code.default.v1`, and reply
`spaces.worker.claude-profile-result.v1` carrying the same two-byte registry. The request contains
only operation and selector; the reply contains only operation and body. Cross-provider selectors
or reply operations are refused. Both operations require idle Worker custody and use the same
authenticated peer restriction. Claude observation never creates or repairs the profile.
No path, mode, generation, seal, environment, or
credential crosses either private hop. If WorkerXPC is unreachable, HostAgent still launches the
core Host with unknown/none, which the TypeScript bootstrap maps to non-ready and fails closed for
provider selection. Both pairs are mandatory; missing Claude bytes are not an older-version
fallback, and unknown Claude state is never interpreted as absent.

Lifecycle frames use request id zero; request/response frames use the matching nonzero id. A v1
sender never attaches diagnostics to `FATAL` or error responses. Ed25519 with Secure-Enclave
protection is invalid. A descriptor response MUST echo the requested handle exactly.

Operations 15 and 17 carry no provider path, executable, credential, or profile manifest. Operation
17 binds the sole opaque persistent Codex selector, generation, and lease in one frame; operation 7
remains byte-for-byte unchanged and cannot launch a persistent Codex session. The Host selects
operation 17 only from the exact durable AgentSession tuple. Apple WorkerXPC resolves spec 05's
selector locally and constructs the child environment from that protected selection. A STARTING
reservation must release the generation reset lock before profile resolution, executable
validation, spawn, or framed I/O. WorkerXPC publishes a locally spawned child only while the exact
generation and authenticated service peer still own that reservation; otherwise it positively
reaps the unpublished process group before recording absence. A canceled unpublished start cannot
admit a replacement start until that reap/absence decision finishes. The Worker must compare the
selector to the consumed AgentSession before a harness effect. Ambient service configuration is
not profile authority.

Operation 20 is a closed enrollment start, not a generic spawn. It is admitted only on descriptor
3 after `HELLO_ACK`, successful `ASSERT_OWNERSHIP`, Host-side local-owner/grant/fresh-presence
admission, and a successful operation-19 seal cached for the same installed image. The supervisor
accepts only the fixed selector and `auth.host_login`; no caller path, argv, environment, provider
login identifier, credential, or alternate login mode crosses the bridge. It starts one Worker
generation under the same custody, START_SUSPENDED live-image validation, single-generation slot,
and reap-only release rules as operation 17. The Worker maps the request only to the pinned Codex
app-server account protocol. Operation 21 is the sole enrollment control operation: the Worker
sends `account/login/cancel` only for its private matching provider login id when one exists, then
the supervisor-owned outer deadline escalates through termination and exact-generation positive
reap. It accepts no generic interruption body, ExecutionLease, path, signal, or provider login id,
and it never reuses purpose-closed operations 12–14. Host restart never resumes an enrollment flow
and must replay operation 21 to its cached reap receipt before admitting a successor.

Operation 22 is the sole read-only account-truth probe. It uses the fixed selector and same cached
installed-image seal and provider-process custody as operations 17/20, starts no login, returns no
provider account id/token/path/raw account object, and responds only after positive exact-generation
reap. It does not require LocalAuthentication because it creates no authentication flow and exposes
only the bounded health projection to the authenticated Host. Host startup and every explicit
`ProbeHarness` refresh use a fresh operation 22 result before reporting authenticated account truth
when no live or unreaped generation owns the slot; the active-flow/execution precedence below
applies otherwise. No persisted pre-restart account result is authoritative. `account/updated`, execution auth
failure, profile change, or installed-image seal change invalidates cached readiness and forces a
new probe. Probe failure is unavailable/degraded, never an invitation to silently start login.

Operation 24 is the private lifecycle query while an enrollment generation owns the slot, whether
that generation was allocated by operation 20 (Codex) or operation 28 (Claude Code); the operation
is provider-neutral and dispatches by the harness that owns the named generation. Host
polls it after start, on public `ProbeHarness`, and at the Host deadline. Nonterminal replies never
release the generation. `COMPLETED` is emitted only after either (a) the exact provider completion
and subsequent authoritative account read have been correlated — Codex's operation-22 `account/read`
or Claude Code's operation-29 `claude auth status --json` read, each only for its own harness — or
(b) the owning enrollment operation returned the correlated `ACCOUNT_ALREADY_PRESENT` outcome from
its initial authoritative account read without starting a login, which is operation 20's outcome for
Codex and operation 28's for Claude Code, and the complete generation has been positively reaped.
The already-present response does not itself release the generation: it follows the same operation-24
terminal, durable-commit, acknowledgement, and release cycle for either harness. Cancel/expiry/failure are likewise
terminal only with `reaped = true`. WorkerXPC retains
the terminal response. The first poll and every pre-commit replay use
`acknowledge_terminal = false`. Only after the Host durably commits the exact terminal projection
does it replay operation 24 with the same generation/ref and `acknowledge_terminal = true`.
WorkerXPC returns the identical cached terminal response, records a release receipt, and only then
permits a successor generation. A lost acknowledgement response replays the same receipt/response
without a second release; the tombstone remains queryable across the successor. An ack for a
nonterminal, changed, or unknown response fails closed. This is internal component status, not a
public RPC or stream.

Operations 26–29 are the closed Claude Code analogues of operations 17, 19, 20, and 22. They are
private component IPC and expand no public proto, SDK, capability, or stream surface. Operations 17,
19, 20, and 22 remain byte-for-byte unchanged and stay Codex-only by their fixed selector; a Claude
Code selector is never accepted on a Codex operation and a Codex selector is never accepted on a
Claude Code operation. Each of operations 26–29 carries the exact field order, bounds, descriptor,
response, and maximum frame size given in the registry above; a caller-supplied path, argv,
environment, executable, credential, or alternate mode never crosses the bridge.

Operation 26 binds the sole opaque persistent Claude Code selector
`spaces.provider-state.claude-code.default.v1`, the generation, and the lease in one frame on
descriptor 3, exactly as operation 17 does for Codex. Its request body is generation u64 (nonzero),
selector length u16 plus the exact strict-UTF-8 selector, the 32-byte operation-27 seal SHA-256
digest, and the opaque canonical public lease body (1..1,048,498 bytes); its successful response is
the opaque canonical generated body (1..1,048,576 bytes) on operation 26, and the whole request frame
is at most 1,048,620 bytes, the absolute Worker-operation maximum. The request body maximum is
1,048,498 rather than 1,048,576 because the fixed prefix — 36 header bytes plus 8 generation bytes,
2 selector-length bytes, 44 selector bytes, and 32 digest bytes, 122 bytes in total — is carried in
the same frame; 122 + 1,048,498 is exactly 1,048,620. A request whose opaque body exceeds
1,048,498 bytes is oversized and is rejected, never truncated. The Host selects operation 26
only from the exact durable AgentSession tuple in spec 05; operation 7 remains unchanged and cannot
launch a persistent Claude Code session. The same STARTING reservation, generation reset lock,
publication, single-generation slot, and reap-only release rules as operation 17 apply.

The Worker runtime environment that WorkerXPC constructs from scratch for an operation-26 spawn
carries the generic Worker keys `SPACES_WORKER_REF`, `SPACES_HOST_SIGNING_ALGORITHM`,
`SPACES_HOST_PUBLIC_KEY_HEX`, `SPACES_WORKER_GENERATION`, and `SPACES_WORKER_INPUT_FD`, plus exactly
`SPACES_CLAUDE_CODE_PROVIDER_STATE_REF`, `SPACES_CLAUDE_CODE_PROVIDER_HOME`,
`SPACES_CLAUDE_CODE_PROVIDER_TMPDIR`, and the Claude Code sealed-identity keys carrying the exact six
seal fields. `SPACES_CLAUDE_CODE_EXECUTABLE` is never emitted, because the Worker pins that path as a
compile-time constant. The Claude child that the Worker subsequently spawns receives exactly
`CLAUDE_CONFIG_DIR`, `HOME`, `LANG`, `NO_COLOR`, `PATH`, and `TMPDIR` and no other key: it inherits
no `SPACES_*` name, no provider-state reference, no seal authority, and no Host signing material.
Reserved `SPACES_*` launch authority is never materialized into `HarnessContext.environment`. This
split is the same one operation 17 makes for Codex and is not a fallback for either provider.

Operation 27 is discovery-only under the identical rules as operation 19: two suspended, credential-
free, native-launched observations of the pinned installed image, no session, no credential, and no
authorization for arbitrary execution. Its evidence row is operation 19's minus the two schema
SHA-256 members, because Claude Code publishes no schema artefact, plus the bounded version text
(max 256 bytes) reported by the pinned `--version` observation. Operations 26, 28, and 29 each
require a successful operation-27 seal cached for the same installed image within the same session.

Operation 28 is a closed enrollment start for Claude Code, not a generic spawn. It is admitted only
on descriptor 3 after `HELLO_ACK`, successful `ASSERT_OWNERSHIP`, Host-side local-owner/grant/
fresh-presence admission through operation 23, and a successful operation-27 seal cached for the
same installed image. The supervisor accepts only the fixed Claude Code selector and
`auth.host_login`. Operation 29 is the sole read-only Claude Code account-truth probe under the same
custody, seal, and positive-reap rules as operation 22; it starts no login, requires no
LocalAuthentication, and returns no provider account identifier, token, path, or raw account object.

Operation 21 is provider-neutral. Its registry meaning is `WORKER_CANCEL_HARNESS_ENROLLMENT`; its
operation code, body bytes, response bytes, descriptor, and bounds are unchanged from
`WORKER_CANCEL_CODEX_ENROLLMENT`, and WorkerXPC dispatches it by the provider that owns the named
generation rather than by any field in the frame. Operations 23 and 24 are likewise already
provider-neutral: operation 23 binds the canonical Begin request digest without naming a provider,
and operation 24 is keyed by generation and ref. Cancelling a Claude Code enrollment never runs
`claude auth logout` and never touches durable Claude-owned credential state: the Worker terminates
and positively reaps exactly the enrollment generation's process group, and the supervisor-owned
outer deadline escalates through termination and exact-generation positive reap. Host restart never
resumes a Claude Code enrollment flow and must replay operation 21 to its cached reap receipt before
admitting a successor.

The non-numbered private route `spaces.worker.codex-compatibility-diagnostic.v1` is the sole Task 6
compatibility-capture path. It is available only to the exact signed one-shot HostAgent diagnostic
mode and is absent from HostRuntime, public RPCs, and the numbered Worker bridge registry;
operation 19 and every numbered operation remain byte-identical. The caller supplies no path or
body. HostAgent creates and retains a private mode-0700 evidence root and staging directory, opens
the fixed append-only `observations.spcd` file no-follow/exclusive at mode 0600, and transfers only
that descriptor to WorkerXPC. No provider child inherits the evidence descriptor.

The native acceptance launcher has no private stdout result protocol. It receives exactly one SCSL
seal on empty CLI argv and runs as a child of the release runner's helper process group. HostAgent
is START_SUSPENDED without a new process group; the launcher requires its PID to remain in the
helper group, proves that no non-helper member escapes, and never signals the helper itself.
Nominal and failure settlement enumerate the pinned group, terminate only unexpected members,
reap HostAgent last, and prove helper-only absence. Ambiguity fails closed; catastrophic group
fallback remains owned by the outer runner. The signed diagnostic HostAgent must not launch a
local process outside this group (WorkerXPC/XPC launchd ownership is external to this helper).

SCSL v2 ends with the raw immutable preparation-receipt SHA-256 and raw release-bindings SHA-256.
The latter is SHA-256 over `spaces.codex-canonical-json/v1` bytes with exact top-level keys
`baseline`, `declaration`, `evaluator`, `format_ref`, and `serializer`; the nested exact keys and
values are those frozen by the Task 6 polling design. The launcher exposes only those two digests
through an exact 70-byte read-only release-context frame: ASCII `SCRC`, u16 big-endian version `1`,
the two raw 32-byte digests in that order, then EOF. HostAgent and WorkerXPC reject every other
length, magic, version, encoding, order, or trailing byte before classification.
The context is transaction input and never a fifth evidence member. HostAgent consumes the
inherited O_RDONLY pipe once, retains only the two validated digests, and passes those fixed-size
values in the classifier request. A WorkerXPC-created child pipe is a derived delivery mechanism,
not launcher identity evidence; the transaction exclusion binds the digest bytes themselves.

The one-shot runner MUST freeze and bind, as one admission tuple before starting the diagnostic,
the reviewed source identity, exact release-manifest identity, exact signed app identity, exact
HostAgent identity, and the HostAgent's live process identity. The runner MUST validate the live
identity of the exact HostAgent that will service this request before any provider child is resumed;
a path, bundle name, process-name match, later lookup, or replacement process is not a binding.
The diagnostic launch MUST use the exact one-shot argv vector containing only the fixed
`--codex-compatibility-diagnostic` mode selector, with exact count, order, and bytes; no caller-,
environment-, or profile-derived argv element is permitted, and any extra or missing element fails
closed.

The runner MUST bound both stdout and stderr before launch and MUST use one monotonic deadline for
launch, bounded reads, EOF, process-group settlement, and direct-child reap. A deadline failure or
output-bound violation MUST terminate the complete process group, allow only the fixed settlement
window, positively reap the direct child, and prove that no descendant remains; EOF, zero exit, or
an apparently absent child alone is not success. The runner MUST publish no result until all of
those conditions and the identity bindings above hold.

The runner MUST derive the evidence-set name solely from exactly one canonical terminal line
emitted by that bound one-shot process. Successful stdout MUST contain exactly that one canonical
line and successful stderr MUST be empty; zero, multiple, noncanonical, or additional output
fails closed. The runner MUST NOT derive the name from a directory listing, path parsing, a
filename guess, or any other filesystem discovery, and MUST NOT open a set before validating that
the announced name is the exact canonical terminal value.

Capture and verification are ordered and fixed: the runner first obtains the settled process
result and the single terminal line, then captures its exact stdout bytes into a fresh mode-0600
no-follow/no-clobber capture file, and only then invokes the fixed verifier on the announced set
and sibling capture. The verifier MUST validate the complete set, receipt, classification,
terminal, container, and all bound digests and identities; require byte equality between the
capture and `terminal.jsonl`;
and accept only the exact terminal `status` `pass` and exact diagnostic check. Any mismatch,
short or extra bytes, failed identity/stability check, or verifier result other than that exact
pass rejects the run and removes the unaccepted capture and the transaction-owned announced set
descriptor-relatively. Rollback failure enters quarantine; the runner never removes or repairs an
unknown or preexisting object.

The evidence root and staging-set directory are private mode-0700 custody roots. The complete
artifact, receipt, classification, and terminal MUST be finished, revalidated, and durably settled before the
staging set is atomically published under a no-clobber rule; an existing destination is a failure
and MUST never be replaced. Failure before publication MUST remove the entire owned staging set
and any capture residue descriptor-relatively; failure to prove that cleanup, or any unexpected
staging/capture residue after settlement, fails closed and enters quarantine. Publication MUST leave exactly
the four fixed evidence files `observations.spcd`, `receipt.json`, `classification.json`, and
`terminal.jsonl` plus the separately captured terminal bytes, with no partial or leftover
staging objects accepted as evidence.

One admitted request exclusively owns the provider-effect slot and performs exactly two sequential,
uncached observations. Each uses fresh strict native reports before and after the run; separately
START_SUSPENDED, live-PID-validated, resumed, and exactly reaped fixed version and schema children;
and six native-precreated, retained mode-0600 descriptors in exact order for
`codex_app_server_protocol.schemas.json`, `codex_app_server_protocol.v2.schemas.json`,
`ClientRequest.json`, `ClientNotification.json`, `ServerNotification.json`, and
`v1/InitializeResponse.json`. The retained root, `schemas`, and nested mode-0700 `v1` descriptors
must preserve exact identity, ownership, type, and mode; all six files additionally preserve
link count one and stable read size/EOF through child settlement and descriptor-relative cleanup.
Generated child directories may change directory link counts without changing directory identity.
Any unknown reap or cleanup/stability
failure invalidates the observation and applies the existing quarantine law.

The Worker writes the exact bounded canonical `SPCD` v1 two-record container and succeeds only when
both report pairs and both compatibility tuples agree. One transaction-wide exclusion is acquired
before the first provider child and is bound to the Swift-owned nonce, monotonic compatibility
generation, authenticated peer, and retained descriptor identities. After both provider children
are exactly reaped, the provider-process fence settles but the transaction exclusion remains in
`classification_pending`. HostAgent independently rereads and strictly validates the retained
container, creates its canonical receipt, reopens artifact and receipt read-only, and uses the two
already validated immutable release-context digests. A distinct non-provider classifier phase may then write only
canonical `classification.json`; it cannot invoke Codex and must bind the exact receipt and
preparation-receipt and release-bindings digests. Current evaluator/serializer commit provenance
comes only from the reviewed checkpoint manifest and immutable preparation receipt, never a
runtime-invented classification field. After classifier settlement the exclusion becomes
`publication_pending`. HostAgent creates the one-line terminal binding the classification digest
and byte length, then verifies exact writes, all four fixed file identities and sizes, fsyncs, and
descriptor-relative atomic no-clobber publication. Only exact success or proven rollback
finalization releases the exclusion; lost acknowledgment, peer death, token mismatch, or unproven
rollback retains quarantine. The capture is admissible only when its terminal bytes exactly match
the published terminal and bind the classification, receipt, and container by transaction nonce,
byte length, and SHA-256 digests.

The transaction exclusion remains mutually exclusive with starting/live/unreaped execution,
enrollment or unacknowledged operation-24 terminal state, operation 22, cleanup/recovery teardown,
profile bootstrap, operation 19, another diagnostic, and quarantine in every non-idle state.
Recovery or cleanup admission after provider-process settlement but before final exclusion release
MUST reject. Final exclusion release is ordered strictly after
`spaces_codex_diagnostic_restore`; a released provider-process reservation is never treated as
proof that the complete diagnostic transaction settled.

Diagnostic evidence grants no execution or account authority. It cannot mutate the production pin,
any production or preflight cache, readiness/invalidation epochs, protected profile state, account
truth, operation-19 cache, or operations 17, 20, and 22. The diagnostic MUST use fresh observations
and MUST NOT satisfy either observation from a production cache, prior observation, profile, or
account result. A re-pin requires separate review of the complete published evidence set. Nothing
in this private route changes the public wire contract or any numbered operation.

**Local adapter-development exception (reviewed 2026-09-03).** The Task 6 route above remains the
sole release-certification capture path. A repository-only inspection command may separately
collect input for a manually reviewed adapter update without the deferred release-preparation
workflow. Its unsigned Ruby parent and compiled, pinned Bun 1.3.14 collector are an explicit
development exception, not a product entrypoint or evidence of signed HostAgent/WorkerXPC
execution. The collector MUST be locally Developer ID-signed under the distinct non-product
identifier `dev.spaceskit.development.codex-inspector`, team `ABCDE12345`, with hardened runtime,
no entitlements, and the existing Spaces library constraint. Apply the existing strict/exact-beta
signing decision unchanged and verify signature, identifier, team, runtime, and empty entitlements
before execution. This satisfies the production addon's team-based library-load constraint
without modifying that addon or impersonating a production runtime. It MUST NOT add a public,
numbered, or shipping private route, change production admission, or access provider credentials,
existing/persistent provider profiles, accounts, readiness, caches, or grants.

The command fixes the installed executable and built production native addon; it accepts no
provider path, argv, environment, candidate, or addon override and uses no testing export or
testing build. The orchestrator MUST disable ambient dotenv, Bun configuration/preload, package,
and tsconfig discovery; a constructed environment alone is insufficient. A small read-only helper
uses the production installed-image validator to capture
the exact image seal before and after each observation. The native closed version/schema exports
remain the only way to execute Codex: fixed arguments, native-owned isolated directories and
environment, suspended live-image validation, retained schema descriptors, and exact authoritative
wait. Collect exactly two uncached six-body observations with identical version, seal, and all six
canonical digests. Directory identity checks retain device, inode, owner, type, and mode; directory
link count may change as generated subdirectories appear. Regular-file link count remains exactly
one, with held/named identity and before/after read-size/EOF stability.

The outer command custodian owns a private process group with an unreaped leader, a 120-second
monotonic deadline including the fixed two-second settlement reserve, stdout bounded to 4096
bytes, and stderr to 65536 bytes. It may pass only the retained, same-user, link-count-one,
mode-0600 append-only artifact as descriptor 5; apart from prescribed stdin/stdout/stderr and that
artifact, inherited descriptors stay closed. Provider
children never inherit descriptor 5. The same-user mode-0700 scratch directory and no-follow,
exclusive artifact are created by the command, never selected by provider output. Each schema is
bounded to 16 MiB; the six-body observation and pair retain the existing SPCD v1 aggregate/container
bounds. Only successful exact child/group settlement and independent validation of the complete
held artifact permit a development-capture result. The group-absence proof does not claim to
detect arbitrarily detached descendants. Failure artifacts and unproven-cleanup roots are retained,
never accepted or used to modify the pin; older failed evidence is never swept. No Task 6 receipt,
classification, release context, or certification is fabricated for this development result.

After manual review, a deliberate adapter/spec change may adopt the observed tuple. A separately
built and signed normal Host/Worker run MUST still establish product acceptance; this exception
cannot satisfy enrollment, execution, restart, or release-certification gates.

Status cross-fields are closed. `STARTING`, `WAITING_FOR_USER`, and `VERIFYING_ACCOUNT` require
`reaped = false`, `account_present = false`, and no display/failure field. `COMPLETED` requires
`reaped = true`, `account_present = true`, optional control-safe display name of at most 256 UTF-8
bytes, and no failure. `CANCELLED` and `EXPIRED` require `reaped = true`, account absent, and no
display/failure. `FAILED` requires `reaped = true`, account absent, no display, and exactly one
failure ref from `provider_login_failed | account_not_authenticated |
provider_protocol_violation | provider_process_exited | provider_unavailable`. Failure to prove
reap produces no terminal response, quarantines the slot, and cannot be encoded as a failure ref.

The Host durably allocates the generation before sending operation 20. If Host crashes before the
Worker-minted authentication ref/start response commits, recovery sends operation 21 for that exact
generation with the optional ref absent. That shape is legal only for this pre-response orphan and
orders WorkerXPC to cancel/terminate/reap whatever enrollment state the exact generation owns; it
cannot name or affect a successor. All ordinary cancel requests require the exact foreign ref.

Before issuing public Begin, SpacesMac reads the Host-issued `session_uid` retained from its
authenticated `Welcome` and calls the fixed HostAgent local-presence Mach service
`dev.spaceskit.Spaces.host-agent.presence`. Its closed
`prepareHarnessAuthenticationPresence(session_uid, principal_uid, optional client_uid,
request_sha256, candidate_cdhash)` method accepts only typed uids, the authenticated session's optional Client
identity verbatim (including its absence), and an exact 32-byte SHA-256 of the canonical public Begin request including
`idempotency_key`. The native-only `candidate_cdhash` is exactly 20 bytes, obtained afresh
from SpacesMac's own current-process signing information for each request; missing, wrong-type
or wrong-length data is refused. It is an untrusted candidate until the verification below succeeds,
not a caller assertion of identity. It is not added to public Begin or its canonical request digest.
HostAgent supplies its own fixed localized reason from
`enrollment.provider.local_authentication_reason`; the UI cannot choose or weaken prompt wording.
HostAgent authenticates the caller's
audit token as the exact signed SpacesMac requirement. The reference listener installs the
exact SpacesMac signing-identifier/same-team requirement on both the listener and every accepted
inactive session before its acceptance callback returns; requirement creation failure cancels
the session. Each delivered message remains subject to the session requirement. HostAgent itself evaluates
`LAContext.deviceOwnerAuthentication`; the UI never supplies a success Boolean. On success,
HostAgent generates a 32-byte nonce, records the verified UI peer digest, issuance, expiry no more
than thirty seconds later, exact session/principal/request binding, the session's exact optional
Client identity (including its absence), and method `local_authentication.device_owner/1`. The
staging key is the Host-issued session uid: HostAgent holds at most one staged result per session,
and replacement invalidates the predecessor regardless of Client. Client identity is a bound
attribute, not part of the staging key. The XPC reply is success/failure only and carries no
reusable proof.

`ui_peer_sha256` is exactly SHA-256 of `UTF8(signing identifier) || 0x00 || UTF8(team
identifier) || 0x00 || 20-byte CDHash`. The identifier is the listener-owned exact SpacesMac
identifier and the nonempty team is obtained from HostAgent's own signing identity. The native
presence listener first requires public `SecCodeCreateWithXPCMessage` provenance for the original
received dictionary. It authenticates the candidate CDHash against that same original message
using public `xpc_peer_requirement_match_received_message` with one combined lightweight code
requirement: exact configured identifier, exact team, exact 20-byte candidate CDHash, Developer ID
validation category, and signed plus dynamically-valid process flags. Only a successful OS match
makes the candidate an authenticated live-peer hash eligible for digest derivation. Requirement
construction failure, matcher failure, missing provenance or malformed metadata yields no digest;
there is no fallback that accepts EPERM, PID lookup, a caller-authored identity or a success Boolean.
No candidate or peer result is cached across messages or connections.

This presence-specific verifier uses OS message-bound process admission instead of filesystem-based
`SecCodeCheckValidity`, which fails under the sandbox in the signed reference journey. It does not
claim whole-bundle resource verification, release-hash pinning or arbitrary hosted-code-chain
validation; signed installation/delivery checks remain separate. Generic and socket peer verifiers
retain their own contracts. A locally fabricated dictionary cannot establish peer provenance.
This verifies the peer only, not user presence or permission to perform the requested operation.

The authenticated Host then consumes that staged result through descriptor-3 operation 23 using
the exact Host/Principal/session, optional session Client, and request digest. HostAgent requires
the same active Host ownership established on descriptor 3, atomically deletes the matching staged
result before replying, and returns only the generated bounded receipt. The Host validates nonce,
timestamps, method, UI peer digest, active authenticated local-owner session, and exact equality of
the staged optional Client and operation-23 optional Client, including identical absence, before
operation 20. A Client mismatch consumes nothing and fails closed. Other mismatch, replay, expiry,
session disconnect, Host/HostAgent restart, or
failed Begin invalidates the result and starts no generation. The receipt and nonce never enter the
public protocol or Space ledger; Host audit retains only request digest, method, identities,
decision, and consumption time. This exact two-hop path is the authenticated component IPC meant by
spec 07; no other local-presence transport is conforming.

Operation 19 is admitted only on descriptor 3 after `HELLO_ACK` and successful
`ASSERT_OWNERSHIP`. It is **discovery-only**: it observes and reports, and it never launches,
binds, or authorizes a provider. Its request body is exactly empty. Its successful response is
evidence only:
the native supervisor reports the fixed executable's canonical path, signature identity,
hardened-runtime verdict, bounded credential-free discovery version and schema digests, and the
kernel file identity used to bind a later operation 17 launch. It never carries a credential,
caller-selected path, environment, profile, or secret.

The evidence is produced by three distinct layers, and their failures are not interchangeable.
The native supervisor validates the fixed executable with the same strict validator the spawn
gate uses, taking one report immediately before launching a bounded probe of the Worker's closed
preflight mode and a second immediately after it. It requires exactly one framed response
followed by EOF, a zero exit, and complete process-group absence, and it composes evidence only
when both reports are field-for-field identical. The probe leads its own process group under a
single outer deadline owned by the supervisor; the Worker's discovery commands therefore run in
that shared group rather than creating a second owner of it.

A known compatibility rejection is distinct from malformed evidence: the sealed preflight Worker
may exit 178 (version pin), 179 (schema pin), or 180 (v2 schema pin) with strictly empty stdout.
Only after EOF with no bytes, positive reap, complete process-group absence, and a matching second
strict executable report within the same deadline may the supervisor return `UNAVAILABLE` with
an empty body and zeroed evidence. This authorizes no Codex execution and changes no pins.
Partial frames, any output on those rejection exits, unknown exits, report drift, timeout and
unproven cleanup remain failures. Provider incompatibility alone must not terminate the Host's
unrelated services; the existing unavailable-activation path keeps Codex disabled.

The first report is also the sole candidate-image authority for those discovery commands. Before
spawning the preflight Worker, the supervisor renders report A's CDHash and five file facts into
the canonical six private sealed-identity environment names using lossless decimal u64 text. The
preflight entrypoint requires all six, parses them with the same canonical seal rules as execution,
and never re-measures the path to authorize a different image. It may request exactly two closed
native discovery operations: fixed `codex --version`, then fixed
`codex app-server generate-json-schema --out schemas`. Each operation starts the
fixed executable suspended, compares its static file facts and live `SecCode` identity to report A,
and resumes only on an exact match. Generic Bun/Node spawning, caller-selected argv, environment,
executable, or output path is forbidden in the production preflight path. The second static report
remains necessary to detect drift across the whole probe, but it is not a substitute for verifying
the live image of each nested child before it executes.

The strict installed-image predicate is one conjunction, shared by operation 19 and every native
provider-launch gate. Its only accepted executable is the exact no-follow leaf
`/Applications/ChatGPT.app/Contents/Resources/codex`. `/` is always uid 0/gid 0, non-group/world-
writable, and ACL-free. `/Applications` is always exactly uid 0/gid 80, mode `0755` or `0775`,
non-world-writable, and ACL-free. The predicate then accepts exactly one of two owner branches:
the retained root branch, where `ChatGPT.app`, `Contents`, and `Resources` are one observed
uid-0 owner chain and the leaf is uid 0; or the narrow non-root branch, where the Host effective
uid is exactly 502 and distinct from the image owner, and `ChatGPT.app`, `Contents`, `Resources`,
and the leaf are one exact uid-501/gid-80 chain with mode `0755`. All four non-root components are
ACL-free; the leaf is regular, executable, and link-count one. The predicate opens and retains
the leaf descriptor and revalidates descriptor device, inode, type, owner, mode, link count, and
the corresponding no-follow path identity before any evidence is published; a symlink, hardlink,
mixed owner, writable, wrong effective uid, or swapped image fails closed.

The outer `ChatGPT.app` bundle must independently pass strict all-architectures Developer-ID
validation with identifier `com.openai.codex`, team `TEAM000000`, Developer-ID Application
certificate OIDs `1.2.840.113635.100.6.2.6` and leaf `1.2.840.113635.100.6.1.13`, Hardened Runtime, a stapled
notarization ticket and successful assessment, and a sealed-resource validation that covers the
Codex leaf. The leaf independently passes strict all-architectures Developer-ID validation with
identifier `codex`, the same team and certificate OIDs, and Hardened Runtime. Stapled-ticket and assessment are
distinct checks: if the platform APIs cannot distinguish them, the predicate records that fact as
fail-closed evidence and rejects the image rather than treating either check as the other.

The native addon owns the one-shot temporary root; TypeScript supplies no root, cwd, or output
path. It retains the root, `.codex`, and sibling `schemas` directories through
`O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC` descriptors, binds the child cwd to the retained root
descriptor, and fixes `HOME=.`, `CODEX_HOME=.codex`, and schema output `--out schemas`. Only after
the exact child is reaped may it open the four fixed schema names with `openat` on the retained
`schemas` descriptor. Each file MUST be regular, effective-uid-owned, link-count one, not
group/world-writable, nonempty, bounded, and stable across the read's before/after `fstat`. The
addon returns those bytes directly; TypeScript MUST NOT reopen a schema pathname.

Those bytes are descriptor-custodied, pinned compatibility evidence, not cryptographic proof that
the verified child rather than a hostile same-uid process authored them. Executable authority
comes from the broker seal plus the suspended child's live-process validation. Same-uid
substitution can therefore only deny discovery or substitute the exact already-pinned contract;
any resulting behavioral mismatch fails closed in the restricted adapter before provider effects.

That deadline is established before the first report, not after the spawn, and is the one bound
shared by the frame read, the EOF proof, the reap, and the process-group settlement — no stage
gets a fixed retry or grace window of its own once it has expired. The signature evaluation
inside each report is a synchronous system call with no deadline parameter, so it is checked
against the bound rather than interrupted by it; every wait the supervisor actually owns is
bounded. Once the deadline is spent and a group still survives, the supervisor escalates to an
uncatchable signal and then allows one short, fixed kill-settlement window — not a second grace
period, and not an unbounded wait. An uncatchable signal is not a guarantee of prompt reaping: a
process in uninterruptible sleep is neither cooperating nor reapable, and waiting on one would
wedge the single-instance supervisor indefinitely with no reply ever sent.

If that allowance expires with the group still unproven, the supervisor enrols the group in a
**service-owned quarantine** and answers bounded failure. Quarantine is an ownership transfer, not
an abandonment, and it is governed by these rules:

- **Entry precondition.** The uncatchable signal MUST already have been delivered before enrolment,
  and enrolment re-sends it. Nothing may observe the quarantine as active before that.
- **Fencing.** While a group is quarantined the supervisor is not idle, whatever its generation
  state says. Operations 19, 20, 22, operation 17, and any persistent start MUST be refused for as long as
  the fence is up. The fence MUST become visible before the failure reply or cancellation is
  issued, so no peer can observe an answer ahead of it. Refusal is a pause, not a permanent
  failure: the fence lifts as soon as absence is proven.
- **The pin law.** A signal MAY be sent to a process group only while that group's direct child —
  its leader — is still unreaped. An unreaped child, zombie included, reserves its process
  identifier, and a process group cannot be created with identifier `P` unless a process with
  identifier `P` exists; while the leader is unreaped no other group can therefore hold `P`, and
  every signal provably reaches the intended group. Concretely the supervisor MUST:
  1. observe the leader's exit status **without reaping it**, so the pin survives observation;
  2. decide group emptiness by **enumerating the group's members**, which is authoritative only
     while `P` is pinned — never by an existence probe, since a group holding nothing but its own
     unreaped zombie leader does not report absence;
  3. **reap last**, and only once enumeration shows nothing but the leader remains, at which point
     there is nothing left to signal and releasing the pin costs nothing;
  4. after the reap, **probe only**, and never signal that identifier again.

  The previous rule — that re-signalling following an existence probe taken in the same pass keeps
  identifier reuse safe — was false and is withdrawn. No such atomicity exists: between a probe
  reporting the group present and the signal landing, the last member can exit, the identifier can
  be reused, and the signal can reach an unrelated group. The pin law removes the need for any
  post-reap signal rather than trying to make one safe.
- **Exit.** Quarantine clears only when the leader's exit status has been observed **and**
  enumeration proves the group holds nothing but that leader, after which the supervisor performs
  the final reap and confirms absence by probe.
- **Ownership-integrity violations.** A wait that reports no such child means the pin was released
  without the supervisor's own reap. Under the pin law this is unreachable on any legitimate path,
  so it is an ownership-integrity violation, not an ordinary outcome: the supervisor MUST fail-stop.
  It MUST NOT signal, probe, enrol, or record an absence for that group. A group that has already
  been reaped MUST NOT be enrolled, because enrolment signals.
- **Absence recording.** An absence is recorded only after the supervisor's own final reap together
  with proven group emptiness — which under reap-last is exact by construction — and never for a
  probe group, which has no generation to record against.
- **Liveness.** The supervisor holds a transaction for the whole quarantine so it is not idle-exited
  while it still owns a group.
- **Ownership must not be pretended.** If the ownership mechanism cannot be established, the
  supervisor MUST fail-stop rather than continue. Two cases arise: a second enrolment while one is
  already active, which would abandon the second group — signalled but unowned and unreaped — and a
  background owner that cannot be created, which would raise the fence with nothing ever reaping, so
  the group is never cleared and the supervisor never returns to idle. Both are silent and
  unrecoverable. Stopping is preferable because the supervisor is restartable and the entry
  precondition guarantees the signal was already delivered, so what survives is kernel-wedged rather
  than cooperatively alive. A refusal MUST NOT leave a fence standing.
- **Across launchd.** Quarantine state is in-memory only and is intentionally lost if the service
  dies; statelessness across launchd is preserved. This is safe precisely because of the entry
  precondition: whatever survives is kernel-wedged rather than cooperatively alive, and the kernel
  owns its eventual reap. No live cooperative group is ever abandoned. An ownership-integrity
  fail-stop is the one case that may abandon a group which received only the catchable signal. That
  remains safe because the supervisor's children exit on pipe EOF when the service dies, so a
  cooperatively-live descendant terminates on its own rather than outliving the supervisor.

**Platform assumptions.** The pin law rests on kernel behaviour that this profile assumes and pins
by test rather than trusting; the assumption tests are the gate, and a failure on a target kernel
invalidates the protocol rather than merely a test:

| Assumption | Status | Evidence |
| --- | --- | --- |
| An unreaped child reserves its process identifier, so no new process or process group can take `P` while it exists. | Required | POSIX identifier-reuse rule; group creation with identifier `P` requires a process with identifier `P`. |
| A zombie remains a member of its process group until reaped, so the group object persists while the leader is pinned. | Verified on this kernel | Assumption test: an unreaped zombie leader still belongs to its process group. |
| Exit status can be observed without reaping, and the same status is reported repeatedly until the reap. | Verified on this kernel | Assumption test: status observation without reaping returns identical status across repeated observations. |
| The kernel authoritatively enumerates a group's members while `P` is pinned, and does not guarantee any particular ordering — in particular the leader is not necessarily first. | Verified on this kernel | Assumption tests: enumeration sees stragglers; the implementation searches for the leader rather than assuming its position. |
| Enumerating a group that does not exist yields a zero count rather than an error, so a zero count is **not** self-sufficient evidence of emptiness — it is meaningful only because enumeration is performed while `P` is pinned and therefore provably still names our group. A genuine enumeration error is distinguishable and MUST fail closed to not-empty. | Verified on this kernel | Assumption test: a nonexistent group enumerates as zero while a populated one enumerates positively. |
| An existence probe does **not** report absence for a group holding only its unreaped zombie leader; a signal to such a group fails with a permission error rather than an absence error. | Verified on this kernel | Assumption tests: probe does not report absence for a zombie-only group; a group signal to one fails with a permission error. This is why emptiness is decided by enumeration and never by a probe. |

The same rule governs teardown of an ordinary generation, the provider-turn cleanup path, and both
post-spawn discard paths: a settlement that cannot prove absence MUST NOT release the supervisor to
a reusable state. The settlement verdict is load-bearing everywhere and MUST NOT be discarded: a
provider cleanup whose group cannot be proven absent MUST enrol that group and fail the call rather
than return a reusable result while abandoning the group. In
particular, a post-spawn identity drift whose discard cannot prove absence is answered by
cancelling the peer, **not** by the reusable `unavailable` shape. That shape is reserved for
proven-clean drift, where inviting a retry is correct; an unsettleable child is an internal
supervisor fault, and replying reusably would invite a retry that could spawn a second child while
the first group may still be alive.

Success is never delivered outside the bound. The supervisor re-reads the clock after settlement
and again after the second report, and a run that is at or past its deadline returns failure with
no evidence, even when every individual stage succeeded — by then the caller has stopped waiting
for it. Post-spawn ordering is unchanged: the second report still precedes any publication.

The result is sealed for the lifetime of one Host runtime. The first success fixes the exact
canonical response bytes, and every later operation 19 replays those bytes without probing again;
a failure seals nothing and may be retried. Sealing is what keeps the evidence the Host branded
identical to the identity operation 17 later enforces.

Failure mapping is exact. A missing, unsafe, or unsupported installation maps to `UNAVAILABLE`
with an empty body and is an ordinary provider state that must not prevent Space, Thread, Ask, or
Now startup. A probe that produced garbage, timed out, or whose two native reports contradict each
other maps to `FAILURE` with an empty body. A malformed private reply shape is a protocol
violation and is fatal at the bridge boundary, because an authenticated peer speaking an
unrecognised shape is misbehaving rather than reporting an absent installation.

Operation 17 is refused unless the session holds sealed evidence, answering `INVALID` with the
session still alive. On the Host↔HostAgent boundary its private envelope carries only the exact
32-byte seal digest; it carries no path, version, or schema digest. HostAgent validates the exact
key count and type, compares the digest to the same-session operation-19 seal, and only then
constructs the WorkerXPC/private environment carrying the six identity fields — CDHash (20 bytes),
device, inode, size, modification-time seconds, and modification-time nanoseconds. A wrong type,
extra or missing key, or digest of any length other than 32 bytes is malformed and cancels the peer;
the six-field private WorkerXPC handoff additionally rejects a CDHash other than 20 bytes or
nanoseconds at or above one second.

The Worker supervisor is stateless with respect to that identity and compares all six fields
twice, on either side of the spawn. The first comparison runs immediately before `posix_spawn`.
The second runs after `posix_spawn` returns and before the child or its generation is published:
the pre-spawn checks cannot cover the window between the last read of the executable and the
kernel loading the image, so only a comparison taken once the process exists closes it. No Worker
frame is written or read, and no generation is published, until the second comparison passes. On
mismatch the unpublished child is killed and reaped as a process group, its absence is recorded,
the reservation is unwound, and no generation is published.

The process WorkerXPC spawns here is the **Worker runtime**, not the Codex provider. An earlier
revision of this section implied that admitting operation 17 bound the actual installed Codex
executable; that claim is withdrawn as false. WorkerXPC validates the sealed identity and launches
the Worker; the Worker is what later launches Codex, and it does so through its own verified-spawn
native addon (spec 05). The two comparisons above are therefore necessary but not sufficient on
their own — they establish that the sealed image is still the installed image at Worker-launch
time, and the addon separately establishes that the process it resumed is that same image.

To make that possible, the Host↔HostAgent operation-17 envelope carries the 32-byte SHA-256 digest
of the admitted seal, not the seal fields themselves. HostAgent MUST compare that digest byte-for-byte
with the exact operation-19 evidence sealed for the same authenticated bridge session before it
constructs the private WorkerXPC request. HostAgent then authors the exact six fields into the
persistent Worker's environment under closed private names, and the same six are carried to the
cleanup Worker, so execution and cleanup launch against byte-identical identity. The canonical seal
is exactly 60 bytes: CDHash (20 bytes) followed by device, inode, size, modification-time seconds,
and modification-time nanoseconds as big-endian u64 values; nanoseconds are strictly below
1,000,000,000. The durable Host generation record stores that seal and its 32-byte SHA-256 digest
before launch. Private operation 15 carries the exact predecessor seal plus the public cleanup
command. A restart therefore reuses the durable predecessor seal; a fresh operation-19 discovery
result never authorizes cleanup. These fields are private envelope data only and do not widen the
public protobuf. The u64 fields are rendered as strict decimal strings rather than floating-point
values, because values above 2^53 have no exact double and a rounded seal could match a file it was
never measured from.
The Worker MUST parse them exactly and MUST NOT re-derive any field from the filesystem: a seal a
Worker measured for itself proves only that a file is self-consistent, and would seal a
replacement as readily as the authorized image. A cleanup that holds no admitted seal is refused
rather than completed against a locally measured one.

These private names are Worker image authority. They are never part of the public protobuf surface
and are never forwarded to the Codex child. The credential-free preflight mode MUST require the
complete broker-authored set solely to bind its two closed discovery children to report A; it MUST
refuse an absent, partial, malformed, or locally re-derived set. Possessing the set does not grant a
provider session, arbitrary execution, credentials, or a persistent profile.

Identity drift at either comparison is an ordinary provider state, not a protocol fault: the
request was well formed and the peer behaved correctly, so the bridge must survive it. It is
answered with a distinct private reply shape carrying `unavailable`, an empty body, and no
generation, which the Host maps to `UNAVAILABLE` with the session still alive. Only that exact
shape means `UNAVAILABLE`; a malformed request or a malformed reply remains a protocol violation
and cancels. Operation 7 is unchanged and can carry no identity at all.

The v1 main-channel operation set is closed to `ASSERT_OWNERSHIP`, `RESERVE_HOST_HANDLE`,
`CREATE_HOST_KEY_AT`, `HOST_PUBLIC_KEY`, `SIGN_BUNDLE`, `DESTROY_HOST_KEY`, `WORKER_START`,
`WORKER_START_PERSISTENT_CODEX`, `WORKER_START_PERSISTENT_CLAUDE_CODE`, `WORKER_ADVANCE`,
`WORKER_ABORT`, and
`SIGN_EXECUTION_LEASE`, `LOCAL_OWNER_BOOTSTRAP_KEY`, `CODEX_PREFLIGHT`,
`WORKER_BEGIN_CODEX_ENROLLMENT`, `WORKER_PROBE_CODEX_ACCOUNT`,
`CLAUDE_CODE_PREFLIGHT`, `WORKER_BEGIN_CLAUDE_CODE_ENROLLMENT`,
`WORKER_PROBE_CLAUDE_CODE_ACCOUNT`, `HOST_NOISE_STATIC_KEY`, and
`CONSUME_LOCAL_HARNESS_AUTHENTICATION_PRESENCE`. Descriptor 5 accepts only the terminal
`WORKER_FINISH`, concurrent `WORKER_INTERRUPT`, trusted terminal `WORKER_FORCE_CLEANUP`,
generation-only `WORKER_PROVE_ABSENCE`, and recovery-successor
`WORKER_RECOVERY_SUCCESSOR_TEARDOWN`, `WORKER_CANCEL_HARNESS_ENROLLMENT`,
`WORKER_POLL_HARNESS_AUTHENTICATION`, the observation operations 33–37, and `INTELLIGENCE_PROMPT` operations; `INTELLIGENCE_PROMPT`
carries no Worker generation, is serviced after the main-channel handshake and successful
`ASSERT_OWNERSHIP` regardless of Worker state, and is forwarded only to the signed-peer
Intelligence service. It uses the same frame, launch nonce,
authenticated child capability, and
failure boundary as descriptor 3, but has an independent strictly increasing request-id sequence.
It performs no second `HELLO`; HostAgent services it only after the main-channel handshake and
successful `ASSERT_OWNERSHIP`, and only for the exact active Worker generation, except that
operation 24 may exactly replay the single retained immediately preceding acknowledged terminal
generation/ref tombstone. That replay returns the cached response, cannot signal, release, mutate,
or otherwise affect the active successor, and is retained until the successor's own terminal
acknowledgement replaces it. Every other stale generation remains a protocol failure.

Operation 39 is a no-generation availability query for the fixed configured `apple.default`
provider. It requires ownership and the authenticated control channel, no Worker generation.
It MUST NOT accept turn, prompt, model-selection, usage or authority material, and MUST NOT create
`LanguageModelSession` or invoke a responder. Native forwarding uses the existing signed Intelligence
peer requirement with the distinct, exact single-data-key dictionary
`spaces.intelligence.availability/1`: request data is exactly byte 1 (version), response data is
exactly one state byte: 1 (available), 2 (provider unavailable), 3 (device not eligible),
4 (Apple Intelligence not enabled), or 5 (model not ready). Unknown values are rejected.
The existing prompt dictionary/body remains
unchanged; neither operation accepts the other's payload or mixed dictionary keys.

The service reads `SystemLanguageModel.default.availability` for each request and maps `.available`
to 1, `.deviceNotEligible` to 3, `.appleIntelligenceNotEnabled` to 4, and `.modelNotReady`
to 5. Other unavailable reasons map to 2. Both bundled peers must be rebuilt together; this
does not add a compatibility translation. This is availability, not a generation-quality or
future-success guarantee. The native XPC exchange has a two-second wall bound; timeout, wrong peer,
malformed reply or transport failure never becomes an available reading. Such failures use the
existing non-OK transport status with empty body, and a health probe failure yields the fixed
INTERNAL health response under spec 10. Late replies must not access caller-owned freed storage.
The Host awaits a fresh reading for each health snapshot and does not reuse standalone diagnostic
results or infer Apple availability from Codex activation. This operation grants no execution or
user-presence authority. Operation 25's exact prompt contract is unchanged.

Observation operations 33–37 require ownership and the authenticated control channel but no Worker
generation. Operations 28/29 remain reserved for Claude enrollment; 30–32 are retired unshipped
allocations and must be rejected, not aliased. The earlier implementation's observation allocation
28–32 is invalid; both bridge peers must be rebuilt together, with no compatibility translation.
An observation receipt is registration epoch u64 (nonzero), source uid text (exact `obr_`, max 36),
provider text (max 256), idempotency key text (max 128), provider-session text (max 1024), evidence
kind u8 (1–6), then EOF. NEXT adds its presence byte; ACK carries the receipt without that byte.
A source snapshot is count u8 (max 16), followed by source uid text and provider text per entry,
with unique source uids and providers, then EOF. Configuration action is 0=query, 1=enable,
2=disable. Existing strict text rules and the overall 4096-byte control-frame limit still apply;
field/count maxima do not waive that frame bound. Durable Host commit precedes successful receipt
ACK; configuration ACK follows durable configuration. None of these operations conveys execution
custody, enrollment authority or user presence.
Operation 38 requires successful ownership assertion and the authenticated main bridge. The
Host supplies its durable Host uid; it reconstructs the generated `NOISE_STATIC` declaration and
suite-bound fingerprint from the returned public key. The native provider uses the HostAgent-only
Keychain group and an insert-only account bound to that uid. Load never creates a missing key;
explicit create never overwrites one. Missing load returns NOT_FOUND; an existing key on create
or invalid/corrupt custody returns FAILURE. Invalid mode/uid/trailing bytes are protocol failures.
No private key, key agreement result, signing authority or automatic recovery crosses this operation.
Operations 26 and 27 are ordinary main-channel operations under the same admission as operations 17
and 19; operations 28 and 29 are ordinary main-channel operations under the same admission as
operations 20 and 22. Control-channel EOF,
protocol failure, or identity failure withdraws main-channel readiness and cancels the active
generation; main-channel failure likewise closes the control channel. The separate descriptor and
service lane are mandatory so interruption and terminal finish can progress while an ordinary
Worker exchange or enrollment start is blocked. `WORKER_FINISH` uses the control descriptor because the interruption
acknowledgement cannot itself unblock the losing ordinary exchange that it supersedes. A blocked
operation 12 likewise cannot delay operation 13: the control channel admits both concurrently and
correlates their possibly out-of-order responses by request id. Operation 13 is valid only for the
active generation and the SHA-256 of its exact durable `ExecutionLeaseInterruption`. Its echoed
proof is emitted only after the native supervisor has killed the complete Worker process group,
positively reaped the direct child, and established that the process group no longer exists. The
trusted Host deadline owner invokes it only at or after the stored `force_at`; the native proof
attests cleanup, not time authorization. Because `force_at` already ends the graceful interval,
operation 13 adds no second TERM grace and immediately applies forced termination. It is private
cleanup evidence, not a Worker-authored generated acknowledgement; only the Host durable layer may
construct the digest-bound `FORCED_PROCESS_GROUP_TERMINATION` finalization from it. At the private
HostAgent↔WorkerXPC hop, exact duplicate proof requests may replay the same evidence, while a changed
digest or stale generation fails closed and cannot affect a successor. A structurally valid changed
or stale request receives exactly the proof operation, requested generation, requested
`interruption_sha256`, and status `rejected`; that response is not cleanup proof and neither endpoint
MUST cancel the authenticated XPC session solely because it received the rejection, because the
WorkerXPC service may already own a successor generation. A malformed private envelope or response
still cancels the session. This private retry rule does not weaken the generated control-channel rule
that operation 13 is valid only for the active SPNB generation; a stale generated request remains a
protocol failure under the readiness-withdrawal boundary above. Before a successfully bound successor clears the receipt, a
replacement authenticated HostAgent session may query that exact cached generation/digest proof
without re-signalling or reaping; absence of the in-memory WorkerXPC receipt fails closed and is not
reconstructed from process-group absence alone.

Operation 18 is the only local-owner bootstrap query. It is admitted only on descriptor 3, only
after `HELLO_ACK` and successful `ASSERT_OWNERSHIP`, and only with an empty request body. It has no
caller-supplied path, account, key identifier, signing payload, or generic read selector.
SpacesMac creates and retains the client-owned Ed25519 seed in the Data Protection Keychain with
`AfterFirstUnlockThisDeviceOnly`, `synchronizable=false`, and the dedicated access group
`<TEAM_ID>.dev.spaceskit.local-owner-bootstrap`, which is entitled only to SpacesMac and
SpacesHostAgent. The broad App Group is not origin proof: it carries only a bounded public mirror at
the fixed protected App Group path `HostRuntime/local-owner-bootstrap-key.v1`. That record is the
canonical 33-byte encoding `algorithm u8 || public_key[32]`, created idempotently by exact replay
and written with an atomic temp-file + fsync + exclusive rename + directory-fsync sequence. Readers
open the containing directories and record with no-follow descriptor APIs, require euid ownership,
0700 runtime directory permissions, a regular 0600 single-link record, exact size, and stable
re-stat identity across the read. HostAgent derives the public key from the dedicated Keychain seed
and returns the public record only after the protected public mirror exactly matches that derived
key. Missing, corrupt, symlinked, hard-linked, wrong-mode, mismatched, or racing records fail closed
and prevent `READY`; an existing owner seed is never rotated by this operation.

SpacesMac completes this publication synchronously on every normal launch before evaluating or
requesting HostAgent registration, including upgrades whose login item is already enabled or
awaiting approval; bootstrap failure is surfaced in the app and prevents further startup. The
production HostAgent derives and verifies the public mirror through its exact dedicated-group
Keychain query, and every SpacesHostRuntime launch requests operation 18 before `READY`. An empty
Host initializes its local-owner Principal with that Ed25519 authentication key and authenticated
same-user bridge evidence. A non-empty Host must find the returned key among its active local-owner
authentication keys; other active authentication keys, including paired Client keys, remain valid.
Missing, corrupt, or mismatched bootstrap lineage withholds `READY`. Unsigned
Debug builds may lack the release profiles and therefore cannot claim this production bootstrap,
but their build remains independent of release signing and explicit Gate 3A fixture paths remain
bounded test profiles rather than production trust. Signed acceptance derives a closed per-run
Keychain service, account, and public-mirror name from one canonical UUID passed only through its
fixed verification entrypoints, and explicitly deletes that state afterward. Test configuration
cannot select the production service, account, or fixed mirror namespace.

After local-owner lineage validation and Host recovery, the production Host binds its public
WebSocket listener to `127.0.0.1` on an ephemeral nonzero TCP port. The sandboxed HostAgent carries
`com.apple.security.network.server` solely to support this listener; Host payloads inherit that
sandbox. No `network.client` entitlement is added to HostAgent. The server entitlement itself
is not address-scoped: the implementation MUST retain the fixed `127.0.0.1` binding, with no
caller/environment override or wildcard/non-loopback fallback. This entitlement is not added to
SpacesMac, WorkerXPC, or IntelligenceXPC. Before sending `READY`, the Host
atomically publishes only that port at the fixed protected App Group path
`HostRuntime/host-endpoint.v1`. The record is exactly eight bytes:
`"SPEP" || schema_version_u16_be(1) || port_u16_be`. It carries no key, identity, bearer secret,
or trust assertion. Both sides require an euid-owned 0700 runtime directory and a regular 0600
single-link exact-size record, open the record without following symlinks, and verify stable file
identity across reads; the Apple reader additionally resolves through its held directory descriptor,
while the Bun publisher revalidates the protected absolute runtime namespace at each operation.
This discovery record is deliberately outside the authentication boundary: same-user namespace
replacement may suppress or stale-route discovery, but the ordinary signed handshake still fails
closed and no replacement record can authenticate a Host. Publication uses file and directory fsync
plus atomic rename. Startup validates and removes any stale record before binding;
ordinary shutdown removes the exact validated record after listener drain, and failure cleanup
best-effort removes any record that may have reached rename before the failure. SpacesMac waits a
bounded, cancellation-aware interval for this record after Host registration, then authenticates
the ordinary `spaces.v1` handshake by signing with the already-verified local-owner Keychain
credential whose public half operation 18 established. Explicit Gate 3A endpoint/seed environment
configuration remains a test-only compatibility path and does not fall back to this production
record when explicitly malformed.

Operation 16 is distinct from both operation 13 and operation 14. The trusted Host invokes it only
after the recovery-successor cancellation transaction has durably committed, and supplies the
SHA-256 of that exact canonical cancellation request. Its authority is the authenticated
HostRuntime→HostAgent capability plus the signed HostAgent→WorkerXPC peer; the digest is a binding,
not a bearer secret. The operation is admitted on descriptor 5 while operation 7 is blocked and by
a replacement authenticated Host session whose local SPNB state is empty. WorkerXPC targets the
exact spawn-published generation, atomically fences late start publication, positively reaps the
direct child, establishes process-group `ESRCH`, and caches the exact generation/digest tuple before
echoing the 40-byte proof. Exact duplicates replay without another signal or reap. A changed digest,
stale generation, or different active generation is rejected without affecting that generation.
An exact previously recorded native absence may be promoted to the digest-bound proof; IDLE, EOF,
and an unrecorded `ESRCH` observation remain insufficient. A wait reporting no such child is no
longer merely insufficient as evidence: under the pin law it is an ownership-integrity violation
that fail-stops, so it can never reach a proof decision at all. Receipt loss on WorkerXPC
restart fails closed. Replies may expose
only opaque handles, algorithm, canonical public key, protection class, and canonical 64-byte
signature; operation 18 exposes only the verified public local-owner authentication key.
`SIGN_BUNDLE` accepts exactly the current Bundle signature domain payload
`"spaces.v1/bundle\0" || SHA-256(canonical prefix)`; it is not a generic signing oracle and never
reaches the user-presence approval key. Key-not-found is distinct from provider corruption or
unavailability, and destroy is idempotent. No private key, Secure Enclave representation, Keychain
record bytes, or unrestricted secret-reading operation crosses the bridge.

Before parsing, the child restores `FD_CLOEXEC` on descriptors 3, 4, and 5 through a minimal adjacent,
same-team signed Node-API module; using Bun's runtime FFI trampoline is forbidden because the
hardened Host payload has no JIT entitlement. The module also clears inherited socket read/write
timeouts after the authenticated bootstrap and inspects allowlisted socket hangup/error status
without consuming data for post-READY parent-closure observation. It exposes no general descriptor
I/O or key operation. It validates descriptor 4 as the euid-owned
mode-0600 single-link lock inode described by `HELLO`, completes `HELLO_ACK`, and calls
`ASSERT_OWNERSHIP` synchronously immediately before constructing `DurableHostSecurityStore`.
HostAgent services no key request before child validation and handshake completion. The child emits
exactly one `READY` only after SQLite opens, migrations and pending-key reconciliation complete, and
the active Host identity validates. EOF or failure on either side terminates and reaps the child;
in particular a child holding the final shared lock reference MUST exit when HostAgent disappears so
restart cannot be stranded. HostAgent does not publish service readiness before that `READY`.

### 5.4 Client identity

For non-loopback origins the host MUST require the `client_uid` / `client_key` /
`client_signature` triple in `KeyProof` and validate it against its client registry (spec 09;
spec 02 unifies v2's "device" and "client" into the single Client entity, `clt_…`). All three
MUST be present together or absent together. `client_key` MUST equal the active key registered for
that Client's `AUTHENTICATION` purpose, and the Client record MUST bind the same `principal_uid`
proved by `KeyProof.key`; a valid key from another purpose or Principal fails authentication.
Loopback clients MAY omit the Client triple. **Dependency
note:** client registration (how a `client_uid` enters the registry) is defined in spec 09;
non-loopback authentication is therefore part of the sync/pairing profile, not the
coordination core — a loopback-only host is fully core-conforming with specs 01–03 alone.
Relay/account authorization and possession of a route token never substitute for this proof.
After Client revocation or key-rotation cutover, the host MUST close matching live sessions with
close 4004 and reject reconnect before capability negotiation completes.

---

## 6. Semantics — requests, streams, and backpressure

### 6.1 Request/response correlation

- `request_uid` MUST NOT be reused for the lifetime of the session — not merely while
  in-flight (late responses, cancellation, and deadline handling would otherwise correlate
  ambiguously). Any reuse, in-flight or post-completion, is rejected with `INVALID_ARGUMENT`.
- Every `Request` receives **exactly one** `Response` — success payload or `Error` — including
  cancelled and deadline-exceeded requests. (Streamed results are not responses; a Request may
  *return* a `StreamRef` whose events arrive as `EventEnvelope` frames, spec 03.)
- Responses MAY arrive in any order. Clients MUST correlate by `request_uid`, never by arrival
  order.
- Hosts MAY cap concurrency at `limits.max_inflight_requests` and MUST reject excess requests
  with `RESOURCE_EXHAUSTED` (retryable) rather than queue unboundedly.
- The response `payload`'s `@type` MUST be the method's declared output type; generated
  clients MUST fail decode otherwise — no duck-typed payloads.
- Stream control uses the ordinary correlated request path. The generated methods are
  `spaces.v1.StreamControlService.Subscribe` and
  `spaces.v1.StreamControlService.Unsubscribe`, with input/output types owned by spec 03.
  `Subscribe` is the sole registry exception whose authorization is evaluated per selector rather
  than by one domain capability: the session needs at least one granted stream-bearing capability,
  and each selector is independently accepted or rejected against the capability that owns its
  stream kind. `Unsubscribe` is permitted for named current-or-absent subscriptions and reveals no
  resource existence. The correlated subscribe `Response` MUST be sent before any newly accepted
  selector's `EventEnvelope`.
- A Request deadline is relative to acceptance of the complete containing text frame. Expiry wins
  the response race exactly once: the Host returns `DEADLINE_EXCEEDED` and suppresses any late
  handler result. The dispatcher MUST NOT begin a side effect after observing expiry and SHOULD
  cooperatively cancel work that has not committed; a deadline does not roll back a mutation that
  was already durably committed.
- `frame_uid` is sender-minted and unique for the session (spec 02 §2.3). A malformed or reused
  inbound Frame uid receives connection-level `INVALID_ARGUMENT` when an Error can still be sent,
  then closes 4000. A known Frame kind sent in the wrong direction, or a second `ClientHello`, is
  likewise a protocol violation and closes 4000.

### 6.2 Backpressure — transport duties (invariant 9)

Stream delivery classes (**lossless / lossy / snapshot**), their overflow policies, gap
signaling, and resume semantics are owned entirely by **spec 03** (§2.2, §4.5). This spec
imposes the transport-level duties those policies rely on:

- Hosts MUST maintain a bounded per-subscriber, per-stream queue and MUST observe transport
  backpressure (the send-buffer signal v2 ignored). Silent unbounded buffering and silent
  drops are both non-conforming, for every class.
- The event and byte bounds are the nonzero values published for that kind in the session's
  granted `StreamCapability`. They are Host-fixed for the session, not client hints. Reaching
  either bound invokes spec 03's class-specific behavior; implementations MUST account queued
  encoded envelope bytes, not only payload-object counts.
- Overflow behavior is the class's (spec 03): lossless never loses end-to-end (ledger
  catch-up, or a retryable `SLOW_CONSUMER`-coded termination the client resumes from);
  lossy drops oldest and announces the exact range with `StreamGap`; snapshot conflates.
- **Slow-consumer escalation:** if a session's aggregate send queue exceeds the host's hard
  limit despite per-stream policies, the host SHOULD close 4009 rather than degrade other
  sessions. Lossless streams survive by construction: the ledger replays on reconnect.

**Ordering.** Within one stream, events MUST be delivered in `seq` order. Across streams, and
between streams and responses, no ordering is guaranteed.

---

## 7. Semantics — the Error model (invariant 5)

One message, used everywhere an error can occur: `Response.error`, stream-terminating errors
(spec 03), and connection-level `Frame.error`. No other error shape is conforming.

```proto
message Error {
  ErrorCode code = 1;              // registry below; closed set per revision
  string message = 2;              // developer-facing, not for end users
  bool retryable = 3;              // safe to retry the identical request
  google.protobuf.Duration retry_after = 4;  // optional backoff hint
  // Documented Any extension point (invariant 4): typed detail messages,
  // e.g. spaces.v1.GrantDenial, spaces.v1.ValidationViolations.
  repeated google.protobuf.Any details = 5;
}

enum ErrorCode {
  ERROR_CODE_UNSPECIFIED = 0;
  ERROR_CODE_INVALID_ARGUMENT = 1;        ERROR_CODE_NOT_FOUND = 2;
  ERROR_CODE_ALREADY_EXISTS = 3;          ERROR_CODE_FAILED_PRECONDITION = 4;
  ERROR_CODE_PERMISSION_DENIED = 5;       // authenticated but not allowed (grants, spec 07)
  ERROR_CODE_UNAUTHENTICATED = 6;
  ERROR_CODE_RESOURCE_EXHAUSTED = 7;      // rate limits, inflight caps, quotas
  ERROR_CODE_DEADLINE_EXCEEDED = 8;       ERROR_CODE_CANCELLED = 9;
  ERROR_CODE_UNAVAILABLE = 10;            // transient; retryable by definition
  ERROR_CODE_UNSUPPORTED_VERSION = 11;    // handshake only
  ERROR_CODE_CAPABILITY_UNAVAILABLE = 12; // method/stream outside granted capabilities
  ERROR_CODE_INTERNAL = 13;
  ERROR_CODE_SLOW_CONSUMER = 14;          // subscription terminated for sustained backpressure;
                                          // always retryable — client resumes from its cursor (spec 03 §4.5)
}
```

- Hosts MUST map every internal failure to a registry code; unknown internal codes surface as
  `INTERNAL`, never as new wire strings (v2's `error-contract.ts` normalization, now spec law).
- `retryable` MUST be set deliberately per error site; clients MUST honor it and `retry_after`.
- `details` entries MUST be types documented in the spec series (or reverse-DNS extension
  types); clients MUST skip unknown detail types without failing. Canonical pairing: every
  `PERMISSION_DENIED` produced by a grant evaluation carries a `spaces.v1.GrantDenial`
  detail (spec 07 §3.3). Domain failures use their documented typed detail without changing
  generic code semantics; for example, spec 12 route failures carry exactly one
  `spaces.v1.VoiceFailure`, while `retryable` remains the sole retry authority.
- Correlation is structural: an error inside `Response` correlates via `request_uid`; inside a
  stream event via its `StreamRef`; a bare `Frame.error` refers to the connection itself. v2's
  `correlationId` field is therefore unnecessary and dropped.

---

## 8. Semantics — connection lifecycle

### 8.1 States

`connecting → negotiating → ready → draining → closed`, where `negotiating` covers
ServerHello/ClientHello/Welcome (auth is part of the handshake, not a separate state) and
`draining` is entered on `GoAway`.

### 8.2 Liveness

- Either side MAY send `Ping`; the receiver MUST answer `Pong` with the echoed nonce promptly,
  in any session state.
- The host announces its keepalive cadence in `limits.ping_interval` (default 30 s); each side
  SHOULD treat the connection as dead after 2 missed intervals and close it.
- WS protocol-level ping/pong MAY additionally be used where the platform exposes it, but the
  `Frame`-level ping is the portable, testable mechanism.

### 8.3 Close codes

| Code | Meaning |
|---|---|
| 1000 | Normal closure (client done) |
| 1001 | Going away — host restart/shutdown; MUST be preceded by `GoAway` |
| 4000 | Protocol violation (malformed frame, unknown `oneof` kind, oversize) |
| 4001 | Handshake deadline expired |
| 4002 | Version negotiation failed |
| 4003 | Authentication failed |
| 4004 | Session invalidated (key revoked, principal disabled mid-session) |
| 4008 | Policy violation (rate limit, connection cap) |
| 4009 | Slow consumer |

### 8.4 Graceful shutdown

A draining host MUST: send `GoAway(drain: true)` to every session; fail new requests **and
new `SubscribeRequest`s** with `UNAVAILABLE` (retryable, with `retry_after`); keep delivering
events on existing subscriptions best-effort until close (lossless subscribers lose nothing
either way — the ledger replays on resume; lossy producers that are being shut down emit
`StreamEnd` per spec 03 §4.2.3); complete or cancel in-flight requests within its drain
window; then close 1001. Because streams resume by `seq` and lossless history is
ledger-backed, a restart is a reconnect-and-resume, not a data-loss event.

### 8.5 Reconnect

Sessions are not resumable; on reconnect a client performs a full handshake, then resumes
individual streams via `resume_from_seq` (spec 03). Clients SHOULD use jittered exponential
backoff (reference: base 1 s, factor 2, cap 30 s) and MUST treat close codes 4002–4004 as
non-retryable without user/operator action.

---

## 9. Conformance checklist

Each item is testable by the conformance suite against a black-box endpoint.

1. Host echoes subprotocol `spaces.v1` on upgrade; rejects upgrades without it (HTTP 426).
2. Host's first frame is `ServerHello` with a ≥ 32-byte single-use challenge, a canonical current
   `host_signing_key`, and non-empty `auth_signing_algorithms` containing Ed25519.
2b. Every offered stream kind has one typed `StreamCapability` with its spec-03-fixed delivery
   class, a valid retention-floor declaration, and nonzero event/byte queue bounds. Duplicate,
   missing, stringly typed, or class-mismatched declarations make the offer non-conforming.
3. Host rejects any pre-`Welcome` frame other than `ClientHello`/`Ping` with `UNAUTHENTICATED`.
4. Host closes 4001 after `handshake_deadline` with no `ClientHello`.
5. Out-of-range `revision` yields `Error(UNSUPPORTED_VERSION)` then close 4002.
6. Valid `KeyProof` over the canonical signing payload (§5.3) for a trusted key yields
   `Welcome` with non-empty `session_uid` and `principal`.
7. Bad signature, untrusted key, replayed challenge, bare-nonce signature (v2 style), and a valid
   signature over a transcript whose `ServerHello` or `ClientHello` differs from the exact handshake
   values (revision, capabilities, limits, signing algorithms/key, or Client identity altered)
   each yield `Error(UNAUTHENTICATED)` then close 4003.
7b. A challenge issued to a dropped handshake is dead: reconnecting and presenting it (even
   with a valid signature) yields `UNAUTHENTICATED`; a failed auth attempt also consumes it.
7c. Ed25519 canonical vectors pass. A host offering P-256 accepts canonical 65-byte public keys +
   64-byte raw signatures and rejects DER, malformed points, unoffered algorithms, and
   byte-length-based algorithm guessing. Apple-profile conformance additionally proves the P-256
   private key is Secure Enclave-backed when the test device supports it.
7d. Host signing identity survives restart/update/migration; rotation preserves `host_uid`, exposes
   the replacement key without granting it inherited trust, and retains the retired public
   key/fingerprint for old-signature verification. Crash recovery covers journal-before-create,
   create-before-activation, activation-before-destroy, and destroy-before-journal-delete windows;
   unresolved cleanup fails closed. Factory reset changes both uid and key.
8. A partial client-identity triple (any 1–2 of the 3 fields) yields `INVALID_ARGUMENT`.
9. No frame after `Welcome`, in either direction, carries protocol-version information
   (schema-level check: no such field exists to stamp).
10. Invoking a method outside `granted_capabilities` yields `CAPABILITY_UNAVAILABLE`.
10b. `ClientHello` requests only capability name/version. Each granted capability's stream metadata
    is byte-identical to its `ServerHello` declaration and remains unchanged for the session;
    attempting a client-selected or mid-session class/retention/queue change is rejected.
11. Every `Request` gets exactly one `Response`; correlation by `request_uid` holds under 100
    concurrent interleaved requests.
12. Reusing a `request_uid` — in-flight OR after its response completed — yields
    `INVALID_ARGUMENT`.
12b. Exceeding `max_subscriptions` yields `RESOURCE_EXHAUSTED` (retryable); existing
    subscriptions are unaffected.
13. Exceeding `max_inflight_requests` yields `RESOURCE_EXHAUSTED` with `retryable: true`.
14. A short `deadline` against a slow method yields `DEADLINE_EXCEEDED`.
15. Response payload `@type` always equals the method's declared output type.
16. All errors decode as `spaces.v1.Error` with a registry `code`; no other error shape
    appears anywhere on the wire.
17. A saturated lossless subscriber loses nothing end-to-end: after drain it holds the
    complete contiguous sequence, or its subscription was terminated with a retryable
    `SLOW_CONSUMER`-coded error and a fresh `resume_from_seq` yields zero missing seqs
    (delegates to spec 03 C8).
18. Saturating either advertised event or byte queue bound on a lossy subscriber produces
    `StreamGap` with an exact dropped range; `seq` stays monotonic across the gap, while the same
    test on a lossless kind never silently drops or changes class (delegates to spec 03 C7/C8).
19. `Ping` is answered with `Pong` echoing the nonce, in every session state.
20. Shutdown: `GoAway(drain: true)` precedes close 1001; in-flight requests complete or fail
    `CANCELLED`; new requests fail `UNAVAILABLE` with `retry_after`.
21. Binary frames: close 4000 when `transport.binary/1` was not negotiated; parsed per §4.7
    when it was. Interleaved binary and text events on one stream arrive in strict `seq`
    order and advance a single cursor; oversized binary frames and >4 KiB headers close 4000.
22. Oversize frames (> `max_frame_bytes`) close 4000 without crashing the host.

---

## 10. Disposition matrix

Traceability rule (charter §5): every v2 transport concept gets an explicit disposition.

### 10.1 v2 envelope (`GatewayMessage`) fields

| v2 field | Disposition | Reason |
|---|---|---|
| `type: string` | **redesign** | `oneof Frame.kind` + proto method full names; string table deleted, registry is the descriptor set |
| `id: string` | **rename** → `frame_uid` / `request_uid` | uid law (spec 02); frame identity and request correlation are different jobs, now different fields |
| `replyTo?: string` | **redesign** → `Response.request_uid` | correlation becomes structural (a Response *is* a reply); no more "response typed as its request" ambiguity |
| `ts: string` (ISO) | **carry** → `sent_at` (`google.protobuf.Timestamp`) | invariant 12: `Timestamp` everywhere, no stringly dates |
| `payload: unknown` | **redesign** → typed `Any` / generated messages | invariant 1/4: no untyped payloads; `@type` verified against method descriptor |
| `apiVersion` (in 283 payloads) | **drop** | invariant 2: version negotiated once at handshake; stamped-never-validated field deleted |
| `correlationId` (ErrorPayload) | **drop** | correlation is structural (§7); redundant field |

### 10.2 `message-types.ts` categories (262 strings, grouped)

| v2 category (examples) | ~count | Disposition | Reason / destination |
|---|---|---|---|
| Handshake & auth (`authenticate`, `auth_challenge`, `auth_result`, `ping`, `pong`) | 5 | **redesign** here | dedicated `oneof` handshake frames + canonical signing payload (§4–5) |
| Device auth (`auth.register_device`, `auth.rotate_device_key`, …) | 5 | **carry** → spec 09 RPCs | sound design; becomes generated `DeviceService` under sync/pairing profile |
| Subscriptions (`subscribe`, `subscribe_notifications`, …) | 4 | **redesign** → spec 03 | one streaming model (invariant 3): `stream_uid`/`seq`/resume replaces ad-hoc space-topic sub |
| Turn execution & events (`execute_turn`, `cancel_turn`, `resume_feedback`, `turn_event`, `turn_stream`, `space_state`) | 6 | **redesign** → spec 04 | conversation/ledger contract with typed rich-content parts and resumable streams |
| Space CRUD & config (`space.create/get/list/archive/…`, workspace, resources, policies) | ~45 | **carry** (regenerate) → specs 02/04 | needed surface; same semantics as generated RPCs with pagination law (invariant 8) |
| Identity/personas/agent definitions (`identity.*`) | 13 | **carry** → spec 05 | hosting-profile agent-definition management; prompt-preview trio consolidated |
| Templates (`space.*template*`) | 6 | **carry** → spec 04/05 | regenerate as RPCs |
| Library / skills / KB (`library.*`, `gateway.skill_*`, `gateway.kb_*`) | 19 | **redesign** → spec 11 | memory & artifact store with content transfer (charter driver 1b.1); v2's bare-`uri` model dropped |
| Gateway admin (providers, models, runtime defaults, secrets, policy, factory reset) | ~35 | **carry** → spec 05/10 | hosting-profile admin surface, regenerated; secret refs stay reference-only |
| Connectors & interconnectors (`gateway.*connector*`, `connector.*`) | 15 | **carry** → spec 05 | hosting profile; regenerate |
| Tools & capability adapters (`tool.*`, `capabilities.register`, `capability.invoke/result/error`) | 13 | **redesign** → specs 05/07 | client-hosted capability adapters re-based on grants; ad-hoc `capability.error` folded into the one Error model |
| Grants (`gateway.list_capability_grants`, `grant/revoke_capability`, `tool.list_grants`, …) | 5 | **redesign** → spec 07 | grants become the proto-visible security core (invariant 7), not admin strings |
| Scheduler (`scheduler.*`) | 10 | **carry** → spec 08 | profile; regenerate |
| Workbench (`workbench.*`) | 21 | **carry** → spec 08 | profile; regenerate; boards/runs get lossless streams |
| Presence & asks (`agent_presence.*`) | 4 | **redesign** → spec 06 | one ask channel replaces v2's three (presence answer / feedback / approvals) |
| Orchestrator (`orchestrator.command/event/get_command`) | 3 | **redesign** → spec 04 | untyped `Struct` command bus replaced by typed dispatch/turn contract |
| Sharing / changesets / linking (`space.share_*`, `space.*changeset*`, `space.link/unlink`) | 15 | **carry** → spec 09 | pairing/collaboration profile; regenerate with chunked-transfer rules from spec 11 |
| Sync (`sync.announce/query/pull`) | 3 | **carry** → spec 09 | profile; regenerate |
| Usage / telemetry / activity (`usage.*`, `space.get_usage/quota`, `gateway.*telemetry`, activity log, traces) | 10 | **carry** → spec 10 | observability surface; regenerate with one pagination scheme |
| Insights / experiences / memories / profile (`space.*insight*`, `*experience*`, `*memor*`, user profile, agent notes) | 15 | **redesign** → spec 11 | folded into the space memory store instead of four parallel mini-stores |
| Speech & concierge (`speech.*`, `concierge.*`) | 16 | **redesign** → spec 12 | one cross-Space Concierge interaction surface (charter driver 1b.3); base64 audio chunks → binary frames (§4.7) |
| Inter-agent messaging (`agent_message`, `agent_poke`, `agent_idle`, `task_dependency*`) | 5 | **redesign** → specs 04/08 | become attributed ledger turns / board edges, not side-channel frames invisible to the ledger |
| Session continuity (`session.list_resumable`, `session.resume`) | 2 | **redesign** → spec 03 + spec 05 | transport sessions deliberately non-resumable; stream resume (spec 03) + provider session refs (spec 05) replace it |
| Notifications (`notification`, `app.navigate`, `app.concierge_action_request`) | 3 | **redesign** → specs 03/06 | app-steering pushes become typed events on notification streams; `app.navigate` reviewed for app-shaped-protocol smell |
| Errors (`error`) | 1 | **redesign** here | single `Error` model (§7), five ad-hoc shapes deleted |

### 10.3 v2 transport behaviors (non-message)

| v2 behavior | Disposition | Reason |
|---|---|---|
| Ed25519 challenge-response | **redesign, hardened** | algorithm-agile `PublicSigningKey`; Ed25519 remains mandatory baseline, P-256 enables Secure Enclave identities; payload binds context + host_uid; challenge single-use (§5.3) |
| `skipAuth` option | **redesign** → dev no-auth mode | loopback-only, off by default, still mints principal (§5.3) |
| Keychain key storage (`KeychainAuthKeyStore`) | **carry, strengthened** | platform-secure storage is a client requirement; Apple profile prefers Secure Enclave P-256 and keeps fallback keys/secrets in Keychain/LARightStore |
| 120 s idle timeout, 1 MiB max payload | **carry** → `Limits` | now negotiated and visible in the handshake instead of hardcoded |
| Per-IP connection caps + HTTP rate limits | **carry** (host policy) | conforming behavior documented (`RESOURCE_EXHAUSTED` / 4008), exact numbers deployment-level |
| Bun topic pub/sub broadcast, send-return ignored | **redesign** → §6.2 | bounded queues + class-based drop/replay + `STREAM_GAP`; silent loss non-conforming |
| Drain mode (`GoAway`-less shutdown) | **carry**, formalized | v2 drained internally with no wire signal; `GoAway` makes it protocol-visible (§8.4) |
| Port fallback scanning | **drop** (from protocol) | deployment concern; discovery belongs to spec 09 pairing/bonjour, not transport |
| HTTP sidecar routes (health, A2A) | **out of scope** → spec 10 | health surface specced there; transport spec is WS-only |

### Native pairing control bodies (operations 40–46)

These private operations require asserted ownership and FD5; they never reach Worker or expose
a public pairing RPC. Existing launch nonce and request correlation bind the bridge lifetime.
Handles are nonzero u64 and never reused in that native inbox lifetime. `PAIRING_NEXT` returns
exactly one tag: 0 with EOF (no event), 1 then connection u64, request u64, TTL milliseconds u32
(1..600,000), peer digest bytes (exactly 32), approval P-256 X9.63 public key bytes (exactly 65,
leading 0x04), then EOF; or 2 then connection u64 and EOF (closed). Bytes/text use the existing
u16-length native body codec. An issue ceremony UID must be a valid `prc_` UUIDv7; expiry is
1..253402300799999 Unix milliseconds, converted exactly to the Host/native Date representation.
The QR delivery body is at most 65,553 bytes and its complete frame at most 65,589 bytes.
All bodies reject trailing bytes, zero handles, unknown tags, bad lengths and invalid ranges.

Issue consumes the exact pending request before awaiting native presence. The dedicated native
control handler may wait for its bounded async result on its concurrent handler queue, while the
FD5 reader and other handlers continue processing closure/next requests. Its callback and terminal
result must not wait for that same queue. Unknown, closed, duplicate or refused operations return
INVALID with empty body; malformed body/ownership/lane violations remain protocol failures.
Close is idempotent even after acknowledgement, but cannot create a connection or revive authority.
Closure acknowledgement is accepted only for a closed or already acknowledged handle. Host must
continue polling while issue awaits, deduplicate by exact request handle, and acknowledge closure
only after volatile erasure and successful durable cancellation. All local inboxes stop on native
bridge failure/teardown. Public pairing remains disabled until signed listener, binding/attestation
and encrypted carrier composition are complete.


Operation 45 binds the Host-produced full transcript to the existing native ceremony. Its body is
connection u64 followed by u16-length bytes and EOF (maximum 16,394 bytes). Decode the generated
PairingTranscript and require exact equality with its Spaces Canonical Proto Encoding v1 bytes;
unknown fields, noncanonical encodings and empty/oversized payloads are malformed. The native
inbox validates the live connection, ceremony UID, issued challenge digest, exact expiry and
immutable full transcript through its existing presence connection. Unknown/closed/expired or
conflicting ceremonies return INVALID with an empty body. Success returns the computed 32-byte
transcript digest, which the Host must compare with its own computed digest before completing
the claim response. This transfers display/approval custody only; it does not approve or attest.
QR delivery consumes the Begin request handle; operation 45 therefore does not require that
already-consumed handle. The Host retains bounded ceremony-to-connection ownership from Begin,
never accepts a native connection handle from HTTP, and clears ownership on revocation/closure.
HTTP claim handling awaits binding; delivery failure cannot return a successful claim response.
Closure and bridge teardown must invalidate pending delivery. Exact retry may rebind the same
transcript while its ceremony is live. These rules add no public RPC or carrier listener.


Native pairing approval handoff extends PAIRING_NEXT with tag 3: connection u64, request u64,
then u16-length canonical generated ApprovePairingRequest bytes (1..4,096), then EOF. Its maximum
body is 4,115 bytes. The request contains the exact bound transcript digest and fresh native
LocalHostUserPresenceProof; peer identity and approval key are never taken from this body. The
Host resolves both from that connection's retained Begin context and verifies current ceremony
ownership before its existing durable native approval transition. Only a successful durable
transition permits PAIRING_COMPLETE_APPROVAL approved=1; refusal sends0 and cancels the ceremony.

The native inbox permits one pending Begin or approval per connection, uses its existing monotonic
request handles and at most 16 live connections, and repeats an approval event until completion.
User presence/signing runs outside inbox/listener locks. The native challenge is consumed once;
a late result after closure/timeout is discarded. A bounded 60-second approval deadline closes the
connection and resolves the Mac callback as refused. Completion must match the pending request;
unknown/closed/mismatched completions return INVALID. The Mac receives success only after the
Host completion, never merely after biometric signing. Bridge failure loses this pending authority;
restart requires a new ceremony. Repeated polls do not authorize a second durable transition.

### Native Noise session custody (operation 47)

This private FD5 operation requires asserted launch ownership. All integers are big-endian and
all text/bytes fields use the existing u16 length prefix; every body ends exactly at EOF.
Action 0 (open) contains Host uid text max37, Client uid text max36, raw registered Client static
key32, prologue bytes max4096, and raw first XX record32. Success contains nonzero handle u64
and raw second XX record96. Action1 (finish) contains handle u64 and raw third XX record64;
success is empty. Action2 (encrypt) contains handle u64 and plaintext bytes max65519; action3
(decrypt) contains handle u64 and ciphertext bytes max65535 (minimum16). Their success is one
length-prefixed bytes value, max65535/max65519 respectively. Action4 (close) contains handle u64;
success is empty and closing an absent nonzero handle is idempotent. Handles are scoped to this
launch, not persistent identities. No other action, trailing bytes or zero handle is admitted.

The native registry follows spec09 §3.4. Session state/crypto/expiry/capacity failures return an
empty failure response and discard the affected handle. Malformed operation bodies are fatal
private-protocol failures and trigger launch cleanup. Runtime admission must supply the registered
Client key and canonical route-bound prologue; caller-selected network bytes are not authority.
The native asynchronous handler must not block the FD5 reader or a Swift cooperative executor.
Launch teardown closes all retained sessions. This operation provides no network endpoint and
does not replace non-loopback spec01 authentication or Client revocation.
