<!-- planning_classification: reference -->
<!-- planning_last_reviewed: 2026-08-14 -->

> **REVIEWED DRAFT — spec 09 of the Spaceskit protocol rewrite (P1, hosting profile).
> Generated wire contracts and the portable pairing oracle are implemented; black-box runtime
> acceptance remains open. Binding status follows CHARTER.md §9.3. Normative keywords
> (MUST/SHOULD/MAY) per RFC 2119. Package: `spaces.v1`.**

# Spec 09 — Pairing, Remote Control & Push

## September 5, 2026 — MVP scope amendment

iPhone attention/reply, one bounded Live Activity and a Watch-through-iPhone companion are MVP
requirements, not later polish. The initial WAN candidate is separately installed Tailscale using
the existing trusted-tunnel exception (§2.2); embedded VPN and the managed blind relay are deferred
alternatives. The chosen route must satisfy pinned Host/client authentication, encrypted transport,
revocation and replay requirements. Tailnet membership alone is not app authorization; the current
shared-owner-seed diagnostic bootstrap is not an accepted release pairing implementation.
The production Mac Settings composition MUST NOT offer owner-seed export as device setup.
Retained diagnostic exporters are not a fallback when independent pairing is unavailable.

APNS registration/delivery is independent from the gateway route. A notification service stores
push credentials/opaque handles with bounded authenticated delivery; it gains no execution or ledger
authority. Preserve §§6.1–6.3 payload privacy and ActivityKit exception. Alert delivery, silent wake,
Live Activity updates and Watch haptics are best effort/OS-controlled; pending attention is durable
and foreground state is fetched from Host. Test a physical locked phone and paired Watch, cellular,
duplicate/stale answer, denied notifications, Host offline, reconnect and per-device revocation.
No permanent background socket or direct Watch WAN route is required. Watch voice uses spec 12's
queued phone relay and provenance. Sharing infrastructure remains retained but off the MVP path.

This amendment governs the release scope described here; unchanged wire/security behavior below
remains binding. See [APP-PLAN](../APP-PLAN.md) and the dated REVIEW-LOG entry.

Defines user-present client pairing, pinned Host/client identity, local discovery, a blind
cross-network relay route, host presence, remote control, key rotation/revocation, APNS wake
handles, foreground reconnect, Watch-through-iPhone provenance, and the boundary with portable
Space sharing.

Remote control is not a second application protocol. A paired phone sends ordinary Spaceskit
frames to the same Host through an end-to-end encrypted route. Files, credentials, tools,
harnesses, shell, browser state, Grants, and execution remain on the Host machine. The relay is a
rendezvous and byte-forwarding service; it is not a Host, Worker, agent runtime, or source of
coordination truth.

Companions: spec 01 (handshake and session authentication), spec 02 (Host/Client identity), spec 03
(cursor resume), spec 06 (attention/Asks), spec 07 (Grants and signed user-presence assertions),
spec 11 (recipient-encrypted bundles), and spec 12 (voice/Watch capture).

---

## 1. Product goals and non-goals

### 1.1 Goals

1. Pair a fresh iPhone to a Mac Host by scanning one QR code and approving once on the Mac.
2. Reach the Host from LAN or cellular without exposing a public inbound Host listener.
3. Keep relay operators unable to recover application plaintext.
4. Preserve Host-side policy: remote prompts, approvals, shell, tools, and files obey the same
   Grants, Asks, leases, and OS permissions as local use.
5. Survive network changes and app suspension through ordinary reconnect + cursor replay.
6. Revoke one device and immediately deny its current sessions, queued requests, route tokens, and
   future access without rotating every other device.
7. Use push only as an opaque wake/attention signal; authoritative state is fetched from the Host.

### 1.2 Non-goals

- Relaying repository contents into a cloud execution environment.
- Treating a Spaces service account as sufficient Host authorization.
- Trust-on-first-use without user presence.
- Raw public `ws://`/`wss://` Host exposure as the reference path.
- Background iOS WebSockets as a correctness requirement.
- Direct Watch-to-Host networking in v1.
- Multi-user membership or external-agent join; identity fields remain forward-compatible.

---

## 2. Architecture

```text
                         managed control/relay plane
                     +-------------------------------+
Phone --outbound TLS--| account auth + rendezvous    |--outbound TLS-- Mac Host
       [E2E ciphertext| presence + opaque forwarding | E2E ciphertext]
                     +-------------------------------+
          |                                                      |
          +-- paired Client key                           pinned Host key
                                                               |
                                                        repos / Worker /
                                                        harnesses / tools
```

Both endpoints initiate outbound TLS connections. The Host does not require port forwarding,
public DNS, or an unauthenticated listener. TLS protects each hop; application encryption protects
the route end to end. A deployment MAY use a trusted tunnel instead of the managed relay if it
preserves the same Host identity, client authentication, and session semantics.

### 2.1 Control plane versus Host authority

The managed service MAY authenticate a Spaces account/workspace to list eligible Hosts and prevent
arbitrary relay abuse. That account relationship is a rendezvous convenience and administrative
gate only. A remote client becomes authorized to a Host only after the Host completes this spec's
pairing ceremony and registers its key as a revocable `Client`.

Compromise of the relay account MUST NOT yield application plaintext, Host signing keys, provider
credentials, or the ability to satisfy the Host's client-key proof.

### 2.2 Local and remote routes

- **Loopback:** spec 01's same-user peer-credential path; no product pairing dialog.
- **LAN direct:** paired, Host-pinned encrypted connection discovered locally; no relay required.
- **Blind relay:** paired, Host-pinned application channel forwarded by the managed service.
- **Advanced tunnel:** user-managed authenticated tunnel; supported only when it preserves pinned
  identity and non-loopback encryption.

Route changes do not create a new Client or Spaces session model. The socket reconnects, performs
spec 01 authentication, then resumes each stream from its cursor.

---

## 3. Identity, keys, and records

### 3.1 Host and Client identity

- `host_uid` survives restart/update/migration and changes only on factory reset (spec 02).
- The Host has an algorithm-agile signing identity. The Apple profile prefers Secure Enclave P-256;
  Ed25519 remains the portable signing baseline.
- A mobile installation generates its signing/approval key locally. Non-exportable Secure Enclave
  keys are preferred. Authentication, user-presence approval, Noise static encryption, bundle
  recipient encryption, and Watch provenance are distinct, purpose-tagged key roles; one key MUST
  NOT satisfy another role merely because its algorithm is compatible. The Host mints `client_uid`
  only when pairing is approved.
- Each Client record stores purpose-bound public keys, the bound `principal_uid` and human
  `participant_uid`, display/platform metadata, pairing transcript digest, created/last-seen
  timestamps, rotation lineage, and revocation tombstone. A newly paired controller is atomically
  bound to the approving Host's existing local-owner Principal and sole v1 human Participant; this
  is what lets its ordinary spec-01 handshake produce a human session. Client proof remains an
  additional device proof, not a second Principal.
- A Watch installation is also a `Client` (`clt_`) but is transport-dependent: its record names the
  paired iPhone Client and relationship generation. It has a purpose-tagged provenance key but no
  direct route/session authority in v1.

Before submitting a claim, the Apple client persists its newly generated authentication key in a
distinct device-only Keychain namespace bound to the ceremony uid and scanned Host uid/signing-key
fingerprint. Reopening the same ceremony reuses that exact key; a different Host pin with the same
ceremony uid is refused. Creation is insert-only, so failed or concurrent creation cannot erase the
winning record. The pending key exposes only a public key and signer to callers and conveys no
paired Client authority. An uncertain finalization response retains this key for reconciliation;
it MUST NOT overwrite or import the Mac owner bootstrap key. Secure Enclave P-256 is preferred
when available; an unavailable Secure Enclave permits the device-only Ed25519 fallback, while a
failed secure operation must not silently downgrade an existing/pending key.

The pending phone Noise static key is independently persisted in a distinct device-only Keychain
namespace, bound to the same ceremony uid and scanned Host uid/signing-key fingerprint. Pending
creation is insert-only and reloads the winning record on a concurrent duplicate; corrupt records
or changed Host pins refuse replacement. Reopening a pending ceremony reuses its key. Loading a
key for an existing binding never creates one. Callers receive the purpose-bound public declaration
and a native key-agreement operation, never private key bytes. This key alone conveys no paired
Client authority, and an uncertain finalization retains it for reconciliation. It uses §3.3's
X25519 suite and fingerprint, separately from authentication and approval keys.

### 3.2 PairingCeremony (`prc_`)

A `PairingCeremony` is an ephemeral Host-owned record used to bind a QR scan, both devices' keys,
the user's approval, and one-time token consumption. Completed/expired ceremonies retain only
bounded audit metadata and transcript hashes; raw tokens and ephemeral private keys are destroyed.

### 3.3 Application encryption

The remote route negotiates an application encryption suite independently of TLS. The mandatory
v1 portable suite is `Noise_XX_25519_ChaChaPoly_SHA256`. Static Noise keys are bound to Host/Client
signing identities by the approved pairing transcript. Future suites are negotiated by capability
and cannot silently downgrade an existing pairing.

The QR and approved transcript both carry `host_noise_static_key`, a `NOISE_STATIC`
purpose-bound declaration for the selected suite. The phone requires this declaration and compares
its complete canonical bytes between the scanned QR and transcript before finalizing. Its public
key is the Host static key presented by the later Noise handshake; `host_ephemeral_key` is not a
substitute. The Host persists the static private key in its protected key custody independently of
ephemeral ceremony material. The phone persists the approved Host static declaration with its
pairing pin. A missing or changed declaration is refused, never filled by trust on first use.
Static-key rotation requires a new approved binding; it cannot silently replace an existing pin.

For `NOISE_STATIC`, `suite_ref` is `Noise_XX_25519_ChaChaPoly_SHA256` and `public_key` is exactly
32 bytes in RFC 7748 X25519 format. Its fingerprint is SHA-256 over
`"spaces.v1/noise-static-key" || 0x00 || suite_ref || 0x00 || public_key`.
Recompute this suite-bound fingerprint before accepting either a Host or Client declaration.
The optional `BUNDLE_RECIPIENT` declaration uses spec 11's registered baseline HPKE suite and
existing bundle-recipient fingerprint definition unchanged. Unknown/reserved suites are refused.
Within a controller's declarations, distinct signing or encryption roles must not reuse the same public-key
bytes even if their purpose-bound fingerprints differ. These declaration checks do not replace
Noise's key-agreement validation or prove possession of an encryption private key.

After the Noise handshake, every Spaceskit frame is encrypted and authenticated before it enters
the relay. Session keys are ephemeral and not persisted. Replay/nonces follow the negotiated
suite. The relay may observe account/route identifiers, timing, connection state, and ciphertext
sizes; the product MUST document that metadata exposure and MUST NOT claim traffic-analysis
resistance.

