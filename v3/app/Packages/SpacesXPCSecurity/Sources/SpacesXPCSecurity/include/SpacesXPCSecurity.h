#ifndef SPACES_XPC_SECURITY_H
#define SPACES_XPC_SECURITY_H

#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
#include <sys/types.h>
#include <stdatomic.h>


#include <fcntl.h>
#include "SpacesAuthenticatedPeer.h"
#include "SpacesPairingService.h"
#include "SpacesPairingClient.h"
#include "HostAgentPresencePeer.h"
typedef struct spaces_intelligence_reply_box spaces_intelligence_reply_box_t;
spaces_intelligence_reply_box_t *spaces_intelligence_reply_box_create(uint8_t *, size_t, size_t *);
void spaces_intelligence_reply_box_abandon(spaces_intelligence_reply_box_t *);
void spaces_intelligence_reply_box_settle(spaces_intelligence_reply_box_t *);
void spaces_intelligence_reply_box_release(spaces_intelligence_reply_box_t *);
int spaces_intelligence_reply_box_live_count_for_testing(void);
bool spaces_intelligence_message_key_is_valid_for_testing(xpc_object_t message);
bool spaces_intelligence_message_data_for_testing(const uint8_t *, size_t, uint8_t **, size_t *);
bool spaces_intelligence_reply_data_for_testing(const uint8_t *, size_t, uint8_t **, size_t *);
#define SPACES_CODEX_COMPATIBILITY_DIAGNOSTIC_ROUTE \
    "spaces.worker.codex-compatibility-diagnostic.v1"
#define SPACES_CODEX_DIAGNOSTIC_ARTIFACT_FLAGS \
    (O_RDWR | O_APPEND | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC)
#define SPACES_CODEX_TRANSACTION_NONCE_LENGTH 32
#define SPACES_CODEX_TRANSACTION_TOKEN_LENGTH 32
#define SPACES_CODEX_TRANSACTION_DIGEST_LENGTH 32
typedef struct {
    uint8_t bytes[SPACES_CODEX_TRANSACTION_TOKEN_LENGTH];
} spaces_codex_transaction_token_t;
bool spaces_codex_diagnostic_validate_artifact_fd(int descriptor);
int spaces_codex_diagnostic_open_fixed_file(
    int directory_descriptor, const char *name, int flags, mode_t mode);

int32_t spaces_run_peer_restricted_xpc_service(
    const char *service_identifier,
    const char *peer_signing_identifier,
    const char *component_identifier
);

#include "SpacesIntelligenceTransport.h"

int32_t spaces_verify_peer_restricted_xpc_service(
    const char *service_identifier,
    const char *peer_signing_identifier,
    const char *expected_component_identifier
);

int32_t spaces_run_worker_broker_service(
    const char *service_identifier,
    const char *peer_signing_identifier,
    const char *component_identifier,
    const char *runtime_executable
);

// Validates the path-free v1 Codex profile layout selected by WorkerXPC.
// This does not open provider credentials or validate their contents.
int32_t spaces_validate_codex_provider_profile_layout(
    const char *provider_home,
    const char *temporary_directory
);

// Validates the installed-Codex live profile selected by WorkerXPC.
// This remains distinct from the private default-v1 provider layout above.
int32_t spaces_validate_codex_live_provider_profile_layout(
    const char *provider_home,
    const char *temporary_directory
);

// Bounded public evidence for the fixed installed-Codex executable.
// Every field is emitted only when the strict validator accepts the installation; a rejected
// installation leaves the whole structure zeroed. This never reports a caller-selected path,
// a credential, or an environment value.
#define SPACES_CODEX_REPORT_PATH_CAPACITY 256
#define SPACES_CODEX_REPORT_IDENTIFIER_CAPACITY 128
#define SPACES_CODEX_REPORT_TEAM_CAPACITY 32
#define SPACES_CODEX_REPORT_CDHASH_LENGTH 20

typedef struct {
    char path[SPACES_CODEX_REPORT_PATH_CAPACITY];
    char identifier[SPACES_CODEX_REPORT_IDENTIFIER_CAPACITY];
    char team[SPACES_CODEX_REPORT_TEAM_CAPACITY];
    bool hardened_runtime;
    uint8_t cdhash[SPACES_CODEX_REPORT_CDHASH_LENGTH];
    size_t cdhash_length;
    uint64_t device;
    uint64_t inode;
    uint64_t size;
    uint64_t modification_seconds;
    uint64_t modification_nanoseconds;
} spaces_codex_executable_report_t;

// Returns the same verdict the spawn gate uses, and on success fills `report` with the exact
// canonical path, signing identifier, team, hardened-runtime flag, CDHash, and post-validation
// file identity. `report` must not be NULL.
bool spaces_codex_executable_report(spaces_codex_executable_report_t *report);

// The boolean spawn gate. This is the same shared validator as the reporting API above with the
// evidence discarded; the two can never disagree.
bool spaces_codex_executable_is_safe_for_spawn(void);

#if DEBUG
typedef struct {
    uid_t owner;
    gid_t group;
    uint32_t mode;
    bool applications_exception;
    bool bundle;
} spaces_codex_owner_chain_component_t;

// Debug-only path-policy seams. The first exercises the complete production installation
// ownership/mode/symlink/ACL predicate without executing the selected file. The second isolates
// the extended-ACL rejection so tests can construct ACL-bearing user-owned fixtures.
bool spaces_codex_installation_path_is_protected_for_testing(const char *path);
bool spaces_codex_path_has_no_extended_acl_for_testing(const char *path);

// Debug-test seam: exercises the real fixed-path signature and report-population path while
// bypassing only production trust admission. It is not present in Release builds and cannot
// select a path or bypass the closed ownership predicate.
bool spaces_codex_executable_report_for_testing_fixture(
    spaces_codex_executable_report_t *report
);
// Exercises only the exact ancestor owner/gid/mode conjunction; no filesystem is touched.
bool spaces_codex_installation_ancestor_policy_for_testing(
    uid_t owner, gid_t group, uint32_t mode, bool applications_exception
);
// Exercises the fixed non-root branch without touching the real installation. The production
// branch accepts only host euid 502, image uid 501/gid 80, and exact mode 0755; the
// `/Applications` exception remains uid 0/gid 80 with exact mode 0755 or 0775.
bool spaces_codex_non_root_ownership_policy_for_testing(
    uid_t host_euid, uid_t owner, gid_t group, uint32_t mode,
    bool applications_exception
);
// DEBUG-only fixed-path namespace proof; excludes signing and Gatekeeper admission.
bool spaces_codex_fixed_namespace_is_safe_for_testing(void);
bool spaces_codex_owner_chain_is_safe_for_testing(
    uid_t host_euid, const spaces_codex_owner_chain_component_t *components,
    size_t count
);
bool spaces_claude_installation_ancestor_policy_for_testing(
    uid_t owner, gid_t group, uint32_t mode, uid_t euid, bool member_of_admin
);
bool spaces_claude_installation_leaf_policy_for_testing(
    uid_t owner, gid_t group, uint32_t mode, uint64_t link_count,
    bool regular, bool executable
);
bool spaces_claude_code_installed_image_validate(
    spaces_codex_executable_report_t *report
);
typedef void (*spaces_claude_validation_phase_hook_t)(void *context);
bool spaces_claude_installed_namespace_for_testing(
    const char *root_path,
    spaces_claude_validation_phase_hook_t phase_hook,
    void *hook_context
);
bool spaces_claude_signing_hashes_match_for_testing(
    const uint8_t *truncated_cdhash, size_t truncated_length,
    const uint8_t *full_cdhash, size_t full_length
);
#endif

// Bounded public operation-19 evidence: the native executable report combined with what the
// installed executable actually reported about itself under a credential-free probe.
// `version` is printable ASCII, NUL-terminated. Both digests are raw 32-byte SHA-256 values
// observed from the probe, never substituted from a pinned constant.
#define SPACES_CODEX_PREFLIGHT_VERSION_CAPACITY 257
#define SPACES_CODEX_PREFLIGHT_SCHEMA_DIGEST_LENGTH 32

typedef struct {
    spaces_codex_executable_report_t report;
    char version[SPACES_CODEX_PREFLIGHT_VERSION_CAPACITY];
    uint8_t schema_sha256[SPACES_CODEX_PREFLIGHT_SCHEMA_DIGEST_LENGTH];
    uint8_t v2_schema_sha256[SPACES_CODEX_PREFLIGHT_SCHEMA_DIGEST_LENGTH];
} spaces_codex_preflight_evidence_t;