### 3.4 Remote carrier and handshake order

The reference relay carrier is an outer TLS WebSocket whose application messages are opaque binary
Noise records. That outer WebSocket is a byte carrier, not the spec-01 application WebSocket and
does not negotiate `spaces.v1` with the relay. Ordering is:

1. Host and Client bind the same `route_session_ref` over the outer relay channel.
2. They exchange only Noise handshake records until `Noise_XX_25519_ChaChaPoly_SHA256` completes and
   both endpoints verify that the presented static key has the `NOISE_STATIC` purpose in the pinned
   pairing transcript.
3. The Host sends spec 01 `ServerHello` as the **first decrypted application record**. Each later
   Noise application record decrypts to exactly one complete spec-01 inner frame: either a UTF-8
   canonical proto-JSON `spaces.v1.Frame` or, after `transport.binary/1` negotiation, one registered
   binary frame with its bounded header. Inner frames are never split or coalesced across records.
4. The inner `ServerHello → ClientHello → Welcome` sequence and every later RPC/stream rule are
   exactly spec 01. Noise record counters provide carrier replay protection; spec-01 auth still
   proves Principal and Client keys and is never skipped.

The relay never sees inner frame boundaries after encryption beyond ciphertext record sizes, never
terminates Noise, and never exposes a Host, Worker, harness, Codex app-server, or provider listener.
LAN-direct uses the same Noise-record carrier without the relay hop; loopback retains spec 01's
ordinary local carrier.

The reference Apple proto-JSON channel limits each decrypted frame to 65,519 UTF-8 bytes, so the
16-byte AEAD tag fits the 65,535-byte Noise message bound. ServerHello and effective negotiation
MUST respect that carrier ceiling; the adapter rejects an expanded limit rather than silently
changing the advertised value. Its first decrypted frame MUST be ServerHello with the paired Host
uid and signing key. This text-frame adapter does not request `transport.binary/1`; future binary
support must preserve the same record ceiling and existing negotiation rules. Outbound writes are
serialized to preserve cipher nonce order; bounded queue exhaustion or malformed/inconsistent
records close the channel. Closing releases queued writes and discards the encryption session.

The reference phone handshake sends and accepts empty Noise handshake payloads only. Its three
XX records must complete within ten seconds; cancellation, timeout or any handshake refusal closes
the outer transport and discards that Noise session. Reconnection creates a fresh session and
repeats ordinary spec01 authentication. The handshake helper owns cleanup from invocation onward,
including failure to construct the inner frame channel. It does not infer route authorization
from possession of a pairing receipt.

The reference phone outer transport accepts only an explicit `wss` URL with a hostname and path,
without URL credentials, query or fragment. It uses system TLS trust and hostname validation,
refuses redirects and HTTP/client-certificate authentication, and uses an ephemeral session without
shared cookies, credential storage or caches. The WebSocket receive budget is set to 65,535 bytes
before opening. Text messages, oversize records, cancellation and transport errors are terminal.
It sends no spec01 WebSocket subprotocol. Endpoint selection and per-Client admission remain
separate responsibilities; this transport is not itself a public route contract.

The reference native Host custody registry is scoped to one authenticated Host runtime launch.
It loads the retained Host static credential without provisioning, and retains at most 32 Noise
sessions. Native handles are nonzero monotonically allocated u64 values, never reused within a
launch; they are private bridge handles, not protocol resource identities. Opening a responder
requires Host uid, Client uid, the registered Client static public key, explicit prologue (at most
4,096 bytes), and the first empty-payload XX record (32 bytes). It returns the second XX record
(96 bytes). Finishing consumes the third record (64 bytes), validates its empty payload and the
registered Client static pin, and only then permits encrypt/decrypt. Handshake custody expires
after ten monotonic seconds. Unknown/closed handles have no authority. Overlapping operations
on a handle or any record/state failure discard that handle; closure discards state before any
awaited cleanup and cannot return later successful output for a removed handle. Launch closure
closes all handles and refuses new opens. Session/static private bytes and raw DH results never
cross the native bridge. Host route admission, matching inner Client authentication, revocation
and outer socket closure remain required in addition to this registry.

#### 3.4.1 Reference direct application route

The separate-Tailscale deployment uses the configured HTTPS origin from §3.5, with scheme `wss`
and exact path `/connection/<client_uid>/noise`. It accepts only a WebSocket GET upgrade, no
query/fragment, credentials, browser Origin or application subprotocol. Client uid is an existing
typed `clt` identity. Before upgrade the Host loads that Client's active validated pairing record;
missing/revoked records are refused. The URL is routing context, not authentication authority.

Both peers construct the identical Noise prologue by concatenating UTF-8
`spaces.v1/noise-direct/1` plus one NUL byte, the 37 ASCII Host-uid bytes, the 36 ASCII Client-uid
bytes, and the 32 raw pairing transcript digest bytes. No length prefixes or additional delimiters
are used because these fields have fixed lengths. The Host uses its registered Client record's
digest; the phone computes the digest from its verified binding transcript. The prologue is not
accepted from network input. Each connection creates fresh Noise ephemeral material. This direct
profile has no relay route token or new route-resource identity.

After XX establishes, the Host rechecks Client admission, creates the ordinary non-loopback
spec01 session, and sends its ServerHello inside Noise. Its per-connection max_frame_bytes is
the smaller of the Host offer and 65,519, without altering other connections' offers. The inner
ClientHello MUST authenticate the same Client uid selected by the route, and cannot request
binary transport in this proto-JSON profile. Existing Principal/Client proofs and authorization
remain mandatory. Revocation or trust invalidation closes both inner session and outer connection
and retires native Noise custody. Native/runtime shutdown does the same. The listener must bound
pending handshakes, active sockets, message queues and upgrade attempts before durable work; no
application endpoint is enabled until these admission, custody and inner-session paths compose.
The reference listener admits at most eight pending upgrades and 32 total reserved/active sockets,
with 120 upgrade attempts per monotonic minute. Upgrade reservations expire after ten seconds;
opened sockets have the independent ten-second Noise handshake deadline. Each carrier admits at
most 32 queued/in-flight records and 32 × 65,535 queued bytes, with the same bound on socket
backpressure. Exhaustion closes the affected carrier rather than dropping a record. Abandoned
upgrade reservations are released on timeout, socket closure or listener shutdown.

### 3.5 MVP trusted-tunnel pairing carrier

For the separate-Tailscale MVP, pre-auth pairing MAY use a dedicated HTTPS origin reachable over
the configured trusted tunnel. This is a deployment profile of PairingClaimService, not an ordinary
Host RPC endpoint or a requirement to build the deferred managed relay. The origin is explicitly
configured and validated separately from the QR; `relay_ref` is not interpreted as a URL. The
client requires system-trusted TLS with hostname verification and refuses redirects, URL credentials,
query/fragment or non-root base paths. Tailnet reachability does not replace token/key proofs,
QR Host identity, local Mac approval, transcript verification, revocation or receipt recovery.

The reference profile POSTs the generated SubmitPairingClaimRequest to `/pairing/claim` and
FinalizePairingRequest to `/pairing/finalize`, with standard protobuf JSON, `application/json`, and
no new handwritten envelope. Requests are bounded to 32 KiB and 4 KiB respectively; HTTP 200 JSON
responses are bounded while reading to 64 KiB and 32 KiB respectively. The protobuf-aware decoder
rejects unknown fields/malformed input. The phone uses an ephemeral session without shared cookies,
credential storage or caches, a ten-second request/resource timeout and task cancellation. It does
not follow redirects, forward credentials to another origin, or automatically retry POSTs in app
code. Host admission still applies its own limits and exact-request recovery. Non-200 results are
transport refusals and never terminal authority to delete pending custody.

The reference deployment reads optional `pairing-https.v1.json` in its protected Host runtime
directory, with exactly `version:1`, `address`, `port`, and `origin`. TLS material uses fixed sibling
files `pairing-https.crt` and `pairing-https.key`; configuration never supplies file paths. All three
files are regular, current-user-owned, mode 0600, single-link files opened without following symlinks
and bounded while reading (configuration 4 KiB, certificate 64 KiB, private key 16 KiB). Their parent
runtime directory must be current-user-owned, mode 0700 and opened without following symlinks. Missing config
means disabled. Malformed config or unusable certificates leave pairing unavailable without stopping
the coordination Host. Address must be a currently assigned non-loopback Tailscale-range IP
(192.0.2.11/10 or fd7a:115c:a1e0::/48), never a wildcard. Port is explicit, 1..65535, and must match
the HTTPS origin's effective port. The certificate must be currently valid, match the origin
hostname and supplied private key. Phone trust validation remains mandatory; local loading alone
is not evidence of a trusted phone connection. No certificate issuance or Tailscale activation is
implicit. The pairing handler owns only claim/finalize; the listener may additionally compose
the authenticated application route in §3.4.1. It derives a bounded channel reference from
the actual socket peer address (stable across source-port changes), and stops active connections when native runtime custody stops. Native
Begin refuses while the configured listener is not running.

The Host-side HTTPS listener must bind only the explicitly configured tunnel interface/origin,
remain disabled until native Begin/approval lifecycle and certificate custody are composed, and
route only these two pre-auth pairing operations to the existing durable admission/finalization boundary.
Its channel identities and aggregate limits are transport-owned, never request-supplied. The
reference handler admits at most eight concurrent requests and 120 attempts per monotonic minute
across both paths, before parsing. Body reading has a five-second deadline, at most one chunk per byte of its configured maximum
(32768 claim /4096 finalization chunks, including empty chunks), and observes disconnect cancellation; no abandoned read may subsequently enter durable dispatch. Only POST with JSON and
no content encoding is admitted at the exact configured origin/path. Browser Origin headers are
refused; no browser CORS route is exposed. Malformed input and durable refusals return an empty
HTTP 400 without internal error text or winning-claim metadata, with no-store response headers.
Oversize requests return 413 and exhausted carrier admission returns 429. These aggregate limits
supplement, rather than replace, the durable initial/invalid and exact-retry budgets in §4.5. This
profile does not weaken the later Noise plus spec01 application handshake (§3.4), expose Worker
listeners, or claim phone pairing is implemented by the carrier alone.
The reference native runtime owns the Begin registry used by HTTP admission; a request cannot
supply or replace that registry. Each claim resolves live Begin custody in the durable admission
transaction, including exact polling retries. The response projects the stored ceremony/transcript,
never token hashes or caller-supplied metadata; only approved records include the Host approval
signature. Native closure/stop therefore prevents further claim polling. Finalization delegates to
the existing durable finalization/recovery boundary without requiring a new Begin for an already
consumed receipt. A stopped/unstarted runtime refuses both routes even through a previously created
handler. Creating a handler is not listener activation or a capability advertisement.