// Distinguishes an installation that is simply not usable from evidence that cannot be
// trusted. The Host maps the first to UNAVAILABLE and the second to FAILURE; collapsing them
// would report a tampered or self-contradicting installation as merely absent.
typedef enum {
    SPACES_CODEX_PREFLIGHT_OK = 0,
    // Missing, unsafe, or unsupported installation. Not a fault.
    SPACES_CODEX_PREFLIGHT_UNAVAILABLE = 1,
    // The probe ran but produced garbage, timed out, or the executable identity changed
    // underneath it. The installation may exist; its evidence cannot be believed.
    SPACES_CODEX_PREFLIGHT_FAILURE = 2
} spaces_codex_preflight_status_t;

// Validates the fixed executable, runs one bounded credential-free probe of it via the given
// Worker runtime, and composes evidence only when the executable identity observed before the
// probe is byte-identical to the identity observed after it. `evidence` must not be NULL and is
// zeroed on any non-OK result.
spaces_codex_preflight_status_t spaces_codex_collect_preflight_evidence(
    const char *runtime_executable,
    spaces_codex_preflight_evidence_t *evidence
);

typedef struct {
    spaces_codex_executable_report_t report;
    char version[SPACES_CODEX_PREFLIGHT_VERSION_CAPACITY];
} spaces_claude_code_preflight_evidence_t;

spaces_codex_preflight_status_t spaces_claude_code_collect_preflight_evidence(
    spaces_claude_code_preflight_evidence_t *evidence
);

#if DEBUG
spaces_codex_preflight_status_t spaces_claude_code_collect_preflight_evidence_for_testing_fixture(
    const char *executable,
    spaces_claude_code_preflight_evidence_t *evidence,
    bool (*validate)(spaces_codex_executable_report_t *),
    int64_t timeout_ms,
    pid_t *observed_probe_group
);
uint64_t spaces_claude_preflight_killed_before_resume_count_for_testing(void);
spaces_codex_preflight_status_t
spaces_claude_code_collect_preflight_with_obstructed_config_for_testing_fixture(
    const char *executable,
    spaces_claude_code_preflight_evidence_t *evidence,
    bool (*validate)(spaces_codex_executable_report_t *),
    int64_t timeout_ms,
    char *observed_root,
    size_t observed_root_capacity
);
#endif

// Exactly the six fields that identify one file and one signed code object. Deliberately no
// path, version, or schema digest: those are the parts of the evidence a caller could influence,
// or that could still hold true of a replaced binary.
typedef struct {
    uint8_t cdhash[SPACES_CODEX_REPORT_CDHASH_LENGTH];
    size_t cdhash_length;
    uint64_t device;
    uint64_t inode;
    uint64_t size;
    uint64_t modification_seconds;
    uint64_t modification_nanoseconds;
} spaces_codex_sealed_identity_t;

#if DEBUG
// Debug-test seam for the provider-profile environment builder: constructs a profile from a
// descriptor selected by exact selector and returns the exact environment strings the spawn
// (cleanup = false) or cleanup (cleanup = true) site would emit. Not present in Release builds.
bool spaces_provider_profile_environment_build_for_testing(
    const char *selector, const char *provider_home, const char *temporary_directory,
    bool cleanup, char **state_environment, char **home_environment,
    char **temporary_environment);

// Debug-test seam for the collector above. Runs the identical probe, exact-one-frame/EOF proof,
// deadline, process-group reap, and evidence composition, bypassing only production signing /
// assessment admission and accepting a shorter bound so timeout branches are testable in seconds.
// The Codex executable path stays the fixed canonical constant — this cannot select it.
// `timeout_ms` must be positive and no larger than the production bound.
// Not present in Release builds.
// `observed_probe_group`, when non-NULL, receives the pid of the process group the run created,
// for use with `spaces_codex_probe_group_is_absent` below.
spaces_codex_preflight_status_t
spaces_codex_collect_preflight_evidence_for_testing_fixture(
    const char *runtime_executable,
    spaces_codex_preflight_evidence_t *evidence,
    int64_t timeout_ms,
    pid_t *observed_probe_group
);

// True when the given process group is entirely gone. Paired with the out-parameter above so a
// test asserts absence of the group *its own* run created: probe tests run concurrently, so a
// process-wide child check would report another test's live descendant as this run's leak.
bool spaces_codex_probe_group_is_absent(pid_t probe_group);

// Debug-test seams over the service-owned quarantine.
//
// Quarantine is the broker's answer to a group it has SIGKILLed but cannot yet prove absent: it
// replies bounded failure, fences every request that would spawn or touch a child, and keeps
// reaping in the background until absence is exact. The seams below exist because that background
// owner is a timer, and a timer is the one thing a test cannot make deterministic. Driving the
// tick directly turns "eventually clears" into an exact, ordered assertion.
//
// None of them can enroll a group, weaken a fence, or record an absence that the tick did not
// prove. Absent from Release builds.

// Runs exactly one quarantine tick on the calling thread — the same body the timer runs.
// Returns true when the group is now proven absent and the quarantine has cleared.
bool spaces_worker_quarantine_tick_for_testing(void);

// True while a group is quarantined. This is the predicate the request gates consult.
bool spaces_worker_quarantine_is_active_for_testing(void);

// The quarantined process group, or 0 when idle.
pid_t spaces_worker_quarantine_group_for_testing(void);

// Whether the quarantined group's leader has had its exit status observed (via WNOWAIT, without
// reaping) by this owner.
//
// This persists across ticks for the same reason the old exact-reap flag did: observation and the
// group finally emptying routinely happen on different ticks, and the tick that sees emptiness must
// not have to re-derive what an earlier one already established. Under the pin law the reap itself
// is always exact by construction — it is performed only by this owner, only as the last act — so
// the separate provenance flag collapses into this one.
bool spaces_worker_quarantine_leader_status_observed_for_testing(void);

// True once the quarantined group's leader has been reaped and the owner has moved to probe-only.
//
// This is the durable half of the pin law made observable. Before the reap the group is pinned and
// the tick runs the full protocol; after it the identifier is reusable and the only legal operation
// for the rest of its life is a signal-0 probe. The phase persists across ticks precisely so that a
// post-reap tick cannot re-derive "still pinned" and signal an identifier the owner no longer owns.
bool spaces_worker_quarantine_is_reaped_awaiting_esrch_for_testing(void);

// Forces the next post-reap ESRCH confirmation to report the group still present, arming one probe.
//
// Without this the transition is unobservable: a leader reaped as its group's last member answers
// ESRCH on the first probe, so the reap and the clear land on the same tick and no tick ever runs
// in the reaped phase. Arming it forces a second tick to happen there, which is the only way to
// assert that the second tick signals nothing, waits for nothing, and reaps nothing. Only the
// probe's verdict is forced; the reap and the phase persist for real.
void spaces_worker_force_next_post_reap_probe_present_for_testing(void);

// Counts of what the quarantine actually did, so the post-reap rules can be asserted directly.
//
// "Sent no signal" and "performed no wait or reap" are negative facts about code that ran, and no
// return value or state read can establish them: a tick that wrongly re-signalled a reaped
// identifier would still return false and still leave the fence up, so every other observable
// would match a correct run. These count the operations at their single call sites instead.
//
// Signals and waits are counted apart from probes because only the first two are forbidden once
// the group is reaped; the signal-0 probe is the one permitted operation. Reset before the window
// under test, then read after it.
void spaces_worker_quarantine_reset_operation_counts_for_testing(void);

// Group signals sent with a nonzero signal number — the operation pin-law rule 4 forbids forever
// once the identifier has been reaped.
uint64_t spaces_worker_quarantine_nonzero_signal_count_for_testing(void);

// Calls into the WNOWAIT observation and the final reap. Both release-or-consume child state and
// are equally forbidden after the reap, so they share one counter.
uint64_t spaces_worker_quarantine_wait_count_for_testing(void);

// Signal-0 existence probes. The permitted post-reap operation; counted to prove the tick did do
// something rather than silently returning early.
uint64_t spaces_worker_quarantine_probe_count_for_testing(void);

// Calls into enrollment, counted at its single entry point.
//
// Ownership must transfer exactly once. A second enrollment while one is active fail-stops, and
// under the fail-stop observation seam that refusal is only counted — so the resulting state looks
// identical to a single correct transfer. This counts the calls themselves, which is the only way
// to tell "settlement enrolled once" from "settlement enrolled and the caller enrolled again".
uint64_t spaces_worker_quarantine_enroll_count_for_testing(void);