---

## 4. Pairing ceremony

### 4.1 QR payload

The Mac Host creates at least 128 bits of random one-time token entropy and an ephemeral keypair.
The QR encodes a universal/deep link carrying:

The reference app link is `spaceskit://pair#<payload>`, where payload is unpadded base64url of
UTF-8 generated protobuf JSON for `PairingQrPayload`. The entire link is at most 4096 UTF-8 bytes;
its scheme/host are exact, with no user info, port, path or query. Decoding rejects non-base64url,
noncanonical base64url, malformed JSON and every payload rejected by `validatePairingQr` before
creating phone keys or making network requests. The fragment is ephemeral display/import material,
never logged or copied automatically. The HTTPS origin is still configured separately (§3.4);
this link does not select a server URL. The platform camera/link entry point must use this decoder.
Mac initiation authenticates its protected local endpoint, matches the selected Host UID and reads
current pairing health before opening native Begin; native Begin rechecks listener readiness.

Phone onboarding retains one active setup record in its app-private, device-only data-protection
Keychain before creating claim keys. The bounded record contains the exact pairing link, its
validated import time, separately entered HTTPS origin, and fixed display/platform metadata.
Loading revalidates the link at its recorded import time only to recover its identity; a new claim
still validates expiry against current time. The record supplies no approval authority. A different
setup cannot silently replace it, and dismissal never deletes pending keys or recovery evidence.
An explicit Start Again action first archives the exact validated active setup under its ceremony
UID in the same protected Keychain service, verifies that archive, and only then removes the active
pointer. It never deletes claim, authentication, Noise, finalization or binding records. Archive
failure leaves the current setup intact. The UI explains that pairing starts again with a new Mac
code; an ordinary retry uses the retained active record instead.
Each explicit Continue first checks for an exact persisted finalization request: true absence may
continue the claim path, while corrupt/unavailable custody must refuse. Existing finalization may
recover after expiry without re-signing or creating keys. Success is shown only after the binding
store commits its verified receipt. The subsequent application connection still requires Noise.
On relaunch, a committed binding is resolved locally from the retained setup and exact finalization
transcript; no network finalization is required to restore it. Only absent custody is pending;
corrupt or mismatched evidence refuses restoration. The production phone root adopts an independent
credential runtime over the direct Noise route and never falls back to the diagnostic owner seed.
Replacing or archiving the active pairing retires the previous runtime, including pending scene
transitions, so a discarded connection cannot restart in the background.

```proto
message PairingQrPayload {
  uint32 format_version = 1;
  string pairing_ceremony_uid = 2;
  string host_uid = 3;
  string host_display_name = 4;
  PublicSigningKey host_signing_key = 5;
  bytes host_ephemeral_key = 6;
  bytes nonce = 7;
  bytes claim_token = 8;
  optional string relay_ref = 9;
  google.protobuf.Timestamp expires_at = 10;
  PurposeBoundEncryptionKey host_noise_static_key = 11;
}

message PairingTranscript {
  uint32 format_version = 1;
  uint32 protocol_revision = 2;
  string pairing_ceremony_uid = 3;
  string host_uid = 4;
  string client_uid = 5;
  string principal_uid = 6;
  string participant_uid = 7;
  PublicSigningKey host_signing_key = 8;
  repeated PurposeBoundSigningKey client_signing_keys = 9;
  repeated PurposeBoundEncryptionKey client_encryption_keys = 10;
  bytes host_ephemeral_key = 11;
  bytes client_ephemeral_key = 12;
  bytes host_nonce = 13;
  bytes client_nonce = 14;
  optional string relay_ref = 15;
  optional string account_ref = 16;
  optional string workspace_ref = 17;
  string client_display_name = 18;
  string client_platform_ref = 19;
  google.protobuf.Timestamp created_at = 20;
  google.protobuf.Timestamp expires_at = 21;
  string encryption_suite_ref = 22;
  string approval_method_ref = 23;
  bytes user_presence_challenge_sha256 = 24;
  PurposeBoundEncryptionKey host_noise_static_key = 25;
}
```

The QR contains no long-lived bearer credential, provider credential, repository path, or account
refresh token. The claim token is single-use, expires within ten minutes by default, is stored
hashed by the rendezvous service, and is rate-limited. A manually typed fallback MUST retain at
least 128 bits through a secure transfer mechanism; a low-entropy human code alone is not adequate
for internet pairing unless it merely locates a separately authenticated high-entropy flow and is
strictly rate-limited.

Before generating pending keys, the reference phone validates the decoded QR without performing
network activity. It accepts format 1, typed ceremony/Host uids, a non-whitespace control-free Host name
of at most 256 UTF-8 bytes, a supported valid Host signing key, 32-byte ephemeral key and nonce,
and a claim token of 16–1024 bytes. The expiry must be a valid protobuf Timestamp, strictly later
than the phone's current time and no more than ten minutes ahead. It requires §3.3's exact Host
Noise declaration and recomputed fingerprint, rejects reuse of raw signing/Noise public bytes,
and rejects unknown fields at every nested level. A validated QR supplies the canonical Host
signing-key fingerprint for pending key custody. Validation is not proof of Host approval and
does not authorize a remote connection; URI parsing and approved transcript verification remain
separate boundaries.

The reference phone persists a complete signed pending claim before making it available for
submission. Its device-only Keychain record binds the exact scanned QR, display/platform metadata,
phone nonce, distinct phone ephemeral key and purpose-bound device declarations. Concurrent initial
creation uses insert-only winner selection. Reopening or retrying returns the exact stored request,
including its signatures; it never regenerates a nonce or re-signs an accepted claim. Explicit
reload verifies the separate authentication and Noise keys still exist and match, without creating
replacements. Corrupt records, changed input and expired ceremonies are refused. Initial preparation
supports the required authentication/Noise roles; optional approval keys require separate future
composition and are not advertised by this path. Terminal cleanup must erase the raw claim token
and ephemeral material after verified completion/expiry; uncertain finalization instead retains the
pending state for reconciliation. Pending storage alone grants no paired authority.

### 4.2 Ceremony steps

1. **Begin on Host:** a locally authenticated/user-present Mac action creates the ceremony,
   registers the one-time claim with the rendezvous service, and displays the QR.
2. **Claim on phone:** scanning opens Spaces, verifies expiry/format, authenticates the optional
   service account/workspace, generates/loads distinct purpose-tagged phone keys, and calls the
   pre-auth `SubmitPairingClaim` operation with the claim, display/platform metadata, keys, and
   proof-of-possession signatures.
3. **Present on Host:** the Host receives the pending claim through its outbound relay connection,
   mints the tentative `client_uid`, and displays the phone name, platform, account hint when
   present, and a short authentication string derived from the full proposed transcript.
4. **Approve with Mac user presence:** Touch ID/device-owner authentication or an equivalent local
   ceremony produces a `LocalHostUserPresenceProof` over the exact transcript. This proof is
   Host-local and is distinct from spec 07's already-paired remote assertion. A remote approval is
   forbidden for a new controller. `ApprovePairing` advances only to `APPROVED`; no Client exists
   yet.
5. **Phone finalize:** the phone verifies the Host approval, signs the exact approved transcript
   with its purpose-tagged authentication key, and calls pre-auth `FinalizePairing`.
   While waiting, it retrieves current state by repeating its exact accepted `SubmitPairingClaim`
   request. The response includes the full transcript and, after approval, the Host approval
   signature defined below. No ordinary authenticated Host RPC is exposed for this polling.
6. **Bind and register atomically:** the Host verifies the phone signature and requires successful
   verification of every signing-key proof at immutable claim admission,
   countersigns, then in one transaction persists the Client, binds it to the existing local-owner
   Principal and human Participant, adds the authentication key to that Principal's trusted key set
   with Client provenance, records the transcript/signatures, marks the ceremony `CONSUMED`, and
   consumes the claim token. Any failure creates none of those facts. The response carries the Host
   countersignature so the phone pins Host identity.
7. **Erase:** raw claim token and ephemeral private keys are destroyed. Claim-token reuse returns
   `PAIRING_TOKEN_REPLAYED`.
8. **Connect:** the phone establishes the application-encrypted route, performs the ordinary spec
   01 handshake with client proof, and receives a normal session.

An authenticated local native Begin request may perform initial Host Noise provisioning before
entering the Begin controller. This is allowed only when no Client (including revoked Clients),
no durable pairing history and no previous provisioning attempt exist. The Host commits an
insert-only attempt marker for its durable Host UID before asking native custody to create the
key. It records the public declaration only after creation and a matching load. Subsequent requests
load and compare that pin; missing/corrupt/mismatched keys refuse pairing. An interrupted attempt
without a committed pin requires explicit recovery and never retries creation automatically.
Provisioning grants no Client authority and does not bypass Begin presence or transcript approval.

The reference Begin controller retains at most 128 live in-memory entries and reserves capacity
before native custody/challenge work. It derives Host and owner identity from durable Host state,
loads the already-provisioned static Noise key, and never silently creates one after a failed load.
TTL is positive and at most ten minutes; invalid time or rollback refuses new authority. It returns
the token-bearing QR only for local display and retains a token-cleared QR plus token digest for
claim admission. Cancellation, expiry and shutdown remove its ephemeral private-key reference and
admission context and request native challenge cancellation. Lost controller state is not restored
from a previously displayed QR. These bounds do not substitute for authenticated native Begin
presence or the durable cancellation rules below.
Native challenge issuance may be asynchronous while user presence is evaluated. The Host reserves
Begin capacity before awaiting it, holds no database transaction across the await, and rechecks
expiry, exact entry identity and unchanged durable Host/owner/signing identity before minting or
returning the token. Unavailable identity refuses issuance. A closure/cancellation during
that await removes the entry; a late successful native result cannot restore it or return a QR.
The native connection's presence-and-issue entry point permits at most one in-flight Begin,
awaits its trusted native authenticator outside its lock, and issues only after rechecking closure,
task cancellation and challenge expiry. It retains no reusable prepared-presence Boolean. Failed,
cancelled or late authentication creates no issued challenge. This entry point still requires the
production listener to supply native LocalAuthentication and its timeout/cancellation handling;
an injected callback in a test does not prove user presence. The reference Begin authenticator
uses a fresh LAContext and device-owner authentication with a fixed, localized pairing reason and
no authentication reuse. Each evaluation has a thirty-second deadline; cancellation and every
terminal outcome invalidate that context. Completion is exactly once, including cancellation before
continuation installation and callbacks arriving after invalidation. Concurrent evaluations cannot
share or overwrite contexts. This is Begin presence only; transcript approval still requires its
separate exact-transcript Secure Enclave signature.