// Drives the real settlement functions against a caller-owned group.
//
// These are the production entry points, so a test exercises the actual pinned protocol — signal,
// WNOWAIT observation, enumeration, reap-last, post-reap ESRCH confirmation — and the actual
// ownership epilogue, rather than a restatement of them. Return value is the settlement verdict:
// true only when absence was proven.
//
// `origin_generation` is the provenance the settlement enrolls under when it cannot prove absence:
// settlement owns that transfer itself, exactly once, so a test asserts both the verdict and the
// branding. Pass 0 for a group that is not a worker generation — a probe or cleanup child — which
// is the case in which no absence may ever be recorded.
bool spaces_worker_settle_process_group_for_testing(
    pid_t process_group, bool leader_status_observed, uint64_t origin_generation
);
bool spaces_worker_settle_process_group_until_for_testing(
    pid_t process_group,
    bool leader_status_observed,
    int64_t timeout_ms,
    uint64_t origin_generation
);


// Runs the real provider-cleanup helper against a caller-supplied runtime, so the rule that its
// settlement verdict is load-bearing can be asserted. A cleanup whose group cannot be proven absent
// must enroll that group and fail the call rather than return a reusable result.
bool spaces_worker_run_provider_cleanup_for_testing(
    const char *runtime_executable,
    const void *body,
    size_t body_length,
    const spaces_codex_sealed_identity_t *sealed_identity,
    void **reply_body,
    size_t *reply_body_length
);

// Counts fail-stops instead of aborting, so the rule can be observed being reached.
//
// Enrolment fail-stops when it cannot establish ownership — a second enrolment while one is active,
// or a timer that cannot be created — because the alternative is a broker that believes it owns a
// group nothing is reaping. That is enforced by `abort()`, which a test cannot survive, so DEBUG
// builds can switch it to counting. Production has no such switch. While observing, enrolment
// unwinds cleanly instead of proceeding, so no half-applied state is left behind.
void spaces_worker_quarantine_observe_fail_stop_for_testing(bool observe);
uint64_t spaces_worker_quarantine_fail_stop_count_for_testing(void);

// Forces the next enrollment's timer creation to fail, arming exactly one call.
//
// A timer that cannot be created means the fence would go up with nothing ever ticking: the group
// is never reaped and the broker is fenced forever with no path back to idle. `dispatch_source_create`
// cannot be made to fail from outside, so this forces the branch; everything downstream of it is
// the real refusal path.
void spaces_worker_fail_next_quarantine_timer_for_testing(void);

// Enrolls with the ownership timer created but suspended, so the test drives every tick itself.
//
// Ownership is not relaxed: the fence, the XPC transaction, the enrolled state and the timer are
// all exactly as in production, and each tick the test runs is the production tick. Only the
// *background* ticker is withheld. Tests that assert an ordering — pre-reap the leader, then
// prove the fail-stop — otherwise race the 100 ms owner, which can legitimately observe,
// enumerate, reap and clear first and fail the assertion on timing rather than behaviour.
// Sticky until cleared; the singleton reset clears it between tests.
void spaces_worker_quarantine_drive_ticks_manually_for_testing(bool manual);

// Enrolls a group the test itself created and has already SIGKILLed, so the fence and the tick
// can be observed without provoking a real broker fault. The entry precondition is the caller's:
// enroll re-sends SIGKILL defensively, exactly as the production path does.
// Enrolls a group the test owns. The entry precondition is the caller's and is now stronger: the
// group must be *pin-held*, meaning its leader is still unreaped, which is what makes enrollment's
// signal provably reach that group rather than a reused id.
void spaces_worker_quarantine_enroll_for_testing(
    pid_t process_group, bool leader_status_observed, uint64_t origin_generation
);

// Drives the real force-cleanup path against a test-owned generation, so the ownership handoff is
// asserted on the shipping code rather than on a re-implementation. The caller owns the group and
// must pass it pin-held. Returns whether absence was proven.
bool spaces_worker_force_cleanup_for_testing(pid_t process_group, uint64_t worker_generation);

// The child the test generation still claims. Zero after an unproven cleanup that transferred
// ownership: the quarantine is then the sole owner, and a generation still pointing at the group
// would settle it again on the next reset — a second enrollment, which fail-stops.
pid_t spaces_worker_force_cleanup_child_for_testing(void);

// Whether the test generation is still latched terminal. A generation latched with no child behind
// it can neither reset nor start again.
bool spaces_worker_force_cleanup_terminal_finishing_for_testing(void);

// Drives the real terminal-FINISH ownership composition against a test-owned generation.
//
// The composition is the thing under test, not either half alone. FINISH calls
// `spaces_worker_wait_for_exit` and then completes teardown, and the defect being pinned here was
// that both halves settled the *same* child: wait-for-exit ran a full settlement and collapsed its
// three outcomes to a bool, and the reset that followed settled the identical group again. A clean
// exit therefore fail-stopped on the second settlement's `ECHILD`, and a quarantined one left the
// generation and the quarantine both claiming the group before re-settling and re-enrolling it.
//
// Only a pass-through can assert the fix: the rule is about how many settlements the *production*
// path performs and which fields it leaves set, and only the production path can be asked. The
// caller owns `process_group` and must pass it pin-held, exactly as the broker does.
//
// Returns whether the finish proved a clean exit — which is exactly the condition under which the
// broker sends its `finished` reply rather than cancelling the peer.
bool spaces_worker_terminal_finish_for_testing(pid_t process_group, uint64_t worker_generation);

// The child the test generation still claims after a terminal finish. Zero on both the proven and
// the transferred outcome: absence leaves nothing to own, and a quarantined group is owned solely
// by the quarantine, so a generation still naming it would settle it a second time on the next
// reset — the fail-stop case.
pid_t spaces_worker_terminal_finish_child_for_testing(void);

// Whether the test generation is still latched terminal after a finish. A generation latched with
// no child behind it can neither reset nor start again.
bool spaces_worker_terminal_finish_terminal_finishing_for_testing(void);

// How many settlements the terminal-finish composition performed, counted at the single entry
// point of the settlement helper.
//
// This is the assertion the bool verdict made impossible. A double settlement of a clean exit
// fail-stops on the second call's `ECHILD`, and a double settlement of a quarantined group enrolls
// twice — but under the fail-stop observation seam both leave state that a correct single run
// could also produce. Counting the calls is the only way to tell one settlement from two.
void spaces_worker_reset_settlement_count_for_testing(void);
uint64_t spaces_worker_settlement_count_for_testing(void);

// Abandons quarantine state without proving absence, so one test cannot fence another. It
// deliberately signals nothing: the caller owns whatever group it enrolled.
void spaces_worker_quarantine_reset_for_testing(void);

// Points the quarantine's absence recording at a test-owned generation and clears it.
//
// The absence rule — recorded only on an exact reap, never on ECHILD, never for a probe group —
// is the one part of the tick with no other observable effect, so without a readback its tests
// would assert nothing. This does not weaken the rule; it only gives it somewhere inspectable
// to write. Call before enrolling.
void spaces_worker_quarantine_use_test_generation_for_testing(void);

// Whether the tick branded `worker_generation` absent. False unless the test generation is in use.
bool spaces_worker_quarantine_absence_recorded_for_testing(uint64_t worker_generation);

// Forces the next `spaces_worker_child_discard` to report absence-unknown, which is the only way
// to reach the post-spawn failed-discard branch without an actually unkillable child. It arms
// exactly one discard and then disarms itself; the discard still really kills and reaps.
void spaces_worker_fail_next_child_discard_for_testing(void);

// Forces the next deadline-aware settlement to report absence-unknown, arming exactly one call.
//
// The quarantine expiry branch is otherwise unreachable on a healthy machine: it is for a group
// that survives SIGKILL, which needs a process wedged in uninterruptible sleep behind a broken
// device. Every group a test can create dies promptly. Only the verdict is forced — signals are
// still delivered and the reap still attempted — so the enrollment that follows is the real path.
void spaces_worker_fail_next_settlement_for_testing(void);

// The descriptor readiness rule used by every bounded read and write.
//
// Exposed because hangup is reported differently on each side of a pipe and only one of those is
// reachable through the collector: a drained read end reports POLLHUP *with* POLLIN, so the
// collector's own path cannot distinguish the rules, while a hung-up write end reports POLLHUP
// with no POLLOUT at all. Requiring `revents & events` therefore spun in poll until the deadline
// expired on a peer that was already gone, converting an immediate EPIPE into a full timeout.
// Driving the real predicate is the only way to pin both sides.
//
// `timeout_ms` is a relative bound; the seam converts it to the monotonic deadline the production
// callers pass. Returns whatever the production predicate returns.
bool spaces_worker_wait_descriptor_ready_for_testing(
    int descriptor, short events, int64_t timeout_ms
);

// Makes the next collector run spend `stall_ms` after the probe has been reaped and its group
// settled — the window occupied in production by report #2's signature evaluation, which has no
// deadline parameter and is therefore checked against the bound rather than interrupted by it.
//
// It is the only way to reach "every stage succeeded, but the total overran": by that point the
// probe has already exited, so no fixture script can still consume time. Arms one run, then
// disarms. It cannot extend a deadline, skip a stage, or make a late run report OK.
void spaces_codex_stall_next_preflight_after_probe_for_testing(int64_t stall_ms);