The reference signed Mac initiation service is `dev.spaceskit.Spaces.host-agent.pairing`,
owned by HostAgent and looked up only by the Mac app. Its XPC request contains exactly method
string `beginPairing` and unsigned `ttl_ms` (1..600,000). It verifies the exact Mac signing
identifier and HostAgent's nonempty signing team through XPC requirements installed on both the
listener and every accepted session (sessions do not inherit listener requirements). XPC verifies
every delivered message. SecCodeCreateWithXPCMessage additionally confirms message provenance;
filesystem-based peer-bundle inspection is not needed. On the first verified message, the native
service creates a 32-byte random connection nonce. The peer digest is SHA-256 of the NUL-terminated
`spaces.v1/pairing-native-peer`, exact Mac identifier and team strings, followed by that nonce.
The digest stays fixed for that connection and is not reused across connections. No PID,
caller-authored identity, path or unverified admission Boolean is used.
Each transport connection has one pending request; native request handles bind a later reply to
that exact connection/request. Success carries Boolean `success=true` and bounded proto-JSON `qr`
data; refusal carries only `success=false`. This Boolean reports delivery outcome, not reusable
user-presence authority. Failure/disconnect cancels the connection's inbox authority. The serial
listener never blocks for authentication or Host responses. Stop invalidates transport immediately,
then closes peers and releases callback context after queued work; late replies are discarded.
Approval-key generation is deferred until a verified Begin request and runs off the listener queue.
Failure returns refusal without removing the listener. Peer closure or stop before generation
finishes prevents subsequent inbox registration; successful generation is reused for that HostAgent
lifetime only.

The native Begin inbox retains at most sixteen connection records, including closed records
awaiting Host acknowledgement. Its nonzero private handles are never reused within the inbox
lifetime. One Begin request per connection may wait for issuance/delivery; issue atomically
consumes its repeated-delivery eligibility before authentication. Disconnect closes native
challenge authority and cancels pending authentication, retains a closure event, and refuses a
late issue result or QR delivery. The Host acknowledges closure only after its required durable
cancellation succeeds. The reference controller conservatively closes the entire connection on
Begin timeout or authentication failure; this also cancels any older approval on that connection.
The local request deadline is sixty seconds. Successful QR delivery consumes the exact issued
request under the inbox lock, with the reply invoked outside the lock. Closure ordered after that
consume does not retroactively retract an accepted reply; transport send failure must close the
connection. Whole-bridge teardown closes every record and discards the inbox, relying on Host
teardown/restart cancellation rather than replaying records into a new bridge lifetime. These
in-process rules do not authenticate a caller or allocate new private bridge operations.

The native Host runtime polls the dedicated pairing control lane without awaiting individual
Begin work. It pins each connection's reported peer digest/approval key, deduplicates repeated
request handles and resolves Host Begin custody using that exact native authority. Native closure
revokes it and completes durable cancellation before closure acknowledgement. Bridge shutdown or
protocol failure erases all volatile Begin custody. Native authentication refusal closes only the
corresponding connection; failed durable cancellation or malformed transport fails the runtime.
This polling composition does not expose pre-auth claim or public approval routes.

The internal Host admission composition resolves current Begin custody inside the same immediate
transaction that inserts the accepted claim and rechecks it before commit. A saved context cannot
stand in for a live controller entry. Live accepted-claim retries also require that entry; consumed
token replay classification remains available after ephemeral custody is erased. Admission failures
roll back the insertion and do not cancel an existing winning claim. Native-controller cancellation erases Begin authority first, then terminates an awaiting/approved
record in its own immediate transaction. Unknown and terminal ceremonies are idempotent; consumed
Client trust and audit are unchanged. Pairing entry points refuse reentrant calls during cancellation.
If the durable transition fails, the security store closes before returning refusal; runtime must
handle that as unavailable authority and use normal restart recovery, never continue finalization
through the failed instance. The reference security store emits a one-shot process-local closure
notification; the native conversation runtime uses its existing fatal-failure/endpoint-withdrawal
path and refuses startup after authority loss. Normal runtime teardown unsubscribes before closing
security. A cancellation cannot claim success inside another mutation transaction.

### 4.3 Canonical transcript

The signed transcript is spec 01 §4.1.1 Spaces Canonical Proto Encoding v1 of the complete
`PairingTranscript` message defined in §8. Unknown fields and alternate serializations are rejected.
The transcript includes:

- protocol and ceremony format revisions;
- pairing ceremony uid, Host uid, newly minted Client uid, bound Principal uid, and human
  Participant uid;
- Host and Client public keys, algorithms, and exact key purposes (authentication, approval,
  Noise-static, bundle-recipient where registered); key-purpose reuse is rejected;
- both ephemeral keys and nonces;
- relay/account/workspace refs when used;
- display/platform metadata shown to the user;
- creation/expiry timestamps and the selected encryption suite;
- approval method and fresh user-presence challenge digest.

Both devices sign the transcript. The Host stores the digest and signatures. A field change after
display invalidates approval. A transferable `biometrics_succeeded` Boolean is never accepted.

### 4.4 Pairing state machine

```text
CREATED -> CLAIMED -> AWAITING_HOST_APPROVAL -> APPROVED -> CLIENT_SIGNED -> CONSUMED
    |          |                 |                  |              |
    +--------> EXPIRED <---------+------------------+--------------+
               REJECTED / CANCELLED are terminal
```

State transitions are atomic, idempotent by ceremony uid, and audited. Only one claim may win. A
second claimant fails without disclosing whether the first device was approved.

### 4.5 Claimant transcript retrieval and approval evidence

`SubmitPairingClaimResponse.transcript` carries the exact proposed `PairingTranscript` after a
claim is accepted. `GetPairingResponse.transcript` exposes that same value to the authenticated
Host-local UI. The Host creates the presence challenge before constructing this transcript;
`user_presence_challenge_sha256` is SHA-256 of that nonce, not the later approval digest. The
challenge nonce is delivered only through the authenticated Host/UI presence ceremony. Creation
of a new challenge, changed approval method or any other transcript field requires a new ceremony;
the Host MUST NOT silently rewrite a transcript already shown to either device.

The reference HostAgent retains at most 128 local challenge entries, with a maximum ten-minute
lifetime bounded by the ceremony expiry. Each binds the authenticated UI peer and, once known,
one transcript digest. An exact repeated bind is idempotent; a different digest or peer cannot
replace or consume it. Consumption or cancellation erases nonce/transcript/peer material and
retains only a replay marker until expiry; live entries are not evicted to make room. Clock
rollback refuses issuance, binding and consumption. Local cancellation remains possible with an
invalid clock because it only removes authority. Restart loses this ephemeral state, so the controller must
cancel affected ceremonies rather than reconstruct a challenge for an existing transcript.
The reference connection controller owns only the ceremonies issued through that connection,
including each challenge's nonce digest. Matching signed-app identity across two connections does
not share this ownership. Binding, attestation and cancellation compare the owned challenge digest
atomically in the challenge store, so an expired UID reused for a fresh challenge cannot give an
old connection authority. Connection close cancels its challenges without holding a lock across
user-presence signing; a late attestation is refused. This controller still requires a listener to
supply authenticated peer identity, enforce Begin presence and propagate durable cancellation.
For transcript display, that same native connection retains one immutable full transcript per
owned challenge. It derives the canonical digest itself, checks the transcript's challenge digest
and expiry against the owned Begin, and binds that digest before making the transcript available.
Native issue expiry is integer milliseconds: transcript expiry must match that exact value and
contain no sub-millisecond component; a floating-point Date comparison alone is insufficient.
Exact retransmission is idempotent; changed content cannot replace the display record. Reads
recheck challenge liveness, and cancellation, successful attestation or connection closure removes
its display record. This local custody does not authenticate incoming IPC or replace Host claim
validation; the authenticated delivery/UI route must use it before requesting approval.
On receipt of native connection closure, the Host invalidates the exact connection authority and
erases all of its volatile Begin entries before invoking any cancellation callback or durable
transition. Reentrant Begin through that authority is refused; another connection's entries remain
independent. Durable awaiting/approved records are then cancelled through the existing termination
path; a durable failure closes the security store. An already-closed store must not prevent volatile
authority erasure. This ordering starts when the Host receives closure; it does not pretend that a
native disconnect synchronously mutates another process. Native IPC still must define and enforce
its liveness/closure delivery before public pairing admission is enabled.

The challenge lifetime is not the proof's approval freshness window. A failure after native
challenge consumption must not restore it; the controller requires a new ceremony. These local
state rules do not substitute for signed-peer verification, user presence or durable approval.
Native attestation reserves the bound challenge before starting user-presence signing and does
not hold the challenge-state lock during the prompt. Only one signing attempt per challenge may
be in flight. The native controller derives nonce and proof times from that stored challenge;
the UI does not choose them. It returns a proof only after a successful single-use consume that
rechecks the proof deadline. Cancellation, signing failure or a failed final check erases the
reserved authority; a late signature cannot restore it. This result gate does not establish a
hard timeout for the platform signing call. The signed IPC route must independently handle
disconnect/deadline and service lifetime without blocking its control queue on that call.
On reference Host security-store activation, after exclusive ownership and stored-state validation,
one transaction cancels all retained awaiting/approved ceremonies and clears their transcripts.
Their digests and signature audit fields remain; consumed Client bindings and other terminal
records remain untouched. A recovery failure rolls back the transaction and prevents startup.
Runtime restart therefore requires a new ceremony even if the phone retains a valid old signature.

Before `CONSUMED` and before expiry, an exact repeat of the accepted claim returns its current
ceremony and unchanged transcript. Equality covers the complete canonical request, including key
proofs; a different request cannot replace the winning claim. Invalid tokens or changed claims
receive a generic refusal with no winning-claim metadata. Polling is bounded and rate-limited;
it does not extend expiry, create additional claims, or invoke ordinary Host RPCs. Consumed tokens
remain replay errors as specified in §4.2; this polling permission does not resurrect them.
Retry equality is equality of Spaces Canonical Proto Encoding v1 of the decoded request, including
repeated-field order and optional presence; unknown fields are rejected. Store and compare its
SHA-256 digest and the token hash using constant-time comparisons. Unknown ceremonies, invalid
tokens and mismatched claims return the same public refusal. Invalid attempts remain rate-limited
separately from authenticated exact retries and MUST NOT cancel or rewrite an accepted ceremony.

**Lost finalization response.** FinalizePairing has a separate read-only recovery rule; it does not
reuse the claim token. Successful finalization atomically stores a bounded canonical response receipt
and SHA-256 of the complete canonical FinalizePairingRequest alongside Client registration and
ceremony consumption. A byte-equivalent canonical request may retrieve that same response after
consumption, expiry or restart, provided the original Client still exists with its exact original
binding and is unrevoked. Verify the retained request digest, transcript digest, phone signature,
Host countersignature and current Host signing identity. Recovery performs no writes, registration,
token consumption, trust renewal or expiry extension. Any changed request, changed/rotated/revoked
Client binding, missing receipt or invalid receipt receives generic finalization refusal. Consumed
SubmitPairingClaim remains a replay error. Older consumed records without receipts cannot recover;
the Host MUST NOT reconstruct a purported original response from mutable current Client state.
Receipts retain only public completion data and signatures, never tokens or ephemeral private keys;
their canonical response is at most 16 KiB. Stored-state validation checks receipt/consumption linkage.