// The same injection one stage later:  is spent after report #2 has been taken and
// matched, standing in for that evaluation's own duration. Paired with the seam above so each
// deadline re-check is separately load-bearing rather than masked by the other.
void spaces_codex_stall_next_preflight_after_report_for_testing(int64_t stall_ms);

// How many times report #2 has been taken on the calling thread, monotonically increasing.
//
// Thread-local, not process-wide: other suites run their own collectors concurrently, and a
// process-wide count would be bumped by them — making the "count unchanged" assertion below unsound
// in exactly the direction that hides a regression.
//
// The two deadline re-checks are intentionally redundant for a late run, so "the run failed"
// cannot tell them apart. This can: the post-settlement check exists so that an already-expired
// run performs no further unbounded work, and the only observable consequence of that is report
// #2 never being taken. Read it before and after a run and compare.
uint64_t spaces_codex_preflight_second_report_count_for_testing(void);
#endif


#if DEBUG

// Debug-test seams over the two pure private-shape validators.
//
// Both are exact-shape predicates with no I/O, so tests drive the real functions the service and
// client use rather than a Swift restatement of their rules. Neither can send, receive, spawn,
// or select a path. Absent from Release builds.

// The service-side request validator: exact key set, exact count, and the exact XPC value type
// required for every key, plus the CDHash width and nanosecond-range rules.
bool spaces_worker_exact_keys_for_testing(
    xpc_object_t message, const char *operation, bool start, bool persistent
);

// The client-side identity-drift reply validator, and a builder producing the canonical shape
// the service sends so tests can mutate exactly one thing at a time.
bool spaces_worker_reply_is_persistent_codex_unavailable_for_testing(xpc_object_t reply);
xpc_object_t spaces_worker_make_persistent_codex_unavailable_reply_for_testing(void);
#endif

typedef struct spaces_worker_broker_client *spaces_worker_broker_client_t;

spaces_worker_broker_client_t spaces_worker_broker_client_create(
    const char *service_identifier,
    const char *peer_signing_identifier
);

int32_t spaces_worker_broker_client_exchange(
    spaces_worker_broker_client_t client,
    const char *operation,
    uint64_t generation,
    uint64_t sequence,
    const void *body,
    size_t body_length,
    const char *worker_ref,
    const char *host_signing_algorithm,
    const void *host_public_key,
    size_t host_public_key_length,
    const char *provider_state_ref,
    void **reply_body,
    size_t *reply_body_length
);

// Starts one persistent Codex generation bound to a sealed executable identity.
//
// A dedicated entry point rather than a fourteenth parameter on the generic exchange above:
// this is the only operation that may carry an identity, and an ordinary start must have no way
// to express one. `identity` must not be NULL.
int32_t spaces_worker_broker_client_start_persistent_codex(
    spaces_worker_broker_client_t client,
    uint64_t generation,
    const void *body,
    size_t body_length,
    const char *worker_ref,
    const char *host_signing_algorithm,
    const void *host_public_key,
    size_t host_public_key_length,
    const char *provider_state_ref,
    const spaces_codex_sealed_identity_t *identity,
    void **reply_body,
    size_t *reply_body_length
);

// Starts or stops the independently supervised read-only Codex app-server observer.
// The source token is carried only as XPC data and is never placed in argv.
int32_t spaces_worker_broker_client_set_codex_observer_enabled(
    spaces_worker_broker_client_t client,
    bool enabled,
    const char *source_uid,
    const void *source_token,
    size_t source_token_length
);

int32_t spaces_worker_broker_client_interrupt(
    spaces_worker_broker_client_t client,
    uint64_t generation,
    const void *body,
    size_t body_length,
    void **reply_body,
    size_t *reply_body_length
);

int32_t spaces_worker_broker_client_force_cleanup(
    spaces_worker_broker_client_t client,
    uint64_t generation,
    const void *interruption_sha256,
    size_t interruption_sha256_length
);

int32_t spaces_worker_broker_client_query_force_cleanup_proof(
    spaces_worker_broker_client_t client,
    uint64_t generation,
    const void *interruption_sha256,
    size_t interruption_sha256_length
);

int32_t spaces_worker_broker_client_query_absence_proof(
    spaces_worker_broker_client_t client,
    uint64_t generation
);