The reference Host admission profile uses separate fixed one-minute budgets: 16 initial/invalid
attempts per transport-owned channel identity and 60 verified exact retries per ceremony. Each
lane retains at most 128 live budget entries and refuses new identities at capacity without
evicting active limits. A monotonic process clock controls these budgets; they neither extend
ceremony expiry nor persist across Host restart. The carrier still bounds input before decoding
and applies aggregate admission limits; these local budgets are not a substitute for those limits.
Retry classification requires both stored token and complete-claim digest equality before using
the retry lane. None of these limits authorizes a request or cancels a winning claim.

After local presence approves the exact transcript, the Host returns `host_approval_signature`:
the QR-pinned Host signing key signs
`"spaces.v1/pairing-host-approval" || 0x00 || SHA-256(canonical PairingTranscript)`.
`ApprovePairingRequest.displayed_transcript_sha256` MUST equal the digest of the single stored
transcript returned to both the claimant and Host UI; otherwise the Host refuses approval.
The signature is absent before approval and conveys no Client/session authority by itself. It is
distinct from `PairingCeremony.host_transcript_signature`, which remains the final countersignature
binding the phone's transcript signature. The phone checks the transcript against its scanned QR
and exact claim (including `pairing_ceremony_uid`, `host_uid`, public keys, nonces, ephemeral keys,
metadata, expiry and Host Noise static declaration), supported revision/suite, and this Host
signature before signing `FinalizePairing`. A digest without the full
transcript is insufficient. This response adds no bearer credential or private key.

The reference phone bounds the canonical transcript to 16 KiB and accepts revision 1 with the
registered native local-authentication approval method. It requires valid typed Client/Principal/
Participant uids, a 32-byte presence challenge digest and a creation time no later than its current
time and before the matched expiry. Relay optional presence/value must equal the QR. Account and
workspace optional presence/value must equal independently authenticated service context; the
direct profile expects both absent. Expected context must never be copied from the response being
verified. Approval verification returns immutable client-signing material, not Client authority;
finalization still rechecks expiry and persists its exact signed request before submission.

The reference phone keeps the verified transcript, Host approval signature and exact signed
FinalizePairingRequest in a separate insert-only device-only Keychain record before submission.
Preparing a new finalization requires an unexpired verified approval and matching existing device
keys; it must not provision replacements. Concurrent preparation reloads the stored winner.
Recovery reload verifies the pinned Host, both signatures, transcript digest and surviving device
keys, and may return that already-signed request after expiry without signing again. This permits
the Host's read-only receipt recovery, not a new expired pairing. A changed transcript, missing
record or corrupt/key-mismatched record refuses. This finalization record contains no claim token
or ephemeral private key and alone does not establish a paired Client.

Before accepting a completion receipt, the phone checks the original Host countersignature over
the transcript digest and its exact persisted final signature. The returned Client's identity,
Principal/Participant binding, platform/kind, display name, key declarations and transcript digest
must equal the signed transcript. Initial mutable/revoked/Watch-relay fields must be absent. Its
paired-at timestamp must be valid and within the ceremony window; it is receipt metadata, not
additional signed authority. Unknown fields refuse. Verified receipt data must be persisted as the
paired binding before opening a route or deleting pending token/ephemeral material.
The device-only paired-binding record references the retained finalization evidence rather than
copying its transcript or private keys. Insert and verified reload precede pending-claim deletion;
reload verifies both finalization signatures, device-key custody and the completion receipt.
Cleanup is idempotent and bound to that committed ceremony, Host pin and exact claim/transcript
fields. Expiry does not prevent cleanup of verified completion, but a local expiry clock alone is
not terminal evidence. Failed binding persistence or mismatched/corrupt pending custody preserves
pending material; cleanup failure leaves the committed binding available for retry. Authentication,
Noise keys and public finalization evidence remain retained.
The reference phone coordinator performs one explicit claim/poll attempt at a time and has no
background polling loop. It persists the claim before submission, treats awaiting status as
untrusted progress only, verifies approval against the QR and pending claim, persists the exact
final signature before sending it, then verifies and stores completion. A separate recovery entry
point sends only the persisted finalization request, including after expiry; it never replays a
consumed claim token. Cancellation/transport failure retains reconciliation evidence, and concurrent
attempts on a coordinator refuse. The concrete rendezvous adapter must supply authenticated service
context, bounded decoding/deadlines and cancellation; this coordinator does not enable ordinary
Host RPCs or supply a remote session by itself.

---

## 5. Remote presence and routing

### 5.1 Host registration

When Remote is enabled, the Host maintains one outbound authenticated relay connection and
publishes a bounded presence record:

- `host_uid`, display name, compatible protocol revision range;
- online/last-seen state and coarse platform/version compatibility;
- whether new pairing is currently allowed;
- opaque route handle and expiry.

Repository names, paths, Space titles, task contents, installed tools, account emails, and provider
credentials MUST NOT enter relay presence.

Presence expires unless refreshed. If the app closes, the host sleeps, loses network, or disables
Remote, the service reports the Host offline and refuses new route tokens.

### 5.2 Route authorization

To connect, an already paired client requests a short-lived route token scoped to exactly
`(host_uid, client_uid, route_session_ref)`. The service checks account/workspace policy and the
current relay pairing record; the Host still checks Client key proof and local revocation.

Route tokens are audience-bound, expire quickly, are replay-protected, and authorize only opaque
byte forwarding. They do not authorize a Spaceskit RPC. The application channel must finish Noise
and spec 01 authentication before any request is accepted.

### 5.3 Remote session behavior

- Phone prompts, follow-ups, steering, cancellation, and Ask answers are ordinary Spaceskit RPCs.
- Files, shell, tools, harnesses, provider credentials, browser sessions, and Computer Use-style
  effects remain on the Host/Worker and are never copied to the phone by default.
- Diffs, terminal output, screenshots, artifacts, and results are fetched/streamed only under the
  same grants as local access.
- Host sleep/offline ends live access. The client shows deterministic `OFFLINE`, `RELAY_UNAVAILABLE`,
  `PAIRING_REVOKED`, `AUTH_REQUIRED`, and `VERSION_INCOMPATIBLE` states.
- The relay MUST NOT queue arbitrary command frames while the Host is offline. Durable user capture
  uses idempotent, explicitly bounded client outbox semantics; high-risk approvals and expiring
  commands are never replayed after their validity window.

### 5.4 Reconnect and event recovery

Transport sessions die with sockets. On reconnect:

1. obtain a fresh route token;
2. re-establish Noise and spec 01 authentication;
3. batch-subscribe to required streams with `resume_from_seq = cursor + 1`;
4. use spec 03's retention-gap cold-start path only when needed;
5. reconcile outstanding idempotent requests by `request_uid`/`idempotency_key`;
6. discard stale snapshots and late responses using connection generation tokens.

No remote-specific sequence scheme, transcript, or session resurrection exists.

### 5.5 Blind relay forwarding contract

The managed reference relay exposes an authenticated Host presence channel, pairing claim channel,
route-token minting operation, and a binary forwarding channel. Endpoint paths/HTTP framework are
deployment details; the following behavior is normative for the blind-relay profile:

1. Host and Client bind to one `route_session_ref` using separate audience-bound route tokens.
2. The relay forwards bytes only after both roles are authenticated and bound to the same Host,
   Client, and route session. A token cannot change roles or routes.
3. The first forwarded bytes are outer-carrier Noise handshake records. Until Noise completes, the
   Host accepts no Spaceskit frame; afterward each encrypted Noise application record contains one
   inner spec-01 Frame and the Host's first such record is `ServerHello` (§3.4). The relay never
   receives the resulting session keys.
4. After binding, the relay treats every application message as opaque binary data. It does not
   parse proto-JSON, inspect methods, cache decrypted content, inject application frames, or answer
   application requests.
5. Per-route queues and frame sizes are bounded. On overflow the relay closes the route with a
   retryable transport reason; it never silently drops bytes inside a live Noise stream.
6. The relay does not durably buffer application commands or results. Disconnect ends the route;
   recovery uses a fresh route token, Noise session, spec 01 session, and spec 03 cursors.
7. Host presence and pairing claims have explicit TTLs. Expiry is atomic against token minting so a
   route is either accepted against live state or rejected before forwarding begins.
8. Logs contain route/account/Host/Client refs only where operationally required and never claim
   content confidentiality for timing, size, IP, or connection metadata.

Relay implementations MUST publish queue/frame limits and rate-limit pairing claims, route-token
requests, failed binds, and reconnect storms by account, Host, Client, and source risk signals.

---

## 6. Push and suspended clients

### 6.1 Registration

The iOS app registers its APNS token with the managed notification service and receives an opaque
`push_handle_ref`. The Host stores only that handle through the paired Client record. Raw APNS
tokens do not pass through the Space ledger or relay application frames.

Push handles rotate with OS token changes, app reinstall, client-key rotation, or revocation.

### 6.2 Payload rule

APNS payloads contain only an opaque wake/attention handle, collapse reference, and minimal
category needed for OS presentation. They MUST NOT contain prompt text, agent output, repository or
Space names, artifact data, credentials, approval details, or reusable authorization.

After wake/open, the client authenticates and fetches `AttentionSnapshot`, Ask details, and ledger
events from the Host. Actionable notification answers are signed/idempotent requests against a
fresh Ask; if the Ask is already resolved or the signature/expiry fails, the Host denies without
replaying the action.

Push delivery is best effort. Correctness comes from Host state and stream cursors.

### 6.3 Live Activity attention surface

Apple platform 27 forwards a Live Activity started on the paired iPhone to the Apple Watch
Smart Stack, the macOS menu bar, StandBy, and CarPlay with no watch- or Mac-side code path
(`supplementalActivityFamilies` + small-family layouts, per ActivityKit). SpacesKit treats these
as attention *presentation* surfaces of the iPhone Client — never as new Clients, routes, or
sources of authority.

1. **Second push channel, single sanctioned exception.** ActivityKit push updates carry activity
   state and are therefore distinct from §6.2's opaque wake handles. Their payloads MAY carry
   bounded attention state only — Ask counts by class, coarse category, staleness age. They MUST
   NOT carry prompt text, agent output, repository or Space names, artifact data, credentials,
   approval details, or reusable authorization. §6.2 is unchanged for alert pushes; this
   subsection is the one exception, under the same redaction list.
2. **Token handling.** ActivityKit push tokens rotate like APNS tokens and register through the
   same opaque-handle path as §6.1. Raw tokens never enter the ledger or relay frames.
3. **Interactive answers.** `LiveActivityIntent` buttons on the activity — including its Watch
   and Mac mirrors — execute in the iPhone app process and are ordinary iPhone-Client requests:
   signed, idempotent, against a fresh Ask exactly as §6.2. Because a tap on a mirror is
   indistinguishable from a phone tap, v1 restricts these buttons to the low-risk Ask class of
   §7, and attribution names the iPhone Client. High-risk approval continues to require the
   purpose-tagged approval-key ceremony (spec 07).
4. **Authoritative state stays Host-fetched.** A Live Activity is a rendering of
   `AttentionSnapshot`; its loss, staleness, or throttling by the OS budget never loses the Ask.

---

## 7. Watch provenance

1. The iPhone registers its paired Watch through `RegisterWatch`. The Host creates a Watch-kind
   Client bound to the same Principal/human Participant, records its `WATCH_PROVENANCE` key,
   transporting iPhone `client_uid`, and relationship generation. Registration requires a fresh
   spec-07 `ApprovalStatement` with purpose `WATCH_REGISTRATION`; it never grants direct route
   authority.
2. Watch wraps each ordinary request in `WatchProvenance`, uses a stable `idempotency_key`, and signs
   the exact canonical request digest. The paired iPhone relays immediately when reachable or stores
   a bounded encrypted queued transfer. Duplicate delivery returns the original Host result through
   idempotency; a changed request under the same key is `INVALID_ARGUMENT`.
3. `RelayWatch` is accepted only from the authenticated `transporting_client_uid`; the Host verifies
   both Client records, their shared Principal/Participant, relationship generation, freshness, and
   Watch signature. Audit/ledger attribution records the Watch as origin and iPhone as transport;
   authorization evaluates the bound human Principal/Participant and the nested operation's ordinary
   capability/Grant/lease rules.
4. Watch may answer low-risk Asks allowed by policy. High-risk/persistent approval cannot use the
   Watch provenance key and hands off to an eligible Mac/iPhone purpose-tagged approval key.
5. Revoking the Watch tombstones that Client. Revoking the transporting phone also increments/
   revokes every dependent Watch relationship. Either action invalidates outstanding queued
   envelopes for the old relationship generation, closes any live relay operation, and prevents
   future Host access; immutable prior attribution remains.

The Watch is not a miniature Host client in v1 and does not maintain a background relay socket.

---

## 8. Revocation, rotation, and recovery

### 8.1 Revocation

Revoking a Client is a Host-authoritative tombstone operation that atomically:

- marks the Client revoked and records actor/reason/time;
- retires its derived Principal authentication key in the same transaction, preserving other
  Client and independent owner keys, and closes sessions authenticated by that key even when
  loopback omitted the optional Client proof;
- closes every authenticated session for that client;
- invalidates relay route and push handles;
- rejects queued/outbox requests and user-presence assertions;
- invalidates outstanding execution leases whose authorization depended on that client approval;
- invalidates queued Watch envelopes when the Client is the origin or transport and increments/
  revokes dependent relationship generations;
- preserves immutable audit and ledger attribution.

Dependency is explicit, not inferred: spec 05 leases carry approval Client/Ask/assertion lineage,
and Watch envelopes carry both Client uids plus relationship generation. Revocation MUST NOT stop an
unrelated lease merely because the revoked Client could also have viewed the Space.

The relay receives only enough revocation metadata to stop routing; it cannot un-revoke the Client.

### 8.2 Key rotation

Signing-key rotation names exactly one signing `ClientKeyPurpose` and requires the current
authentication key plus fresh user presence, or a full re-pairing when that key is unavailable.
Encryption-key purposes (`NOISE_STATIC`, `BUNDLE_RECIPIENT`) require full re-pairing in v1 rather
than pretending an X25519 key can sign a rotation proof. Remote signing-key rotation uses a spec-07
`ApprovalStatement` with purpose `CLIENT_KEY_ROTATION` whose subject digest covers Client uid, key
purpose, old fingerprint, and proposed key. Host-local recovery uses `LocalHostUserPresenceProof`;
exactly one proof form is present. Authentication, approval, and Watch signing keys rotate
independently. The Host records key lineage and a cutover instant. Old-key sessions close;
signatures after cutover fail. Rotation of one Client does not rotate other Clients or the Host
unless compromise scope demands it.

For Host-local rotation, `LocalHostUserPresenceProof.approval_digest_sha256` equals
`SHA-256("spaces.v1/local-host-client-key-rotation" || 0x00 || client_uid || 0x00 || key_purpose ||
0x00 || old_key_fingerprint_sha256 || 0x00 || SHA-256(canonical new_key) || 0x00 ||
challenge_nonce || 0x00 || canonical_timestamp(issued_at) || 0x00 ||
canonical_timestamp(expires_at))`; the same freshness, exact-request, Host-attestation, and
single-use challenge rules as pairing apply.

### 8.3 Host reset or lost phone

- Factory-reset Host has a new `host_uid`; clients show identity changed and require full pairing.
- Lost/reinstalled phone generates new installation keys and requires full pairing.
- Restoring app data MUST NOT restore exportable approval authority onto a different Secure Enclave.
- A user can list/revoke paired Clients from the Host without the remote device present.

---

## 9. Wire sketch

```proto
enum ClientKeyPurpose {
  CLIENT_KEY_PURPOSE_UNSPECIFIED = 0;
  CLIENT_KEY_PURPOSE_AUTHENTICATION = 1;
  CLIENT_KEY_PURPOSE_APPROVAL = 2;
  CLIENT_KEY_PURPOSE_NOISE_STATIC = 3;
  CLIENT_KEY_PURPOSE_BUNDLE_RECIPIENT = 4;
  CLIENT_KEY_PURPOSE_WATCH_PROVENANCE = 5;
}
message PurposeBoundSigningKey {
  PublicSigningKey key = 1;
  ClientKeyPurpose purpose = 2; // exactly one purpose; reuse requires a separately registered key
  bytes fingerprint_sha256 = 3;
}
message PurposeBoundEncryptionKey {
  string suite_ref = 1;
  bytes public_key = 2;
  ClientKeyPurpose purpose = 3;
  bytes fingerprint_sha256 = 4;
}
enum ClientKind {
  CLIENT_KIND_UNSPECIFIED = 0;
  CLIENT_KIND_MAC = 1;
  CLIENT_KIND_IPHONE = 2;
  CLIENT_KIND_IPAD = 3;
  CLIENT_KIND_WATCH = 4;
  CLIENT_KIND_CLI = 5;
}

enum PairingState {
  PAIRING_STATE_UNSPECIFIED = 0;
  PAIRING_STATE_CREATED = 1;
  PAIRING_STATE_CLAIMED = 2;
  PAIRING_STATE_AWAITING_HOST_APPROVAL = 3;
  PAIRING_STATE_APPROVED = 4;
  PAIRING_STATE_CONSUMED = 5;
  PAIRING_STATE_REJECTED = 6;
  PAIRING_STATE_CANCELLED = 7;
  PAIRING_STATE_EXPIRED = 8;
  PAIRING_STATE_CLIENT_SIGNED = 9;
}

message PairingCeremony {
  string pairing_ceremony_uid = 1;
  string host_uid = 2;
  PairingState state = 3;
  google.protobuf.Timestamp created_at = 4;
  google.protobuf.Timestamp expires_at = 5;
  optional string claimed_client_name = 6;
  optional string claimed_platform_ref = 7;
  optional bytes transcript_sha256 = 8;
  optional Error error = 9;
  optional string tentative_client_uid = 10;
  optional string principal_uid = 11;
  optional string participant_uid = 12;
  repeated PurposeBoundSigningKey claimed_signing_keys = 13;
  repeated PurposeBoundEncryptionKey claimed_encryption_keys = 14;
  optional bytes client_transcript_signature = 15;
  optional bytes host_transcript_signature = 16;
}

message Client {
  string client_uid = 1;
  string host_uid = 2;
  string display_name = 3;
  string platform_ref = 4;
  repeated PurposeBoundSigningKey signing_keys = 5;
  reserved 6; // retired duplicate static_encryption_key; use encryption_keys
  bytes pairing_transcript_sha256 = 7;
  google.protobuf.Timestamp paired_at = 8;
  optional google.protobuf.Timestamp last_seen_at = 9;
  optional google.protobuf.Timestamp revoked_at = 10;
  optional string push_handle_ref = 11;
  string principal_uid = 12;
  string participant_uid = 13;
  ClientKind kind = 14;
  repeated PurposeBoundEncryptionKey encryption_keys = 15; // exactly one NOISE_STATIC; optional
                                                            // BUNDLE_RECIPIENT keys
  optional string transporting_client_uid = 16; // WATCH only; must name paired iPhone
  uint64 relationship_generation = 17;          // increments on Watch/iPhone re-pair
}

// Host-local proof produced by authenticated component IPC. `host_attestation` is verified against
// the Host/UI signed-peer channel and never accepted from a remote route. It approves the pairing
// transcript digest only; it is not a spec-07 paired-client UserPresenceAssertion.
message LocalHostUserPresenceProof {
  bytes challenge_nonce = 1;
  bytes approval_digest_sha256 = 2;
  google.protobuf.Timestamp issued_at = 3;
  google.protobuf.Timestamp expires_at = 4;
  string method_ref = 5;
  bytes host_attestation = 6;
}

message BeginPairingRequest { optional uint64 ttl_ms = 1; }
message BeginPairingResponse {
  PairingCeremony ceremony = 1;
  string universal_link = 2;
  bytes qr_payload = 3;
}
message GetPairingRequest { string pairing_ceremony_uid = 1; }
message GetPairingResponse {
  PairingCeremony ceremony = 1;
  PairingTranscript transcript = 2;
}
message SubmitPairingClaimRequest {
  string pairing_ceremony_uid = 1;
  bytes claim_token = 2;
  string display_name = 3;
  string platform_ref = 4;
  repeated PurposeBoundSigningKey signing_keys = 5;
  repeated PurposeBoundEncryptionKey encryption_keys = 6;
  bytes phone_nonce = 7;
  repeated bytes key_possession_signatures = 8; // one per signing_keys entry, in that exact order
  bytes phone_ephemeral_key = 9;
  string host_uid = 10;
  bytes host_signing_key_fingerprint_sha256 = 11;
}
message SubmitPairingClaimResponse {
  PairingCeremony ceremony = 1;
  PairingTranscript transcript = 2;
  optional bytes host_approval_signature = 3;
}
message ApprovePairingRequest {
  string pairing_ceremony_uid = 1;
  bytes displayed_transcript_sha256 = 2;
  LocalHostUserPresenceProof user_presence = 3;
}
message ApprovePairingResponse { PairingCeremony ceremony = 1; }
message FinalizePairingRequest {
  string pairing_ceremony_uid = 1;
  string client_uid = 2;
  bytes transcript_sha256 = 3;
  bytes client_transcript_signature = 4;
}
message FinalizePairingResponse {
  Client client = 1;
  bytes host_transcript_signature = 2;
}
message RejectPairingRequest { string pairing_ceremony_uid = 1; string reason = 2; }
message RejectPairingResponse { PairingCeremony ceremony = 1; }
message ListClientsRequest { uint32 limit = 1; optional string cursor = 2; }
message ListClientsResponse {
  repeated Client clients = 1; optional string next_cursor = 2;
  reserved 3; // Client inventory has no event stream/as_of_seq contract in v1
}
message RevokeClientRequest { string client_uid = 1; string reason = 2; }
message RevokeClientResponse { Client client = 1; }
message RotateClientKeyRequest {
  string client_uid = 1; PurposeBoundSigningKey new_key = 2;
  bytes current_authentication_key_signature = 3;
  oneof presence_proof {
    UserPresenceAssertion remote_user_presence = 4;
    LocalHostUserPresenceProof local_user_presence = 6;
  }
  ClientKeyPurpose key_purpose = 5;
}
message RotateClientKeyResponse { Client client = 1; }
message RegisterPushHandleRequest { string client_uid = 1; string push_handle_ref = 2; }
message RegisterPushHandleResponse { Client client = 1; }

message RegisterWatchRequest {
  string transporting_client_uid = 1;
  string display_name = 2;
  PurposeBoundSigningKey provenance_key = 3; // WATCH_PROVENANCE only
  uint64 relationship_generation = 4;
  string idempotency_key = 5;
  UserPresenceAssertion user_presence = 6; // purpose WATCH_REGISTRATION
}
message RegisterWatchResponse { Client client = 1; }
message WatchProvenance {
  string watch_client_uid = 1;
  string transporting_client_uid = 2;
  uint64 relationship_generation = 3;
  string idempotency_key = 4;
  bytes request_sha256 = 5;
  google.protobuf.Timestamp created_at = 6;
  google.protobuf.Timestamp expires_at = 7;
  bytes provenance_signature = 8;
  bytes provenance_key_fingerprint_sha256 = 9;
}
message RelayWatchRequest {
  WatchProvenance provenance = 1;
  Request request = 2; // ordinary spec-01 request, hashed exactly as below
}
message RelayWatchResponse { Response response = 1; }

service PairingService {
  rpc BeginPairing(BeginPairingRequest) returns (BeginPairingResponse);
  rpc GetPairing(GetPairingRequest) returns (GetPairingResponse);
  rpc ApprovePairing(ApprovePairingRequest) returns (ApprovePairingResponse);
  rpc RejectPairing(RejectPairingRequest) returns (RejectPairingResponse);
  rpc ListClients(ListClientsRequest) returns (ListClientsResponse);
  rpc RevokeClient(RevokeClientRequest) returns (RevokeClientResponse);
  rpc RotateClientKey(RotateClientKeyRequest) returns (RotateClientKeyResponse);
  rpc RegisterPushHandle(RegisterPushHandleRequest) returns (RegisterPushHandleResponse);
  rpc RegisterWatch(RegisterWatchRequest) returns (RegisterWatchResponse);
  rpc RelayWatch(RelayWatchRequest) returns (RelayWatchResponse);
}

// Pre-auth claim channel carried by the rendezvous service. It accepts only a live one-time claim;
// it is not a general Spaceskit session and exposes no other RPC.
service PairingClaimService {
  rpc SubmitPairingClaim(SubmitPairingClaimRequest) returns (SubmitPairingClaimResponse);
  rpc FinalizePairing(FinalizePairingRequest) returns (FinalizePairingResponse);
}
```