int32_t spaces_worker_broker_client_recovery_successor_teardown(
    spaces_worker_broker_client_t client,
    uint64_t generation,
    const void *cancellation_request_sha256,
    size_t cancellation_request_sha256_length
);

// Requests operation-19 evidence from the authenticated WorkerXPC broker.
// Returns EX_OK and fills `evidence`, EX_UNAVAILABLE for an unusable installation, or
// EX_PROTOCOL when the private reply shape itself is malformed — which the caller must treat
// as a fatal bridge protocol violation rather than a provider state.
int32_t spaces_worker_broker_client_codex_preflight(
    spaces_worker_broker_client_t client,
    spaces_codex_preflight_evidence_t *evidence
);
int32_t spaces_worker_broker_client_claude_code_preflight(
    spaces_worker_broker_client_t client,
    spaces_claude_code_preflight_evidence_t *evidence
);

// Starts the private transaction and runs its two provider observations. The returned token is
// opaque and binds the later classifier and finalization calls to this exact authenticated peer.
int32_t spaces_worker_broker_client_codex_diagnostic_collect(
    spaces_worker_broker_client_t client, int artifact_fd,
    const void *transaction_nonce, size_t transaction_nonce_length,
    uint64_t compatibility_generation,
    spaces_codex_transaction_token_t *transaction_token
);

// Runs the fixed non-provider classifier with four inherited descriptors only.
int32_t spaces_worker_broker_client_codex_classifier(
    spaces_worker_broker_client_t client,
    int artifact_fd, int receipt_fd, int classification_fd,
    const void *transaction_nonce, size_t transaction_nonce_length,
    uint64_t compatibility_generation,
    const spaces_codex_transaction_token_t *transaction_token,
    const void *preparation_receipt_sha256, size_t preparation_receipt_sha256_length,
    const void *release_bindings_sha256, size_t release_bindings_sha256_length
);

// Acknowledges exact publication or proven rollback after HostAgent has completed restoration.
int32_t spaces_worker_broker_client_codex_diagnostic_finalize(
    spaces_worker_broker_client_t client,
    const void *transaction_nonce, size_t transaction_nonce_length,
    uint64_t compatibility_generation,
    const spaces_codex_transaction_token_t *transaction_token,
    bool publication_succeeded, bool rollback_proven
);

// Cleans up after one provider turn, against an explicitly supplied predecessor seal.
//
// `identity` is a parameter rather than something the client remembers from an earlier start,
// and that is the whole point. A cached seal can only ever authorize cleanup inside the same
// client that ran the turn: after the Host restarts, or on any fresh connection, the cache is
// empty and the cleanup that must still happen becomes impossible. Worse, a cache is state that
// can drift from the turn it claims to describe.
//
// The seal therefore travels with the cleanup request itself, carried down from the Host's
// operation-15 body, so a fresh client with no history can clean up after a turn it never ran.
// Must not be NULL, and its CDHash must be exactly `SPACES_CODEX_REPORT_CDHASH_LENGTH` bytes.
int32_t spaces_worker_broker_client_provider_cleanup(
    spaces_worker_broker_client_t client,
    const void *body,
    size_t body_length,
    const char *provider_state_ref,
    const spaces_codex_sealed_identity_t *identity,
    void **reply_body,
    size_t *reply_body_length
);

void spaces_worker_broker_client_cancel(spaces_worker_broker_client_t client);

void spaces_worker_broker_client_destroy(spaces_worker_broker_client_t client);
void spaces_worker_broker_reply_destroy(void *reply_body);
#include "SpacesClaudeProfileObservation.h"

// Claude Code profile custody mirrors the Codex profile API.  It selects only the
// compile-time Claude descriptor and never accepts provider paths or executable names.
typedef spaces_codex_profile_state_t spaces_claude_code_profile_state_t;
spaces_claude_code_profile_state_t spaces_claude_code_provider_profile_state(
    const char *provider_home, uid_t expected_owner);
spaces_claude_code_profile_state_t spaces_prepare_claude_code_provider_profile_layout(
    const char *provider_home);
bool spaces_resolve_claude_code_provider_profile(
    bool create, char **provider_home, char **temporary_directory);
#if DEBUG
bool spaces_resolve_claude_code_provider_profile_at_for_testing(
    const char *user_home, uid_t expected_owner, bool create,
    char **provider_home, char **temporary_directory);
#endif
#include "SpacesXPCPersistentClaudeCode.h"
#endif