`BeginPairing`, `ApprovePairing`, and `RejectPairing` are local user-present Host operations; they
are not remotely invocable on an unpaired route. `SubmitPairingClaim` and `FinalizePairing` are the
only pre-auth operations. The rendezvous service authenticates/rate-limits their one-time claim
channel but cannot approve, alter, or finalize the Host transaction.

Each claim proof signs
`"spaces.v1/pairing-key-possession" || 0x00 || pairing_ceremony_uid || 0x00 || phone_nonce ||
0x00 || uint32be(key_purpose) || 0x00 || key_fingerprint_sha256` with the corresponding signing
private key. `key_possession_signatures` has exactly one entry for each `signing_keys` entry, in
the same order. Signing roles in a controller claim are exactly one `AUTHENTICATION` and at most
one distinct `APPROVAL` key; duplicated purposes or key fingerprints are rejected. Signing-key
fingerprints use spec 01's canonical `PublicSigningKey` fingerprint, and signatures use its
algorithm-specific canonical format. `phone_nonce` is exactly 32 fresh random bytes.
The request includes the scanned `host_uid` and canonical Host signing-key fingerprint; the Host
checks both against the ceremony's Host pin before accepting a claim. These fields are covered by
the authentication proof. Every encryption purpose and public-key fingerprint is also unique
within its declaration set; exactly one `NOISE_STATIC` key is required for a controller.
The canonical claim request is limited to 16 KiB; carrier admission must also bound input before
parsing. Size refusal creates no ceremony transition or trust.
The uid is its canonical ASCII typed UUIDv7 text. Reconstruct payloads from parsed fields using
their fixed lengths, including four-byte purpose; never split random bytes on zero separators.
Select the short or authentication-extended payload from that same declared signing-key purpose.
Proof-count mismatch is rejected before signature verification and creates no ceremony transition.

For the authentication-key proof only, append `0x00 || claim_digest` to that payload, where
`claim_digest` is SHA-256 of Spaces Canonical Proto Encoding v1 of the complete claim request
with `key_possession_signatures` cleared to an empty list. Preserve every other field, optional
presence and repeated-field order; reject unknown fields. This binds the entire encryption-key
declaration, metadata, token and ephemeral key without a circular signature dependency.
The cleared repeated field contributes no bytes to the canonical encoding.

Encryption keys do not sign. Their exact declarations are authenticated by the claim signature
and approved transcript. A `NOISE_STATIC` key proves private-key possession in the mandatory
Noise handshake before any ordinary session is admitted (§3.4); pairing does not waive that
check. An optional `BUNDLE_RECIPIENT` declaration names an authenticated encryption recipient,
not an approval/signing identity or a claim that the recipient has successfully decrypted a bundle.
This distinction follows the [Noise handshake model](https://noiseprotocol.org/noise.html#overview);
no custom encryption-key signature or new proof algorithm is introduced.

`FinalizePairing.client_transcript_signature` signs
`"spaces.v1/pairing-transcript" || 0x00 || transcript_sha256`; the Host countersignature uses
`"spaces.v1/pairing-host-countersignature" || 0x00 || transcript_sha256 || 0x00 ||
client_transcript_signature`. Any mismatch leaves the ceremony unconsumed and creates no Client,
Principal key, or relationship.

Only the claim-admission controller may create an accepted ceremony record, after verifying all
claim proofs against that exact claim. Local approval signs its immutable proposed transcript;
finalization verifies this stored Host approval as well as the phone signature. A generic Client
registration grant cannot create or replace this approval. Finalization derives the Client's
keys, display metadata and owner binding from that transcript, and refuses a changed active Host
signing identity. A failed signature provider or later database write rolls back the entire
finalization; no consumed token may be left without its Client trust binding.

The reference controller profile uses `ios`, `ipados`, `macos`, and `cli` platform refs, mapped to
the corresponding Client kinds. It refuses unsupported refs and `WATCH` on this direct controller
path; Watch enrollment uses its phone-mediated relationship ceremony. Display names are nonempty,
contain no control characters, and occupy at most 256 UTF-8 bytes. These bounds apply before local
display and are rechecked at finalization; they do not infer device identity from display metadata.

For `ApprovePairing`, `LocalHostUserPresenceProof.approval_digest_sha256` MUST equal
`SHA-256("spaces.v1/local-host-pairing-approval" || 0x00 || displayed_transcript_sha256 || 0x00 ||
challenge_nonce || 0x00 || canonical_timestamp(issued_at) || 0x00 ||
canonical_timestamp(expires_at))`. `host_attestation` authenticates that digest over the signed-peer
Host/UI IPC channel. The Host verifies freshness, exact transcript equality, and single-use
challenge consumption; a remote `UserPresenceAssertion` is rejected on this operation.
Here `canonical_timestamp` is Spaces Canonical Proto Encoding v1 of the protobuf Timestamp
message itself. Unknown fields, seconds outside the protobuf Timestamp range, nanos outside
0–999,999,999, and an expiry not strictly later than issuance are rejected. Ordering includes
nanoseconds; computing this digest alone neither proves freshness against the current clock nor
authenticates `host_attestation`. Those remain approval-controller requirements.

The reference Host delivers the complete accepted transcript through spec01 private FD5 operation45
to the initiating native connection before completing the claim response. Native custody validates
the issued ceremony/challenge/expiry and fixes the full transcript immutably; the returned digest
must match the Host computation. This binding authorizes neither approval nor finalization.

The private signed-peer Mac pairing session also accepts `readPairingTranscript`, with exactly
`method` and `pairing_ceremony_uid` (canonical typed `prc_` UID) keys. The listener derives native
connection ownership from the authenticated session, never from message fields. One request may
be outstanding per peer. A successful reply has exactly `success: true` and `transcript` data:
zero bytes means the owned live ceremony is waiting for a claim; otherwise 1..16,384 bytes contain
the full canonical PairingTranscript. The client must decode generated fields and verify canonical
byte equality before presenting it. Unknown, expired, closed, consumed or cross-connection ceremonies
return only `success: false`; malformed messages close the peer. A refused read closes the client;
a successful empty read permits later polling. Read access never issues presence or signs approval.
The native presence store is rechecked on each read, including pending results. Bound transcript
bytes are copied across the callback boundary; no raw QR token or private key is returned here.

The same signed session accepts `approvePairing` with exactly three keys: `method`, canonical
`pairing_ceremony_uid`, and 32-byte `displayed_transcript_sha256` data. The listener supplies
peer ownership; no connection handle, proof, approval key or presence Boolean comes from the Mac.
The adapter invokes native inbox approval outside listener locks and uses spec01's approval event
and operation46 durable completion. The reply contains only Boolean `success`, true solely after
durable Host approval. Refusal closes the peer. Approval is mutually exclusive with an outstanding
Begin/read request. The client copies UID/digest before asynchronous dispatch, stops review polling
while approval is pending and calls this route only from an explicit action on its retained review.
An approved ceremony is not yet a paired phone: finalization remains the separate phone path.

The reference native pairing method is `local_authentication.pairing_secure_enclave/1`.
HostAgent uses a dedicated ephemeral P-256 Secure Enclave key protected by user presence; its
public key is pinned in the ceremony's Host-local context over authenticated signed-peer IPC.
It is not the unattended Host identity key and is not restored across HostAgent restart. Pending
ceremonies must be cancelled before new approval readiness; loss of that pin requires a new
ceremony. No fallback to an unattended key or transferable authentication Boolean is allowed.

For this method, `host_attestation` is a 64-byte raw P-256/SHA-256 signature over
`"spaces.v1/local-host-pairing-attestation" || 0x00 || ASCII(pairing_ceremony_uid) || 0x00 ||
ui_peer_sha256 || 0x00 || approval_digest_sha256`, with both digests exactly 32 bytes. The native
signer recomputes the approval digest, uses a fresh LocalAuthentication context for each key use,
and checks the proof's maximum 60-second validity window before and after signing. The Host checks
the signature against the pinned ephemeral key, the same method/peer/ceremony binding and fresh
proof, then separately checks/consumes its exact stored challenge and transcript. A valid signature
alone grants no authority. The generated proof is never accepted from an ordinary remote route.
The proof issuance and expiry must lie within the stored ceremony lifetime. The durable approval
transition also enforces the proof deadline and the last checked Host time, so a final clock read
cannot approve after proof expiry or after a rollback during signing/commit preparation.

For Watch relay, `request_sha256` is SHA-256 of spec 01 §4.1.1 Spaces Canonical Proto Encoding v1
of the nested spec-01 `Request`. The Watch signs
`"spaces.v1/watch-relay" || 0x00 || deterministic_proto(WatchProvenance)` with
`provenance_signature` cleared, where `deterministic_proto` also means spec 01 §4.1.1. The Host
verifies the registered `WATCH_PROVENANCE` key, exact
transporting Client, live relationship generation, freshness, and idempotency before dispatching
the nested request through its ordinary method/capability/Grant/lease path.

---

## 10. Capabilities and grant mapping

| Capability | Surface |
|---|---|
| `profile.pairing/1` | pair/list/rotate/revoke Clients |
| `profile.remote-route/1` | Host presence and blind relay route support |
| `profile.push/1` | opaque push-handle registration and wake hints |

`profile.host-sync/1` is a reserved future name only. V1 Hosts MUST NOT advertise it, accept
ownership transfer, or infer paired-Host trust from a remote-control Client pairing.

| Operation | Grant/policy |
|---|---|
| begin/approve/reject pairing | execute, host-wide, local-owner + local Host user presence; never remote-new-client |
| submit/finalize pairing claim | live one-time claim + exact key/transcript proofs; pre-auth channel exposes no other method |
| list Clients/pairing state | read, host-wide |
| revoke/rotate Client | execute, host-wide + user presence |
| register own push handle | authenticated matching Client; no separate grant |
| open remote route | relay policy + paired non-revoked Client proof; ordinary RPC grants still apply afterward |
| Watch relay | authenticated paired phone + distinct Watch provenance + operation's ordinary grant |

Pairing is intentionally not a spec 06 Ask: before Client authentication there is no safe remote
answerer. It uses a dedicated space-less local approval ceremony and records a bounded security
audit event.

---

## 11. Error registry

| Code | Retryable | Meaning |
|---|---:|---|
| `PAIRING_TOKEN_INVALID` | false | claim token absent, malformed, or unknown |
| `PAIRING_TOKEN_EXPIRED` | false | ceremony expired |
| `PAIRING_TOKEN_REPLAYED` | false | consumed claim token reused; exact finalization receipt recovery is separate |
| `PAIRING_CLAIM_CONFLICT` | false | another claimant already won |
| `PAIRING_USER_PRESENCE_REQUIRED` | false | local approval proof absent/invalid |
| `PAIRING_TRANSCRIPT_MISMATCH` | false | displayed and signed transcript differ |
| `PAIRING_FINALIZATION_REQUIRED` | false | Host approved but phone signature/finalize has not committed |
| `CLIENT_KEY_PURPOSE_MISMATCH` | false | key is valid but not registered for the attempted purpose |
| `CLIENT_REVOKED` | false | Client tombstoned by Host |
| `CLIENT_KEY_ROTATED` | false | old key used after cutover |
| `HOST_IDENTITY_CHANGED` | false | pinned Host key/uid no longer matches |
| `REMOTE_HOST_OFFLINE` | true | Host presence expired |
| `REMOTE_RELAY_UNAVAILABLE` | true | relay/control plane unavailable |
| `REMOTE_ROUTE_TOKEN_INVALID` | false | route token invalid, expired, replayed, or wrong audience |
| `REMOTE_ENCRYPTION_REQUIRED` | false | non-loopback route lacks negotiated application encryption |
| `PUSH_HANDLE_INVALID` | false | stale/wrong-client push handle |
| `WATCH_RELATIONSHIP_STALE` | false | Watch transport Client or relationship generation no longer matches |

All errors use spec 01's `Error` shape. Authentication failures disclose minimal detail to avoid
Client/Host enumeration.

---

## 12. Security and privacy requirements

1. Pairing tokens have at least 128 bits of entropy, are single-use, short-lived, hashed at rest,
   rate-limited, and never logged.
2. New-controller pairing always requires Mac-side user presence and transcript confirmation.
3. Non-loopback application content is end-to-end encrypted with a pinned Host/Client identity;
   TLS alone does not satisfy the reference blind-relay profile.
4. Relay connections are outbound; no Host public listener is required.
5. Relay/account authorization never substitutes for Client key proof or Host grants.
6. Revocation closes live sessions and invalidates queued work, route/push handles, approval proofs,
   and dependent leases.
7. Push payloads contain no authoritative or sensitive application content.
8. Client keys, pairing material, and push handles live in Keychain/LARightStore or the platform's
   equivalent protected store. Secure Enclave keys are non-exportable.
9. Support bundles exclude pairing tokens, raw keys, route tokens, account tokens, push handles,
   and remote content.
10. Remote UI clearly names the executing Host and route state before approvals or high-risk work.
11. Pairing persistence is one Host transaction: Client, Principal/human bindings, key provenance,
    transcript/signatures, ceremony consumption, and token consumption either all commit or none do.
12. Authentication, approval, Noise, bundle-recipient, and Watch-provenance keys are purpose-tagged;
    verification rejects a valid signature made by a key registered for a different purpose.

---

## 13. Conformance checklist

The generated-contract phase supplies a portable R1–R16 behavior oracle and shared canonical
PairingTranscript client/Host Ed25519 signatures verified by TypeScript and Swift. This proves wire
shape, transcript/countersignature parity, atomic state expectations, and purpose-bound records;
it does not mark live relay, Noise carrier, APNS, Watch, or physical user-presence acceptance done.

- [ ] R1. Scan → submit claim/key proofs → Mac-local user-presence approval → phone transcript
      signature/finalize → connect succeeds once; Client, Principal-key binding, human Participant
      binding, transcript, receipt and token consumption commit atomically. Claim replay fails;
      exact finalization recovery returns the original receipt without a second Client, trust
      renewal or partial Principal key.
- [ ] R2. Changing any displayed transcript field after approval causes transcript mismatch.
- [ ] R3. An authenticated relay account without a paired Client key cannot complete spec 01 auth.
- [ ] R4. Relay capture contains no plaintext Spaceskit frames, prompts, diffs, artifacts, Ask
      details, or terminal bytes.
- [ ] R5. The Host is reachable over cellular while accepting no inbound public connection.
- [ ] R6. LAN-direct and relay routes authenticate to the same Host uid and rebuild identical state.
- [ ] R7. Wi-Fi→cellular reconnect resumes all required streams from cursors with no duplicate
      applied ledger events.
- [ ] R8. Host sleep/app close reports offline; wake/reconnect recovers without inventing a session.
- [ ] R9. Revoking one phone closes it, rejects its route/push/queued requests and approval
      assertions, while another paired phone remains connected.
- [ ] R10. Host factory reset triggers identity-changed UI and requires full re-pairing.
- [ ] R11. Push with no payload detail wakes the client; fetched Host attention produces the same UI
      as a foreground stream event. Push loss does not lose the Ask.
- [ ] R12. Duplicate Watch delivery produces one Host action; wrong phone/generation/signature fails;
      revoked Watch/phone queued delivery fails while immutable attribution names Watch origin and
      iPhone transport separately.
- [ ] R13. High-risk remote Grant and autonomy approval verifies a fresh purpose-tagged,
      user-presence-gated signature over the exact ApprovalStatement; wrong Client/purpose/Ask/
      option/subject/challenge/expiry and Boolean-only proof fail.
- [ ] R14. Relay outage, local-network denial, version mismatch, auth expiry, and revoked pairing
      render distinct actionable states.
- [ ] R15. Manual pairing fallback never relies on the visible 32–40 bit code as the internet
      authenticator; online guessing is rate-limited and high-entropy proof remains required.
- [ ] R16. Relay carrier capture shows Noise handshake records first, then ciphertext records only;
      after decryption Host `ServerHello` is the first inner Frame and each record contains exactly
      one canonical proto-JSON Frame. No Codex app-server/Worker/provider listener is reachable.

---

## 14. Boundary with Host sync and Space sharing

Remote control and Host sync are different:

- **Remote control:** one authoritative Host; paired clients send commands and observe state.
- **Host sync:** multiple Hosts replicate selected owned entities and route mutations to the owner;
  reserved under `profile.host-sync/1` for a later revision.
- **Space sharing:** spec 11 exports a signed bundle and recipient-encrypts it. The relay may carry
  the ciphertext but gains no authority. Grants, credentials, provider configuration, pending work,
  schedules, and execution authority never transfer.

The reference v1 ships remote control before multi-Host sync. This keeps the sleek phone-to-Mac
experience independent from distributed ownership/conflict resolution.

---

## 15. V1 disposition

| V1 surface | Disposition |
|---|---|
| Tailscale-first external connectivity | retain as optional advanced authenticated tunnel; managed blind relay becomes reference zero-config path |
| direct non-loopback WebSocket | reject unless inside an authenticated tunnel and application identity/encryption requirements hold |
| `WORD-WORD-WORD-NNNN` pairing stub | replace with QR high-entropy claim + transcript-bound user-presence ceremony |
| Noise XX library | carry the reviewed cryptographic suite; bind static keys to Host/Client signing identities and integrate it into transport |
| principal/device Ed25519 challenge proof | carry algorithm-agile behavior into spec 01 Client proof and this spec's Client registry |
| share relay resolve/join | keep conceptually separate from remote control; reuse operational lessons, not tokens/contracts |
| session resumption tables | drop remote-specific session resurrection; use spec 03 cursors and harness session refs |
| APNS task/Ask payload data | redesign to opaque wake handle + authenticated fetch |
