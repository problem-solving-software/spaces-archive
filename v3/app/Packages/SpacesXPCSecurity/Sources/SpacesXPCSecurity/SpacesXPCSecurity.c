#include "SpacesXPCSecurity.h"
#include "SpacesXPCPersistentClaudeCode.h"
#include "SpacesCodexEnrollmentInternal.h"
#include "CodexProfileBootstrapBroker.h"
#include "CodexInstalledImagePolicy.h"
#include "ClaudeInstalledImagePolicy.h"
#include "CodexCompatibilityClassifierRoute.h"
#include "ProviderProfile.h"
#include "SpacesLocalProviderRuntimeProfile.h"
#include "ClaudeCodeAccountProbeBroker.h"
#include <dispatch/dispatch.h>
#include <CoreFoundation/CoreFoundation.h>
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <limits.h>
#include <poll.h>
#include <pwd.h>
#include <Security/Security.h>
#include <signal.h>
#include <spawn.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sysexits.h>
#include <sys/acl.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include <xpc/xpc.h>
static const char *spaces_probe_operation = "spaces.gate0.authenticated-probe.v1";
static const char *spaces_probe_nonce = "spaces-gate0-fixed-nonauthorizing-probe";
static const char *spaces_worker_start_operation = "spaces.worker.start.v1";
static const char *spaces_worker_persistent_codex_start_operation =
    "spaces.worker.start-persistent-codex.v1";
static const char *spaces_worker_advance_operation = "spaces.worker.advance.v1";
static const char *spaces_worker_finish_operation = "spaces.worker.finish.v1";
static const char *spaces_worker_interrupt_operation = "spaces.worker.interrupt.v1";
static const char *spaces_worker_force_cleanup_operation = "spaces.worker.force-cleanup.v1";
static const char *spaces_worker_prove_absence_operation = "spaces.worker.prove-absence.v1";
static const char *spaces_worker_recovery_successor_teardown_operation =
    "spaces.worker.recovery-successor-teardown.v1";
static const char *spaces_worker_provider_cleanup_operation =
    "spaces.worker.provider-cleanup.v1";
static const char *spaces_worker_codex_preflight_operation =
    "spaces.worker.codex-preflight.v1";
static const char *spaces_worker_codex_compatibility_diagnostic_operation __attribute__((unused)) =
    "spaces.worker.codex-compatibility-diagnostic.v1";
static const char *spaces_worker_request_operation = "spaces.worker.request.v1";
static const char *spaces_worker_finished_operation = "spaces.worker.finished.v1";
static const char *spaces_worker_interrupted_operation = "spaces.worker.interrupted.v1";
static const char *spaces_worker_force_cleanup_proof_operation =
    "spaces.worker.force-cleanup-proof.v1";
static const char *spaces_worker_absence_proof_operation =
    "spaces.worker.absence-proof.v1";
static const char *spaces_worker_recovery_successor_teardown_proof_operation =
    "spaces.worker.recovery-successor-teardown-proof.v1";
static const char *spaces_worker_provider_cleanup_result_operation =
    "spaces.worker.provider-cleanup-result.v1";
static const char *spaces_worker_codex_preflight_result_operation =
    "spaces.worker.codex-preflight-result.v1";
static const char *spaces_worker_claude_code_preflight_operation = "spaces.worker.claude-code-preflight.v1";
static const char *spaces_worker_claude_code_preflight_result_operation = "spaces.worker.claude-code-preflight-result.v1";
// The reply to a well-formed persistent start whose sealed identity is no longer current.
//
// A distinct operation rather than an error on the ordinary start reply: identity drift is an
// ordinary provider state — the user updated Codex — and the peer is behaving correctly by
// asking. Reusing the malformed-reply path would take the bridge down for something that is not
// a fault, and reusing the ordinary success shape would make "unavailable" indistinguishable
// from a start that produced an empty body.
static const size_t spaces_worker_maximum_frame_bytes = 1024 * 1024;
static const size_t spaces_worker_maximum_ref_bytes = 512;
static const size_t spaces_worker_interruption_digest_bytes = 32;
static const int spaces_worker_control_input_descriptor = 3;
static const int spaces_worker_control_output_descriptor = 4;
static const int64_t spaces_worker_force_cleanup_reply_timeout = 30 * NSEC_PER_SEC;
static const int64_t spaces_worker_force_cleanup_proof_timeout = 30 * NSEC_PER_SEC;
static const int64_t spaces_worker_force_cleanup_exchange_timeout = 6 * NSEC_PER_SEC;
static const int64_t spaces_worker_force_cleanup_control_timeout = 6 * NSEC_PER_SEC;
static const int64_t spaces_worker_provider_cleanup_io_timeout_ms = 20000;
static const char *spaces_codex_provider_state_ref =
    "spaces.provider-state.codex.default.v1";
static const char *spaces_codex_local_user_provider_state_ref =
    "spaces.provider-state.codex.local-user.v1";
static const char *spaces_claude_code_provider_state_ref =
    "spaces.provider-state.claude-code.default.v1";
// Status-probe account source only. Never a persistent-start selector: it appears in the probe
// lane's Worker environment so the Worker knows which account was asked for, and nowhere else.
static const char *spaces_claude_code_local_user_provider_state_ref =
    "spaces.provider-state.claude-code.local-user.v1";
static const spaces_provider_profile_descriptor_t spaces_codex_profile_descriptor = {
    "Codex", ".codex", "spaces.provider-state.codex.default.v1"
};
static const spaces_provider_profile_descriptor_t spaces_claude_code_profile_descriptor = {
    "ClaudeCode", ".claude", "spaces.provider-state.claude-code.default.v1"
};
#include "ProviderProfileEnvironment.inc"
typedef spaces_provider_profile_t spaces_codex_cleanup_profile_t;
static bool spaces_codex_live_profile_is_safe(
    const char *provider_home,
    const char *temporary_directory
);
static bool spaces_worker_sealed_identity_still_current(
    const spaces_codex_sealed_identity_t *identity
);
static int64_t spaces_worker_monotonic_milliseconds(void);
typedef enum {
    SPACES_WORKER_IDLE = 0,
    SPACES_WORKER_STARTING = 1,
    SPACES_WORKER_ACTIVE = 2
} spaces_worker_stage_t;
typedef struct {
    pid_t child;
    int input_descriptor;
    int output_descriptor;
    int control_input_descriptor;
    int control_output_descriptor;
} spaces_worker_child_t;
typedef struct spaces_worker_generation spaces_worker_generation_t;
struct spaces_worker_generation {
    pid_t child;
    int input_descriptor;
    int output_descriptor;
    int control_input_descriptor;
    int control_output_descriptor;
    uint64_t generation;
    atomic_uint_fast64_t next_sequence;
    spaces_worker_stage_t stage;
    dispatch_semaphore_t control_lock;
    dispatch_semaphore_t terminal_lock;
    dispatch_semaphore_t force_lock;
    dispatch_semaphore_t absence_lock;
    dispatch_semaphore_t recovery_teardown_lock;
    dispatch_semaphore_t reset_lock;
    dispatch_semaphore_t diagnostic_transaction_lock;
    spaces_codex_transaction_fence_t diagnostic_transaction_fence;
    atomic_uint_fast64_t spawning_generation;
    atomic_uint_fast64_t control_generation;
    atomic_uintptr_t control_peer;
    atomic_uintptr_t service_peer;
    atomic_bool terminal_finishing;
    uint64_t forced_proof_generation;
    uint8_t forced_proof_digest[32];
    uint64_t absence_proof_generation;
    uint64_t recovery_teardown_proof_generation;
    uint8_t recovery_teardown_proof_digest[32];
    bool direct_child_reaped;
    // The exit status observed alongside `direct_child_reaped`. Carried rather than re-derived:
    // an enrollment that claims the status was observed must hand over the status that actually
    // was, not a stand-in reconstructed from the flag.
    int direct_child_status;
};
struct spaces_worker_broker_client {
    xpc_session_t session;
    uint64_t generation;
    uint64_t next_sequence;
    spaces_worker_stage_t stage;
    dispatch_semaphore_t state_lock;
    dispatch_semaphore_t exchange_lock;
    dispatch_semaphore_t control_lock;
    dispatch_semaphore_t terminal_lock;
    dispatch_semaphore_t force_lock;
    dispatch_group_t in_flight;
    bool closing;
    bool finishing;
    bool cancelled;
    uint64_t forced_proof_generation;
    uint8_t forced_proof_digest[32];
    // Deliberately no cached sealed identity.
    //
    // Cleanup must launch against the same image execution did, but caching that seal on the
    // client made the cache itself the authority — and a cache can only authorize cleanup
    // inside the same client that ran the turn. After a Host restart the cache is empty and the
    // cleanup that must still happen becomes impossible, which is precisely the case that
    // matters. The seal now travels with the operation-15 cleanup request, so a fresh client
    // with no history can clean up after a turn it never ran.
};

// The pin law, and the three primitives that implement it.
//
// A signal to `-P` is only provably aimed at *our* process group while the direct child is
// unreaped. An unreaped child — zombie included — reserves its pid, and a process group cannot be
// created with id P unless a process with pid P exists, so while the leader is unreaped no other
// group can hold P. Once it is reaped that guarantee is gone, and the older probe-then-signal shape
// was racy: between `kill(-P, 0)` succeeding and `kill(-P, SIGKILL)` landing, the last member can
// exit, the id can wrap and be reused, and the signal reaches a stranger. POSIX offers no atomicity
// there, so the previous claim that a same-pass probe made re-signalling safe was simply false.
//
// The fix is to never need a post-reap signal:
//
//   1. Observe the leader's exit status with `WNOWAIT`, which does not reap — the pin survives
//      observation, so status becomes known while signalling is still safe.
//   2. Decide emptiness by *enumerating* the group with `proc_listpgrppids`, which is authoritative
//      while P is pinned. Signal and re-signal freely in this state; every one is provably ours.
//   3. Reap last, and only once enumeration shows nothing but the leader. There is by then nothing
//      left to signal, so releasing the pin costs nothing.
//   4. After the reap, only ever probe with signal 0 to confirm ESRCH. Never signal again.
//
// Emptiness deliberately is not tested with `kill(-P, 0)`: on this kernel a zombie-only group
// answers EPERM rather than ESRCH, so a probe-based test would never observe the group as empty.
// The kernel assumptions above are pinned by tests rather than trusted.

// Signal-result classification lives in `spaces_worker_signal_pinned_group` rather than in a
// standalone predicate. The old helper treated ESRCH and EPERM alike as benign, which was right
// for EPERM — a group holding nothing but its unreaped zombie leader has no live process to
// deliver to — but wrong for ESRCH once the pin is validated first: a proven pin reserves the id,
// so the group cannot have vanished, and ESRCH there is a lost pin rather than an ordinary
// "already gone". Folding the classification into the gate is what lets the two be told apart.

// Operation counters for the quarantine's post-reap phase assertions. Declared here because the
// wait primitives below increment them; the seams that read and reset them live with the rest of
// the quarantine code. Incremented only in DEBUG.
static _Atomic uint64_t spaces_worker_quarantine_nonzero_signal_count;
static _Atomic uint64_t spaces_worker_quarantine_wait_count;
static _Atomic uint64_t spaces_worker_quarantine_probe_count;
static _Atomic uint64_t spaces_worker_quarantine_enroll_count;

// Observes the leader's exit status without reaping it, keeping the pin.
//
// Returns true when the leader has exited and `status` holds its wait status. `still_running` is
// set when the leader is alive — a normal, non-terminal outcome. A false return with
// `still_running` clear means the pin is gone or unknowable, which is an integrity violation the
// caller must fail-stop on rather than interpret.
static bool spaces_worker_observe_leader_exit(
    pid_t process_group, int *status, bool *still_running, bool *integrity_violation
) {
    *still_running = false;
    *integrity_violation = false;
#if DEBUG
    atomic_fetch_add_explicit(
        &spaces_worker_quarantine_wait_count, 1, memory_order_acq_rel
    );
#endif
    while (true) {
        siginfo_t info;
        memset(&info, 0, sizeof(info));
        int result = waitid(P_PID, (id_t)process_group, &info, WEXITED | WNOWAIT | WNOHANG);
        if (result < 0) {
            if (errno == EINTR) continue;
            // ECHILD here means the pin was released without our reap — bookkeeping corruption or
            // an external reaper. Under reap-last this is unreachable on any legitimate path.
            *integrity_violation = true;
            return false;
        }
        // A zero si_pid with a zero return is WNOHANG's "nothing to report": still running.
        if (info.si_pid == 0) {
            *still_running = true;
            return false;
        }
        // Reconstruct a wait status from the siginfo so callers keep using the same accessors.
        if (info.si_code == CLD_EXITED) {
            *status = (info.si_status & 0xFF) << 8;
        } else {
            *status = info.si_status & 0x7F;
        }
        return true;
    }
}

// True when the group holds nothing but its own (unreaped) leader.
//
// Authoritative only while P is pinned, which is the only state this is called from. A negative
// count is treated as not-empty so a transient enumeration failure can never be mistaken for
// proof of emptiness.
static bool spaces_worker_group_is_empty_but_leader(pid_t process_group) {
    pid_t members[256];
    int count = proc_listpgrppids(
        process_group, members, (int)sizeof(members)
    );
    if (count < 0) return false;
    if (count == 0) return true;
    for (int index = 0; index < count && index < (int)(sizeof(members) / sizeof(members[0]));
         index += 1) {
        // Enumeration order is not documented, so the leader is searched for rather than assumed
        // to be first — this kernel in fact returns stragglers ahead of it.
        if (members[index] != process_group) return false;
    }
    return true;
}

// The final reap. Only legitimate once enumeration has proven the group empty but for the leader:
// this is the step that releases the pin, so nothing may remain that would need signalling.
// Returns false only on an integrity violation.
static bool spaces_worker_reap_pinned_leader(pid_t process_group, int *status) {
#if DEBUG
    atomic_fetch_add_explicit(
        &spaces_worker_quarantine_wait_count, 1, memory_order_acq_rel
    );
#endif
    while (true) {
        pid_t result = waitpid(process_group, status, 0);
        if (result == process_group) return true;
        if (result < 0 && errno == EINTR) continue;
        return false;
    }
}

// Service-owned quarantine: the background owner of a group that has been SIGKILLed but cannot
// yet be proven absent.
//
// Two invariants collide in the worst case. An authenticated request must be answered inside a
// hard deadline, and a process group this broker spawned may never be abandoned while its absence
// is unproven. A descendant in uninterruptible sleep — a wedged driver, a dead NFS mount —
// survives SIGKILL for as long as the kernel holds it, so no synchronous wait can honor both: the
// old code chose the second and wedged the single broker permanently on one such process, with no
// reply ever sent.
//
// Quarantine resolves it by transferring ownership rather than waiting. The request thread replies
// bounded failure immediately; an in-service background owner that has *already* delivered SIGKILL
// keeps reaping and probing until absence is exact, and every request that could spawn or touch a
// child is fenced meanwhile. Neither invariant is traded away: the bound is honored because the
// handler never blocks unboundedly, and the group stays owned because the owner outlives the reply.
//
// This is a file-scope singleton, which is the explicitly permitted service-owned-cleanup
// exception to the broker's statelessness. One group at a time suffices: the broker admits one
// child, and preflight requires idle.
// The two states of a quarantined group under the pin law. The distinction is load-bearing, not
// descriptive: it is what decides whether a tick may signal at all.
//
// While PINNED the leader is unreaped, so `-P` provably names our group and the tick runs the full
// protocol — signal, observe via WNOWAIT, enumerate, reap last. The moment the reap lands the pin
// is released and the identifier becomes reusable, so from then on the tick must do nothing but
// probe. Carrying this as an explicit, persisted phase rather than inferring it from the other
// flags is the whole point: the previous shape re-entered the top of the tick after a post-reap
// probe that had not yet returned ESRCH and unconditionally re-sent SIGKILL to an identifier whose
// pin it had already released — a signal that could reach an unrelated group. Rule 4 of the pin
// law is "after the reap, probe only, and never signal that identifier again", and a phase that
// only exists inside one tick's stack frame cannot enforce a rule that spans ticks.
typedef enum {
    // The leader is still unreaped. Signalling is safe; the full protocol runs.
    SPACES_WORKER_QUARANTINE_PINNED = 0,
    // The reap has happened. Absence is not yet confirmed, so the fence stays up, but the only
    // legal operation on this identifier for the rest of its life is a signal-0 probe.
    SPACES_WORKER_QUARANTINE_REAPED_AWAITING_ESRCH = 1,
} spaces_worker_quarantine_phase_t;

static struct {
    _Atomic bool active;
    pid_t process_group;
    // Which half of the pin law this group is in. Persisted across ticks, and checked before
    // anything else a tick might do, so no post-reap tick can reach a signal, a wait, an
    // enumeration, or a second reap.
    spaces_worker_quarantine_phase_t phase;
    // One fact, not two. The old pair tracked "accounted for" separately from "exactly reaped"
    // because a wait reporting no such child set the first without establishing the second. Under
    // the pin law that case cannot arise on a legitimate path — the leader is never reaped by
    // anyone but this owner, and only as the last act — so it is an integrity violation rather
    // than a state to carry. What remains is whether the exit status has been observed, and what
    // it was; the reap itself is always exact by construction.
    bool leader_status_observed;
    int leader_status;
    // 0 for probe groups, which have no generation an absence could ever be recorded against.
    uint64_t origin_generation;
    dispatch_source_t timer;
    dispatch_queue_t queue;
    // Held while quarantined so launchd cannot idle-exit the service out from under the owner.
    // `xpc_transaction_begin`/`_end` is the public API for exactly this: it is the XPC runtime's
    // own "work is in flight, do not idle-exit me" signal, and unlike the private per-process
    // transaction SPI it is present in the SDK this target builds against. The flag tracks the
    // outstanding begin so the matching end is issued exactly once.
    bool transaction_held;
    dispatch_semaphore_t lock;
} spaces_worker_quarantine;

static const int64_t spaces_worker_quarantine_tick_ms = 100;

#if DEBUG
// Counts fail-stops instead of aborting, so a test can prove the rule is reached. Production has no
// such switch: `spaces_worker_quarantine_fail_stop` aborts unconditionally in Release.
//
// Process-global rather than thread-local, unlike the other arming seams.
//
// Swift Testing may resume a test body on a different thread than it started on, so an arming set
// before an `await` is not reliably visible to the call that consumes it — the arming would be
// silently missed and the real `abort()` would fire. These are safe as globals because every
// quarantine-touching test holds an exclusive lock for its whole body, so only one can be in
// observation mode at a time. The seams that stay thread-local are consumed synchronously within a
// single C call, with no suspension point in between.
static _Atomic bool spaces_worker_quarantine_fail_stop_observed_mode;
static _Atomic uint64_t spaces_worker_quarantine_fail_stop_count;

void spaces_worker_quarantine_observe_fail_stop_for_testing(bool observe) {
    if (observe) {
        atomic_store_explicit(
            &spaces_worker_quarantine_fail_stop_count, 0, memory_order_release
        );
    }
    atomic_store_explicit(
        &spaces_worker_quarantine_fail_stop_observed_mode, observe, memory_order_release
    );
}

uint64_t spaces_worker_quarantine_fail_stop_count_for_testing(void) {
    return atomic_load_explicit(
        &spaces_worker_quarantine_fail_stop_count, memory_order_acquire
    );
}

// Forces the next enrollment's timer creation to fail. Global for the same reason as the
// observation switch above, and equally protected by the tests' exclusive lock.
static _Atomic bool spaces_worker_quarantine_timer_failure_armed;

void spaces_worker_fail_next_quarantine_timer_for_testing(void) {
    atomic_store_explicit(
        &spaces_worker_quarantine_timer_failure_armed, true, memory_order_release
    );
}

static bool spaces_worker_quarantine_timer_failure_is_armed(void) {
    return atomic_exchange_explicit(
        &spaces_worker_quarantine_timer_failure_armed, false, memory_order_acq_rel
    );
}

// Creates the timer but leaves it suspended, so a test drives the tick itself.
//
// Not a relaxation of ownership: the fence, the transaction, the enrolled state and the timer all
// exist exactly as in production, and every tick a test runs is the real one. What it removes is
// the *background* ticker racing the test. A test that pre-reaps a leader to prove the fail-stop
// is asserting an ordering, and with a live 100 ms timer the owner can legitimately observe,
// enumerate, reap and clear before the test's own step lands — the assertion then fails on
// timing rather than on behaviour. Sticky rather than one-shot, because a single test body drives
// many ticks; cleared by the singleton reset between tests.
static _Atomic bool spaces_worker_quarantine_manual_tick_mode;

void spaces_worker_quarantine_drive_ticks_manually_for_testing(bool manual) {
    atomic_store_explicit(
        &spaces_worker_quarantine_manual_tick_mode, manual, memory_order_release
    );
}

static bool spaces_worker_quarantine_manual_ticks(void) {
    return atomic_load_explicit(
        &spaces_worker_quarantine_manual_tick_mode, memory_order_acquire
    );
}

// Forces the next post-reap ESRCH confirmation to report the group still present, arming exactly
// one probe.
//
// This is the only way to separate the reap from its confirmation on a healthy machine. In
// practice a group whose leader has just been reaped as the last member answers ESRCH on the very
// first probe, so the reap and the clear land on the same tick and the phase transition is never
// observed as a durable state — the tick after the reap simply never happens. That makes the
// regression invisible: the old code re-entered the top of the tick and re-sent SIGKILL to an
// identifier whose pin it had already released, and no test could reach that line.
//
// Only the probe's verdict is forced. The reap really happened, the phase is really persisted, and
// the tick that follows is the real one — which is exactly what must be proven to send no signal.
// Global rather than thread-local, like the other quarantine seams: the tick can run on the
// timer's queue rather than the arming thread, and every quarantine test holds the exclusive
// singleton lock for its whole body.
static _Atomic bool spaces_worker_quarantine_probe_presence_armed;

void spaces_worker_force_next_post_reap_probe_present_for_testing(void) {
    atomic_store_explicit(
        &spaces_worker_quarantine_probe_presence_armed, true, memory_order_release
    );
}

static bool spaces_worker_quarantine_probe_presence_is_armed(void) {
    return atomic_exchange_explicit(
        &spaces_worker_quarantine_probe_presence_armed, false, memory_order_acq_rel
    );
}
#endif

// Counts what a tick actually did to the group, so the post-reap phase can be asserted directly
// rather than inferred from its outcome.
//
// "Sent no signal" and "did not wait" are negative facts about code that ran, and no return value
// or state read can establish them: a tick that wrongly re-sent SIGKILL to a reaped identifier
// would still return false and still leave the fence up, so every observable would match a correct
// run. Counting the operations at their single call sites makes the violation visible.
//
// Nonzero signals and waits are counted separately from probes because only the first two are
// forbidden after the reap; the probe is the one permitted operation.
void spaces_worker_quarantine_reset_operation_counts_for_testing(void) {
    atomic_store_explicit(
        &spaces_worker_quarantine_nonzero_signal_count, 0, memory_order_release
    );
    atomic_store_explicit(&spaces_worker_quarantine_wait_count, 0, memory_order_release);
    atomic_store_explicit(&spaces_worker_quarantine_probe_count, 0, memory_order_release);
    atomic_store_explicit(&spaces_worker_quarantine_enroll_count, 0, memory_order_release);
}

uint64_t spaces_worker_quarantine_enroll_count_for_testing(void) {
    return atomic_load_explicit(
        &spaces_worker_quarantine_enroll_count, memory_order_acquire
    );
}

uint64_t spaces_worker_quarantine_nonzero_signal_count_for_testing(void) {
    return atomic_load_explicit(
        &spaces_worker_quarantine_nonzero_signal_count, memory_order_acquire
    );
}

uint64_t spaces_worker_quarantine_wait_count_for_testing(void) {
    return atomic_load_explicit(
        &spaces_worker_quarantine_wait_count, memory_order_acquire
    );
}

uint64_t spaces_worker_quarantine_probe_count_for_testing(void) {
    return atomic_load_explicit(
        &spaces_worker_quarantine_probe_count, memory_order_acquire
    );
}

// Declared ahead of its definition: the signal gate below fail-stops on every ownership failure,
// and the enforcement point itself sits with the rest of the quarantine machinery.
static void spaces_worker_quarantine_fail_stop(void);

// The single gate every nonzero group signal passes through, and the place the pin is re-proven.
//
// The pin law says a signal to `-P` is safe only while the leader is unreaped. Every call site
// previously justified its own signal by an argument about the surrounding code — "the caller
// guarantees the leader is unreaped", "we have not reached the reap yet" — and those arguments
// were locally true but unenforced: they rest on a *cached* belief about a fact the kernel owns.
// A stale belief is exactly how a signal reaches a reused identifier, and the belief is only ever
// checked where a human remembered to check it.
//
// This makes the check unconditional and immediate. Directly before the signal, a fresh
// `waitid(P_PID, WEXITED | WNOWAIT | WNOHANG)` asks the kernel whether we still own this pid:
//
//   - `si_pid == 0` — nothing to report, the leader is alive and unreaped. Pin held.
//   - `si_pid == process_group` — the leader is an unreaped zombie we still own. Pin held, and
//     the exact status it reports may refresh the caller's cache.
//   - `ECHILD` — the pin is gone: reaped by someone, or never ours. Fail-stop, no signal.
//   - any other `si_pid`, or any other error — ownership is not what we believe. Fail closed.
//
// The window between this check and the `kill` is not a hole the way the withdrawn probe-then-
// signal shape was. There, the group could empty and the id be reused because nothing held the
// id. Here the only actor that can release this pin is the reap-last helper on this same owner,
// and it never runs concurrently with a signal on the same group. What the check catches is a
// *bookkeeping* divergence — a caller signalling on the strength of a belief the kernel no longer
// agrees with — which is precisely the class the raw call sites could not catch.
//
// Returns true when the signal was sent. A false return always means nothing was signalled.
static bool spaces_worker_signal_pinned_group(
    pid_t process_group, int signal_number, bool *status_observed, int *status
) {
    if (process_group <= 0) {
        spaces_worker_quarantine_fail_stop();
        return false;
    }
    // Fresh, never cached: an `already observed` flag is a statement about the past, and the whole
    // point of this gate is that the past is not evidence of present ownership.
    while (true) {
        siginfo_t info;
        memset(&info, 0, sizeof(info));
        int result = waitid(
            P_PID, (id_t)process_group, &info, WEXITED | WNOWAIT | WNOHANG
        );
        if (result < 0) {
            if (errno == EINTR) continue;
            // ECHILD, or anything else: the pin is not provably ours. No signal, no probe, no
            // enrollment — the caller is fail-stopped rather than allowed to aim at this id.
            spaces_worker_quarantine_fail_stop();
            return false;
        }
        if (info.si_pid == 0) break;               // alive and unreaped
        if (info.si_pid != process_group) {        // someone else's child under our id
            spaces_worker_quarantine_fail_stop();
            return false;
        }
        // An exactly-matching exited leader is still pinned, and reports a status worth caching:
        // the caller may be about to enroll, and an enrollment must carry the status that truly
        // was rather than a stand-in.
        if (status_observed != NULL && status != NULL && !*status_observed) {
            *status = info.si_code == CLD_EXITED
                ? (info.si_status & 0xFF) << 8
                : info.si_status & 0x7F;
            *status_observed = true;
        }
        break;
    }
#if DEBUG
    // Incremented immediately before the signal, so the count is exactly the number of signals
    // that were actually sent — a validation that fails-stops above contributes nothing.
    atomic_fetch_add_explicit(
        &spaces_worker_quarantine_nonzero_signal_count, 1, memory_order_acq_rel
    );
#endif
    if (kill(-process_group, signal_number) == 0) return true;
    // ESRCH after a validated pin is a contradiction: the pin we just proved reserves the id, so
    // the group cannot have ceased to exist. Treat it as a lost pin rather than an ordinary
    // "already gone".
    if (errno == ESRCH) {
        spaces_worker_quarantine_fail_stop();
        return false;
    }
    // EPERM is ordinary here: a group holding nothing but its unreaped zombie leader has no live
    // process to deliver to. That is the state settlement is driving toward, not a fault.
    if (errno == EPERM) return true;
    // Anything else is unclassified, so it fails closed rather than being read as success.
    spaces_worker_quarantine_fail_stop();
    return false;
}

// The tick's group signal. Every nonzero signal a tick sends goes through here, so the count is
// exact by construction rather than by inspection.
static void spaces_worker_quarantine_signal_group(pid_t process_group, int signal_number) {
    bool status_observed = spaces_worker_quarantine.leader_status_observed;
    int status = spaces_worker_quarantine.leader_status;
    if (spaces_worker_signal_pinned_group(
            process_group, signal_number, &status_observed, &status
        )) {
        // A fresh exact observation may have arrived with the validation; keep it rather than
        // re-deriving it from a later wait.
        spaces_worker_quarantine.leader_status_observed = status_observed;
        spaces_worker_quarantine.leader_status = status;
    }
}

// The post-reap existence probe, and the only operation permitted on a reaped identifier.
//
// Returns true when the group is proven absent. Never signals: `kill(-P, 0)` sends nothing and
// only asks whether a deliverable target exists. Any non-ESRCH answer — EPERM included, which is
// what a reused identifier owned by another user reports — means "not proven absent", which
// retains the fence and schedules another probe rather than escalating to a signal.
static bool spaces_worker_quarantine_probe_reports_absent(pid_t process_group) {
#if DEBUG
    atomic_fetch_add_explicit(
        &spaces_worker_quarantine_probe_count, 1, memory_order_acq_rel
    );
    if (spaces_worker_quarantine_probe_presence_is_armed()) return false;
#endif
    return kill(-process_group, 0) < 0 && errno == ESRCH;
}

// The single enforcement point for "ownership cannot be established".
//
// Aborting is a real cost — it takes the service down — but the service is restartable by launchd,
// and the entry precondition guarantees SIGKILL was already delivered, so what survives a crash is
// kernel-wedged rather than cooperatively alive and the kernel owns its reap. The alternative is a
// live-but-lying broker: fenced forever with nothing ticking, or silently abandoning a group it
// promised to own. An ownership mechanism that cannot be established must not be pretended.
static void spaces_worker_quarantine_fail_stop(void) {
#if DEBUG
    if (atomic_load_explicit(
        &spaces_worker_quarantine_fail_stop_observed_mode, memory_order_acquire
    )) {
        atomic_fetch_add_explicit(
            &spaces_worker_quarantine_fail_stop_count, 1, memory_order_acq_rel
        );
        return;
    }
#endif
    abort();
}

// The fixed allowance granted *after* SIGKILL, and only then.
//
// Expressed as a deadline rather than an attempt count: an attempt count is a bound on iterations,
// not on time, so it overruns on a loaded machine and truncates on a fast one. It is short because
// its only job is to absorb the ordinary case where the kernel reaps a moment after the signal —
// anything longer is the quarantine's problem, not the request thread's.
static const int64_t spaces_worker_kill_settle_ms = 500;

#if DEBUG
// Forces the next deadline-aware settlement to report absence-unknown, arming exactly one call.
//
// This is the only way to reach the expiry branch on a healthy machine: quarantine is for a group
// that survives SIGKILL, which requires a process wedged in uninterruptible sleep behind a broken
// device. Every group a test can create dies promptly, so without this the branch is unreachable
// and its tests would be vacuous. Only the verdict is forced — the signals are still delivered and
// the reap still attempted, so the enrollment that follows is the real one.
// Thread-local rather than process-global.
//
// A global flag is stolen by whichever settlement runs first, and other suites call this same
// function concurrently — so the arming test would intermittently observe an ordinary success
// while an unrelated run took the forced failure. Scoping the arming to the thread that set it
// makes the seam address exactly the call the test is about to make.
static _Thread_local bool spaces_worker_settle_failure_armed;

void spaces_worker_fail_next_settlement_for_testing(void) {
    spaces_worker_settle_failure_armed = true;
}

static bool spaces_worker_settle_failure_is_armed(void) {
    bool armed = spaces_worker_settle_failure_armed;
    spaces_worker_settle_failure_armed = false;
    return armed;
}

// Counts settlements at the single entry point of the status-carrying helper.
//
// The exactly-once rule has no other observable: a second settlement of a clean exit fail-stops on
// `ECHILD`, and a second settlement of a quarantined group enrolls again — but under the fail-stop
// observation seam both refusals are merely counted, so the resulting state is indistinguishable
// from one correct settlement. Only the call count separates them. Thread-local for the same
// reason the failure seam is: concurrent suites settle through this function too, and a global
// would attribute their calls to the test reading it.
static _Thread_local uint64_t spaces_worker_settlement_count;

void spaces_worker_reset_settlement_count_for_testing(void) {
    spaces_worker_settlement_count = 0;
}

uint64_t spaces_worker_settlement_count_for_testing(void) {
    return spaces_worker_settlement_count;
}
#endif

static spaces_worker_generation_t *spaces_worker_quarantine_generation = NULL;

static void spaces_worker_record_absence(
    spaces_worker_generation_t *generation,
    uint64_t worker_generation
);

static void spaces_worker_quarantine_initialize(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        spaces_worker_quarantine.lock = dispatch_semaphore_create(1);
        spaces_worker_quarantine.queue = dispatch_queue_create(
            "com.spaces.worker.quarantine", DISPATCH_QUEUE_SERIAL
        );
    });
}

// The fence the request gates consult. Deliberately a plain atomic read: it is checked on every
// admission decision, and it only ever needs to answer "is a group still unaccounted for".
static bool spaces_worker_quarantine_active(void) {
    return atomic_load_explicit(&spaces_worker_quarantine.active, memory_order_acquire);
}

// Records the absence, clears every piece of quarantine state, and drops the fence.
//
// Called with the lock held and with absence already proven by this owner's own reap plus a
// confirming ESRCH probe; it releases the lock on every path and returns true. Shared by the two
// places that can reach proven-absence — the tick that performs the reap and confirms immediately,
// and a later probe-only tick whose earlier confirmation had not yet come back — so the clearing
// order, which drops the fence last, is written once rather than duplicated.
static bool spaces_worker_quarantine_clear_locked(void) {
    uint64_t origin_generation = spaces_worker_quarantine.origin_generation;
    // The reap was performed by this owner and was exact by construction, so absence is
    // established. Probe groups carry generation 0 and have nothing to record against.
    if (origin_generation != 0 && spaces_worker_quarantine_generation != NULL) {
        spaces_worker_record_absence(
            spaces_worker_quarantine_generation, origin_generation
        );
    }
    spaces_worker_quarantine.process_group = 0;
    spaces_worker_quarantine.phase = SPACES_WORKER_QUARANTINE_PINNED;
    spaces_worker_quarantine.leader_status_observed = false;
    spaces_worker_quarantine.leader_status = 0;
    spaces_worker_quarantine.origin_generation = 0;
    dispatch_source_t timer = spaces_worker_quarantine.timer;
    spaces_worker_quarantine.timer = NULL;
    bool release_transaction = spaces_worker_quarantine.transaction_held;
    spaces_worker_quarantine.transaction_held = false;
    // The fence drops last, after every piece of state it protects is already cleared.
    atomic_store_explicit(
        &spaces_worker_quarantine.active, false, memory_order_release
    );
    dispatch_semaphore_signal(spaces_worker_quarantine.lock);
    if (timer != NULL) {
#if DEBUG
        // A manually-driven timer was never resumed; releasing it suspended would trap.
        if (spaces_worker_quarantine_manual_ticks()) dispatch_resume(timer);
#endif
        dispatch_source_cancel(timer);
        dispatch_release(timer);
    }
    if (release_transaction) xpc_transaction_end();
    return true;
}

// One tick of the background owner, factored out so tests can drive it directly. A timer is the
// one part of this design a test cannot make deterministic, and "clears eventually" is a much
// weaker assertion than "clears exactly when the group is proven gone".
//
// Returns true when the group has been proven absent and the quarantine has cleared.
//
// Identifier-reuse safety rests entirely on the pin, never on an existence probe: the old rule —
// that re-signalling is safe as long as a probe in the same pass saw the group present — was
// withdrawn as false, since the last member can exit and the identifier be reused between the
// probe and the signal. What makes every signal here safe is that it happens only in the PINNED
// phase, where the leader is unreaped and therefore reserves the identifier. Once the reap
// releases the pin the group moves to REAPED_AWAITING_ESRCH permanently and this function will
// never signal, wait, enumerate, or reap that identifier again.
static bool spaces_worker_quarantine_tick(void) {
    dispatch_semaphore_wait(spaces_worker_quarantine.lock, DISPATCH_TIME_FOREVER);
    if (!atomic_load_explicit(&spaces_worker_quarantine.active, memory_order_acquire)) {
        dispatch_semaphore_signal(spaces_worker_quarantine.lock);
        return true;
    }
    pid_t process_group = spaces_worker_quarantine.process_group;

    // Phase first, before anything that could touch the group. Past the reap the pin is gone and
    // the identifier is reusable, so this branch may only probe: no signal, no wait, no
    // enumeration, no second reap. Any non-ESRCH answer — including EPERM, which is what a
    // reused-and-foreign group reports — retains the fence and schedules another probe rather
    // than escalating.
    if (spaces_worker_quarantine.phase == SPACES_WORKER_QUARANTINE_REAPED_AWAITING_ESRCH) {
        if (!spaces_worker_quarantine_probe_reports_absent(process_group)) {
            dispatch_semaphore_signal(spaces_worker_quarantine.lock);
            return false;
        }
        return spaces_worker_quarantine_clear_locked();
    }

    // The group is pinned for the whole of this branch — the leader is unreaped by construction,
    // since enrollment only accepts pin-held groups and the reap below is the last act. Every
    // signal therefore provably reaches our group and needs no existence probe first.
    spaces_worker_quarantine_signal_group(process_group, SIGKILL);

    if (!spaces_worker_quarantine.leader_status_observed) {
        int status = 0;
        bool still_running = false;
        bool integrity_violation = false;
        if (spaces_worker_observe_leader_exit(
                process_group, &status, &still_running, &integrity_violation
            )) {
            spaces_worker_quarantine.leader_status = status;
            spaces_worker_quarantine.leader_status_observed = true;
        } else if (integrity_violation) {
            // The pin is gone without our reap. No further signal, probe, or absence record.
            dispatch_semaphore_signal(spaces_worker_quarantine.lock);
            spaces_worker_quarantine_fail_stop();
            return false;
        }
    }

    // Emptiness is decided by enumeration while pinned, never by a signal-0 probe: a zombie-only
    // group does not answer ESRCH, so a probe could never observe emptiness here.
    if (!spaces_worker_quarantine.leader_status_observed
        || !spaces_worker_group_is_empty_but_leader(process_group)) {
        dispatch_semaphore_signal(spaces_worker_quarantine.lock);
        return false;
    }

    // Nothing remains but the pinned leader, so releasing the pin costs nothing.
    int reaped_status = 0;
    if (!spaces_worker_reap_pinned_leader(process_group, &reaped_status)) {
        dispatch_semaphore_signal(spaces_worker_quarantine.lock);
        spaces_worker_quarantine_fail_stop();
        return false;
    }

    // The pin is now released. Record that fact *before* the first probe, so a probe that does not
    // answer ESRCH — or a crash between the two — can never leave a later tick believing the group
    // is still pinned and re-signalling it. Persisting after the probe would leave exactly the
    // window rule 4 exists to close.
    spaces_worker_quarantine.phase = SPACES_WORKER_QUARANTINE_REAPED_AWAITING_ESRCH;

    // Post-reap: probe only, and only to confirm ESRCH. Never signal this id again.
    if (!spaces_worker_quarantine_probe_reports_absent(process_group)) {
        // A straggler zombie whose parent just died is reaped by init within moments, so this is
        // retried on the next tick rather than treated as failure. The pin is gone, so every
        // retry is a probe and nothing more — the phase set above is what guarantees it.
        dispatch_semaphore_signal(spaces_worker_quarantine.lock);
        return false;
    }

    return spaces_worker_quarantine_clear_locked();
}

// Enrolls a group whose absence could not be proven synchronously.
//
// Entry precondition: SIGKILL has already been delivered to the group. Enroll re-sends it rather
// than trusting the caller, because that precondition is the reason a lost quarantine (service
// death) is safe: whatever survives is kernel-wedged, not cooperatively alive, and the kernel and
// init own its eventual reap.
//
// Two ways this can fail to establish ownership, and neither may be survived silently.
//
// A second enrollment while one is active is a programming error: the broker admits one child and
// preflight requires idle, so it cannot legitimately happen. Keeping the first group and returning
// would leave the *second* group abandoned — SIGKILLed but unowned, unreaped, and with nothing
// tracking it — which is precisely the state quarantine exists to make impossible.
//
// A timer that cannot be created is the same failure wearing different clothes: the fence would go
// up with nothing ever ticking, so the group is never reaped and the broker is fenced forever with
// no path back to idle. Silent and unrecoverable.
//
// Both therefore fail-stop. Aborting is a real cost — it takes the service down — but the service
// is restartable by launchd and the entry precondition guarantees SIGKILL was already delivered, so
// what survives a crash is kernel-wedged rather than cooperatively alive and the kernel owns its
// reap. The alternative is a live-but-lying broker: fenced forever, or silently abandoning groups
// it promised to own. An ownership mechanism that cannot be established must not be pretended.
// Enrollment accepts only pin-held groups.
//
// That is what makes the defensive signal below unconditionally safe: the caller guarantees the
// leader is still unreaped, so `-P` provably names our group. The old signature carried a
// "was it reaped" flag and signalled regardless, which meant an enrollment whose pin had already
// been lost would fire a group signal at a numeric id that could have been reused. There is no
// longer any such caller: a lost pin is an integrity violation that fail-stops instead. In
// particular a group that has already been reaped — including one whose post-reap ESRCH
// confirmation did not come back — is never enrolled; that path fail-stops, because enrollment
// signals and state 2 of the pin law forbids signalling a reaped id forever.
//
// `leader_status_observed` reports whether the caller already observed the exit status via WNOWAIT;
// the quarantine re-observes it itself when not.
static void spaces_worker_quarantine_enroll(
    pid_t process_group,
    bool leader_status_observed,
    int leader_status,
    uint64_t origin_generation
) {
    if (process_group <= 0) return;
#if DEBUG
    // Counted at the single entry point, so "exactly once" is a fact about the calls that happened
    // rather than an inference from the resulting state. A duplicate enrollment fail-stops, and
    // under the DEBUG observation seam that is merely counted — so without this a test could not
    // distinguish one correct transfer from a second one that was refused.
    atomic_fetch_add_explicit(
        &spaces_worker_quarantine_enroll_count, 1, memory_order_acq_rel
    );
#endif
    spaces_worker_quarantine_initialize();
    // The entry precondition is that the leader is unreaped — but the precondition is re-proven
    // against the kernel rather than trusted, because a caller whose belief has gone stale is
    // exactly how a defensive signal lands on a reused id. A lost pin fail-stops here, before the
    // fence goes up and before anything is signalled or enrolled. Ordered before the fence so a
    // group that does pass is already under an uncatchable signal before the quarantine can be
    // observed as active.
    bool enrolled_status_observed = leader_status_observed;
    int enrolled_status = leader_status;
    spaces_worker_signal_pinned_group(
        process_group, SIGKILL, &enrolled_status_observed, &enrolled_status
    );
    leader_status_observed = enrolled_status_observed;
    leader_status = enrolled_status;

    dispatch_semaphore_wait(spaces_worker_quarantine.lock, DISPATCH_TIME_FOREVER);
    if (atomic_load_explicit(&spaces_worker_quarantine.active, memory_order_acquire)) {
        // Fail-stop in every configuration. Previously Release kept the incumbent and returned,
        // which silently abandoned the second group — unowned and unreaped — for the sake of
        // staying alive. A broker that has lost track of a group it killed is not in a state worth
        // preserving.
        dispatch_semaphore_signal(spaces_worker_quarantine.lock);
        spaces_worker_quarantine_fail_stop();
        // Only reachable under the DEBUG observation seam, where fail-stop is counted rather than
        // enforced. Returning keeps the incumbent intact so the observing test sees exactly one
        // enrollment, never a half-applied second one.
        return;
    }
    spaces_worker_quarantine.process_group = process_group;
    // Enrollment accepts only pin-held groups — a reaped group must never be enrolled, because
    // enrollment signals — so a new enrollment always starts in the pinned phase. Set explicitly
    // rather than relying on the clearing path, so a stale phase can never carry into a fresh
    // group and silence its legitimate signals.
    spaces_worker_quarantine.phase = SPACES_WORKER_QUARANTINE_PINNED;
    spaces_worker_quarantine.leader_status_observed = leader_status_observed;
    spaces_worker_quarantine.leader_status = leader_status;
    spaces_worker_quarantine.origin_generation = origin_generation;
    xpc_transaction_begin();
    spaces_worker_quarantine.transaction_held = true;
    // The fence is published before the timer starts and before this function returns, so the
    // caller's reply or cancel can never be observed ahead of it.
    atomic_store_explicit(&spaces_worker_quarantine.active, true, memory_order_release);

    // Timer creation cannot be made to fail from outside, so the seam skips the creation entirely
    // rather than creating one and discarding it: releasing a dispatch source that was never
    // resumed is itself a fatal error, so discarding would trap instead of exercising the refusal.
#if DEBUG
    bool timer_creation_forced_to_fail = spaces_worker_quarantine_timer_failure_is_armed();
#else
    const bool timer_creation_forced_to_fail = false;
#endif
    dispatch_source_t timer = timer_creation_forced_to_fail ? NULL : dispatch_source_create(
        DISPATCH_SOURCE_TYPE_TIMER, 0, 0, spaces_worker_quarantine.queue
    );
    // No timer means no owner: the fence would be up with nothing ever reaping the group, so the
    // broker would be fenced forever and the group never cleared. Fail-stop rather than pretend.
    if (timer == NULL) {
        spaces_worker_quarantine_fail_stop();
        // As above: DEBUG-observation only. The fence is rolled back rather than left up with
        // nothing ticking, which is the exact condition being refused.
        spaces_worker_quarantine.process_group = 0;
        spaces_worker_quarantine.phase = SPACES_WORKER_QUARANTINE_PINNED;
        spaces_worker_quarantine.leader_status_observed = false;
        spaces_worker_quarantine.leader_status = 0;
        spaces_worker_quarantine.origin_generation = 0;
        bool rollback_transaction = spaces_worker_quarantine.transaction_held;
        spaces_worker_quarantine.transaction_held = false;
        atomic_store_explicit(
            &spaces_worker_quarantine.active, false, memory_order_release
        );
        dispatch_semaphore_signal(spaces_worker_quarantine.lock);
        if (rollback_transaction) xpc_transaction_end();
        return;
    }
    dispatch_source_set_timer(
        timer,
        dispatch_time(
            DISPATCH_TIME_NOW, spaces_worker_quarantine_tick_ms * NSEC_PER_MSEC
        ),
        (uint64_t)spaces_worker_quarantine_tick_ms * NSEC_PER_MSEC,
        (uint64_t)spaces_worker_quarantine_tick_ms * NSEC_PER_MSEC / 10
    );
    dispatch_source_set_event_handler(timer, ^{
        spaces_worker_quarantine_tick();
    });
    spaces_worker_quarantine.timer = timer;
#if DEBUG
    // Suspended sources must not be released, so the reset path resumes it before cancelling.
    if (!spaces_worker_quarantine_manual_ticks()) dispatch_resume(timer);
#else
    dispatch_resume(timer);
#endif
    dispatch_semaphore_signal(spaces_worker_quarantine.lock);
}

// What a settlement actually did, as three distinct facts rather than one overloaded bool.
//
// The bool could not distinguish the two ways a settlement fails to prove absence, and the
// difference decides who owns the group afterwards. "Unproven, and I handed it to quarantine" and
// "unproven, and nobody owns it" both read as `false`, so a caller that cleaned up on `false` would
// either strand a group quarantine already owned or re-settle it — and re-settling enrolls a
// second time, which fail-stops the service. Naming the outcomes makes the ownership question
// answerable at the call site instead of guessed at.
typedef enum {
    // Absence is proven by this thread's own reap plus a confirming ESRCH. Nothing is enrolled and
    // the caller owns the teardown.
    SPACES_WORKER_SETTLEMENT_ABSENT = 0,
    // Absence is unproven and ownership has transferred to the quarantine, exactly once, branded
    // with the caller's generation. The caller must NOT settle, signal, reap, or enroll this group
    // again — it is no longer the owner.
    SPACES_WORKER_SETTLEMENT_QUARANTINED = 1,
    // Absence is unproven and no ownership transfer happened, because the pin could not be
    // established and the attempt already fail-stopped without signalling. Reachable in production
    // only as an argument-validation refusal; under the DEBUG fail-stop observation seam it is the
    // ordinary way a disproven pin returns.
    SPACES_WORKER_SETTLEMENT_FAILED = 2,
} spaces_worker_settlement_result_t;

// Settlement owns the ownership transfer outright: on every path that cannot prove absence it
// enrolls the group itself, exactly once, with the status it actually observed and the caller's
// provenance. Callers therefore never enroll — they only read the verdict.
//
// The previous shape split this in two and was unsound in both halves. Settlement enrolled
// internally with `origin_generation` hardcoded to 0 and `leader_status` 0, so a real generation's
// group was owned under probe-group provenance and could never have its absence recorded; then the
// caller, seeing `false`, enrolled the same group *again*, which is the "second enrollment while
// one is active" case and fail-stops the service. Passing the provenance down makes the transfer
// happen once, with the right generation and the honestly observed status.
static spaces_worker_settlement_result_t spaces_worker_settle_process_group_with_status(
    pid_t process_group,
    bool leader_status_already_observed,
    int already_observed_status,
    uint64_t origin_generation
) {
    if (process_group <= 0) return SPACES_WORKER_SETTLEMENT_FAILED;
#if DEBUG
    // Counted before any early return below, so a settlement that fail-stops still registers as a
    // settlement having been attempted — the exactly-once rule is about attempts, not successes.
    spaces_worker_settlement_count += 1;
    // Same seam as the deadline-aware form: only the emptiness verdict is forced, so the signals
    // are still delivered and the group is left genuinely pinned and unreaped rather than reaped
    // and then lied about. That is what makes the enrollment below the real ownership transfer.
    bool force_unproven = spaces_worker_settle_failure_is_armed();
#else
    const bool force_unproven = false;
#endif
    // Seeded from the caller's observation rather than zeroed. A caller that already observed the
    // leader via WNOWAIT knows its exit status, and dropping it here meant an enrollment carried a
    // fabricated status of 0 for a group whose real status was known.
    int leader_status = already_observed_status;
    bool leader_observed = leader_status_already_observed;

    // Pinned throughout: the caller guarantees the leader is unreaped, and the only reap is the
    // last act below, so every signal here provably reaches our group.
    if (!spaces_worker_signal_pinned_group(
            process_group, SIGTERM, &leader_observed, &leader_status
        )) {
        // A false return is a pin the gate could not establish, and it has already fail-stopped
        // without signalling. Enrolling here would be the one forbidden response: enrollment
        // itself signals `-P`, so it would aim at an id whose ownership was just disproven. The
        // ordinary "signalled but not yet gone" outcomes — EPERM against a zombie-only group —
        // return true and fall through to the drain below.
        return SPACES_WORKER_SETTLEMENT_FAILED;
    }

    // Attempt the polite exit first, then escalate; both windows share the same pinned protocol of
    // observe → enumerate → reap-last.
    for (size_t attempt = 0; attempt < 20; attempt += 1) {
        if (!leader_observed) {
            bool still_running = false;
            bool integrity_violation = false;
            if (spaces_worker_observe_leader_exit(
                    process_group, &leader_status, &still_running, &integrity_violation
                )) {
                leader_observed = true;
            } else if (integrity_violation) {
                spaces_worker_quarantine_fail_stop();
                return SPACES_WORKER_SETTLEMENT_FAILED;
            }
        }
        if (!force_unproven && leader_observed
            && spaces_worker_group_is_empty_but_leader(process_group)) {
            int reaped_status = 0;
            if (!spaces_worker_reap_pinned_leader(process_group, &reaped_status)) {
                spaces_worker_quarantine_fail_stop();
                return SPACES_WORKER_SETTLEMENT_FAILED;
            }
            if (kill(-process_group, 0) < 0 && errno == ESRCH) {
                return SPACES_WORKER_SETTLEMENT_ABSENT;
            }
            // The reap above released the pin, so `-P` no longer provably names our group and no
            // signal may ever be aimed at it again. Enrolling would do exactly that: enrollment's
            // defensive SIGKILL and the tick's per-pass SIGKILL are both justified solely by the
            // pin. A group that survives its own emptiness proof is an integrity violation, not a
            // state to own.
            spaces_worker_quarantine_fail_stop();
            return SPACES_WORKER_SETTLEMENT_FAILED;
        }
        usleep(50000);
    }

    // Same rule as the SIGTERM gate above: a disproven pin has already fail-stopped, nothing was
    // signalled, and the group must not be enrolled — enrollment signals.
    if (!spaces_worker_signal_pinned_group(
            process_group, SIGKILL, &leader_observed, &leader_status
        )) {
        return SPACES_WORKER_SETTLEMENT_FAILED;
    }
    for (size_t attempt = 0; attempt < 400; attempt += 1) {
        if (!leader_observed) {
            bool still_running = false;
            bool integrity_violation = false;
            if (spaces_worker_observe_leader_exit(
                    process_group, &leader_status, &still_running, &integrity_violation
                )) {
                leader_observed = true;
            } else if (integrity_violation) {
                spaces_worker_quarantine_fail_stop();
                return SPACES_WORKER_SETTLEMENT_FAILED;
            }
        }
        if (!force_unproven && leader_observed
            && spaces_worker_group_is_empty_but_leader(process_group)) {
            int reaped_status = 0;
            if (!spaces_worker_reap_pinned_leader(process_group, &reaped_status)) {
                spaces_worker_quarantine_fail_stop();
                return SPACES_WORKER_SETTLEMENT_FAILED;
            }
            if (kill(-process_group, 0) < 0 && errno == ESRCH) {
                return SPACES_WORKER_SETTLEMENT_ABSENT;
            }
            // The reap above released the pin, so `-P` no longer provably names our group and no
            // signal may ever be aimed at it again. Enrolling would do exactly that: enrollment's
            // defensive SIGKILL and the tick's per-pass SIGKILL are both justified solely by the
            // pin. A group that survives its own emptiness proof is an integrity violation, not a
            // state to own.
            spaces_worker_quarantine_fail_stop();
            return SPACES_WORKER_SETTLEMENT_FAILED;
        }
        // Still pinned, so re-signalling needs no probe to be safe.
        spaces_worker_signal_pinned_group(
            process_group, SIGKILL, &leader_observed, &leader_status
        );
        usleep(10000);
    }
    // Windows spent with absence unproven: transfer ownership rather than drop the group.
    spaces_worker_quarantine_enroll(
        process_group, leader_observed, leader_status, origin_generation
    );
    return SPACES_WORKER_SETTLEMENT_QUARANTINED;
}

// The ordinary-teardown entry point for callers that never observed the leader themselves, so
// there is no status to seed. Kept as a distinct name rather than a default argument because C has
// none, and because the status-carrying form should be visibly deliberate at its call sites.
static spaces_worker_settlement_result_t spaces_worker_settle_process_group(
    pid_t process_group,
    bool leader_status_already_observed,
    uint64_t origin_generation
) {
    return spaces_worker_settle_process_group_with_status(
        process_group, leader_status_already_observed, 0, origin_generation
    );
}

// Deadline-aware settlement for the operation-19 probe group.
//
// The preflight collector promises the caller exactly one bound covering everything it can
// control, so its settlement cannot use the fixed retry windows of the generation-teardown
// variant above: those add up to roughly ten seconds of grace *after* the deadline has already
// expired, which is precisely the unbounded tail the single-deadline rule exists to remove.
//
// Signals are still escalated in order — SIGTERM, then SIGKILL — but every wait is a poll
// against the shared deadline rather than a fixed sleep count, and expiry ends the attempt
// instead of buying another window. A group that has not gone away by the deadline is reported
// as still present; that is a failure the caller records, not something to keep waiting on.
static spaces_worker_settlement_result_t spaces_worker_settle_process_group_until(
    pid_t process_group,
    bool leader_status_already_observed,
    int already_observed_status,
    int64_t deadline_ms,
    uint64_t origin_generation
) {
    if (process_group <= 0) return SPACES_WORKER_SETTLEMENT_FAILED;
#if DEBUG
    bool force_unproven = spaces_worker_settle_failure_is_armed();
#else
    const bool force_unproven = false;
#endif
    int leader_status = already_observed_status;
    bool leader_observed = leader_status_already_observed;

    // The group is pinned for this whole function: the caller guarantees the leader is unreaped,
    // and the only reap is the last act below. Every signal here is therefore provably ours.
    if (!spaces_worker_signal_pinned_group(
            process_group, SIGTERM, &leader_observed, &leader_status
        )) {
        // As in the generation-teardown variant: a disproven pin has already fail-stopped and
        // signalled nothing, so it is neither enrolled nor signalled again here.
        return SPACES_WORKER_SETTLEMENT_FAILED;
    }

    // Phase 1: SIGTERM gets whatever remains of the shared deadline, no window of its own.
    while (deadline_ms >= 0) {
        int64_t now = spaces_worker_monotonic_milliseconds();
        if (now < 0 || now >= deadline_ms) break;
        if (!leader_observed) {
            bool still_running = false;
            bool integrity_violation = false;
            if (spaces_worker_observe_leader_exit(
                    process_group, &leader_status, &still_running, &integrity_violation
                )) {
                leader_observed = true;
            } else if (integrity_violation) {
                // The pin is gone without our reap: no further signal, probe, enrollment, or
                // absence record.
                spaces_worker_quarantine_fail_stop();
                return SPACES_WORKER_SETTLEMENT_FAILED;
            }
        }
        if (!force_unproven && leader_observed
            && spaces_worker_group_is_empty_but_leader(process_group)) {
            int reaped_status = 0;
            if (!spaces_worker_reap_pinned_leader(process_group, &reaped_status)) {
                spaces_worker_quarantine_fail_stop();
                return SPACES_WORKER_SETTLEMENT_FAILED;
            }
            if (kill(-process_group, 0) < 0 && errno == ESRCH) {
                return SPACES_WORKER_SETTLEMENT_ABSENT;
            }
            // Pin released by the reap above: no signal may target `-P` again, and enrollment
            // signals. See the settle_process_group counterpart — this is an integrity violation.
            spaces_worker_quarantine_fail_stop();
            return SPACES_WORKER_SETTLEMENT_FAILED;
        }
        usleep(2000);
    }

    // Phase 2: the deadline is spent. Escalate once — still pinned, so still safe — then allow one
    // short fixed settlement window for the kernel to finish.
    //
    // The waits here were once unbounded, on the reasoning that SIGKILL always completes promptly.
    // It does not: a process in uninterruptible sleep is neither cooperating nor reapable, and on a
    // single-instance broker one of them wedged the whole service with no reply ever sent.
    // Same rule as the SIGTERM gate above: a disproven pin has already fail-stopped, nothing was
    // signalled, and the group must not be enrolled — enrollment signals.
    if (!spaces_worker_signal_pinned_group(
            process_group, SIGKILL, &leader_observed, &leader_status
        )) {
        return SPACES_WORKER_SETTLEMENT_FAILED;
    }
    int64_t kill_settle_started_ms = spaces_worker_monotonic_milliseconds();
    int64_t kill_deadline_ms = kill_settle_started_ms < 0
        ? -1 : kill_settle_started_ms + spaces_worker_kill_settle_ms;
    while (kill_deadline_ms >= 0) {
        int64_t now = spaces_worker_monotonic_milliseconds();
        if (now < 0 || now >= kill_deadline_ms) break;
        if (!leader_observed) {
            bool still_running = false;
            bool integrity_violation = false;
            if (spaces_worker_observe_leader_exit(
                    process_group, &leader_status, &still_running, &integrity_violation
                )) {
                leader_observed = true;
            } else if (integrity_violation) {
                spaces_worker_quarantine_fail_stop();
                return SPACES_WORKER_SETTLEMENT_FAILED;
            }
        }
        if (!force_unproven && leader_observed
            && spaces_worker_group_is_empty_but_leader(process_group)) {
            int reaped_status = 0;
            if (!spaces_worker_reap_pinned_leader(process_group, &reaped_status)) {
                spaces_worker_quarantine_fail_stop();
                return SPACES_WORKER_SETTLEMENT_FAILED;
            }
            if (kill(-process_group, 0) < 0 && errno == ESRCH) {
                return SPACES_WORKER_SETTLEMENT_ABSENT;
            }
            // The reap above released the pin, so `-P` no longer provably names our group and no
            // signal may ever be aimed at it again. Enrolling would do exactly that: enrollment's
            // defensive SIGKILL and the tick's per-pass SIGKILL are both justified solely by the
            // pin. A group that survives its own emptiness proof is an integrity violation, not a
            // state to own.
            spaces_worker_quarantine_fail_stop();
            return SPACES_WORKER_SETTLEMENT_FAILED;
        }
        // Re-kill freely: the pin is still held, so no probe is needed to make this safe.
        spaces_worker_signal_pinned_group(
            process_group, SIGKILL, &leader_observed, &leader_status
        );
        usleep(2000);
    }
    // Absence is unproven and the allowance is spent. The group is never abandoned: it is handed to
    // the background owner with the leader still pinned, which is what lets that owner keep
    // signalling safely.
    spaces_worker_quarantine_enroll(
        process_group, leader_observed, leader_status, origin_generation
    );
    return SPACES_WORKER_SETTLEMENT_QUARANTINED;
}

static void spaces_worker_record_absence(
    spaces_worker_generation_t *generation,
    uint64_t worker_generation
);

static void spaces_worker_record_absence(
    spaces_worker_generation_t *generation,
    uint64_t worker_generation
) {
    if (worker_generation == 0) return;
    dispatch_semaphore_wait(generation->absence_lock, DISPATCH_TIME_FOREVER);
    generation->absence_proof_generation = worker_generation;
    dispatch_semaphore_signal(generation->absence_lock);
}

static bool spaces_worker_absence_is_recorded(
    spaces_worker_generation_t *generation,
    uint64_t worker_generation
) {
    dispatch_semaphore_wait(generation->absence_lock, DISPATCH_TIME_FOREVER);
    bool recorded = generation->absence_proof_generation == worker_generation;
    dispatch_semaphore_signal(generation->absence_lock);
    return recorded;
}

static void spaces_worker_generation_reset_locked(
    spaces_worker_generation_t *generation
) {
    uint64_t worker_generation = generation->generation;
    pid_t process_group = generation->child;
    bool direct_child_reaped = generation->direct_child_reaped;
    int direct_child_status = generation->direct_child_status;
    atomic_store_explicit(&generation->control_generation, 0, memory_order_release);
    atomic_store_explicit(&generation->control_peer, 0, memory_order_release);
    atomic_store_explicit(&generation->service_peer, 0, memory_order_release);
    if (generation->input_descriptor >= 0) close(generation->input_descriptor);
    if (generation->output_descriptor >= 0) close(generation->output_descriptor);
    dispatch_semaphore_wait(generation->control_lock, DISPATCH_TIME_FOREVER);
    if (generation->control_input_descriptor >= 0) close(generation->control_input_descriptor);
    if (generation->control_output_descriptor >= 0) close(generation->control_output_descriptor);
    dispatch_semaphore_signal(generation->control_lock);
    // A settlement that could not prove absence must not silently drop the group. Teardown itself
    // still completes — the reservation is released either way — but ownership of an unproven
    // group transfers to the background owner, and the fence keeps a fresh start from racing it.
    //
    // Settlement performs that transfer itself, exactly once, branded with this generation. This
    // site used to enroll a second time after settlement had already enrolled internally, which is
    // the fail-stop "second enrollment while one is active" case; and settlement's own enrollment
    // carried generation 0, so the absence could never be recorded against `worker_generation`.
    // The status and provenance now travel down instead. `direct_child_status` is honestly exact:
    // the flag is set only where the leader's exit was observed via WNOWAIT, and the status is the
    // one observed there — never the flag re-used as a status, which would enroll a fabricated
    // exit code.
    bool absent = process_group > 0 && spaces_worker_settle_process_group_with_status(
        process_group, direct_child_reaped, direct_child_status, worker_generation
    ) == SPACES_WORKER_SETTLEMENT_ABSENT;
    generation->child = 0;
    generation->input_descriptor = -1;
    generation->output_descriptor = -1;
    generation->control_input_descriptor = -1;
    generation->control_output_descriptor = -1;
    generation->generation = 0;
    generation->direct_child_reaped = false;
    generation->direct_child_status = 0;
    atomic_store_explicit(&generation->next_sequence, 1, memory_order_release);
    generation->stage = SPACES_WORKER_IDLE;
    if (absent) spaces_worker_record_absence(generation, worker_generation);
}

static void spaces_worker_generation_reset(spaces_worker_generation_t *generation) {
    if (atomic_load_explicit(
        &generation->terminal_finishing, memory_order_acquire
    )) return;
    dispatch_semaphore_wait(generation->reset_lock, DISPATCH_TIME_FOREVER);
    if (!atomic_load_explicit(
        &generation->terminal_finishing, memory_order_acquire
    )) spaces_worker_generation_reset_locked(generation);
    dispatch_semaphore_signal(generation->reset_lock);
}

static bool spaces_worker_force_cleanup_locked(
    spaces_worker_generation_t *generation,
    dispatch_semaphore_t service_exchange_lock
) {
    pid_t process_group = generation->child;
    if (process_group <= 0) return false;

    // Pinned — and re-proven at the gate rather than asserted from the generation's bookkeeping.
    // A false return is a disproven pin that already fail-stopped without signalling, so this
    // returns unproven and leaves the group to the caller's ownership handoff below.
    bool signal_status_observed = generation->direct_child_reaped;
    int signal_status = generation->direct_child_status;
    if (!spaces_worker_signal_pinned_group(
            process_group, SIGKILL, &signal_status_observed, &signal_status
        )) return false;
    generation->direct_child_reaped = signal_status_observed;
    generation->direct_child_status = signal_status;

    // Observed without reaping — the reap belongs to the settlement below, after enumeration.
    int status = 0;
    bool child_reaped = false;
    for (size_t attempt = 0; attempt < 500; attempt += 1) {
        bool still_running = false;
        bool integrity_violation = false;
        if (spaces_worker_observe_leader_exit(
                process_group, &status, &still_running, &integrity_violation
            )) {
            child_reaped = true;
            break;
        }
        if (integrity_violation) {
            spaces_worker_quarantine_fail_stop();
            return false;
        }
        usleep(10000);
    }
    if (!child_reaped) return false;
    if (dispatch_semaphore_wait(
        service_exchange_lock,
        dispatch_time(DISPATCH_TIME_NOW, spaces_worker_force_cleanup_exchange_timeout)
    ) != 0) return false;
    if (generation->input_descriptor >= 0) close(generation->input_descriptor);
    if (generation->output_descriptor >= 0) close(generation->output_descriptor);
    generation->input_descriptor = -1;
    generation->output_descriptor = -1;
    if (dispatch_semaphore_wait(
        generation->control_lock,
        dispatch_time(DISPATCH_TIME_NOW, spaces_worker_force_cleanup_control_timeout)
    ) != 0) {
        dispatch_semaphore_signal(service_exchange_lock);
        return false;
    }
    if (generation->control_input_descriptor >= 0) {
        close(generation->control_input_descriptor);
    }
    if (generation->control_output_descriptor >= 0) {
        close(generation->control_output_descriptor);
    }
    generation->control_input_descriptor = -1;
    generation->control_output_descriptor = -1;
    dispatch_semaphore_signal(generation->control_lock);

    // Settlement owns the pinned drain, the reap-last step, and — on a group it cannot prove
    // absent — the ownership transfer, branded with this generation so the eventual absence can be
    // recorded against it. The status observed above travels down so an enrollment carries the
    // exit status that actually was, not a stand-in.
    spaces_worker_settlement_result_t settlement =
        spaces_worker_settle_process_group_with_status(
            process_group, true, status, generation->generation
        );

    // Ownership handoff, and the reason the verdict is an enum rather than a bool.
    //
    // When settlement could not prove absence but *did* enroll, the quarantine is now the sole
    // owner of this group. The generation must therefore stop pointing at it — atomically, and
    // without settling, signalling, reaping or enrolling it a second time. Leaving `child` set was
    // the defect: the next ordinary reset would settle the very group quarantine already owns, and
    // that settlement's enrollment is the "second enrollment while one is active" case, which
    // fail-stops the service. Detaching here leaves exactly one owner.
    //
    // `terminal_finishing` is cleared on this path too. The caller only clears it when the proof
    // succeeded, so an unproven-but-owned generation would stay latched in the terminal state with
    // no child behind it — permanently unable to reset and unable to start again — while the group
    // it was latched for is already someone else's. Detached and unlatched, the broker returns to
    // idle and the quarantine fence alone holds new work off until the absence is recorded.
    if (settlement == SPACES_WORKER_SETTLEMENT_QUARANTINED) {
        atomic_store_explicit(&generation->control_generation, 0, memory_order_release);
        atomic_store_explicit(&generation->control_peer, 0, memory_order_release);
        atomic_store_explicit(&generation->service_peer, 0, memory_order_release);
        generation->child = 0;
        generation->generation = 0;
        generation->direct_child_reaped = false;
        generation->direct_child_status = 0;
        atomic_store_explicit(&generation->next_sequence, 1, memory_order_release);
        generation->stage = SPACES_WORKER_IDLE;
        atomic_store_explicit(
            &generation->terminal_finishing, false, memory_order_release
        );
        dispatch_semaphore_signal(service_exchange_lock);
        return false;
    }
    if (settlement != SPACES_WORKER_SETTLEMENT_ABSENT) {
        // Unproven and *not* transferred: the pin could not be established and the attempt already
        // fail-stopped without signalling. Ownership never moved, so the generation keeps pointing
        // at the group rather than detaching from something nobody owns.
        dispatch_semaphore_signal(service_exchange_lock);
        return false;
    }

    atomic_store_explicit(&generation->control_generation, 0, memory_order_release);
    atomic_store_explicit(&generation->control_peer, 0, memory_order_release);
    generation->child = 0;
    generation->generation = 0;
    generation->direct_child_reaped = false;
    generation->direct_child_status = 0;
    atomic_store_explicit(&generation->next_sequence, 1, memory_order_release);
    generation->stage = SPACES_WORKER_IDLE;
    dispatch_semaphore_signal(service_exchange_lock);
    return true;
}

static bool spaces_worker_wait_descriptor(int descriptor, short events) {
    struct pollfd poll_descriptor = { .fd = descriptor, .events = events, .revents = 0 };
    int result;
    do {
        result = poll(&poll_descriptor, 1, -1);
    } while (result < 0 && errno == EINTR);
    return result == 1 && (poll_descriptor.revents & events) != 0;
}

static bool spaces_worker_write_exact(int descriptor, const void *bytes, size_t length) {
    const uint8_t *cursor = bytes;
    while (length > 0) {
        if (!spaces_worker_wait_descriptor(descriptor, POLLOUT)) return false;
        ssize_t count = write(descriptor, cursor, length);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return false;
        cursor += (size_t)count;
        length -= (size_t)count;
    }
    return true;
}

static bool spaces_worker_read_exact(int descriptor, void *bytes, size_t length) {
    uint8_t *cursor = bytes;
    while (length > 0) {
        if (!spaces_worker_wait_descriptor(descriptor, POLLIN)) return false;
        ssize_t count = read(descriptor, cursor, length);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return false;
        cursor += (size_t)count;
        length -= (size_t)count;
    }
    return true;
}

static bool spaces_worker_write_frame(
    int descriptor, const void *bytes, size_t length
) {
    if (length == 0 || length > spaces_worker_maximum_frame_bytes) return false;
    uint8_t header[4] = {
        (uint8_t)(length >> 24), (uint8_t)(length >> 16),
        (uint8_t)(length >> 8), (uint8_t)length
    };
    return spaces_worker_write_exact(descriptor, header, sizeof(header))
        && spaces_worker_write_exact(descriptor, bytes, length);
}

static void *spaces_worker_read_frame(int descriptor, size_t *length) {
    uint8_t header[4];
    if (!spaces_worker_read_exact(descriptor, header, sizeof(header))) return NULL;
    size_t size = ((size_t)header[0] << 24) | ((size_t)header[1] << 16)
        | ((size_t)header[2] << 8) | (size_t)header[3];
    if (size == 0 || size > spaces_worker_maximum_frame_bytes) return NULL;
    void *bytes = malloc(size);
    if (bytes == NULL || !spaces_worker_read_exact(descriptor, bytes, size)) {
        free(bytes);
        return NULL;
    }
    *length = size;
    return bytes;
}

static int64_t spaces_worker_monotonic_milliseconds(void) {
    struct timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) return -1;
    return (int64_t)now.tv_sec * 1000 + now.tv_nsec / 1000000;
}

// Waits for the descriptor to become *actionable* — not merely readable or writable.
//
// `POLLHUP` and `POLLERR` are output-only conditions: the kernel reports them regardless of what
// was requested, and on a pipe whose writer closed cleanly it may report `POLLHUP` without also
// setting `POLLIN`. Requiring `revents & events` therefore turned the ordinary healthy shape — a
// probe that writes one frame and closes stdout — into a wait failure, and the collector reported
// `FAILURE` for a perfectly valid installation. It is fail-closed, so it was never a hole; it was
// a false negative on real installs.
//
// Hangup and error are treated as readiness, and the caller's own `read`/`write` decides what they
// mean. That is the only thing that can decide: on a read, 0 is a clean EOF and −1 is a genuine
// error; on a write, a hung-up peer surfaces as `EPIPE` and fails, which is correct. Deciding here
// instead would have to guess.
static bool spaces_worker_wait_descriptor_until(
    int descriptor, short events, int64_t deadline_ms
) {
    while (true) {
        int64_t now = spaces_worker_monotonic_milliseconds();
        if (now < 0 || now >= deadline_ms) return false;
        int64_t remaining = deadline_ms - now;
        int timeout = remaining > INT32_MAX ? INT32_MAX : (int)remaining;
        struct pollfd poll_descriptor = {
            .fd = descriptor, .events = events, .revents = 0
        };
        int result = poll(&poll_descriptor, 1, timeout);
        if (result < 0 && errno == EINTR) continue;
        short actionable = (short)(events | POLLHUP | POLLERR);
        return result == 1 && (poll_descriptor.revents & actionable) != 0;
    }
}

static bool spaces_worker_write_exact_until(
    int descriptor, const void *bytes, size_t length, int64_t deadline_ms
) {
    const uint8_t *cursor = bytes;
    while (length > 0) {
        if (!spaces_worker_wait_descriptor_until(
            descriptor, POLLOUT, deadline_ms
        )) return false;
        ssize_t count = write(descriptor, cursor, length);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return false;
        cursor += (size_t)count;
        length -= (size_t)count;
    }
    return true;
}

static bool spaces_worker_read_exact_until(
    int descriptor, void *bytes, size_t length, int64_t deadline_ms
) {
    uint8_t *cursor = bytes;
    while (length > 0) {
        if (!spaces_worker_wait_descriptor_until(
            descriptor, POLLIN, deadline_ms
        )) return false;
        ssize_t count = read(descriptor, cursor, length);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return false;
        cursor += (size_t)count;
        length -= (size_t)count;
    }
    return true;
}

static bool spaces_worker_write_frame_until(
    int descriptor, const void *bytes, size_t length, int64_t deadline_ms
) {
    if (length == 0 || length > spaces_worker_maximum_frame_bytes) return false;
    uint8_t header[4] = {
        (uint8_t)(length >> 24), (uint8_t)(length >> 16),
        (uint8_t)(length >> 8), (uint8_t)length
    };
    return spaces_worker_write_exact_until(
        descriptor, header, sizeof(header), deadline_ms
    ) && spaces_worker_write_exact_until(
        descriptor, bytes, length, deadline_ms
    );
}

static void *spaces_worker_read_frame_until(
    int descriptor, size_t *length, int64_t deadline_ms
) {
    uint8_t header[4];
    if (!spaces_worker_read_exact_until(
        descriptor, header, sizeof(header), deadline_ms
    )) return NULL;
    size_t size = ((size_t)header[0] << 24) | ((size_t)header[1] << 16)
        | ((size_t)header[2] << 8) | (size_t)header[3];
    if (size == 0 || size > spaces_worker_maximum_frame_bytes) return NULL;
    void *bytes = malloc(size);
    if (bytes == NULL || !spaces_worker_read_exact_until(
        descriptor, bytes, size, deadline_ms
    )) {
        free(bytes);
        return NULL;
    }
    *length = size;
    return bytes;
}

// Proves the writer sent nothing after the frame already read, without ever blocking past the
// caller's deadline.
//
// A raw blocking read here would be a hole in the bound rather than a check inside it: a
// descendant that inherited the write end keeps the pipe open after the direct child exits, so
// the read parks forever and the single outer deadline never gets to expire. Polling under the
// same deadline keeps that case bounded, and — because failure is returned rather than waited
// out — every outcome still reaches the authoritative group cleanup below.
//
// EOF is the only success. One trailing byte, a second frame, an expired deadline, or a
// poll/read error are all failures: each means the writer is not the entrypoint this collector
// launched, so the first frame proves nothing about the executable.
static bool spaces_worker_read_eof_until(int descriptor, int64_t deadline_ms) {
    while (true) {
        if (!spaces_worker_wait_descriptor_until(
            descriptor, POLLIN, deadline_ms
        )) return false;
        uint8_t extra = 0;
        ssize_t count = read(descriptor, &extra, 1);
        if (count < 0 && errno == EINTR) continue;
        return count == 0;
    }
}

static char *spaces_worker_hex(const void *bytes, size_t length) {
    static const char alphabet[] = "0123456789abcdef";
    char *result = calloc(length * 2 + 1, 1);
    if (result == NULL) return NULL;
    const uint8_t *input = bytes;
    for (size_t index = 0; index < length; index += 1) {
        result[index * 2] = alphabet[input[index] >> 4];
        result[index * 2 + 1] = alphabet[input[index] & 15];
    }
    return result;
}

// The six sealed identity fields, rendered into the closed private environment the Worker
// parses.
//
// This is the whole of Task3C's authority handoff. The Host sealed exactly these six facts in
// operation 17; the Worker must launch against *those* values, not against whatever it finds on
// disk. A Worker that re-measured the binary would prove only self-consistency and would happily
// seal a replacement, so the broker authors the seal here and the Worker never re-derives it.
//
// Rendered as strict decimal strings rather than as numbers because `st_ino` and `st_size` are
// genuine uint64s: an inode above 2^53 does not survive a double, and a seal that rounds is a
// seal that matches a file it was not measured from. `%llu` is exact for every value.
//
// These keys are Worker authority and are never forwarded to the Codex child — the child's
// environment is built separately and contains none of them.
#include "PersistentProviderStart.inc"

static spaces_worker_child_t spaces_worker_child_empty(void) {
    return (spaces_worker_child_t){
        .child = 0,
        .input_descriptor = -1,
        .output_descriptor = -1,
        .control_input_descriptor = -1,
        .control_output_descriptor = -1
    };
}

#if DEBUG
static _Thread_local bool spaces_worker_discard_failure_armed;

void spaces_worker_fail_next_child_discard_for_testing(void) {
    spaces_worker_discard_failure_armed = true;
}

// Thin pass-through to the real readiness predicate; the relative bound is converted to the
// monotonic deadline the production callers already use.
bool spaces_worker_wait_descriptor_ready_for_testing(
    int descriptor, short events, int64_t timeout_ms
) {
    int64_t now = spaces_worker_monotonic_milliseconds();
    if (now < 0) return false;
    return spaces_worker_wait_descriptor_until(descriptor, events, now + timeout_ms);
}
#endif

// Discards a spawned-but-unpublished child. `discard_origin_generation` is the generation the
// group belongs to, so that a settlement which cannot prove absence enrolls it branded correctly
// and its eventual absence can be recorded against that generation.
static bool spaces_worker_child_discard(
    spaces_worker_child_t *child, uint64_t discard_origin_generation
) {
    if (child == NULL) return false;
    if (child->input_descriptor >= 0) close(child->input_descriptor);
    if (child->output_descriptor >= 0) close(child->output_descriptor);
    if (child->control_input_descriptor >= 0) close(child->control_input_descriptor);
    if (child->control_output_descriptor >= 0) close(child->control_output_descriptor);
    // The failure injection is applied *to the settlement*, not to its result.
    //
    // Flipping the verdict afterwards was unsound: settlement had already proven absence and
    // performed the reap, so the caller acted on "unproven" for a group whose pin was gone and
    // enrolled it — and enrollment signals, which pin-law rule 4 forbids for a reaped identifier
    // forever. Arming the settlement seam instead makes the group genuinely unsettled: it is
    // never reaped here, stays pinned, and is enrolled by settlement itself exactly once, so the
    // branch under test is reached through the real path rather than a lie about it.
#if DEBUG
    if (child->child > 0 && spaces_worker_discard_failure_armed) {
        spaces_worker_discard_failure_armed = false;
        spaces_worker_fail_next_settlement_for_testing();
    }
#endif
    bool absent = child->child <= 0
        || spaces_worker_settle_process_group(
            child->child, false, discard_origin_generation
        ) == SPACES_WORKER_SETTLEMENT_ABSENT;
    *child = spaces_worker_child_empty();
    return absent;
}

static bool spaces_worker_spawn(
    spaces_worker_child_t *result,
    uint64_t worker_generation,
    const char *runtime_executable,
    const char *worker_ref,
    const char *signing_algorithm,
    const void *public_key,
    size_t public_key_length,
    const spaces_provider_profile_t *codex_profile,
    const spaces_codex_sealed_identity_t *sealed_identity,
    const char *runtime_mode,
    bool diagnostic,
    int diagnostic_fd
) {
    int input_pipe[2] = {-1, -1};
    int output_pipe[2] = {-1, -1};
    int control_input_pipe[2] = {-1, -1};
    int control_output_pipe[2] = {-1, -1};
    if (pipe(input_pipe) != 0 || pipe(output_pipe) != 0
        || pipe(control_input_pipe) != 0 || pipe(control_output_pipe) != 0) goto failure;

    posix_spawn_file_actions_t actions;
    if (posix_spawn_file_actions_init(&actions) != 0) goto failure;
    int action_error = posix_spawn_file_actions_adddup2(&actions, input_pipe[0], STDIN_FILENO)
        ?: posix_spawn_file_actions_adddup2(&actions, output_pipe[1], STDOUT_FILENO)
        ?: posix_spawn_file_actions_adddup2(
            &actions, control_input_pipe[0], spaces_worker_control_input_descriptor
        )
        ?: posix_spawn_file_actions_adddup2(
            &actions, control_output_pipe[1], spaces_worker_control_output_descriptor
        );
    if (action_error == 0 && diagnostic) {
        action_error = posix_spawn_file_actions_adddup2(&actions, diagnostic_fd, 5);
    }
    if (action_error != 0) {
        posix_spawn_file_actions_destroy(&actions);
        goto failure;
    }

    char *public_key_hex = spaces_worker_hex(public_key, public_key_length);
    char *worker_environment = NULL;
    char *algorithm_environment = NULL;
    char *key_environment = NULL;
    char *generation_environment = NULL;
    char *provider_state_environment = NULL;
    char *provider_home_environment = NULL;
    char *temporary_environment = NULL;
    const char *codex_environment_names =
        "SPACES_CODEX_PROVIDER_STATE_REF= SPACES_CODEX_PROVIDER_HOME= SPACES_CODEX_PROVIDER_TMPDIR=";
    (void)codex_environment_names;
    const spaces_worker_persistent_provider_t *persistent_provider = codex_profile == NULL
        ? NULL : spaces_worker_probe_lane_provider_for_selector(codex_profile->selector);
    char *seal_environment[SPACES_PROVIDER_SEAL_ENVIRONMENT_COUNT] = {NULL};
    bool seal_required = (diagnostic || codex_profile != NULL) && sealed_identity != NULL;
    if (seal_required
        && !spaces_worker_provider_seal_environment_build(
            persistent_provider ?: &spaces_worker_persistent_codex,
            sealed_identity, seal_environment)) {
        free(public_key_hex);
        posix_spawn_file_actions_destroy(&actions);
        goto failure;
    }
    if (public_key_hex == NULL
        || asprintf(&worker_environment, "SPACES_WORKER_REF=%s",
                    diagnostic ? "codex-compatibility-diagnostic" : worker_ref) < 0
        || (!diagnostic && (asprintf(&algorithm_environment, "SPACES_HOST_SIGNING_ALGORITHM=%s", signing_algorithm) < 0
            || asprintf(&key_environment, "SPACES_HOST_PUBLIC_KEY_HEX=%s", public_key_hex) < 0
            || asprintf(&generation_environment, "SPACES_WORKER_GENERATION=%llu",
                        (unsigned long long)worker_generation) < 0))
        || (codex_profile != NULL && !spaces_provider_profile_environment_build(
            codex_profile, false, &provider_state_environment,
            &provider_home_environment, &temporary_environment))) {
        free(public_key_hex);
        free(worker_environment);
        free(algorithm_environment);
        free(key_environment);
        free(generation_environment);
        free(provider_state_environment);
        free(provider_home_environment);
        free(temporary_environment);
        spaces_worker_provider_seal_environment_destroy(seal_environment);
        posix_spawn_file_actions_destroy(&actions);
        goto failure;
    }
    char *environment[20];
    size_t environment_index = 0;
    environment[environment_index++] = worker_environment;
    if (!diagnostic) {
        environment[environment_index++] = algorithm_environment;
        environment[environment_index++] = key_environment;
        environment[environment_index++] = generation_environment;
        environment[environment_index++] = "SPACES_WORKER_INPUT_FD=0";
        environment[environment_index++] = "SPACES_WORKER_OUTPUT_FD=1";
        environment[environment_index++] = "SPACES_WORKER_CONTROL_INPUT_FD=3";
        environment[environment_index++] = "SPACES_WORKER_CONTROL_OUTPUT_FD=4";
        environment[environment_index++] = "SPACES_WORKER_MAXIMUM_FRAME_BYTES=1048576";
    } else {
        environment[environment_index++] = "SPACES_WORKER_DIAGNOSTIC_FD=5";
    }
    if (codex_profile != NULL) {
        if (!diagnostic) {
            environment[environment_index++] = provider_state_environment;
            environment[environment_index++] = provider_home_environment;
            environment[environment_index++] = temporary_environment;
        }
    }
    if (seal_required) {
        for (size_t index = 0; index < SPACES_PROVIDER_SEAL_ENVIRONMENT_COUNT; index += 1) {
            environment[environment_index++] = seal_environment[index];
        }
    }
    environment[environment_index] = NULL;
    char *arguments[] = {(char *)runtime_executable, (char *)runtime_mode, NULL};
    pid_t child = 0;
    posix_spawnattr_t attributes;
    int attributes_error = posix_spawnattr_init(&attributes);
    bool attributes_initialized = attributes_error == 0;
    if (attributes_error == 0) {
        attributes_error = posix_spawnattr_setflags(
            &attributes, POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETPGROUP
        );
        if (attributes_error == 0) {
            attributes_error = posix_spawnattr_setpgroup(&attributes, 0);
        }
    }
    if (attributes_error != 0) {
        if (attributes_initialized) posix_spawnattr_destroy(&attributes);
        posix_spawn_file_actions_destroy(&actions);
        free(public_key_hex);
        free(worker_environment);
        free(algorithm_environment);
        free(key_environment);
        free(generation_environment);
        free(provider_state_environment);
        free(provider_home_environment);
        free(temporary_environment);
        spaces_worker_provider_seal_environment_destroy(seal_environment);
        goto failure;
    }
    bool profile_still_valid = diagnostic
        ? spaces_codex_executable_is_safe_for_spawn()
            && spaces_worker_sealed_identity_still_current(sealed_identity)
        : codex_profile == NULL
        || spaces_worker_persistent_profile_still_valid(codex_profile, sealed_identity);
    int spawn_error = profile_still_valid
        ? posix_spawn(
            &child, runtime_executable, &actions, &attributes, arguments, environment
        ) : EPERM;
    posix_spawnattr_destroy(&attributes);
    posix_spawn_file_actions_destroy(&actions);
    free(public_key_hex);
    free(worker_environment);
    free(algorithm_environment);
    free(key_environment);
    free(generation_environment);
    free(provider_state_environment);
    free(provider_home_environment);
    free(temporary_environment);
    spaces_worker_provider_seal_environment_destroy(seal_environment);
    if (spawn_error != 0) goto failure;

    close(input_pipe[0]);
    close(output_pipe[1]);
    close(control_input_pipe[0]);
    close(control_output_pipe[1]);
    *result = (spaces_worker_child_t){
        .child = child,
        .input_descriptor = input_pipe[1],
        .output_descriptor = output_pipe[0],
        .control_input_descriptor = control_input_pipe[1],
        .control_output_descriptor = control_output_pipe[0]
    };
    return true;

failure:
    if (input_pipe[0] >= 0) close(input_pipe[0]);
    if (input_pipe[1] >= 0) close(input_pipe[1]);
    if (output_pipe[0] >= 0) close(output_pipe[0]);
    if (output_pipe[1] >= 0) close(output_pipe[1]);
    if (control_input_pipe[0] >= 0) close(control_input_pipe[0]);
    if (control_input_pipe[1] >= 0) close(control_input_pipe[1]);
    if (control_output_pipe[0] >= 0) close(control_output_pipe[0]);
    if (control_output_pipe[1] >= 0) close(control_output_pipe[1]);
    return false;
}

static bool spaces_worker_spawn_legacy(spaces_worker_child_t *result, uint64_t worker_generation,
    const char *runtime_executable, const char *worker_ref, const char *signing_algorithm,
    const void *public_key, size_t public_key_length, const spaces_codex_cleanup_profile_t *profile,
    const spaces_codex_sealed_identity_t *identity, const char *mode) {
    return spaces_worker_spawn(result, worker_generation, runtime_executable, worker_ref,
        signing_algorithm, public_key, public_key_length, profile, identity, mode, false, -1);
}

#define spaces_worker_spawn spaces_worker_spawn_legacy
#include "CodexEnrollmentRuntimeAdapter.inc"
#undef spaces_worker_spawn
static bool spaces_worker_provider_cleanup_exact_keys(
    xpc_object_t message, const char *operation
) {
    __block size_t count = 0;
    __block bool valid = true;
    xpc_dictionary_apply(message, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        xpc_type_t type = xpc_get_type(value);
        if (strcmp(key, "operation") == 0 || strcmp(key, "body") == 0) {
        } else if (strcmp(key, "provider_state_ref") == 0) {
            if (type != XPC_TYPE_STRING) valid = false;
        } else if (strcmp(key, "codex_cdhash") == 0) {
            if (type != XPC_TYPE_DATA) valid = false;
        } else if (strcmp(key, "codex_device") == 0
                   || strcmp(key, "codex_inode") == 0
                   || strcmp(key, "codex_size") == 0
                   || strcmp(key, "codex_modification_seconds") == 0
                   || strcmp(key, "codex_modification_nanoseconds") == 0) {
            if (type != XPC_TYPE_UINT64) valid = false;
        } else {
            valid = false;
        }
        return valid;
    });
    const char *actual = xpc_dictionary_get_string(message, "operation");
    bool legacy_shape = count == 8;
    return valid && !legacy_shape && count == 9
        && actual != NULL && strcmp(actual, operation) == 0;
}
// The operation-19 request carries no arguments at all: no path, no bounds, no profile.
// Exactly one key is therefore the whole contract, and anything else is a caller trying to
// parameterise an operation that must never be parameterisable.
// Reads the six sealed identity fields out of a persistent-start message.
static bool spaces_worker_decode_sealed_identity(
    xpc_object_t message, const spaces_worker_persistent_provider_t *provider,
    spaces_codex_sealed_identity_t *identity
) {
    memset(identity, 0, sizeof(*identity));
    size_t cdhash_length = 0;
    const void *cdhash = xpc_dictionary_get_data(
        message, provider->xpc_keys[0], &cdhash_length
    );
    if (cdhash == NULL || cdhash_length != SPACES_CODEX_REPORT_CDHASH_LENGTH) {
        return false;
    }
    memcpy(identity->cdhash, cdhash, SPACES_CODEX_REPORT_CDHASH_LENGTH);
    identity->cdhash_length = cdhash_length;
    identity->device = xpc_dictionary_get_uint64(message, provider->xpc_keys[1]);
    identity->inode = xpc_dictionary_get_uint64(message, provider->xpc_keys[2]);
    identity->size = xpc_dictionary_get_uint64(message, provider->xpc_keys[3]);
    identity->modification_seconds = xpc_dictionary_get_uint64(
        message, provider->xpc_keys[4]
    );
    identity->modification_nanoseconds = xpc_dictionary_get_uint64(
        message, provider->xpc_keys[5]
    );
    return true;
}

// Re-derives the installed executable's identity right now and compares all six fields.
//
// WorkerXPC keeps no memory of the sealed identity between messages — it is stateless by
// design, so the Host's sealed value is re-proved against the filesystem on every call rather
// than trusted because it matched once. Any single field moving means the binary the Host
// branded is not the binary about to run.
static bool spaces_worker_sealed_identity_still_current(
    const spaces_codex_sealed_identity_t *identity
) {
    if (identity == NULL
        || identity->cdhash_length != SPACES_CODEX_REPORT_CDHASH_LENGTH) {
        return false;
    }
    spaces_codex_executable_report_t current;
    if (!spaces_codex_executable_report(&current)) return false;
    return current.cdhash_length == SPACES_CODEX_REPORT_CDHASH_LENGTH
        && memcmp(
            current.cdhash, identity->cdhash, SPACES_CODEX_REPORT_CDHASH_LENGTH
        ) == 0
        && current.device == identity->device
        && current.inode == identity->inode
        && current.size == identity->size
        && current.modification_seconds == identity->modification_seconds
        && current.modification_nanoseconds == identity->modification_nanoseconds;
}

static bool spaces_worker_codex_preflight_exact_keys(
    xpc_object_t message, const char *operation
) {
    __block size_t count = 0;
    __block bool valid = true;
    xpc_dictionary_apply(message, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        if (strcmp(key, "operation") != 0) valid = false;
        return valid;
    });
    const char *actual = xpc_dictionary_get_string(message, "operation");
    return valid && count == 1 && actual != NULL && strcmp(actual, operation) == 0;
}

static void spaces_codex_cleanup_profile_destroy(
    spaces_codex_cleanup_profile_t *profile
) {
    if (profile == NULL) return;
    free(profile->provider_home);
    free(profile->temporary_directory);
    profile->provider_home = NULL;
    profile->temporary_directory = NULL;
}

static bool spaces_path_has_no_symlink_components(const char *path) {
    if (path == NULL || path[0] != '/' || path[1] == '\0'
        || path[strlen(path) - 1] == '/' || strstr(path, "//") != NULL) {
        return false;
    }
    char *copy = strdup(path + 1);
    if (copy == NULL) return false;
    int parent = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    bool valid = parent >= 0;
    char *cursor = NULL;
    char *component = valid ? strtok_r(copy, "/", &cursor) : NULL;
    while (component != NULL) {
        char *next = strtok_r(NULL, "/", &cursor);
        struct stat status;
        if (component[0] == '\0' || strcmp(component, ".") == 0
            || strcmp(component, "..") == 0
            || fstatat(parent, component, &status, AT_SYMLINK_NOFOLLOW) != 0
            || S_ISLNK(status.st_mode)) {
            valid = false;
            break;
        }
        if (next != NULL) {
            int child = openat(
                parent, component,
                O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW
            );
            if (child < 0) {
                valid = false;
                break;
            }
            close(parent);
            parent = child;
        }
        component = next;
    }
    if (parent >= 0) close(parent);
    free(copy);
    return valid && component == NULL;
}

static bool spaces_fd_has_no_extended_acl(int descriptor) {
    errno = 0;
    acl_t acl = acl_get_fd_np(descriptor, ACL_TYPE_EXTENDED);
    if (acl == NULL) return errno == ENOENT;
    acl_entry_t entry = NULL;
    errno = 0;
    int result = acl_get_entry(acl, ACL_FIRST_ENTRY, &entry);
    int saved_errno = errno;
    acl_free(acl);
    // Darwin represents an empty extended ACL either as ENOENT from retrieval or as a valid ACL
    // whose first-entry query ends with EINVAL. Every actual entry, including a deny-only entry,
    // is rejected: evaluating a mutable ACL policy here would create another ambient authority.
    return result == -1 && saved_errno == EINVAL;
}

static bool spaces_path_has_no_extended_acl(const char *path) {
    int descriptor = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (descriptor < 0) return false;
    bool valid = spaces_fd_has_no_extended_acl(descriptor);
    close(descriptor);
    return valid;
}

// Operation 19 still executes the fixed Codex path through its bounded discovery child before
// the Task3C suspended/live-image launch boundary exists. A protected leaf is therefore not
// sufficient: a replaceable ancestor could swap A -> attacker -> A between the two static
// reports. Production accepts only an installation namespace whose every parent is root-owned
// and has no group/world write bit. The leaf has its own stricter checks below.
static bool spaces_path_has_protected_installation_parents(const char *path) {
    if (path == NULL || path[0] != '/' || path[1] == '\0'
        || path[strlen(path) - 1] == '/' || strstr(path, "//") != NULL) {
        return false;
    }
    char *copy = strdup(path + 1);
    if (copy == NULL) return false;
    int parent = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    struct stat status;
    bool valid = parent >= 0
        && fstat(parent, &status) == 0
        && S_ISDIR(status.st_mode)
        && status.st_uid == 0
        && (status.st_mode & 0022) == 0
        && spaces_fd_has_no_extended_acl(parent);
    char *cursor = NULL;
    char *component = valid ? strtok_r(copy, "/", &cursor) : NULL;
    while (component != NULL) {
        char *next = strtok_r(NULL, "/", &cursor);
        if (next == NULL) break; // The leaf is validated by the shared executable validator.
        if (component[0] == '\0' || strcmp(component, ".") == 0
            || strcmp(component, "..") == 0
            || fstatat(parent, component, &status, AT_SYMLINK_NOFOLLOW) != 0
            || !S_ISDIR(status.st_mode)
            || S_ISLNK(status.st_mode)
            || status.st_uid != 0
            || (status.st_mode & 0022) != 0) {
            valid = false;
            break;
        }
        int child = openat(
            parent, component,
            O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW
        );
        if (child < 0) {
            valid = false;
            break;
        }
        if (!spaces_fd_has_no_extended_acl(child)) {
            close(child);
            valid = false;
            break;
        }
        close(parent);
        parent = child;
        component = next;
    }
    if (parent >= 0) close(parent);
    free(copy);
    return valid;
}

static bool spaces_private_directory_is_safe(const char *path, uid_t owner) {
    struct stat status;
    return spaces_path_has_no_symlink_components(path)
        && lstat(path, &status) == 0
        && S_ISDIR(status.st_mode)
        && status.st_uid == owner
        && (status.st_mode & 0777) == 0700;
}

bool spaces_codex_executable_is_safe_for_spawn(void) {
    return spaces_codex_installed_image_validate(NULL);
}

bool spaces_codex_executable_report(spaces_codex_executable_report_t *report) {
    if (report == NULL) return false;
    return spaces_codex_installed_image_validate(report);
}

#if DEBUG
bool spaces_codex_installation_path_is_protected_for_testing(const char *path) {
    if (path == NULL || !spaces_path_has_no_symlink_components(path)
        || !spaces_path_has_protected_installation_parents(path)
        || !spaces_path_has_no_extended_acl(path)) {
        return false;
    }
    struct stat status;
    return lstat(path, &status) == 0
        && S_ISREG(status.st_mode)
        && status.st_uid == 0
        && status.st_nlink == 1
        && (status.st_mode & 0022) == 0
        && (status.st_mode & 0111) != 0;
}

bool spaces_codex_path_has_no_extended_acl_for_testing(const char *path) {
    return path != NULL && spaces_path_has_no_extended_acl(path);
}

bool spaces_codex_executable_report_for_testing_fixture(
    spaces_codex_executable_report_t *report
) {
    if (report == NULL) return false;
    return spaces_codex_installed_image_validate_for_testing(report);
}
#endif

static bool spaces_codex_live_profile_is_safe(
    const char *provider_home,
    const char *temporary_directory
) {
    if (provider_home == NULL || temporary_directory == NULL
        || provider_home[0] != '/') return false;
    char *codex_home = NULL;
    char *expected_tmp = NULL;
    if (asprintf(&codex_home, "%s/.codex", provider_home) < 0
        || asprintf(&expected_tmp, "%s/tmp", provider_home) < 0) {
        free(codex_home);
        free(expected_tmp);
        return false;
    }
    struct stat home_status;
    struct stat codex_status;
    struct stat temporary_status;
    bool valid = spaces_path_has_no_symlink_components(provider_home)
        && spaces_path_has_no_symlink_components(codex_home)
        && spaces_path_has_no_symlink_components(temporary_directory)
        && lstat(provider_home, &home_status) == 0
        && S_ISDIR(home_status.st_mode)
        && home_status.st_uid == geteuid()
        && (home_status.st_mode & 0777) == 0700
        && lstat(codex_home, &codex_status) == 0
        && S_ISDIR(codex_status.st_mode)
        && codex_status.st_uid == geteuid()
        && (codex_status.st_mode & 0777) == 0700
        && lstat(temporary_directory, &temporary_status) == 0
        && strcmp(temporary_directory, expected_tmp) == 0
        && S_ISDIR(temporary_status.st_mode)
        && temporary_status.st_uid == geteuid()
        && (temporary_status.st_mode & 0777) == 0700;
    free(codex_home);
    free(expected_tmp);
    return valid;
}

int32_t spaces_validate_codex_live_provider_profile_layout(
    const char *provider_home,
    const char *temporary_directory
) {
    return spaces_codex_live_profile_is_safe(provider_home, temporary_directory)
        ? EX_OK : EX_CONFIG;
}

static bool spaces_resolve_codex_cleanup_profile(
    spaces_codex_cleanup_profile_t *profile
) {
    if (profile == NULL) return false;
    memset(profile, 0, sizeof(*profile));
    if (!spaces_resolve_codex_provider_profile(
            false, &profile->provider_home, &profile->temporary_directory
        )) {
        spaces_codex_cleanup_profile_destroy(profile);
        return false;
    }
    profile->descriptor = &spaces_codex_profile_descriptor;
    profile->selector = spaces_codex_profile_descriptor.selector;
    bool valid = spaces_codex_live_profile_is_safe(
            profile->provider_home, profile->temporary_directory
        ) && spaces_codex_executable_is_safe_for_spawn();
    if (!valid) spaces_codex_cleanup_profile_destroy(profile);
    return valid;
}
static bool spaces_worker_run_provider_cleanup(
    const char *runtime_executable,
    const void *body,
    size_t body_length,
    const char *provider_state_ref,
    const spaces_codex_sealed_identity_t *sealed_identity,
    void **reply_body,
    size_t *reply_body_length
) {
    bool provider_governed = provider_state_ref != NULL
        && strcmp(provider_state_ref, spaces_codex_local_user_provider_state_ref) == 0;
    const spaces_worker_persistent_provider_t *provider =
        spaces_worker_persistent_provider_for_selector(provider_state_ref, provider_governed);
    if (provider == NULL || sealed_identity == NULL
        || sealed_identity->cdhash_length != SPACES_CODEX_REPORT_CDHASH_LENGTH) return false;
    spaces_codex_cleanup_profile_t profile;
    bool resolved = provider == &spaces_worker_persistent_codex
        ? spaces_resolve_codex_cleanup_profile(&profile)
        : provider->resolve_profile(&profile);
    if (!resolved) return false; if (strcmp(profile.selector, provider_state_ref) != 0) {
        spaces_codex_cleanup_profile_destroy(&profile); return false; }
    bool identity_current = provider == &spaces_worker_persistent_codex
        ? spaces_worker_sealed_identity_still_current(sealed_identity)
        : provider->identity_still_current(sealed_identity);
    if (!identity_current) { spaces_codex_cleanup_profile_destroy(&profile); return false; }
    int input_pipe[2] = {-1, -1};
    int output_pipe[2] = {-1, -1};
    if (pipe(input_pipe) != 0 || pipe(output_pipe) != 0) goto failure;
    posix_spawn_file_actions_t actions;
    if (posix_spawn_file_actions_init(&actions) != 0) goto failure;
    int action_error = posix_spawn_file_actions_adddup2(
        &actions, input_pipe[0], STDIN_FILENO
    ) ?: posix_spawn_file_actions_adddup2(
        &actions, output_pipe[1], STDOUT_FILENO
    );
    if (action_error != 0) {
        posix_spawn_file_actions_destroy(&actions);
        goto failure;
    }
    char *state_environment = NULL;
    char *home_environment = NULL;
    char *temporary_environment = NULL;
    char *seal_environment[SPACES_PROVIDER_SEAL_ENVIRONMENT_COUNT] = {NULL};
    if (!spaces_worker_provider_seal_environment_build(
            provider, sealed_identity, seal_environment)) {
        spaces_codex_cleanup_profile_destroy(&profile);
        posix_spawn_file_actions_destroy(&actions);
        goto failure;
    }
    if (!spaces_provider_profile_environment_build(
            &profile, true, &state_environment, &home_environment,
            &temporary_environment)) {
        free(state_environment);
        free(home_environment);
        free(temporary_environment);
        spaces_worker_provider_seal_environment_destroy(seal_environment);
        spaces_codex_cleanup_profile_destroy(&profile);
        posix_spawn_file_actions_destroy(&actions);
        goto failure;
    }
    char *environment[] = {
        state_environment,
        home_environment,
        temporary_environment,
        "SPACES_WORKER_INPUT_FD=0",
        "SPACES_WORKER_OUTPUT_FD=1",
        "SPACES_WORKER_MAXIMUM_FRAME_BYTES=1048576",
        seal_environment[0],
        seal_environment[1],
        seal_environment[2],
        seal_environment[3],
        seal_environment[4],
        seal_environment[5],
        NULL
    };
    char *arguments[] = {
        (char *)runtime_executable,
        "--provider-turn-cleanup",
        NULL
    };
    posix_spawnattr_t attributes;
    int attributes_error = posix_spawnattr_init(&attributes);
    bool attributes_initialized = attributes_error == 0;
    if (attributes_error == 0) {
        attributes_error = posix_spawnattr_setflags(
            &attributes, POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETPGROUP
        );
        if (attributes_error == 0) {
            attributes_error = posix_spawnattr_setpgroup(&attributes, 0);
        }
    }
    if (attributes_error != 0) {
        if (attributes_initialized) posix_spawnattr_destroy(&attributes);
        posix_spawn_file_actions_destroy(&actions);
        free(state_environment);
        free(home_environment);
        free(temporary_environment);
        spaces_worker_provider_seal_environment_destroy(seal_environment);
        goto failure;
    }
    pid_t child = 0;
    bool profile_still_valid =
        provider->live_profile_is_safe(profile.provider_home, profile.temporary_directory)
        && provider->executable_is_safe();
    int spawn_error = profile_still_valid
        ? posix_spawn(
            &child, runtime_executable, &actions, &attributes, arguments, environment
        ) : EPERM;
    posix_spawnattr_destroy(&attributes);
    posix_spawn_file_actions_destroy(&actions);
    free(state_environment);
    free(home_environment);
    free(temporary_environment);
    spaces_worker_provider_seal_environment_destroy(seal_environment);
    spaces_codex_cleanup_profile_destroy(&profile);
    if (spawn_error != 0) goto failure;
    close(input_pipe[0]);
    input_pipe[0] = -1;
    close(output_pipe[1]);
    output_pipe[1] = -1;
    int64_t started_ms = spaces_worker_monotonic_milliseconds();
    int64_t io_deadline_ms = started_ms < 0 ? -1
        : started_ms + spaces_worker_provider_cleanup_io_timeout_ms;
    bool wrote = io_deadline_ms >= 0 && spaces_worker_write_frame_until(
        input_pipe[1], body, body_length, io_deadline_ms
    );
    close(input_pipe[1]);
    input_pipe[1] = -1;
    size_t result_length = 0;
    void *result = wrote
        ? spaces_worker_read_frame_until(
            output_pipe[0], &result_length, io_deadline_ms
        ) : NULL;
    close(output_pipe[0]);
    output_pipe[0] = -1;
    int status = 0;
    bool observed = false;
    for (size_t attempt = 0; attempt < 500; attempt += 1) {
        bool still_running = false;
        bool integrity_violation = false;
        if (spaces_worker_observe_leader_exit(
                child, &status, &still_running, &integrity_violation
            )) {
            observed = true;
            break;
        }
        if (integrity_violation) {
            spaces_worker_quarantine_fail_stop();
            free(result);
            return false;
        }
        usleep(10000);
    }
    // The verdict is load-bearing and must not be discarded. Both sites previously threw it away
    // with `(void)`, so a cleanup whose group could not be proven absent was abandoned outright
    // while this function still returned a reusable answer — the exact "must not release the
    // supervisor to a reusable state" violation. Settlement now enrolls the group before any
    // result is produced, and an unproven group fails the call.
    //
    // Origin generation 0 is correct here and not a placeholder: a cleanup child is not a worker
    // generation, so there is no generation an absence could ever be recorded against.
    bool group_absent = spaces_worker_settle_process_group_with_status(
        child, observed, status, 0
    ) == SPACES_WORKER_SETTLEMENT_ABSENT;
    if (result == NULL || !observed || !group_absent
        || (status & 0x7F) != 0 || ((status >> 8) & 0xFF) != 0) {
        free(result);
        return false;
    }
    *reply_body = result;
    *reply_body_length = result_length;
    return true;

failure:
    spaces_codex_cleanup_profile_destroy(&profile);
    if (input_pipe[0] >= 0) close(input_pipe[0]);
    if (input_pipe[1] >= 0) close(input_pipe[1]);
    if (output_pipe[0] >= 0) close(output_pipe[0]);
    if (output_pipe[1] >= 0) close(output_pipe[1]);
    return false;
}

// The single outer bound on one whole preflight: validation, probe, and reap together.
// Deliberately one deadline rather than one per stage, so a wedged executable cannot spend the
// bound once per stage and multiply the caller's exposure.
static const int64_t spaces_codex_preflight_timeout_ms = 40000;

// The exact decoded probe body: u16 big-endian version length, that many printable-ASCII bytes,
// then two raw 32-byte digests. Returns false on any shape the Worker would not have written.
static bool spaces_codex_decode_preflight_body(
    const uint8_t *body,
    size_t length,
    spaces_codex_preflight_evidence_t *evidence
) {
    if (body == NULL || length < 2) return false;
    size_t version_length = ((size_t)body[0] << 8) | (size_t)body[1];
    if (version_length == 0
        || version_length >= SPACES_CODEX_PREFLIGHT_VERSION_CAPACITY) {
        return false;
    }
    // Exact length, never "at least": a trailing byte means the writer and this reader disagree
    // about the body, and guessing which of them is right is how a malformed frame becomes
    // trusted evidence.
    size_t expected = 2 + version_length
        + 2 * SPACES_CODEX_PREFLIGHT_SCHEMA_DIGEST_LENGTH;
    if (length != expected) return false;
    for (size_t index = 0; index < version_length; index += 1) {
        uint8_t byte = body[2 + index];
        if (byte < 0x20 || byte > 0x7e) return false;
    }
    memcpy(evidence->version, body + 2, version_length);
    evidence->version[version_length] = '\0';
    memcpy(
        evidence->schema_sha256,
        body + 2 + version_length,
        SPACES_CODEX_PREFLIGHT_SCHEMA_DIGEST_LENGTH
    );
    memcpy(
        evidence->v2_schema_sha256,
        body + 2 + version_length + SPACES_CODEX_PREFLIGHT_SCHEMA_DIGEST_LENGTH,
        SPACES_CODEX_PREFLIGHT_SCHEMA_DIGEST_LENGTH
    );
    return true;
}

// True when two reports describe the same file and the same signed code.
// Every field participates: a replacement that preserved, say, size and mtime but changed the
// CDHash is exactly the substitution this comparison exists to catch.
static bool spaces_codex_reports_match(
    const spaces_codex_executable_report_t *first,
    const spaces_codex_executable_report_t *second
) {
    return first->cdhash_length == second->cdhash_length
        && first->cdhash_length == SPACES_CODEX_REPORT_CDHASH_LENGTH
        && memcmp(first->cdhash, second->cdhash, SPACES_CODEX_REPORT_CDHASH_LENGTH) == 0
        && first->device == second->device
        && first->inode == second->inode
        && first->size == second->size
        && first->modification_seconds == second->modification_seconds
        && first->modification_nanoseconds == second->modification_nanoseconds
        && first->hardened_runtime == second->hardened_runtime
        && strcmp(first->path, second->path) == 0
        && strcmp(first->identifier, second->identifier) == 0
        && strcmp(first->team, second->team) == 0;
}

// The whole collector, parameterized only by the two things a DEBUG test seam may vary: whether
// production admission gates are bypassed for a fixture, and how long the single outer deadline runs. Every
// other property — the fixed executable path, the signature and hardened-runtime requirements,
// the frame decode, the exact-one-frame/EOF proof, the group reap, and the before/after identity
// binding — is shared verbatim with the production entry point, so a test that passes here is
// evidence about the real path rather than about a parallel implementation of it.
// `observed_probe_group`, when non-NULL, receives the pid of the process group this run
// created. It exists for the DEBUG seam only: a test needs to assert absence of the group *its
// own* run produced, and probe tests run concurrently, so neither a process-wide child check nor
// a single shared global can answer that question reliably.
#if DEBUG
// Injects a real stall at the point where the collector performs work it cannot bound.
//
// The deadline's weak spots are not the polls — those already carry it — but the two synchronous
// signature evaluations, which have no deadline parameter and are therefore *checked* against the
// bound rather than interrupted by it. Reproducing "every stage succeeded, but the total overran"
// needs time spent exactly there, which no fixture script can cause: the probe has already exited
// by then. The seam stalls the same interval an evaluation could, so the re-checks are driven by a
// genuinely late run rather than by a mocked clock. It arms one run and then disarms itself.
// Thread-local, so a stall armed by one test lands on that test's own collector run. Suites run
// concurrently and all call the same collector; a process-global value would stall whichever run
// reached the point first and leave the arming test measuring an ordinary one.
static _Thread_local int64_t spaces_codex_preflight_post_probe_stall_ms;
static _Thread_local int64_t spaces_codex_preflight_post_report_stall_ms;

// Thread-local too. The point of this counter is "did *my* run take report #2", and other suites
// run their own collectors concurrently — a process-wide count would be bumped by them and make
// the unchanged-count assertion unsound.
static _Thread_local uint64_t spaces_codex_preflight_second_report_count;

uint64_t spaces_codex_preflight_second_report_count_for_testing(void) {
    return spaces_codex_preflight_second_report_count;
}

void spaces_codex_stall_next_preflight_after_probe_for_testing(int64_t stall_ms) {
    spaces_codex_preflight_post_probe_stall_ms = stall_ms;
}

void spaces_codex_stall_next_preflight_after_report_for_testing(int64_t stall_ms) {
    spaces_codex_preflight_post_report_stall_ms = stall_ms;
}

static void spaces_codex_preflight_apply_post_probe_stall(void) {
    int64_t stall_ms = spaces_codex_preflight_post_probe_stall_ms;
    spaces_codex_preflight_post_probe_stall_ms = 0;
    if (stall_ms > 0) usleep((useconds_t)(stall_ms * 1000));
}

static void spaces_codex_preflight_apply_post_report_stall(void) {
    int64_t stall_ms = spaces_codex_preflight_post_report_stall_ms;
    spaces_codex_preflight_post_report_stall_ms = 0;
    if (stall_ms > 0) usleep((useconds_t)(stall_ms * 1000));
}
#endif

#include "CodexPreflightCollector.inc"
#include "ClaudePreflightCollector.inc"
// Production entry point. The ownership predicate is applied and the bound is the fixed
// production timeout; neither is caller-selectable, so this is byte-for-byte the behavior that
// existed before the seam was introduced.
spaces_codex_preflight_status_t spaces_codex_collect_preflight_evidence(
    const char *runtime_executable,
    spaces_codex_preflight_evidence_t *evidence
) {
    return spaces_codex_collect_preflight_evidence_internal(
        runtime_executable, evidence, spaces_codex_installed_image_validate,
        spaces_codex_preflight_timeout_ms, NULL
    );
}

#if DEBUG
// Debug-test seam: runs the real collector against a caller-supplied *runtime* so the probe,
// frame, EOF proof, deadline, group reap, and report composition are all exercised for real,
// while skipping only production signing/assessment admission and shortening the outer bound.
//
// It deliberately cannot select the Codex executable path: that stays the fixed canonical
// constant, so no test can make this function report evidence about a binary of its choosing.
// It is absent from Release builds and the public API is unchanged.
spaces_codex_preflight_status_t
spaces_codex_collect_preflight_evidence_for_testing_fixture(
    const char *runtime_executable,
    spaces_codex_preflight_evidence_t *evidence,
    int64_t timeout_ms,
    pid_t *observed_probe_group
) {
    if (observed_probe_group != NULL) *observed_probe_group = 0;
    if (timeout_ms <= 0 || timeout_ms > spaces_codex_preflight_timeout_ms) {
        return SPACES_CODEX_PREFLIGHT_FAILURE;
    }
    return spaces_codex_collect_preflight_evidence_internal(
        runtime_executable, evidence, spaces_codex_installed_image_validate_for_testing,
        timeout_ms, observed_probe_group
    );
}
#endif

// Every key a private request may carry, with the exact XPC type its value must have.
//
// Names and an exact count are not enough on their own. `xpc_dictionary_get_uint64` returns 0
// for a key whose value is a string or data rather than reporting a type error, so a peer that
// sent `codex_inode` as a string would have been read as inode 0 and compared against the real
// executable — a type confusion that the count check cannot see. Types are therefore part of
// the shape, and a mismatch is a protocol violation like any other malformed request.
typedef struct {
    const char *key;
    xpc_type_t type;
} spaces_worker_typed_key_t;

// A CDHash is a fixed-width SHA-1-sized digest; anything else is not one.
#define SPACES_WORKER_NANOSECONDS_PER_SECOND 1000000000ull

// Returns the expected type for `key` within the given request shape, or NULL when the key does
// not belong to that shape at all.
static xpc_type_t spaces_worker_expected_key_type(
    const char *key, bool start,
    const spaces_worker_persistent_provider_t *provider
) {
    if (strcmp(key, "operation") == 0) return XPC_TYPE_STRING;
    if (strcmp(key, "generation") == 0) return XPC_TYPE_UINT64;
    if (strcmp(key, "sequence") == 0) return XPC_TYPE_UINT64;
    if (strcmp(key, "body") == 0) return XPC_TYPE_DATA;
    if (start) {
        if (strcmp(key, "worker_ref") == 0) return XPC_TYPE_STRING;
        if (strcmp(key, "host_signing_algorithm") == 0) return XPC_TYPE_STRING;
        if (strcmp(key, "host_public_key") == 0) return XPC_TYPE_DATA;
    }
    if (start && provider != NULL) {
        if (strcmp(key, "provider_state_ref") == 0) return XPC_TYPE_STRING;
        if (provider->provider_governed && strcmp(key, "provider_governed") == 0)
            return XPC_TYPE_BOOL;
        for (size_t index = 0; index < SPACES_PROVIDER_SEAL_ENVIRONMENT_COUNT; index += 1) {
            if (strcmp(key, provider->xpc_keys[index]) == 0)
                return index == 0 ? XPC_TYPE_DATA : XPC_TYPE_UINT64;
        }
    }
    return NULL;
}

#if DEBUG
// True when the given process group is entirely gone: no member remains for a signal to reach.
// Paired with the observed-group out-parameter above so a test asserts on its own run rather
// than on shared state another concurrent run may have overwritten.
bool spaces_codex_probe_group_is_absent(pid_t probe_group) {
    if (probe_group <= 0) return true;
    return kill(-probe_group, 0) != 0 && errno == ESRCH;
}

// Quarantine seams. Each is a thin pass-through to the real state the production paths use — none
// of them re-implements the tick, the fence, or the absence rule, so a test that passes here is
// evidence about the shipping owner rather than about a parallel copy of it.
// The generation the tick would record absence against, plus a reader for what it actually
// recorded. Together these make the absence rule assertable: a test enrolls with a known
// generation, drives the tick to completion, and checks whether that generation was branded.
static spaces_worker_generation_t spaces_worker_quarantine_test_generation;
static dispatch_once_t spaces_worker_quarantine_test_generation_once;
static dispatch_once_t spaces_worker_quarantine_force_cleanup_once;
static dispatch_semaphore_t spaces_worker_force_cleanup_test_exchange_lock;

void spaces_worker_quarantine_use_test_generation_for_testing(void) {
    dispatch_once(&spaces_worker_quarantine_test_generation_once, ^{
        spaces_worker_quarantine_test_generation.absence_lock =
            dispatch_semaphore_create(1);
    });
    spaces_worker_quarantine_test_generation.absence_proof_generation = 0;
    spaces_worker_quarantine_generation = &spaces_worker_quarantine_test_generation;
}

bool spaces_worker_quarantine_absence_recorded_for_testing(uint64_t worker_generation) {
    if (spaces_worker_quarantine_generation != &spaces_worker_quarantine_test_generation) {
        return false;
    }
    // Generation 0 is the "nothing recorded" value of the field itself, and it is also the probe
    // sentinel, so a raw comparison would report every cleared record as a hit for probe groups.
    // The production recorder already refuses generation 0; this mirrors that refusal so the
    // readback cannot manufacture a false positive the recorder could never produce.
    if (worker_generation == 0) return false;
    return spaces_worker_absence_is_recorded(
        &spaces_worker_quarantine_test_generation, worker_generation
    );
}

// Drives the real `spaces_worker_force_cleanup_locked` against a test-owned generation.
//
// A thin pass-through, not a re-implementation: the function under test is the shipping one, and
// the generation it mutates is inspected afterwards through the readers below. That is what makes
// the ownership-handoff rule assertable — the rule is about which fields the *production* code
// leaves set when settlement could not prove absence, and only the production code can be asked.
//
// The caller owns `process_group` and must enroll it pin-held, exactly as the broker does.
bool spaces_worker_force_cleanup_for_testing(pid_t process_group, uint64_t worker_generation) {
    spaces_worker_generation_t *generation = &spaces_worker_quarantine_test_generation;
    dispatch_once(&spaces_worker_quarantine_force_cleanup_once, ^{
        generation->control_lock = dispatch_semaphore_create(1);
        // Stands in for the broker's service exchange lock, which is owned by the service and has
        // no instance here. Force cleanup only acquires and releases it, so a private one exercises
        // the same acquisition ordering.
        spaces_worker_force_cleanup_test_exchange_lock = dispatch_semaphore_create(1);
    });
    generation->child = process_group;
    generation->generation = worker_generation;
    generation->stage = SPACES_WORKER_ACTIVE;
    generation->direct_child_reaped = false;
    generation->direct_child_status = 0;
    generation->input_descriptor = -1;
    generation->output_descriptor = -1;
    generation->control_input_descriptor = -1;
    generation->control_output_descriptor = -1;
    atomic_store_explicit(&generation->control_generation, worker_generation, memory_order_release);
    atomic_store_explicit(&generation->terminal_finishing, true, memory_order_release);
    return spaces_worker_force_cleanup_locked(
        generation, spaces_worker_force_cleanup_test_exchange_lock
    );
}

// Whether the test generation still claims a child. After an unproven force cleanup that
// transferred ownership, this must be false: the quarantine is the sole owner, and a generation
// that still pointed at the group would settle it again on the next reset — a second enrollment,
// which fail-stops.
pid_t spaces_worker_force_cleanup_child_for_testing(void) {
    return spaces_worker_quarantine_test_generation.child;
}

// Whether the test generation is still latched in its terminal state. A generation left latched
// with no child behind it can neither reset nor start again.
bool spaces_worker_force_cleanup_terminal_finishing_for_testing(void) {
    return atomic_load_explicit(
        &spaces_worker_quarantine_test_generation.terminal_finishing, memory_order_acquire
    );
}

// Forward-declared: the composition is defined alongside the broker's FINISH route further down,
// where the wait it drives lives, while this seam sits with the other generation-state readers.
static bool spaces_worker_terminal_finish_locked(spaces_worker_generation_t *generation);

// Drives the real `spaces_worker_terminal_finish_locked` against a test-owned generation.
//
// A pass-through for the same reason the force-cleanup seam is one: the rule under test is how
// many settlements the *production* composition performs and which fields it leaves set, and only
// the production composition can be asked. The wait, the settlement, the branch on its verdict and
// the detach are all the shipping code; only the generation and its locks are the test's.
//
// The child descriptor is left closed (-1) so the wait observes a real exit rather than a frame
// exchange, which is what the broker's own path reduces to once the input descriptor is closed.
// The caller owns `process_group` and must pass it pin-held.
bool spaces_worker_terminal_finish_for_testing(pid_t process_group, uint64_t worker_generation) {
    spaces_worker_generation_t *generation = &spaces_worker_quarantine_test_generation;
    dispatch_once(&spaces_worker_quarantine_force_cleanup_once, ^{
        generation->control_lock = dispatch_semaphore_create(1);
        spaces_worker_force_cleanup_test_exchange_lock = dispatch_semaphore_create(1);
    });
    if (generation->absence_lock == NULL) generation->absence_lock = dispatch_semaphore_create(1);
    generation->child = process_group;
    generation->generation = worker_generation;
    generation->stage = SPACES_WORKER_ACTIVE;
    generation->direct_child_reaped = false;
    generation->direct_child_status = 0;
    generation->input_descriptor = -1;
    generation->output_descriptor = -1;
    generation->control_input_descriptor = -1;
    generation->control_output_descriptor = -1;
    atomic_store_explicit(&generation->control_generation, worker_generation, memory_order_release);
    atomic_store_explicit(&generation->terminal_finishing, true, memory_order_release);
    return spaces_worker_terminal_finish_locked(generation);
}

// The child the test generation still claims after a terminal finish. Zero on both the proven and
// the transferred outcome — in each case the group belongs to someone else, and a generation still
// naming it would settle it again on the next reset.
pid_t spaces_worker_terminal_finish_child_for_testing(void) {
    return spaces_worker_quarantine_test_generation.child;
}

// Whether the test generation is still latched terminal after a finish.
bool spaces_worker_terminal_finish_terminal_finishing_for_testing(void) {
    return atomic_load_explicit(
        &spaces_worker_quarantine_test_generation.terminal_finishing, memory_order_acquire
    );
}

bool spaces_worker_quarantine_tick_for_testing(void) {
    spaces_worker_quarantine_initialize();
    return spaces_worker_quarantine_tick();
}

bool spaces_worker_quarantine_is_active_for_testing(void) {
    return spaces_worker_quarantine_active();
}

pid_t spaces_worker_quarantine_group_for_testing(void) {
    spaces_worker_quarantine_initialize();
    dispatch_semaphore_wait(spaces_worker_quarantine.lock, DISPATCH_TIME_FOREVER);
    pid_t process_group = atomic_load_explicit(
        &spaces_worker_quarantine.active, memory_order_acquire
    ) ? spaces_worker_quarantine.process_group : 0;
    dispatch_semaphore_signal(spaces_worker_quarantine.lock);
    return process_group;
}

void spaces_worker_quarantine_enroll_for_testing(
    pid_t process_group, bool leader_status_observed, uint64_t origin_generation
) {
    // The caller owns the entry precondition, exactly as production callers do: the group must be
    // pin-held, meaning its leader is still unreaped.
    spaces_worker_quarantine_enroll(
        process_group, leader_status_observed, 0, origin_generation
    );
}

// Drives the real settlement functions against a group the test owns.
//
// Both are the production entry points, not restatements: the same pinned signal, the same WNOWAIT
// observation, the same enumeration, the same reap-last step and post-reap ESRCH confirmation. A
// test can therefore assert the whole protocol end to end — including that an unproven group is
// enrolled rather than dropped — without standing up a broker.
// Runs the real provider-cleanup helper against a caller-supplied runtime.
//
// The rule under test is that its settlement verdict is load-bearing: both sites used to discard it
// with `(void)`, so a cleanup child whose group could not be proven absent was abandoned while this
// function still returned a reusable answer. Reaching that branch needs a cleanup child that leaves
// a straggler behind, which only a real spawn can produce — hence the production helper rather than
// a restatement. The runtime path is caller-supplied for the fixture; nothing else is relaxed.
bool spaces_worker_run_provider_cleanup_for_testing(
    const char *runtime_executable,
    const void *body,
    size_t body_length,
    const spaces_codex_sealed_identity_t *sealed_identity,
    void **reply_body,
    size_t *reply_body_length
) {
    return spaces_worker_run_provider_cleanup(
        runtime_executable, body, body_length,
        spaces_codex_provider_state_ref, sealed_identity,
        reply_body, reply_body_length
    );
}
bool spaces_worker_settle_process_group_for_testing(
    pid_t process_group, bool leader_status_observed, uint64_t origin_generation
) {
    return spaces_worker_settle_process_group(
        process_group, leader_status_observed, origin_generation
    ) == SPACES_WORKER_SETTLEMENT_ABSENT;
}

bool spaces_worker_settle_process_group_until_for_testing(
    pid_t process_group,
    bool leader_status_observed,
    int64_t timeout_ms,
    uint64_t origin_generation
) {
    int64_t now = spaces_worker_monotonic_milliseconds();
    if (now < 0) return false;
    return spaces_worker_settle_process_group_until(
        process_group, leader_status_observed, 0, now + timeout_ms, origin_generation
    ) == SPACES_WORKER_SETTLEMENT_ABSENT;
}

bool spaces_worker_quarantine_is_reaped_awaiting_esrch_for_testing(void) {
    spaces_worker_quarantine_initialize();
    dispatch_semaphore_wait(spaces_worker_quarantine.lock, DISPATCH_TIME_FOREVER);
    bool reaped = atomic_load_explicit(
        &spaces_worker_quarantine.active, memory_order_acquire
    ) && spaces_worker_quarantine.phase
        == SPACES_WORKER_QUARANTINE_REAPED_AWAITING_ESRCH;
    dispatch_semaphore_signal(spaces_worker_quarantine.lock);
    return reaped;
}

bool spaces_worker_quarantine_leader_status_observed_for_testing(void) {
    spaces_worker_quarantine_initialize();
    dispatch_semaphore_wait(spaces_worker_quarantine.lock, DISPATCH_TIME_FOREVER);
    bool observed = spaces_worker_quarantine.leader_status_observed;
    dispatch_semaphore_signal(spaces_worker_quarantine.lock);
    return observed;
}

// Abandons state without proving absence, so one test cannot fence another. It signals nothing:
// the group belongs to whoever enrolled it, and inventing a kill here would hide a real leak.
void spaces_worker_quarantine_reset_for_testing(void) {
    spaces_worker_quarantine_initialize();
    dispatch_semaphore_wait(spaces_worker_quarantine.lock, DISPATCH_TIME_FOREVER);
    spaces_worker_quarantine.process_group = 0;
    spaces_worker_quarantine.phase = SPACES_WORKER_QUARANTINE_PINNED;
    spaces_worker_quarantine.leader_status_observed = false;
    spaces_worker_quarantine.leader_status = 0;
    spaces_worker_quarantine.origin_generation = 0;
    dispatch_source_t timer = spaces_worker_quarantine.timer;
    spaces_worker_quarantine.timer = NULL;
    bool release_transaction = spaces_worker_quarantine.transaction_held;
    spaces_worker_quarantine.transaction_held = false;
    atomic_store_explicit(&spaces_worker_quarantine.active, false, memory_order_release);
    dispatch_semaphore_signal(spaces_worker_quarantine.lock);
    if (timer != NULL) {
        // Releasing a still-suspended source traps, so a manually-driven timer is resumed first.
        // Cancellation after the resume means no tick body can actually run.
        if (spaces_worker_quarantine_manual_ticks()) dispatch_resume(timer);
        dispatch_source_cancel(timer);
        dispatch_release(timer);
    }
    if (release_transaction) xpc_transaction_end();
    spaces_worker_quarantine_drive_ticks_manually_for_testing(false);
}
#endif

static bool spaces_worker_exact_keys(
    xpc_object_t message, const char *operation, bool start, bool persistent
) {
    if (message == NULL || xpc_get_type(message) != XPC_TYPE_DICTIONARY) return false;
    const spaces_worker_persistent_provider_t *provider =
        spaces_worker_persistent_provider_for_operation(
            operation, xpc_dictionary_get_string(message, "provider_state_ref"),
            xpc_dictionary_get_bool(message, "provider_governed"));
    if (persistent != (provider != NULL)) return false;
    __block size_t count = 0;
    __block bool valid = true;
    xpc_dictionary_apply(message, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        xpc_type_t expected = spaces_worker_expected_key_type(key, start, provider);
        // An unknown key and a known key of the wrong type are the same class of fault: the
        // request is not the shape this operation accepts.
        if (expected == NULL || value == NULL || xpc_get_type(value) != expected) {
            valid = false;
        }
        return valid;
    });
    // A persistent start carries the six sealed identity fields in addition to the ordinary
    // start keys. The count is exact, so neither a missing identity field nor an extra key can
    // reach the spawn path.
    size_t expected_count = (size_t)(start ? (persistent ? 14 : 7) : 4)
        + (provider != NULL && provider->provider_governed ? 1 : 0);
    if (!valid || count != expected_count) return false;
    const char *actual = xpc_dictionary_get_string(message, "operation");
    if (actual == NULL || strcmp(actual, operation) != 0) return false;
    if (start && persistent) {
        if (provider->provider_governed
            && !xpc_dictionary_get_bool(message, "provider_governed")) return false;
        // Two malformed-value cases the type check alone cannot express. A CDHash of any other
        // width could not be compared against a real one without reading past it, and a
        // nanoseconds field at or above one second is not a `st_mtimespec` fraction — both mean
        // the identity is not the shape operation 17 seals.
        size_t cdhash_length = 0;
        const void *cdhash = xpc_dictionary_get_data(
            message, provider->xpc_keys[0], &cdhash_length
        );
        if (cdhash == NULL || cdhash_length != SPACES_CODEX_REPORT_CDHASH_LENGTH) {
            return false;
        }
        if (xpc_dictionary_get_uint64(message, provider->xpc_keys[5])
            >= SPACES_WORKER_NANOSECONDS_PER_SECOND) {
            return false;
        }
    }
    return true;
}

#if DEBUG
// Debug-test seam over the real request validator above.
//
// The validator is pure — a dictionary in, a verdict out — so exercising it directly is the
// honest way to prove the per-key type rules: an authenticated broker connection would have to
// be stood up to reach it otherwise, and a Swift re-implementation of the rules would only prove
// the copy. This calls the exact function the service calls. Absent from Release builds.
bool spaces_worker_exact_keys_for_testing(
    xpc_object_t message, const char *operation, bool start, bool persistent
) {
    return spaces_worker_exact_keys(message, operation, start, persistent);
}
#endif

static void spaces_worker_send_reply(
    xpc_session_t peer,
    xpc_object_t message,
    const char *operation,
    uint64_t generation,
    uint64_t sequence,
    const void *body,
    size_t body_length
) {
    xpc_object_t reply = xpc_dictionary_create_reply(message);
    if (reply == NULL) {
        xpc_session_cancel(peer);
        return;
    }
    xpc_dictionary_set_string(reply, "status", "ok");
    xpc_dictionary_set_string(reply, "operation", operation);
    xpc_dictionary_set_uint64(reply, "generation", generation);
    xpc_dictionary_set_uint64(reply, "sequence", sequence);
    if (body != NULL) xpc_dictionary_set_data(reply, "body", body, body_length);
    xpc_rich_error_t error = xpc_session_send_message(peer, reply);
    xpc_release(reply);
    if (error != NULL) xpc_session_cancel(peer);
}

// The exact private shape for identity drift: three keys, no body, no generation, no sequence.
//
// Deliberately carries no generation: no generation was published, and sending one would name a
// child that does not exist. The client validator opposite this accepts only this shape and maps
// only it to EX_UNAVAILABLE.
static void spaces_worker_send_persistent_codex_unavailable(
    xpc_session_t peer,
    xpc_object_t message
) {
    spaces_worker_send_persistent_unavailable(
        peer, message, &spaces_worker_persistent_codex);
}

static void spaces_worker_send_interrupt_reply(
    xpc_session_t peer,
    xpc_object_t message,
    uint64_t generation,
    const void *body,
    size_t body_length
) {
    xpc_object_t reply = xpc_dictionary_create_reply(message);
    if (reply == NULL) {
        xpc_session_cancel(peer);
        return;
    }
    xpc_dictionary_set_string(reply, "status", "ok");
    xpc_dictionary_set_string(reply, "operation", spaces_worker_interrupted_operation);
    xpc_dictionary_set_uint64(reply, "generation", generation);
    xpc_dictionary_set_data(reply, "body", body, body_length);
    xpc_rich_error_t error = xpc_session_send_message(peer, reply);
    xpc_release(reply);
    if (error != NULL) xpc_session_cancel(peer);
}

static bool spaces_worker_exact_interrupt_keys(
    xpc_object_t message, const char *operation
) {
    __block size_t count = 0;
    __block bool valid = true;
    xpc_dictionary_apply(message, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        if (strcmp(key, "operation") != 0 && strcmp(key, "generation") != 0
            && strcmp(key, "body") != 0) valid = false;
        return valid;
    });
    return valid && count == 3
        && strcmp(xpc_dictionary_get_string(message, "operation"), operation) == 0;
}

static bool spaces_worker_exact_force_cleanup_keys(
    xpc_object_t message, const char *operation
) {
    __block size_t count = 0;
    __block bool valid = true;
    xpc_dictionary_apply(message, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        if (strcmp(key, "operation") != 0 && strcmp(key, "generation") != 0
            && strcmp(key, "interruption_sha256") != 0) valid = false;
        return valid;
    });
    return valid && count == 3
        && strcmp(xpc_dictionary_get_string(message, "operation"), operation) == 0;
}

static bool spaces_worker_exact_absence_keys(
    xpc_object_t message, const char *operation
) {
    __block size_t count = 0;
    __block bool valid = true;
    xpc_dictionary_apply(message, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        if (strcmp(key, "operation") != 0 && strcmp(key, "generation") != 0) {
            valid = false;
        }
        return valid;
    });
    return valid && count == 2
        && strcmp(xpc_dictionary_get_string(message, "operation"), operation) == 0;
}

static bool spaces_worker_exact_recovery_teardown_keys(
    xpc_object_t message, const char *operation
) {
    __block size_t count = 0;
    __block bool valid = true;
    xpc_dictionary_apply(message, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        if (strcmp(key, "operation") != 0 && strcmp(key, "generation") != 0
            && strcmp(key, "cancellation_request_sha256") != 0) valid = false;
        return valid;
    });
    return valid && count == 3
        && strcmp(xpc_dictionary_get_string(message, "operation"), operation) == 0;
}

static void spaces_worker_send_recovery_teardown_response(
    xpc_session_t peer,
    xpc_object_t message,
    uint64_t generation,
    const void *digest,
    const char *status
) {
    xpc_object_t reply = xpc_dictionary_create_reply(message);
    if (reply == NULL) {
        xpc_session_cancel(peer);
        return;
    }
    xpc_dictionary_set_string(reply, "status", status);
    xpc_dictionary_set_string(
        reply, "operation",
        spaces_worker_recovery_successor_teardown_proof_operation
    );
    xpc_dictionary_set_uint64(reply, "generation", generation);
    xpc_dictionary_set_data(
        reply, "cancellation_request_sha256", digest,
        spaces_worker_interruption_digest_bytes
    );
    xpc_rich_error_t error = xpc_session_send_message(peer, reply);
    xpc_release(reply);
    if (error != NULL) xpc_session_cancel(peer);
}

static void spaces_worker_send_absence_response(
    xpc_session_t peer,
    xpc_object_t message,
    uint64_t generation,
    bool proven
) {
    xpc_object_t reply = xpc_dictionary_create_reply(message);
    if (reply == NULL) {
        xpc_session_cancel(peer);
        return;
    }
    xpc_dictionary_set_string(reply, "status", proven ? "ok" : "rejected");
    xpc_dictionary_set_string(reply, "operation", spaces_worker_absence_proof_operation);
    xpc_dictionary_set_uint64(reply, "generation", generation);
    xpc_rich_error_t error = xpc_session_send_message(peer, reply);
    xpc_release(reply);
    if (error != NULL) xpc_session_cancel(peer);
}

static void spaces_worker_send_force_cleanup_proof(
    xpc_session_t peer,
    xpc_object_t message,
    uint64_t generation,
    const void *digest
) {
    xpc_object_t reply = xpc_dictionary_create_reply(message);
    if (reply == NULL) {
        xpc_session_cancel(peer);
        return;
    }
    xpc_dictionary_set_string(reply, "status", "ok");
    xpc_dictionary_set_string(
        reply, "operation", spaces_worker_force_cleanup_proof_operation
    );
    xpc_dictionary_set_uint64(reply, "generation", generation);
    xpc_dictionary_set_data(
        reply, "interruption_sha256", digest, spaces_worker_interruption_digest_bytes
    );
    xpc_rich_error_t error = xpc_session_send_message(peer, reply);
    xpc_release(reply);
    if (error != NULL) xpc_session_cancel(peer);
}

static void spaces_worker_send_force_cleanup_rejection(
    xpc_session_t peer,
    xpc_object_t message,
    uint64_t generation,
    const void *digest
) {
    xpc_object_t reply = xpc_dictionary_create_reply(message);
    if (reply == NULL) return;
    xpc_dictionary_set_string(reply, "status", "rejected");
    xpc_dictionary_set_string(
        reply, "operation", spaces_worker_force_cleanup_proof_operation
    );
    xpc_dictionary_set_uint64(reply, "generation", generation);
    xpc_dictionary_set_data(
        reply, "interruption_sha256", digest, spaces_worker_interruption_digest_bytes
    );
    xpc_rich_error_t error = xpc_session_send_message(peer, reply);
    xpc_release(reply);
    if (error != NULL) xpc_session_cancel(peer);
}

// Releases the generation's claim on its child without settling, signalling, reaping or enrolling.
//
// The one thing every no-settlement path needs and the one thing that must never grow a settlement
// inside it. Two callers reach it: the ABSENT finish, where the settlement already completed and
// proved the group gone, and the QUARANTINED finish, where the quarantine is now the sole owner.
// In both cases the group is someone else's — the kernel's or the quarantine's — and a generation
// that kept naming it would settle it again on the next reset.
//
// Descriptors are closed here because they belong to the generation, not to the group; the child
// is gone either way and leaving them open would leak a pipe per finish. `terminal_finishing` is
// cleared so the broker returns to idle: a generation latched terminal with no child behind it can
// neither reset nor start again, and on the quarantined path the fence alone holds new work off
// until the absence is recorded.
static void spaces_worker_generation_detach_locked(
    spaces_worker_generation_t *generation
) {
    atomic_store_explicit(&generation->control_generation, 0, memory_order_release);
    atomic_store_explicit(&generation->control_peer, 0, memory_order_release);
    atomic_store_explicit(&generation->service_peer, 0, memory_order_release);
    if (generation->input_descriptor >= 0) close(generation->input_descriptor);
    if (generation->output_descriptor >= 0) close(generation->output_descriptor);
    dispatch_semaphore_wait(generation->control_lock, DISPATCH_TIME_FOREVER);
    if (generation->control_input_descriptor >= 0) close(generation->control_input_descriptor);
    if (generation->control_output_descriptor >= 0) close(generation->control_output_descriptor);
    dispatch_semaphore_signal(generation->control_lock);
    generation->child = 0;
    generation->input_descriptor = -1;
    generation->output_descriptor = -1;
    generation->control_input_descriptor = -1;
    generation->control_output_descriptor = -1;
    generation->generation = 0;
    generation->direct_child_reaped = false;
    generation->direct_child_status = 0;
    atomic_store_explicit(&generation->next_sequence, 1, memory_order_release);
    generation->stage = SPACES_WORKER_IDLE;
    atomic_store_explicit(&generation->terminal_finishing, false, memory_order_release);
}

#include "CodexCompatibilityTransactionFence.inc"
#include "CodexCompatibilityWorkerSpawn.inc"
#include "CodexCompatibilityDiagnosticBroker.inc"
#include "CodexCompatibilityClassifierBroker.inc"

// The terminal-FINISH ownership composition: exactly one settlement, and one owner afterwards.
//
// Called with the reset lock held and the generation latched terminal. Returns whether the broker
// may send its `finished` reply — true only on a proven-absent clean exit. Every other outcome is
// fail-closed and cancels the peer instead.
//
// The three settlement outcomes are genuinely different ownership states and are handled as such:
//
// ABSENT — the settlement reaped the leader and confirmed `ESRCH`. The group is gone and nobody
// owns it. Detach without settling: the old code's second settlement had nothing left to wait on
// and fail-stopped on `ECHILD`, turning a clean shutdown into a service fault. The absence is
// recorded against the originating generation, which is what a later start checks the fence
// against.
//
// QUARANTINED — the settlement could not prove absence and transferred ownership, exactly once,
// branded with this generation. The quarantine is the sole owner from here, so the generation must
// let go atomically and the finish must not settle, signal, reap or enroll again. Detaching also
// clears the terminal latch: the group is someone else's, and a generation latched for it with no
// child behind it could neither reset nor start again.
//
// FAILED — the pin could not be established, the attempt already fail-stopped without signalling,
// and no ownership moved. Retain: the generation keeps naming the group rather than pretending an
// absence that was never proven or detaching from something nobody owns.
static bool spaces_worker_terminal_finish_locked(
    spaces_worker_generation_t *generation
) {
    uint64_t worker_generation = generation->generation;
    spaces_worker_terminal_wait_t wait = spaces_worker_wait_for_exit(generation);

    if (!wait.settled) {
        // The child never exited inside the wait's window, so nothing was settled and the group is
        // still the generation's. An ordinary reset performs the one settlement this composition
        // owes — it is the first, not a second.
        spaces_worker_generation_reset_locked(generation);
        return false;
    }

    if (wait.settlement == SPACES_WORKER_SETTLEMENT_QUARANTINED) {
        spaces_worker_generation_detach_locked(generation);
        return false;
    }

    if (wait.settlement == SPACES_WORKER_SETTLEMENT_ABSENT) {
        spaces_worker_generation_detach_locked(generation);
        spaces_worker_record_absence(generation, worker_generation);
        return wait.clean_exit;
    }

    // FAILED: ownership never moved and absence was never proven. Leave the generation pointing at
    // the group — detaching would abandon it, and re-settling would be the second settlement this
    // composition exists to prevent.
    return false;
}

#include "PersistentCodexObserver.inc"
int32_t spaces_run_worker_broker_service(
    const char *service_identifier, const char *peer_signing_identifier,
    const char *component_identifier, const char *runtime_executable
) {
    if (service_identifier == NULL || peer_signing_identifier == NULL
        || component_identifier == NULL || runtime_executable == NULL
        || runtime_executable[0] != '/') {
        return EX_CONFIG;
    }
    if (signal(SIGPIPE, SIG_IGN) == SIG_ERR) return EX_OSERR;
    char *component_copy = strdup(component_identifier);
    char *runtime_copy = strdup(runtime_executable);
    if (component_copy == NULL || runtime_copy == NULL) return EX_OSERR;

    xpc_rich_error_t requirement_error = NULL;
    xpc_peer_requirement_t requirement = xpc_peer_requirement_create_team_identity(
        peer_signing_identifier, &requirement_error
    );
    if (requirement == NULL) return EX_NOPERM;

    xpc_rich_error_t listener_error = NULL;
    spaces_worker_generation_t *generation = calloc(1, sizeof(*generation));
    if (generation == NULL) return EX_OSERR;
    spaces_codex_enrollment_supervisor_t *enrollment = spaces_codex_enrollment_supervisor_create(
        spaces_worker_spawn_codex_enrollment, spaces_worker_reap_codex_enrollment, runtime_copy);
    spaces_codex_observer_supervisor_t *codex_observer = spaces_codex_observer_supervisor_create(runtime_copy);
    if (enrollment == NULL || codex_observer == NULL) return EX_OSERR;
    generation->input_descriptor = -1;
    generation->output_descriptor = -1;
    generation->control_input_descriptor = -1;
    generation->control_output_descriptor = -1;
    generation->control_lock = dispatch_semaphore_create(1);
    generation->terminal_lock = dispatch_semaphore_create(1);
    generation->force_lock = dispatch_semaphore_create(1);
    generation->absence_lock = dispatch_semaphore_create(1);
    generation->recovery_teardown_lock = dispatch_semaphore_create(1);
    generation->reset_lock = dispatch_semaphore_create(1);
    generation->diagnostic_transaction_lock = dispatch_semaphore_create(1);
    spaces_codex_transaction_initialize(&generation->diagnostic_transaction_fence);
    atomic_init(&generation->spawning_generation, 0);
    atomic_init(&generation->control_generation, 0);
    atomic_init(&generation->control_peer, 0);
    atomic_init(&generation->service_peer, 0);
    atomic_init(&generation->terminal_finishing, false);
    atomic_init(&generation->next_sequence, 1);
    // The quarantine's background owner records absence against this same generation state. It
    // is a single service-wide singleton, exactly as the broker itself is.
    spaces_worker_quarantine_initialize();
    spaces_worker_quarantine_generation = generation;
    dispatch_semaphore_t service_exchange_lock = dispatch_semaphore_create(1);
    dispatch_queue_t service_message_queue = dispatch_queue_create(
        "dev.spaceskit.worker-xpc.service-message",
        DISPATCH_QUEUE_SERIAL
    );
    dispatch_queue_t control_exchange_queue = dispatch_queue_create(
        "dev.spaceskit.worker-xpc.control-exchange",
        DISPATCH_QUEUE_CONCURRENT
    );
    xpc_listener_t listener = xpc_listener_create(
        service_identifier,
        dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0),
        XPC_LISTENER_CREATE_INACTIVE | XPC_LISTENER_CREATE_FORCE_XPCSERVICE,
        ^(xpc_session_t peer) {
            xpc_session_set_cancel_handler(peer, ^(xpc_rich_error_t error) {
                spaces_codex_enrollment_supervisor_disconnect(enrollment, peer);
                spaces_worker_transaction_peer_died(generation, peer);
                uintptr_t cancelled_peer = (uintptr_t)peer;
                if (atomic_load_explicit(
                        &generation->service_peer, memory_order_acquire
                    ) == cancelled_peer || atomic_load_explicit(
                        &generation->control_peer, memory_order_acquire
                    ) == cancelled_peer) {
                    // A timed-out client must be able to withdraw an ordinary exchange
                    // that is blocked on its Worker. Waiting for service_exchange_lock
                    // here would deadlock behind that same exchange and wedge later peers.
                    spaces_worker_generation_reset(generation);
                }
            });
            xpc_session_set_incoming_message_handler(peer, ^(xpc_object_t message) {
                const char *route_operation = xpc_get_type(message) == XPC_TYPE_DICTIONARY
                    ? xpc_dictionary_get_string(message, "operation") : NULL;
                bool control_route = route_operation != NULL
                    && strcmp(route_operation, spaces_worker_interrupt_operation) == 0;
                bool force_route = route_operation != NULL
                    && strcmp(route_operation, spaces_worker_force_cleanup_operation) == 0;
                bool absence_route = route_operation != NULL
                    && strcmp(route_operation, spaces_worker_prove_absence_operation) == 0;
                bool recovery_teardown_route = route_operation != NULL
                    && strcmp(
                        route_operation,
                        spaces_worker_recovery_successor_teardown_operation
                    ) == 0;
                bool enrollment_control_route = route_operation != NULL
                    && (strcmp(
                            route_operation,
                            "spaces.worker.codex-enrollment.cancel.v1"
                        ) == 0 || strcmp(
                            route_operation,
                            "spaces.worker.codex-enrollment.poll.v1"
                        ) == 0);
                bool terminal_route = route_operation != NULL
                    && strcmp(route_operation, spaces_worker_finish_operation) == 0;
                bool diagnostic_route = route_operation != NULL
                    && strcmp(route_operation,
                        SPACES_CODEX_COMPATIBILITY_DIAGNOSTIC_ROUTE) == 0;
                bool classifier_route = route_operation != NULL
                    && strcmp(route_operation,
                        SPACES_CODEX_COMPATIBILITY_CLASSIFIER_ROUTE) == 0;
                bool diagnostic_finalize_route = route_operation != NULL
                    && strcmp(route_operation,
                        SPACES_CODEX_COMPATIBILITY_FINALIZE_ROUTE) == 0;
                void (^process_message)(void) = ^{
                if (xpc_get_type(message) != XPC_TYPE_DICTIONARY) {
                    xpc_session_cancel(peer);
                    return;
                }
                const char *operation = xpc_dictionary_get_string(message, "operation");
                if (operation == NULL) {
                    xpc_session_cancel(peer);
                    return;
                }
                if (spaces_codex_observer_handles(operation)) { spaces_codex_observer_handle(
                    codex_observer, peer, message); return; }
                if (spaces_worker_transaction_rejects_route(generation, operation)) {
                    xpc_session_cancel(peer);
                    return;
                }
                if (classifier_route) {
                    if (!spaces_worker_process_classifier(
                        generation, peer, message, runtime_copy
                    )) xpc_session_cancel(peer);
                    return;
                }
                if (diagnostic_finalize_route) {
                    if (!spaces_worker_process_diagnostic_finalize(
                        generation, peer, message
                    )) xpc_session_cancel(peer);
                    return;
                }
                if (spaces_codex_enrollment_supervisor_handles(operation)) {
                    bool ordinary_idle=generation->stage==SPACES_WORKER_IDLE
                        && generation->generation==0 && !spaces_worker_quarantine_active();
                    spaces_codex_enrollment_supervisor_handle(
                        enrollment, peer, message, operation, ordinary_idle
                    );
                    return;
                }
                if (spaces_codex_enrollment_supervisor_busy(enrollment)) { xpc_session_cancel(peer); return; }
                if (diagnostic_route) {
                    if (!spaces_worker_process_diagnostic(
                        generation, peer, message, runtime_copy, enrollment
                    )) xpc_session_cancel(peer);
                    return;
                }
                if (spaces_codex_profile_bootstrap_handles(operation)) {
                    spaces_codex_profile_bootstrap_handle(peer,message,
                        generation->stage==SPACES_WORKER_IDLE && generation->generation==0
                        && !spaces_worker_quarantine_active()); return;
                }
                if (strcmp(
                    operation,
                    spaces_worker_recovery_successor_teardown_operation
                ) == 0) {
                    uint64_t incoming_generation =
                        xpc_dictionary_get_uint64(message, "generation");
                    size_t digest_length = 0;
                    const void *digest = xpc_dictionary_get_data(
                        message, "cancellation_request_sha256", &digest_length
                    );
                    if (incoming_generation == 0 || digest == NULL
                        || digest_length != spaces_worker_interruption_digest_bytes
                        || !spaces_worker_exact_recovery_teardown_keys(
                            message, operation
                        )) {
                        xpc_session_cancel(peer);
                        return;
                    }
                    if (!spaces_codex_transaction_acquire_recovery_if_idle(
                            &generation->diagnostic_transaction_fence,
                            generation->diagnostic_transaction_lock,
                            generation->recovery_teardown_lock
                        )) {
                        spaces_worker_send_recovery_teardown_response(
                            peer, message, incoming_generation, digest, "rejected"
                        );
                        return;
                    }
                    if (generation->recovery_teardown_proof_generation != 0) {
                        bool replay =
                            generation->recovery_teardown_proof_generation
                                == incoming_generation
                            && memcmp(
                                generation->recovery_teardown_proof_digest,
                                digest,
                                spaces_worker_interruption_digest_bytes
                            ) == 0;
                        if (
                            replay ||
                            incoming_generation
                                <= generation->recovery_teardown_proof_generation
                        ) {
                            spaces_worker_send_recovery_teardown_response(
                                peer, message, incoming_generation, digest,
                                replay ? "ok" : "rejected"
                            );
                            dispatch_semaphore_signal(
                                generation->recovery_teardown_lock
                            );
                            return;
                        }
                    }
                    dispatch_semaphore_wait(
                        generation->force_lock, DISPATCH_TIME_FOREVER
                    );
                    dispatch_semaphore_wait(
                        generation->reset_lock, DISPATCH_TIME_FOREVER
                    );
                    bool proven = spaces_worker_absence_is_recorded(
                        generation, incoming_generation
                    );
                    if (!proven && generation->generation == incoming_generation) {
                        atomic_store_explicit(
                            &generation->terminal_finishing,
                            true,
                            memory_order_release
                        );
                        spaces_worker_generation_reset_locked(generation);
                        proven = spaces_worker_absence_is_recorded(
                            generation, incoming_generation
                        );
                        atomic_store_explicit(
                            &generation->terminal_finishing,
                            false,
                            memory_order_release
                        );
                    }
                    if (proven) {
                        generation->recovery_teardown_proof_generation =
                            incoming_generation;
                        memcpy(
                            generation->recovery_teardown_proof_digest,
                            digest,
                            spaces_worker_interruption_digest_bytes
                        );
                    }
                    dispatch_semaphore_signal(generation->reset_lock);
                    dispatch_semaphore_signal(generation->force_lock);
                    spaces_worker_send_recovery_teardown_response(
                        peer, message, incoming_generation, digest,
                        proven ? "ok" : "rejected"
                    );
                    dispatch_semaphore_signal(
                        generation->recovery_teardown_lock
                    );
                    return;
                }
                if (strcmp(operation, spaces_worker_prove_absence_operation) == 0) {
                    uint64_t incoming_generation =
                        xpc_dictionary_get_uint64(message, "generation");
                    if (incoming_generation == 0
                        || !spaces_worker_exact_absence_keys(message, operation)) {
                        xpc_session_cancel(peer);
                        return;
                    }
                    bool proven = false;
                    for (size_t attempt = 0; attempt < 500; attempt += 1) {
                        // Serialize behind both ordinary reset and digest-bound forced cleanup.
                        // If XPC cancellation delivery has not started yet, wait only while this
                        // exact generation remains active; never tear it down from the query.
                        dispatch_semaphore_wait(
                            generation->force_lock, DISPATCH_TIME_FOREVER
                        );
                        dispatch_semaphore_wait(
                            generation->reset_lock, DISPATCH_TIME_FOREVER
                        );
                        proven = spaces_worker_absence_is_recorded(
                            generation, incoming_generation
                        );
                        bool pending = !proven
                            && generation->generation == incoming_generation;
                        dispatch_semaphore_signal(generation->reset_lock);
                        dispatch_semaphore_signal(generation->force_lock);
                        if (proven || !pending) break;
                        usleep(10000);
                    }
                    spaces_worker_send_absence_response(
                        peer, message, incoming_generation, proven
                    );
                    return;
                }
                if (strcmp(operation, spaces_worker_force_cleanup_operation) == 0) {
                    uint64_t incoming_generation =
                        xpc_dictionary_get_uint64(message, "generation");
                    size_t digest_length = 0;
                    const void *digest = xpc_dictionary_get_data(
                        message, "interruption_sha256", &digest_length
                    );
                    if (incoming_generation == 0 || digest == NULL
                        || digest_length != spaces_worker_interruption_digest_bytes
                        || !spaces_worker_exact_force_cleanup_keys(message, operation)) {
                        xpc_session_cancel(peer);
                        return;
                    }
                    dispatch_semaphore_wait(generation->force_lock, DISPATCH_TIME_FOREVER);
                    if (generation->forced_proof_generation != 0) {
                        bool replay = generation->forced_proof_generation == incoming_generation
                            && memcmp(
                                generation->forced_proof_digest, digest,
                                spaces_worker_interruption_digest_bytes
                            ) == 0;
                        if (replay) {
                            spaces_worker_send_force_cleanup_proof(
                                peer, message, incoming_generation, digest
                            );
                        } else {
                            spaces_worker_send_force_cleanup_rejection(
                                peer, message, incoming_generation, digest
                            );
                        }
                        dispatch_semaphore_signal(generation->force_lock);
                        return;
                    }
                    dispatch_semaphore_wait(generation->reset_lock, DISPATCH_TIME_FOREVER);
                    bool bound = atomic_load_explicit(
                        &generation->control_generation, memory_order_acquire
                    ) == incoming_generation && atomic_load_explicit(
                        &generation->control_peer, memory_order_acquire
                    ) == (uintptr_t)peer && !atomic_exchange_explicit(
                        &generation->terminal_finishing, true, memory_order_acq_rel
                    );
                    if (!bound) {
                        dispatch_semaphore_signal(generation->reset_lock);
                        dispatch_semaphore_signal(generation->force_lock);
                        spaces_worker_send_force_cleanup_rejection(
                            peer, message, incoming_generation, digest
                        );
                        return;
                    }
                    dispatch_semaphore_signal(generation->reset_lock);
                    bool proven = spaces_worker_force_cleanup_locked(
                        generation, service_exchange_lock
                    );
                    if (proven) {
                        generation->forced_proof_generation = incoming_generation;
                        memcpy(
                            generation->forced_proof_digest, digest,
                            spaces_worker_interruption_digest_bytes
                        );
                        spaces_worker_record_absence(generation, incoming_generation);
                        atomic_store_explicit(
                            &generation->terminal_finishing, false, memory_order_release
                        );
                    }
                    // The unproven case deliberately does not unlatch here. Force cleanup itself
                    // decides that, because only it knows whether ownership transferred: a group
                    // handed to the quarantine is detached and unlatched there, while a group
                    // nobody owns stays latched to the generation that still points at it.
                    // Unlatching unconditionally from this site would release a generation whose
                    // child is still its own responsibility.
                    dispatch_semaphore_signal(generation->force_lock);
                    if (!proven) {
                        spaces_worker_send_force_cleanup_rejection(
                            peer, message, incoming_generation, digest
                        );
                        return;
                    }
                    spaces_worker_send_force_cleanup_proof(
                        peer, message, incoming_generation, digest
                    );
                    return;
                }
                if (strcmp(operation, spaces_worker_interrupt_operation) == 0) {
                    uint64_t incoming_generation =
                        xpc_dictionary_get_uint64(message, "generation");
                    size_t body_length = 0;
                    const void *body = xpc_dictionary_get_data(message, "body", &body_length);
                    if (incoming_generation == 0 || body == NULL || body_length == 0
                        || body_length > spaces_worker_maximum_frame_bytes
                        || !spaces_worker_exact_interrupt_keys(message, operation)) {
                        xpc_session_cancel(peer);
                        return;
                    }
                    dispatch_semaphore_wait(generation->control_lock, DISPATCH_TIME_FOREVER);
                    bool bound = atomic_load_explicit(
                        &generation->control_generation, memory_order_acquire
                    ) == incoming_generation && atomic_load_explicit(
                        &generation->control_peer, memory_order_acquire
                    ) == (uintptr_t)peer && !atomic_load_explicit(
                        &generation->terminal_finishing, memory_order_acquire
                    );
                    if (!bound || !spaces_worker_write_frame(
                        generation->control_input_descriptor, body, body_length
                    )) {
                        dispatch_semaphore_signal(generation->control_lock);
                        xpc_session_cancel(peer);
                        return;
                    }
                    size_t reply_length = 0;
                    void *reply_body = spaces_worker_read_frame(
                        generation->control_output_descriptor, &reply_length
                    );
                    bool force_cleanup_owns_terminal = atomic_load_explicit(
                        &generation->terminal_finishing, memory_order_acquire
                    );
                    dispatch_semaphore_signal(generation->control_lock);
                    if (reply_body == NULL) {
                        if (force_cleanup_owns_terminal) return;
                        xpc_session_cancel(peer);
                        return;
                    }
                    spaces_worker_send_interrupt_reply(
                        peer, message, incoming_generation, reply_body, reply_length
                    );
                    free(reply_body);
                    return;
                }
                if (strcmp(operation, spaces_probe_operation) == 0) {
                    const char *nonce = xpc_dictionary_get_string(message, "nonce");
                    if (atomic_load_explicit(
                            &generation->terminal_finishing, memory_order_acquire
                        ) || atomic_load_explicit(
                            &generation->control_generation, memory_order_acquire
                        ) != 0 || nonce == NULL
                        || strcmp(nonce, spaces_probe_nonce) != 0) {
                        xpc_session_cancel(peer);
                        return;
                    }
                    xpc_object_t reply = xpc_dictionary_create_reply(message);
                    if (reply == NULL) {
                        xpc_session_cancel(peer);
                        return;
                    }
                    xpc_dictionary_set_string(reply, "status", "ok");
                    xpc_dictionary_set_string(reply, "nonce", spaces_probe_nonce);
                    xpc_dictionary_set_string(reply, "component", component_copy);
                    xpc_rich_error_t error = xpc_session_send_message(peer, reply);
                    xpc_release(reply);
                    if (error != NULL) xpc_session_cancel(peer);
                    return;
                }
                if (strcmp(operation, spaces_worker_codex_preflight_operation) == 0) {
                    // Evidence only: this never enters execution-generation state, so it is
                    // refused whenever the broker is doing anything else. A preflight that
                    // could run alongside a live generation would be a second child-spawn
                    // path into the same supervised state.
                    // A quarantined group is a group whose absence is still unproven, so the
                    // broker is not idle no matter what the generation state says. Admitting a
                    // probe here would create a second child-spawn path alongside it.
                    if (!spaces_worker_codex_preflight_exact_keys(message, operation)
                        || spaces_worker_quarantine_active()
                        || generation->stage != SPACES_WORKER_IDLE
                        || generation->generation != 0
                        || atomic_load_explicit(
                            &generation->control_generation, memory_order_acquire
                        ) != 0 || atomic_load_explicit(
                            &generation->terminal_finishing, memory_order_acquire
                        )) {
                        xpc_session_cancel(peer);
                        return;
                    }
                    spaces_codex_preflight_evidence_t evidence;
                    spaces_codex_preflight_status_t preflight_status =
                        spaces_codex_collect_preflight_evidence(runtime_copy, &evidence);
                    if (preflight_status == SPACES_CODEX_PREFLIGHT_OK) {
                        spaces_codex_enrollment_supervisor_record_preflight(
                            enrollment, &evidence
                        );
                    }
                    xpc_object_t reply = xpc_dictionary_create_reply(message);
                    if (reply == NULL) {
                        xpc_session_cancel(peer);
                        return;
                    }
                    xpc_dictionary_set_string(
                        reply, "operation",
                        spaces_worker_codex_preflight_result_operation
                    );
                    if (preflight_status == SPACES_CODEX_PREFLIGHT_OK) {
                        // The evidence travels as one opaque blob of the exact struct rather
                        // than as separate keys. The whole report is a single indivisible
                        // observation — a reply that could carry some fields and not others
                        // would invite a caller to compose evidence that was never observed
                        // together.
                        xpc_dictionary_set_string(reply, "status", "ok");
                        xpc_dictionary_set_data(
                            reply, "evidence", &evidence, sizeof(evidence)
                        );
                    } else {
                        xpc_dictionary_set_string(
                            reply, "status",
                            preflight_status == SPACES_CODEX_PREFLIGHT_UNAVAILABLE
                                ? "unavailable" : "failure"
                        );
                    }
                    xpc_rich_error_t preflight_error =
                        xpc_session_send_message(peer, reply);
                    xpc_release(reply);
                    if (preflight_error != NULL) xpc_session_cancel(peer);
                    return;
                }
                if (strcmp(operation, spaces_worker_claude_code_preflight_operation) == 0) {
                    spaces_worker_handle_claude_code_preflight(peer, message, generation, enrollment);
                    return;
                }
                if (strcmp(operation, spaces_worker_provider_cleanup_operation) == 0) {
                    const char *provider_state_ref = xpc_dictionary_get_string(
                        message, "provider_state_ref"
                    );
                    bool provider_governed = provider_state_ref != NULL
                        && strcmp(provider_state_ref,
                                  spaces_codex_local_user_provider_state_ref) == 0;
                    const spaces_worker_persistent_provider_t *cleanup_provider =
                        spaces_worker_persistent_provider_for_selector(
                            provider_state_ref, provider_governed);
                    size_t cleanup_body_length = 0;
                    const void *cleanup_body = xpc_dictionary_get_data(
                        message, "body", &cleanup_body_length
                    );
                    if (cleanup_body == NULL || cleanup_body_length == 0
                        || cleanup_body_length > spaces_worker_maximum_frame_bytes
                        || cleanup_provider == NULL
                        || !spaces_worker_provider_cleanup_exact_keys(message, operation)
                        || spaces_worker_quarantine_active()
                        || generation->stage != SPACES_WORKER_IDLE
                        || generation->generation != 0
                        || atomic_load_explicit(
                            &generation->control_generation, memory_order_acquire
                        ) != 0 || atomic_load_explicit(
                            &generation->terminal_finishing, memory_order_acquire
                        )) {
                        xpc_session_cancel(peer);
                        return;
                    }
                    // The six sealed fields the admitted execution used, carried by the
                    // client rather than re-derived here.
                    spaces_codex_sealed_identity_t cleanup_identity;
                    if (!spaces_worker_decode_sealed_identity(
                            message, cleanup_provider, &cleanup_identity)) {
                        xpc_session_cancel(peer);
                        return;
                    }
                    void *cleanup_reply = NULL;
                    size_t cleanup_reply_length = 0;
                    if (!spaces_worker_run_provider_cleanup(
                            runtime_copy,
                            cleanup_body,
                            cleanup_body_length,
                            provider_state_ref,
                            &cleanup_identity,
                            &cleanup_reply,
                            &cleanup_reply_length
                        )) {
                        xpc_session_cancel(peer);
                        return;
                    }
                    xpc_object_t reply = xpc_dictionary_create_reply(message);
                    if (reply == NULL) {
                        free(cleanup_reply);
                        xpc_session_cancel(peer);
                        return;
                    }
                    xpc_dictionary_set_string(reply, "status", "ok");
                    xpc_dictionary_set_string(
                        reply, "operation",
                        spaces_worker_provider_cleanup_result_operation
                    );
                    xpc_dictionary_set_data(
                        reply, "body", cleanup_reply, cleanup_reply_length
                    );
                    free(cleanup_reply);
                    xpc_rich_error_t error = xpc_session_send_message(peer, reply);
                    xpc_release(reply);
                    if (error != NULL) xpc_session_cancel(peer);
                    return;
                }

                uint64_t incoming_generation =
                    xpc_dictionary_get_uint64(message, "generation");
                uint64_t sequence = xpc_dictionary_get_uint64(message, "sequence");
                size_t body_length = 0;
                const void *body = xpc_dictionary_get_data(message, "body", &body_length);
                if (incoming_generation == 0 || body == NULL || body_length == 0
                    || body_length > spaces_worker_maximum_frame_bytes) {
                    if (atomic_load_explicit(
                        &generation->control_peer, memory_order_acquire
                    ) == (uintptr_t)peer) {
                        spaces_worker_generation_reset(generation);
                    }
                    xpc_session_cancel(peer);
                    return;
                }

                const char *request_selector = xpc_dictionary_get_string(
                    message, "provider_state_ref");
                const spaces_worker_persistent_provider_t *provider =
                    spaces_worker_persistent_provider_for_operation(
                        operation, request_selector,
                        xpc_dictionary_get_bool(message, "provider_governed"));
                bool persistent_start = provider != NULL;
                if (strcmp(operation, spaces_worker_start_operation) == 0
                    || persistent_start) {
                    const char *worker_ref = xpc_dictionary_get_string(message, "worker_ref");
                    const char *algorithm =
                        xpc_dictionary_get_string(message, "host_signing_algorithm");
                    size_t public_key_length = 0;
                    const void *public_key = xpc_dictionary_get_data(
                        message, "host_public_key", &public_key_length
                    );
                    bool algorithm_valid = algorithm != NULL
                        && ((strcmp(algorithm, "ed25519") == 0 && public_key_length == 32)
                            || (strcmp(algorithm, "p256-sha256") == 0
                                && public_key_length == 65));
                    if (spaces_worker_quarantine_active() || atomic_load_explicit(
                        &generation->terminal_finishing, memory_order_acquire
                    ) || atomic_load_explicit(
                        &generation->control_generation, memory_order_acquire
                    ) != 0 || generation->stage != SPACES_WORKER_IDLE) {
                        xpc_session_cancel(peer);
                        return;
                    }
                    bool start_valid = sequence == 1
                        && spaces_worker_exact_keys(
                            message, operation, true, persistent_start
                        );
                    start_valid = start_valid
                        && !spaces_worker_absence_is_recorded(
                            generation, incoming_generation
                        )
                        && worker_ref != NULL && worker_ref[0] != '\0'
                        && strlen(worker_ref) <= spaces_worker_maximum_ref_bytes
                        && public_key != NULL && algorithm_valid;
                    if (!start_valid) {
                        spaces_worker_generation_reset(generation);
                        xpc_session_cancel(peer);
                        return;
                    }
                    dispatch_semaphore_wait(
                        generation->reset_lock, DISPATCH_TIME_FOREVER
                    );
                    bool reservation_valid =
                        !spaces_worker_quarantine_active()
                        && generation->stage == SPACES_WORKER_IDLE
                        && generation->generation == 0
                        && atomic_load_explicit(
                            &generation->spawning_generation,
                            memory_order_acquire
                        ) == 0
                        && !atomic_load_explicit(
                            &generation->terminal_finishing,
                            memory_order_acquire
                        )
                        && atomic_load_explicit(
                            &generation->service_peer,
                            memory_order_acquire
                        ) == (uintptr_t)peer
                        && !spaces_worker_absence_is_recorded(
                            generation, incoming_generation
                        );
                    if (!reservation_valid) {
                        dispatch_semaphore_signal(generation->reset_lock);
                        xpc_session_cancel(peer);
                        return;
                    }
                    generation->generation = incoming_generation;
                    generation->stage = SPACES_WORKER_STARTING;
                    atomic_store_explicit(
                        &generation->spawning_generation,
                        incoming_generation,
                        memory_order_release
                    );
                    dispatch_semaphore_signal(generation->reset_lock);

                    const char *provider_state_ref = xpc_dictionary_get_string(
                        message, "provider_state_ref"
                    );
                    spaces_codex_cleanup_profile_t profile = {0};
                    spaces_codex_sealed_identity_t sealed_identity;
                    // Comparison #1, immediately pre-spawn: the sealed identity must still
                    // describe the installed executable before anything is launched.
                    bool identity_current = !persistent_start
                        || (spaces_worker_decode_sealed_identity(
                                message, provider, &sealed_identity)
                            && provider->identity_still_current(&sealed_identity));
                    // Drift is not a protocol fault. The request was well formed and the peer
                    // is behaving correctly; the installed executable simply is not the one the
                    // Host sealed. Answer UNAVAILABLE, unwind the reservation, and leave the
                    // session alive — cancelling here would take the bridge down every time the
                    // user updated Codex. A malformed request never reaches this point: it was
                    // already rejected above, where cancelling is correct.
                    if (persistent_start && !identity_current) {
                        spaces_worker_generation_reset(generation);
                        spaces_worker_send_persistent_unavailable(peer, message, provider);
                        return;
                    }
                    bool profile_valid = identity_current
                        && (!persistent_start
                            || (provider_state_ref != NULL
                                && strcmp(
                                    provider_state_ref,
                                    provider->state_ref
                                ) == 0
                                && provider->resolve_profile(&profile)));
                    spaces_worker_child_t starting_child =
                        spaces_worker_child_empty();
                    bool spawned = profile_valid
                        && spaces_worker_spawn(
                            &starting_child, incoming_generation,
                            runtime_copy, worker_ref,
                            algorithm, public_key, public_key_length,
                            persistent_start ? &profile : NULL,
                            persistent_start ? &sealed_identity : NULL,
                            NULL, false, -1
                        );
                    spaces_codex_cleanup_profile_destroy(&profile);
                    // Comparison #2, genuinely after posix_spawn and before the child is
                    // published.
                    //
                    // Comparison #1 and the check inside the spawn helper both run *before* the
                    // process exists, so together they still leave the decisive window open: a
                    // replacement that lands between the last pre-spawn read and the kernel
                    // loading the image produces a running provider that no check has ever
                    // compared against the seal. Re-deriving the identity once the child exists
                    // is the only comparison that covers that window.
                    //
                    // On mismatch the child is killed and reaped as a group while it is still
                    // unpublished, so no Worker frame is ever written to it and no generation is
                    // ever named to the Host.
                    bool identity_current_after_spawn = true;
                    if (spawned && persistent_start) {
                        identity_current_after_spawn =
                            provider->identity_still_current(&sealed_identity);
                        if (!identity_current_after_spawn) {
                            if (spaces_worker_child_discard(
                                    &starting_child, incoming_generation
                                )) {
                                spaces_worker_record_absence(
                                    generation, incoming_generation
                                );
                                spaces_worker_generation_reset(generation);
                                // Proven-clean drift is an ordinary provider state: the user
                                // updated Codex, the peer behaved correctly, and the reusable
                                // UNAVAILABLE shape invites the retry it should invite.
                                spaces_worker_send_persistent_unavailable(
                                    peer, message, provider);
                                return;
                            }
                            // Absence is unknown. Answering the reusable shape here would invite
                            // an immediate retry that could spawn a second child while this group
                            // may still be alive — the exact "no retry when absence unknown"
                            // violation. An unsettleable child is an internal broker fault, not a
                            // provider state, so the peer is cancelled.
                            //
                            // The discard's settlement already transferred ownership, branded with
                            // this generation, and raised the fence before returning — so the
                            // fence is up before the cancel below, as required. Enrolling again
                            // here is what the second-enrollment rule fail-stops on, and it also
                            // passed a bool where the leader status belongs.
                            spaces_worker_generation_reset(generation);
                            xpc_session_cancel(peer);
                            return;
                        }
                    }
                    int request_input_descriptor = spawned
                        ? fcntl(
                            starting_child.input_descriptor,
                            F_DUPFD_CLOEXEC, 0
                        ) : -1;
                    int request_output_descriptor = spawned
                        ? fcntl(
                            starting_child.output_descriptor,
                            F_DUPFD_CLOEXEC, 0
                        ) : -1;
                    bool request_descriptors_valid =
                        request_input_descriptor >= 0
                        && request_output_descriptor >= 0;

                    dispatch_semaphore_wait(
                        generation->reset_lock, DISPATCH_TIME_FOREVER
                    );
                    bool start_still_reserved = spawned
                        && request_descriptors_valid
                        && generation->stage == SPACES_WORKER_STARTING
                        && generation->generation == incoming_generation
                        && atomic_load_explicit(
                            &generation->service_peer,
                            memory_order_acquire
                        ) == (uintptr_t)peer
                        && !atomic_load_explicit(
                            &generation->terminal_finishing,
                            memory_order_acquire
                        );
                    if (!start_still_reserved) {
                        bool owns_reservation =
                            generation->stage == SPACES_WORKER_STARTING
                            && generation->generation == incoming_generation;
                        if (owns_reservation) {
                            spaces_worker_generation_reset_locked(generation);
                        }
                        dispatch_semaphore_signal(generation->reset_lock);
                        if (request_input_descriptor >= 0) {
                            close(request_input_descriptor);
                        }
                        if (request_output_descriptor >= 0) {
                            close(request_output_descriptor);
                        }
                        if (spaces_worker_child_discard(
                                &starting_child, incoming_generation
                            )) {
                            spaces_worker_record_absence(
                                generation, incoming_generation
                            );
                        }
                        // Absence unknown: no absence record — that would brand a generation gone
                        // on evidence that does not establish it — and the group is handed to the
                        // background owner rather than dropped. Settlement inside the discard
                        // performs that transfer itself, once, branded with this generation, and
                        // raises the fence before returning, so it is already up before the cancel
                        // below. The second enrollment this site used to issue was the fail-stop
                        // case, and it fabricated a leader status from a bool.
                        atomic_store_explicit(
                            &generation->spawning_generation,
                            0,
                            memory_order_release
                        );
                        xpc_session_cancel(peer);
                        return;
                    }
                    generation->child = starting_child.child;
                    generation->input_descriptor =
                        starting_child.input_descriptor;
                    generation->output_descriptor =
                        starting_child.output_descriptor;
                    generation->control_input_descriptor =
                        starting_child.control_input_descriptor;
                    generation->control_output_descriptor =
                        starting_child.control_output_descriptor;
                    generation->direct_child_reaped = false;
                    generation->direct_child_status = 0;
                    starting_child = spaces_worker_child_empty();
                    atomic_store_explicit(
                        &generation->spawning_generation,
                        0,
                        memory_order_release
                    );
                    dispatch_semaphore_signal(generation->reset_lock);

                    if (!spaces_worker_write_frame(
                            request_input_descriptor, body, body_length
                        )) {
                        close(request_input_descriptor);
                        close(request_output_descriptor);
                        spaces_worker_generation_reset(generation);
                        xpc_session_cancel(peer);
                        return;
                    }
                    close(request_input_descriptor);
                    size_t reply_length = 0;
                    void *reply_body = spaces_worker_read_frame(
                        request_output_descriptor, &reply_length
                    );
                    close(request_output_descriptor);
                    if (reply_body == NULL) {
                        spaces_worker_generation_reset(generation);
                        xpc_session_cancel(peer);
                        return;
                    }
                    dispatch_semaphore_wait(
                        generation->force_lock, DISPATCH_TIME_FOREVER
                    );
                    dispatch_semaphore_wait(
                        generation->reset_lock, DISPATCH_TIME_FOREVER
                    );
                    bool start_still_owned =
                        generation->generation == incoming_generation
                        && atomic_load_explicit(
                            &generation->service_peer, memory_order_acquire
                        ) == (uintptr_t)peer
                        && !atomic_load_explicit(
                            &generation->terminal_finishing, memory_order_acquire
                        );
                    if (!start_still_owned) {
                        dispatch_semaphore_signal(generation->reset_lock);
                        dispatch_semaphore_signal(generation->force_lock);
                        free(reply_body);
                        return;
                    }
                    generation->stage = SPACES_WORKER_ACTIVE;
                    generation->forced_proof_generation = 0;
                    memset(
                        generation->forced_proof_digest, 0,
                        spaces_worker_interruption_digest_bytes
                    );
                    atomic_store_explicit(
                        &generation->next_sequence, 2, memory_order_release
                    );
                    atomic_store_explicit(
                        &generation->terminal_finishing, false, memory_order_release
                    );
                    atomic_store_explicit(
                        &generation->control_peer, (uintptr_t)peer, memory_order_release
                    );
                    atomic_store_explicit(
                        &generation->control_generation, incoming_generation, memory_order_release
                    );
                    dispatch_semaphore_signal(generation->reset_lock);
                    dispatch_semaphore_signal(generation->force_lock);
                    spaces_worker_send_reply(
                        peer, message, spaces_worker_request_operation,
                        incoming_generation, sequence, reply_body, reply_length
                    );
                    free(reply_body);
                    return;
                }

                if (atomic_load_explicit(
                    &generation->control_peer, memory_order_acquire
                ) != (uintptr_t)peer) {
                    xpc_session_cancel(peer);
                    return;
                }
                if (incoming_generation != atomic_load_explicit(
                    &generation->control_generation, memory_order_acquire
                )
                    || !spaces_worker_exact_keys(message, operation, false, false)) {
                    spaces_worker_generation_reset(generation);
                    xpc_session_cancel(peer);
                    return;
                }
                if (strcmp(operation, spaces_worker_advance_operation) == 0
                    && sequence == atomic_load_explicit(
                        &generation->next_sequence, memory_order_acquire
                    )
                    && sequence < UINT64_MAX) {
                    dispatch_semaphore_wait(
                        generation->reset_lock, DISPATCH_TIME_FOREVER
                    );
                    if (atomic_load_explicit(
                        &generation->terminal_finishing, memory_order_acquire
                    )) {
                        dispatch_semaphore_signal(generation->reset_lock);
                        return;
                    }
                    bool wrote = spaces_worker_write_frame(
                        generation->input_descriptor, body, body_length
                    );
                    if (!wrote) {
                        spaces_worker_generation_reset_locked(generation);
                        dispatch_semaphore_signal(generation->reset_lock);
                        xpc_session_cancel(peer);
                        return;
                    }
                    dispatch_semaphore_signal(generation->reset_lock);
                    size_t reply_length = 0;
                    void *reply_body = spaces_worker_read_frame(
                        generation->output_descriptor, &reply_length
                    );
                    if (reply_body == NULL) {
                        if (atomic_load_explicit(
                            &generation->terminal_finishing, memory_order_acquire
                        )) return;
                        spaces_worker_generation_reset(generation);
                        xpc_session_cancel(peer);
                        return;
                    }
                    dispatch_semaphore_wait(
                        generation->reset_lock, DISPATCH_TIME_FOREVER
                    );
                    if (atomic_load_explicit(
                        &generation->terminal_finishing, memory_order_acquire
                    )) {
                        free(reply_body);
                        dispatch_semaphore_signal(generation->reset_lock);
                        return;
                    }
                    atomic_store_explicit(
                        &generation->next_sequence, sequence + 1, memory_order_release
                    );
                    spaces_worker_send_reply(
                        peer, message, spaces_worker_request_operation,
                        incoming_generation, sequence, reply_body, reply_length
                    );
                    free(reply_body);
                    dispatch_semaphore_signal(generation->reset_lock);
                    return;
                }
                if (strcmp(operation, spaces_worker_finish_operation) == 0) {
                    dispatch_semaphore_wait(
                        generation->reset_lock, DISPATCH_TIME_FOREVER
                    );
                    bool valid_finish = sequence >= 2
                        && sequence == atomic_load_explicit(
                            &generation->next_sequence, memory_order_acquire
                        ) && atomic_load_explicit(
                            &generation->control_generation, memory_order_acquire
                        ) == incoming_generation && atomic_load_explicit(
                            &generation->control_peer, memory_order_acquire
                        ) == (uintptr_t)peer && !atomic_exchange_explicit(
                            &generation->terminal_finishing, true, memory_order_acq_rel
                        );
                    if (!valid_finish) {
                        dispatch_semaphore_signal(generation->reset_lock);
                        spaces_worker_generation_reset(generation);
                        xpc_session_cancel(peer);
                        return;
                    }
                    bool wrote = spaces_worker_write_frame(
                        generation->input_descriptor, body, body_length
                    );
                    close(generation->input_descriptor);
                    generation->input_descriptor = -1;
                    // One settlement for the whole composition, and one owner after it. The
                    // helper branches on the settlement verdict itself rather than on a bool, so
                    // an already-reaped group is never waited on again and a group the quarantine
                    // now owns is never settled or enrolled a second time.
                    bool exited = wrote && spaces_worker_terminal_finish_locked(generation);
                    if (!wrote) spaces_worker_generation_reset_locked(generation);
                    dispatch_semaphore_signal(generation->reset_lock);
                    dispatch_semaphore_wait(service_exchange_lock, DISPATCH_TIME_FOREVER);
                    // Cleared unconditionally for the paths that did not detach — the retained
                    // FAILED outcome and the un-written frame — so no generation is left latched
                    // with the broker unable to return to idle. The detaching paths already
                    // cleared it, and clearing an already-clear latch is a no-op.
                    atomic_store_explicit(
                        &generation->terminal_finishing, false, memory_order_release
                    );
                    if (!exited) {
                        xpc_session_cancel(peer);
                        dispatch_semaphore_signal(service_exchange_lock);
                        return;
                    }
                    spaces_worker_send_reply(
                        peer, message, spaces_worker_finished_operation,
                        incoming_generation, sequence, NULL, 0
                    );
                    dispatch_semaphore_signal(service_exchange_lock);
                    return;
                }
                spaces_worker_generation_reset(generation);
                xpc_session_cancel(peer);
                };
                // XPC invokes one incoming handler at a time for a peer even when its target
                // queue is concurrent. No body that can block on a Worker frame may occupy that
                // delivery lane, or trusted force cleanup cannot overtake an ordinary exchange.
                // The existing route locks preserve ordinary and terminal serialization inside
                // the selected exchange queue.
                xpc_retain(message);
                xpc_retain(peer);
                dispatch_queue_t exchange_queue = control_route || force_route
                    || absence_route || recovery_teardown_route || enrollment_control_route
                    ? control_exchange_queue : service_message_queue;
                dispatch_async(exchange_queue, ^{
                    bool service_route = !control_route && !force_route
                        && !absence_route && !recovery_teardown_route
                        && !enrollment_control_route;
                    if (service_route) {
                        atomic_store_explicit(
                            &generation->service_peer, (uintptr_t)peer, memory_order_release
                        );
                    }
                    if (terminal_route) {
                        dispatch_semaphore_wait(
                            generation->terminal_lock, DISPATCH_TIME_FOREVER
                        );
                    } else if (!control_route && !force_route && !absence_route
                               && !recovery_teardown_route && !enrollment_control_route) {
                        dispatch_semaphore_wait(
                            service_exchange_lock, DISPATCH_TIME_FOREVER
                        );
                    }
                    process_message();
                    if (terminal_route) {
                        dispatch_semaphore_signal(generation->terminal_lock);
                    } else if (!control_route && !force_route && !absence_route
                               && !recovery_teardown_route && !enrollment_control_route) {
                        dispatch_semaphore_signal(service_exchange_lock);
                    }
                    if (service_route) {
                        uintptr_t expected_peer = (uintptr_t)peer;
                        atomic_compare_exchange_strong_explicit(
                            &generation->service_peer, &expected_peer, 0,
                            memory_order_acq_rel, memory_order_acquire
                        );
                    }
                    xpc_release(peer);
                    xpc_release(message);
                });
                return;
            });
        },
        &listener_error
    );
    if (listener == NULL) return EX_UNAVAILABLE;
    xpc_listener_set_peer_requirement(listener, requirement);
    if (!xpc_listener_activate(listener, &listener_error)) return EX_UNAVAILABLE;
    dispatch_main();
}

spaces_worker_broker_client_t spaces_worker_broker_client_create(
    const char *service_identifier,
    const char *peer_signing_identifier
) {
    if (service_identifier == NULL || peer_signing_identifier == NULL) return NULL;
    xpc_rich_error_t requirement_error = NULL;
    xpc_peer_requirement_t requirement = xpc_peer_requirement_create_team_identity(
        peer_signing_identifier, &requirement_error
    );
    if (requirement == NULL) return NULL;
    xpc_rich_error_t session_error = NULL;
    xpc_session_t session = xpc_session_create_xpc_service(
        service_identifier,
        dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0),
        XPC_SESSION_CREATE_INACTIVE,
        &session_error
    );
    if (session == NULL) return NULL;
    xpc_session_set_cancel_handler(session, ^(xpc_rich_error_t error) {});
    xpc_session_set_peer_requirement(session, requirement);
    if (!xpc_session_activate(session, &session_error)) {
        xpc_release(session);
        return NULL;
    }
    spaces_worker_broker_client_t client = calloc(1, sizeof(*client));
    if (client == NULL) {
        xpc_session_cancel(session);
        xpc_release(session);
        return NULL;
    }
    client->session = session;
    client->next_sequence = 1;
    client->stage = SPACES_WORKER_IDLE;
    client->state_lock = dispatch_semaphore_create(1);
    client->exchange_lock = dispatch_semaphore_create(1);
    client->control_lock = dispatch_semaphore_create(1);
    client->terminal_lock = dispatch_semaphore_create(1);
    client->force_lock = dispatch_semaphore_create(1);
    client->in_flight = dispatch_group_create();
    return client;
}

#include "ProfileBootstrapClient.inc"

static bool spaces_worker_validate_reply(
    xpc_object_t reply,
    const char *expected_operation,
    uint64_t generation,
    uint64_t sequence,
    bool expect_body,
    void **reply_body,
    size_t *reply_body_length
) {
    if (reply == NULL || xpc_get_type(reply) != XPC_TYPE_DICTIONARY) return false;
    __block size_t count = 0;
    __block bool keys_valid = true;
    xpc_dictionary_apply(reply, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        if (strcmp(key, "status") != 0 && strcmp(key, "operation") != 0
            && strcmp(key, "generation") != 0 && strcmp(key, "sequence") != 0
            && strcmp(key, "body") != 0) {
            keys_valid = false;
        }
        return keys_valid;
    });
    const char *status = xpc_dictionary_get_string(reply, "status");
    const char *operation = xpc_dictionary_get_string(reply, "operation");
    if (!keys_valid || count != (expect_body ? 5 : 4)
        || status == NULL || strcmp(status, "ok") != 0
        || operation == NULL || strcmp(operation, expected_operation) != 0
        || xpc_dictionary_get_uint64(reply, "generation") != generation
        || xpc_dictionary_get_uint64(reply, "sequence") != sequence) {
        return false;
    }
    if (!expect_body) return true;
    size_t length = 0;
    const void *body = xpc_dictionary_get_data(reply, "body", &length);
    if (body == NULL || length == 0 || length > spaces_worker_maximum_frame_bytes) {
        return false;
    }
    void *copy = malloc(length);
    if (copy == NULL) return false;
    memcpy(copy, body, length);
    *reply_body = copy;
    *reply_body_length = length;
    return true;
}

typedef struct {
    dispatch_semaphore_t completed;
    atomic_uint references;
    int32_t result;
    void *reply_body;
    size_t reply_body_length;
    uint8_t expected_digest[32];
} spaces_worker_reply_context_t;

static void spaces_worker_reply_context_release(
    spaces_worker_reply_context_t *context
) {
    if (atomic_fetch_sub_explicit(
        &context->references, 1, memory_order_acq_rel
    ) == 1) {
        free(context->reply_body);
        free(context);
    }
}

// The one implementation behind both public entry points.
//
// Recognises exactly the identity-drift reply shape and nothing else.
//
// Scoped this narrowly on purpose. EX_UNAVAILABLE keeps the session alive, so anything that can
// reach it is something an authenticated-but-misbehaving peer could use to make a failed start
// look like an ordinary absent-provider state. Every deviation — a wrong operation name, a
// missing or true `identity_current`, a body, a generation, a wrong count, a wrong value type —
// falls through to the caller's EX_PROTOCOL path, which cancels.
static bool spaces_worker_reply_is_persistent_codex_unavailable(xpc_object_t reply) {
    return spaces_worker_reply_is_persistent_unavailable(
        reply, &spaces_worker_persistent_codex);
}

#if DEBUG
// Debug-test seam over the real client-side drift-reply validator above, plus a builder for the
// exact shape the service sends. Tests mutate the builder's output and assert that only the
// canonical shape is accepted, which is a property of the shipping validator rather than of a
// mock. Absent from Release builds.
bool spaces_worker_reply_is_persistent_codex_unavailable_for_testing(xpc_object_t reply) {
    return spaces_worker_reply_is_persistent_codex_unavailable(reply);
}

xpc_object_t spaces_worker_make_persistent_codex_unavailable_reply_for_testing(void) {
    xpc_object_t reply = xpc_dictionary_create_empty();
    xpc_dictionary_set_string(reply, "status", "unavailable");
    xpc_dictionary_set_string(
        reply, "operation", spaces_worker_persistent_codex.unavailable_operation
    );
    xpc_dictionary_set_bool(reply, "identity_current", false);
    return reply;
}
#endif

// `identity` is non-NULL only for a persistent Codex start. Keeping it a parameter of this
// internal function — rather than a fourteenth parameter of the public API — means an ordinary
// start has no way to express an identity at all, which is what keeps operation 7 provably
// unchanged.
static int32_t spaces_worker_broker_client_exchange_internal(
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
    const spaces_codex_sealed_identity_t *identity,
    void **reply_body,
    size_t *reply_body_length
) {
    if (client == NULL || operation == NULL || generation == 0
        || body == NULL || body_length == 0
        || body_length > spaces_worker_maximum_frame_bytes
        || reply_body == NULL || reply_body_length == NULL) {
        return EX_USAGE;
    }
    bool finish_operation = strcmp(operation, spaces_worker_finish_operation) == 0;
    dispatch_group_enter(client->in_flight);
    dispatch_semaphore_t lane = finish_operation
        ? client->terminal_lock : client->exchange_lock;
    dispatch_semaphore_wait(lane, DISPATCH_TIME_FOREVER);
    dispatch_semaphore_wait(client->state_lock, DISPATCH_TIME_FOREVER);
    if (client->closing || (finish_operation && client->finishing)) {
        dispatch_semaphore_signal(client->state_lock);
        dispatch_semaphore_signal(lane);
        dispatch_group_leave(client->in_flight);
        return EX_TEMPFAIL;
    }
    uint64_t effective_sequence = finish_operation ? client->next_sequence : sequence;
    if (!finish_operation && sequence != client->next_sequence) {
        dispatch_semaphore_signal(client->state_lock);
        dispatch_semaphore_signal(lane);
        dispatch_group_leave(client->in_flight);
        return EX_PROTOCOL;
    }
    if (finish_operation) client->finishing = true;
    *reply_body = NULL;
    *reply_body_length = 0;
    const char *expected_operation = NULL;
    bool expect_body = true;
    const spaces_worker_persistent_provider_t *provider =
        spaces_worker_persistent_provider_for_operation(
            operation, provider_state_ref,
            provider_state_ref != NULL && strcmp(
                provider_state_ref, spaces_codex_local_user_provider_state_ref) == 0);
    bool persistent_start = provider != NULL;
    bool start = strcmp(operation, spaces_worker_start_operation) == 0
        || persistent_start;
    if (start && client->stage == SPACES_WORKER_IDLE && sequence == 1
        && worker_ref != NULL && worker_ref[0] != '\0'
        && strlen(worker_ref) <= spaces_worker_maximum_ref_bytes
        && host_signing_algorithm != NULL && host_public_key != NULL
        && ((strcmp(host_signing_algorithm, "ed25519") == 0
                && host_public_key_length == 32)
            || (strcmp(host_signing_algorithm, "p256-sha256") == 0
                && host_public_key_length == 65))
        && ((!persistent_start && provider_state_ref == NULL && identity == NULL)
            || (persistent_start && provider_state_ref != NULL
                && identity != NULL
                && identity->cdhash_length == SPACES_CODEX_REPORT_CDHASH_LENGTH
                && strcmp(
                    provider_state_ref, provider->state_ref
                ) == 0))) {
        expected_operation = spaces_worker_request_operation;
    } else if (strcmp(operation, spaces_worker_advance_operation) == 0
               && client->stage == SPACES_WORKER_ACTIVE
               && generation == client->generation && sequence >= 2
               && sequence < UINT64_MAX) {
        expected_operation = spaces_worker_request_operation;
    } else if (strcmp(operation, spaces_worker_finish_operation) == 0
               && client->stage == SPACES_WORKER_ACTIVE
               && generation == client->generation && effective_sequence >= 2) {
        expected_operation = spaces_worker_finished_operation;
        expect_body = false;
    } else {
        if (finish_operation) client->finishing = false;
        dispatch_semaphore_signal(client->state_lock);
        dispatch_semaphore_signal(lane);
        dispatch_group_leave(client->in_flight);
        return EX_PROTOCOL;
    }
    dispatch_semaphore_signal(client->state_lock);

    xpc_object_t message = xpc_dictionary_create_empty();
    xpc_dictionary_set_string(message, "operation", operation);
    xpc_dictionary_set_uint64(message, "generation", generation);
    xpc_dictionary_set_uint64(message, "sequence", effective_sequence);
    xpc_dictionary_set_data(message, "body", body, body_length);
    if (start) {
        xpc_dictionary_set_string(message, "worker_ref", worker_ref);
        xpc_dictionary_set_string(
            message, "host_signing_algorithm", host_signing_algorithm
        );
        xpc_dictionary_set_data(
            message, "host_public_key", host_public_key, host_public_key_length
        );
        if (persistent_start) {
            xpc_dictionary_set_string(
                message, "provider_state_ref", provider_state_ref
            );
            if (provider->provider_governed)
                xpc_dictionary_set_bool(message, "provider_governed", true);
            // Exactly the six sealed identity fields. Not the path, version, or schema
            // digests: those are either caller-influenceable or can remain true of a
            // replaced binary, so carrying them would dilute what the service re-checks.
            xpc_dictionary_set_data(
                message, provider->xpc_keys[0],
                identity->cdhash, SPACES_CODEX_REPORT_CDHASH_LENGTH
            );
            xpc_dictionary_set_uint64(message, provider->xpc_keys[1], identity->device);
            xpc_dictionary_set_uint64(message, provider->xpc_keys[2], identity->inode);
            xpc_dictionary_set_uint64(message, provider->xpc_keys[3], identity->size);
            xpc_dictionary_set_uint64(
                message, provider->xpc_keys[4],
                identity->modification_seconds
            );
            xpc_dictionary_set_uint64(
                message, provider->xpc_keys[5],
                identity->modification_nanoseconds
            );
        }
    }

    spaces_worker_reply_context_t *context = calloc(1, sizeof(*context));
    if (context == NULL) {
        xpc_release(message);
        dispatch_semaphore_wait(client->state_lock, DISPATCH_TIME_FOREVER);
        if (finish_operation) client->finishing = false;
        if (!client->cancelled) client->cancelled = true;
        dispatch_semaphore_signal(client->state_lock);
        xpc_session_cancel(client->session);
        dispatch_semaphore_signal(lane);
        dispatch_group_leave(client->in_flight);
        return EX_OSERR;
    }
    context->completed = dispatch_semaphore_create(0);
    atomic_init(&context->references, 2);
    context->result = EX_PROTOCOL;
    xpc_session_send_message_with_reply_async(
        client->session,
        message,
        ^(xpc_object_t reply, xpc_rich_error_t error) {
            if (error == NULL && spaces_worker_validate_reply(
                reply, expected_operation, generation, effective_sequence, expect_body,
                &context->reply_body, &context->reply_body_length
            )) {
                context->result = EX_OK;
            } else if (error == NULL && persistent_start
                       && spaces_worker_reply_is_persistent_unavailable(reply, provider)) {
                // Sealed identity drift. The installation changed under a well-formed request,
                // which is a provider state rather than a bridge fault, so this must not cancel.
                // Only a persistent start can produce it: no other operation sends this shape.
                context->result = EX_UNAVAILABLE;
            }
            dispatch_semaphore_signal(context->completed);
            spaces_worker_reply_context_release(context);
        }
    );
    xpc_release(message);
    int32_t result = EX_TEMPFAIL;
    if (dispatch_semaphore_wait(
        context->completed, dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC)
    ) == 0) {
        result = context->result;
        if (result == EX_OK) {
            *reply_body = context->reply_body;
            *reply_body_length = context->reply_body_length;
            context->reply_body = NULL;
            context->reply_body_length = 0;
        }
    } else {
        xpc_session_cancel(client->session);
    }
    spaces_worker_reply_context_release(context);
    dispatch_semaphore_wait(client->state_lock, DISPATCH_TIME_FOREVER);
    bool losing_request = !finish_operation && client->finishing;
    bool should_cancel = false;
    if (losing_request) {
        free(*reply_body);
        *reply_body = NULL;
        *reply_body_length = 0;
        result = EX_TEMPFAIL;
    } else if (result == EX_OK) {
        client->generation = generation;
        if (start) {
            client->stage = SPACES_WORKER_ACTIVE;
        } else if (strcmp(operation, spaces_worker_advance_operation) == 0) {
            client->stage = SPACES_WORKER_ACTIVE;
        } else {
            client->stage = SPACES_WORKER_IDLE;
            client->generation = 0;
            client->next_sequence = 1;
        }
        if (client->stage != SPACES_WORKER_IDLE) {
            client->next_sequence = effective_sequence + 1;
        }
    } else if (result == EX_UNAVAILABLE && persistent_start) {
        // Identity drift left no generation on the service side, so the client stays exactly as
        // it was: IDLE, sequence 1, session alive and reusable. Cancelling here would convert an
        // ordinary provider state into a dead bridge.
        client->stage = SPACES_WORKER_IDLE;
        client->generation = 0;
        client->next_sequence = 1;
    } else if (result != EX_OK && !client->finishing && !client->cancelled) {
        client->cancelled = true;
        should_cancel = true;
    }
    dispatch_semaphore_signal(client->state_lock);
    if (should_cancel) xpc_session_cancel(client->session);
    dispatch_semaphore_signal(lane);
    dispatch_group_leave(client->in_flight);
    return result;
}

static bool spaces_worker_validate_provider_cleanup_reply(
    xpc_object_t reply,
    void **reply_body,
    size_t *reply_body_length
) {
    if (reply == NULL || xpc_get_type(reply) != XPC_TYPE_DICTIONARY) return false;
    __block size_t count = 0;
    __block bool keys_valid = true;
    xpc_dictionary_apply(reply, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        if (strcmp(key, "status") != 0 && strcmp(key, "operation") != 0
            && strcmp(key, "body") != 0) {
            keys_valid = false;
        }
        return keys_valid;
    });
    const char *status = xpc_dictionary_get_string(reply, "status");
    const char *operation = xpc_dictionary_get_string(reply, "operation");
    size_t length = 0;
    const void *body = xpc_dictionary_get_data(reply, "body", &length);
    if (!keys_valid || count != 3 || status == NULL || strcmp(status, "ok") != 0
        || operation == NULL
        || strcmp(operation, spaces_worker_provider_cleanup_result_operation) != 0
        || body == NULL || length == 0
        || length > spaces_worker_maximum_frame_bytes) {
        return false;
    }
    void *copy = malloc(length);
    if (copy == NULL) return false;
    memcpy(copy, body, length);
    *reply_body = copy;
    *reply_body_length = length;
    return true;
}

// Strictly validates the private operation-19 reply.
//
// Returns the mapped status through `status_out`. A shape this function does not recognise is
// reported as EX_PROTOCOL, which the Host escalates to a fatal bridge violation — deliberately
// *not* to "unavailable", because a broker speaking a shape we do not understand is an
// authenticated peer behaving incorrectly, not an absent Codex installation.
static int32_t spaces_worker_validate_codex_preflight_reply(
    xpc_object_t reply,
    spaces_codex_preflight_evidence_t *evidence
) {
    if (reply == NULL || xpc_get_type(reply) != XPC_TYPE_DICTIONARY) return EX_PROTOCOL;
    __block size_t count = 0;
    __block bool keys_valid = true;
    xpc_dictionary_apply(reply, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        if (strcmp(key, "status") != 0 && strcmp(key, "operation") != 0
            && strcmp(key, "evidence") != 0) {
            keys_valid = false;
        }
        return keys_valid;
    });
    const char *status = xpc_dictionary_get_string(reply, "status");
    const char *operation = xpc_dictionary_get_string(reply, "operation");
    if (!keys_valid || status == NULL || operation == NULL
        || strcmp(operation, spaces_worker_codex_preflight_result_operation) != 0) {
        return EX_PROTOCOL;
    }
    if (strcmp(status, "unavailable") == 0) {
        return count == 2 ? EX_UNAVAILABLE : EX_PROTOCOL;
    }
    if (strcmp(status, "failure") == 0) {
        return count == 2 ? EX_TEMPFAIL : EX_PROTOCOL;
    }
    if (strcmp(status, "ok") != 0 || count != 3) return EX_PROTOCOL;
    size_t length = 0;
    const void *body = xpc_dictionary_get_data(reply, "evidence", &length);
    // Exact size only. A short blob would leave part of the destination struct uninitialised,
    // and a long one means the peer's struct layout differs from ours — in either case the
    // bytes cannot be interpreted as the identity operation 17 will later enforce.
    if (body == NULL || length != sizeof(*evidence)) return EX_PROTOCOL;
    memcpy(evidence, body, sizeof(*evidence));
    // The version is used as a C string on this side, so its terminator is verified here rather
    // than trusted from the wire.
    if (evidence->version[SPACES_CODEX_PREFLIGHT_VERSION_CAPACITY - 1] != '\0') {
        memset(evidence, 0, sizeof(*evidence));
        return EX_PROTOCOL;
    }
    if (evidence->report.cdhash_length != SPACES_CODEX_REPORT_CDHASH_LENGTH) {
        memset(evidence, 0, sizeof(*evidence));
        return EX_PROTOCOL;
    }
    return EX_OK;
}

int32_t spaces_worker_broker_client_codex_preflight(
    spaces_worker_broker_client_t client,
    spaces_codex_preflight_evidence_t *evidence
) {
    if (client == NULL || evidence == NULL) return EX_USAGE;
    memset(evidence, 0, sizeof(*evidence));
    dispatch_group_enter(client->in_flight);
    dispatch_semaphore_wait(client->exchange_lock, DISPATCH_TIME_FOREVER);
    dispatch_semaphore_wait(client->state_lock, DISPATCH_TIME_FOREVER);
    if (client->closing || client->finishing
        || client->stage != SPACES_WORKER_IDLE || client->generation != 0) {
        dispatch_semaphore_signal(client->state_lock);
        dispatch_semaphore_signal(client->exchange_lock);
        dispatch_group_leave(client->in_flight);
        return EX_TEMPFAIL;
    }
    dispatch_semaphore_signal(client->state_lock);

    xpc_object_t message = xpc_dictionary_create_empty();
    xpc_dictionary_set_string(
        message, "operation", spaces_worker_codex_preflight_operation
    );
    spaces_worker_reply_context_t *context = calloc(1, sizeof(*context));
    if (context == NULL) {
        xpc_release(message);
        dispatch_semaphore_signal(client->exchange_lock);
        dispatch_group_leave(client->in_flight);
        return EX_OSERR;
    }
    context->completed = dispatch_semaphore_create(0);
    atomic_init(&context->references, 2);
    context->result = EX_PROTOCOL;
    __block spaces_codex_preflight_evidence_t received;
    memset(&received, 0, sizeof(received));
    xpc_session_send_message_with_reply_async(
        client->session,
        message,
        ^(xpc_object_t reply, xpc_rich_error_t error) {
            context->result = error == NULL
                ? spaces_worker_validate_codex_preflight_reply(reply, &received)
                : EX_UNAVAILABLE;
            dispatch_semaphore_signal(context->completed);
            spaces_worker_reply_context_release(context);
        }
    );
    xpc_release(message);
    int32_t result = EX_TEMPFAIL;
    // The native collector already enforces its own outer bound, so this only has to outlast
    // it rather than police it.
    if (dispatch_semaphore_wait(
        context->completed, dispatch_time(DISPATCH_TIME_NOW, 90 * NSEC_PER_SEC)
    ) == 0) {
        result = context->result;
        if (result == EX_OK) memcpy(evidence, &received, sizeof(*evidence));
    } else {
        xpc_session_cancel(client->session);
    }
    spaces_worker_reply_context_release(context);
    dispatch_semaphore_signal(client->exchange_lock);
    dispatch_group_leave(client->in_flight);
    return result;
}

#include "ClaudePreflightClient.inc"
#include "CodexCompatibilityClassifierClient.inc"
#include "CodexCompatibilityDiagnosticClient.inc"

int32_t spaces_worker_broker_client_provider_cleanup(
    spaces_worker_broker_client_t client,
    const void *body,
    size_t body_length,
    const char *provider_state_ref,
    const spaces_codex_sealed_identity_t *identity,
    void **reply_body,
    size_t *reply_body_length
) {
    if (client == NULL || body == NULL || body_length == 0 || provider_state_ref == NULL
        || body_length > spaces_worker_maximum_frame_bytes
        || reply_body == NULL || reply_body_length == NULL) {
        return EX_USAGE;
    }
    if (identity == NULL
        || identity->cdhash_length != SPACES_CODEX_REPORT_CDHASH_LENGTH) {
        return EX_USAGE;
    }
    dispatch_group_enter(client->in_flight);
    dispatch_semaphore_wait(client->exchange_lock, DISPATCH_TIME_FOREVER);
    dispatch_semaphore_wait(client->state_lock, DISPATCH_TIME_FOREVER);
    if (client->closing || client->finishing
        || client->stage != SPACES_WORKER_IDLE || client->generation != 0) {
        dispatch_semaphore_signal(client->state_lock);
        dispatch_semaphore_signal(client->exchange_lock);
        dispatch_group_leave(client->in_flight);
        return EX_TEMPFAIL;
    }
    spaces_codex_sealed_identity_t cleanup_identity = *identity;
    *reply_body = NULL;
    *reply_body_length = 0;
    dispatch_semaphore_signal(client->state_lock);

    xpc_object_t message = xpc_dictionary_create_empty();
    xpc_dictionary_set_string(
        message, "operation", spaces_worker_provider_cleanup_operation
    );
    xpc_dictionary_set_string(message, "provider_state_ref", provider_state_ref);
    xpc_dictionary_set_data(
        message, "codex_cdhash", cleanup_identity.cdhash,
        SPACES_CODEX_REPORT_CDHASH_LENGTH
    );
    xpc_dictionary_set_uint64(message, "codex_device", cleanup_identity.device);
    xpc_dictionary_set_uint64(message, "codex_inode", cleanup_identity.inode);
    xpc_dictionary_set_uint64(message, "codex_size", cleanup_identity.size);
    xpc_dictionary_set_uint64(
        message, "codex_modification_seconds", cleanup_identity.modification_seconds
    );
    xpc_dictionary_set_uint64(
        message, "codex_modification_nanoseconds",
        cleanup_identity.modification_nanoseconds
    );
    xpc_dictionary_set_data(message, "body", body, body_length);
    spaces_worker_reply_context_t *context = calloc(1, sizeof(*context));
    if (context == NULL) {
        xpc_release(message);
        dispatch_semaphore_signal(client->exchange_lock);
        dispatch_group_leave(client->in_flight);
        return EX_OSERR;
    }
    context->completed = dispatch_semaphore_create(0);
    atomic_init(&context->references, 2);
    context->result = EX_PROTOCOL;
    xpc_session_send_message_with_reply_async(
        client->session,
        message,
        ^(xpc_object_t reply, xpc_rich_error_t error) {
            if (error == NULL && spaces_worker_validate_provider_cleanup_reply(
                reply, &context->reply_body, &context->reply_body_length
            )) {
                context->result = EX_OK;
            }
            dispatch_semaphore_signal(context->completed);
            spaces_worker_reply_context_release(context);
        }
    );
    xpc_release(message);
    int32_t result = EX_TEMPFAIL;
    if (dispatch_semaphore_wait(
        context->completed, dispatch_time(DISPATCH_TIME_NOW, 30 * NSEC_PER_SEC)
    ) == 0) {
        result = context->result;
        if (result == EX_OK) {
            *reply_body = context->reply_body;
            *reply_body_length = context->reply_body_length;
            context->reply_body = NULL;
            context->reply_body_length = 0;
        }
    } else {
        xpc_session_cancel(client->session);
    }
    spaces_worker_reply_context_release(context);
    dispatch_semaphore_signal(client->exchange_lock);
    dispatch_group_leave(client->in_flight);
    return result;
}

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
) {
    // The generic path can never carry an identity, so a persistent start cannot be smuggled
    // through it: the internal guard requires one for that operation and this passes NULL.
    return spaces_worker_broker_client_exchange_internal(
        client, operation, generation, sequence, body, body_length,
        worker_ref, host_signing_algorithm, host_public_key, host_public_key_length,
        provider_state_ref, NULL, reply_body, reply_body_length
    );
}

#include "PersistentClaudeCodeClient.inc"

static bool spaces_worker_validate_interrupt_reply(
    xpc_object_t reply,
    uint64_t generation,
    void **reply_body,
    size_t *reply_body_length
) {
    if (reply == NULL || xpc_get_type(reply) != XPC_TYPE_DICTIONARY) return false;
    __block size_t count = 0;
    __block bool keys_valid = true;
    xpc_dictionary_apply(reply, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        if (strcmp(key, "status") != 0 && strcmp(key, "operation") != 0
            && strcmp(key, "generation") != 0 && strcmp(key, "body") != 0) {
            keys_valid = false;
        }
        return keys_valid;
    });
    const char *status = xpc_dictionary_get_string(reply, "status");
    const char *operation = xpc_dictionary_get_string(reply, "operation");
    size_t length = 0;
    const void *body = xpc_dictionary_get_data(reply, "body", &length);
    if (!keys_valid || count != 4 || status == NULL || strcmp(status, "ok") != 0
        || operation == NULL || strcmp(operation, spaces_worker_interrupted_operation) != 0
        || xpc_dictionary_get_uint64(reply, "generation") != generation
        || body == NULL || length == 0 || length > spaces_worker_maximum_frame_bytes) {
        return false;
    }
    void *copy = malloc(length);
    if (copy == NULL) return false;
    memcpy(copy, body, length);
    *reply_body = copy;
    *reply_body_length = length;
    return true;
}

typedef enum {
    SPACES_WORKER_FORCE_CLEANUP_RESPONSE_INVALID = 0,
    SPACES_WORKER_FORCE_CLEANUP_RESPONSE_PROOF = 1,
    SPACES_WORKER_FORCE_CLEANUP_RESPONSE_REJECTED = 2,
} spaces_worker_force_cleanup_response_t;

typedef enum {
    SPACES_WORKER_ABSENCE_RESPONSE_INVALID = 0,
    SPACES_WORKER_ABSENCE_RESPONSE_PROOF = 1,
    SPACES_WORKER_ABSENCE_RESPONSE_REJECTED = 2,
} spaces_worker_absence_response_t;

static spaces_worker_absence_response_t spaces_worker_validate_absence_response(
    xpc_object_t reply,
    uint64_t generation
) {
    if (reply == NULL || xpc_get_type(reply) != XPC_TYPE_DICTIONARY) {
        return SPACES_WORKER_ABSENCE_RESPONSE_INVALID;
    }
    __block size_t count = 0;
    __block bool keys_valid = true;
    xpc_dictionary_apply(reply, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        if (strcmp(key, "status") != 0 && strcmp(key, "operation") != 0
            && strcmp(key, "generation") != 0) keys_valid = false;
        return keys_valid;
    });
    const char *status = xpc_dictionary_get_string(reply, "status");
    const char *operation = xpc_dictionary_get_string(reply, "operation");
    if (!keys_valid || count != 3 || status == NULL || operation == NULL
        || strcmp(operation, spaces_worker_absence_proof_operation) != 0
        || xpc_dictionary_get_uint64(reply, "generation") != generation) {
        return SPACES_WORKER_ABSENCE_RESPONSE_INVALID;
    }
    if (strcmp(status, "ok") == 0) return SPACES_WORKER_ABSENCE_RESPONSE_PROOF;
    if (strcmp(status, "rejected") == 0) {
        return SPACES_WORKER_ABSENCE_RESPONSE_REJECTED;
    }
    return SPACES_WORKER_ABSENCE_RESPONSE_INVALID;
}

static spaces_worker_absence_response_t
spaces_worker_validate_recovery_teardown_response(
    xpc_object_t reply,
    uint64_t generation,
    const void *digest
) {
    if (reply == NULL || xpc_get_type(reply) != XPC_TYPE_DICTIONARY) {
        return SPACES_WORKER_ABSENCE_RESPONSE_INVALID;
    }
    __block size_t count = 0;
    __block bool keys_valid = true;
    xpc_dictionary_apply(reply, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        if (strcmp(key, "status") != 0 && strcmp(key, "operation") != 0
            && strcmp(key, "generation") != 0
            && strcmp(key, "cancellation_request_sha256") != 0) {
            keys_valid = false;
        }
        return keys_valid;
    });
    const char *status = xpc_dictionary_get_string(reply, "status");
    const char *operation = xpc_dictionary_get_string(reply, "operation");
    size_t proof_length = 0;
    const void *proof = xpc_dictionary_get_data(
        reply, "cancellation_request_sha256", &proof_length
    );
    if (!keys_valid || count != 4 || status == NULL || operation == NULL
        || strcmp(
            operation,
            spaces_worker_recovery_successor_teardown_proof_operation
        ) != 0
        || xpc_dictionary_get_uint64(reply, "generation") != generation
        || proof == NULL || proof_length != spaces_worker_interruption_digest_bytes
        || memcmp(proof, digest, spaces_worker_interruption_digest_bytes) != 0) {
        return SPACES_WORKER_ABSENCE_RESPONSE_INVALID;
    }
    if (strcmp(status, "ok") == 0) return SPACES_WORKER_ABSENCE_RESPONSE_PROOF;
    if (strcmp(status, "rejected") == 0) {
        return SPACES_WORKER_ABSENCE_RESPONSE_REJECTED;
    }
    return SPACES_WORKER_ABSENCE_RESPONSE_INVALID;
}

static spaces_worker_force_cleanup_response_t spaces_worker_validate_force_cleanup_response(
    xpc_object_t reply,
    uint64_t generation,
    const void *digest
) {
    if (reply == NULL || xpc_get_type(reply) != XPC_TYPE_DICTIONARY) {
        return SPACES_WORKER_FORCE_CLEANUP_RESPONSE_INVALID;
    }
    __block size_t count = 0;
    __block bool keys_valid = true;
    xpc_dictionary_apply(reply, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        if (strcmp(key, "status") != 0 && strcmp(key, "operation") != 0
            && strcmp(key, "generation") != 0
            && strcmp(key, "interruption_sha256") != 0) keys_valid = false;
        return keys_valid;
    });
    const char *status = xpc_dictionary_get_string(reply, "status");
    const char *operation = xpc_dictionary_get_string(reply, "operation");
    size_t proof_length = 0;
    const void *proof = xpc_dictionary_get_data(
        reply, "interruption_sha256", &proof_length
    );
    if (!keys_valid || count != 4 || status == NULL || operation == NULL
        || strcmp(operation, spaces_worker_force_cleanup_proof_operation) != 0
        || xpc_dictionary_get_uint64(reply, "generation") != generation
        || proof == NULL || proof_length != spaces_worker_interruption_digest_bytes
        || memcmp(proof, digest, spaces_worker_interruption_digest_bytes) != 0) {
        return SPACES_WORKER_FORCE_CLEANUP_RESPONSE_INVALID;
    }
    if (strcmp(status, "ok") == 0) return SPACES_WORKER_FORCE_CLEANUP_RESPONSE_PROOF;
    if (strcmp(status, "rejected") == 0) {
        return SPACES_WORKER_FORCE_CLEANUP_RESPONSE_REJECTED;
    }
    return SPACES_WORKER_FORCE_CLEANUP_RESPONSE_INVALID;
}

static int32_t spaces_worker_query_force_cleanup_proof(
    spaces_worker_broker_client_t client,
    uint64_t generation,
    const void *interruption_sha256
) {
    xpc_object_t message = xpc_dictionary_create_empty();
    xpc_dictionary_set_string(message, "operation", spaces_worker_force_cleanup_operation);
    xpc_dictionary_set_uint64(message, "generation", generation);
    xpc_dictionary_set_data(
        message, "interruption_sha256", interruption_sha256,
        spaces_worker_interruption_digest_bytes
    );
    spaces_worker_reply_context_t *context = calloc(1, sizeof(*context));
    if (context == NULL) {
        xpc_release(message);
        return EX_OSERR;
    }
    context->completed = dispatch_semaphore_create(0);
    atomic_init(&context->references, 2);
    context->result = EX_DATAERR;
    memcpy(
        context->expected_digest, interruption_sha256,
        spaces_worker_interruption_digest_bytes
    );
    xpc_session_send_message_with_reply_async(
        client->session, message,
        ^(xpc_object_t reply, xpc_rich_error_t error) {
            if (error != NULL) {
                context->result = EX_TEMPFAIL;
            } else {
                spaces_worker_force_cleanup_response_t response =
                    spaces_worker_validate_force_cleanup_response(
                        reply, generation, context->expected_digest
                    );
                if (response == SPACES_WORKER_FORCE_CLEANUP_RESPONSE_PROOF) {
                    context->result = EX_OK;
                } else if (response == SPACES_WORKER_FORCE_CLEANUP_RESPONSE_REJECTED) {
                    context->result = EX_PROTOCOL;
                }
            }
            dispatch_semaphore_signal(context->completed);
            spaces_worker_reply_context_release(context);
        }
    );
    xpc_release(message);
    int32_t result = EX_TEMPFAIL;
    if (dispatch_semaphore_wait(
        context->completed,
        dispatch_time(DISPATCH_TIME_NOW, spaces_worker_force_cleanup_proof_timeout)
    ) == 0) result = context->result;
    spaces_worker_reply_context_release(context);
    return result;
}

int32_t spaces_worker_broker_client_query_force_cleanup_proof(
    spaces_worker_broker_client_t client,
    uint64_t generation,
    const void *interruption_sha256,
    size_t interruption_sha256_length
) {
    if (client == NULL || generation == 0 || interruption_sha256 == NULL
        || interruption_sha256_length != spaces_worker_interruption_digest_bytes) {
        return EX_USAGE;
    }
    dispatch_group_enter(client->in_flight);
    dispatch_semaphore_wait(client->force_lock, DISPATCH_TIME_FOREVER);
    dispatch_semaphore_wait(client->state_lock, DISPATCH_TIME_FOREVER);
    bool queryable = !client->closing && !client->finishing
        && client->stage == SPACES_WORKER_IDLE && client->generation == 0;
    dispatch_semaphore_signal(client->state_lock);
    int32_t result = queryable
        ? spaces_worker_query_force_cleanup_proof(client, generation, interruption_sha256)
        : EX_PROTOCOL;
    dispatch_semaphore_signal(client->force_lock);
    dispatch_group_leave(client->in_flight);
    return result;
}

int32_t spaces_worker_broker_client_query_absence_proof(
    spaces_worker_broker_client_t client,
    uint64_t generation
) {
    if (client == NULL || generation == 0) return EX_USAGE;
    dispatch_group_enter(client->in_flight);
    dispatch_semaphore_wait(client->force_lock, DISPATCH_TIME_FOREVER);
    dispatch_semaphore_wait(client->state_lock, DISPATCH_TIME_FOREVER);
    bool queryable = !client->closing && !client->finishing
        && client->stage == SPACES_WORKER_IDLE && client->generation == 0;
    dispatch_semaphore_signal(client->state_lock);
    if (!queryable) {
        dispatch_semaphore_signal(client->force_lock);
        dispatch_group_leave(client->in_flight);
        return EX_PROTOCOL;
    }

    xpc_object_t message = xpc_dictionary_create_empty();
    xpc_dictionary_set_string(message, "operation", spaces_worker_prove_absence_operation);
    xpc_dictionary_set_uint64(message, "generation", generation);
    spaces_worker_reply_context_t *context = calloc(1, sizeof(*context));
    if (context == NULL) {
        xpc_release(message);
        dispatch_semaphore_signal(client->force_lock);
        dispatch_group_leave(client->in_flight);
        return EX_OSERR;
    }
    context->completed = dispatch_semaphore_create(0);
    atomic_init(&context->references, 2);
    context->result = EX_DATAERR;
    xpc_session_send_message_with_reply_async(
        client->session, message,
        ^(xpc_object_t reply, xpc_rich_error_t error) {
            if (error != NULL) {
                context->result = EX_TEMPFAIL;
            } else {
                spaces_worker_absence_response_t response =
                    spaces_worker_validate_absence_response(reply, generation);
                if (response == SPACES_WORKER_ABSENCE_RESPONSE_PROOF) {
                    context->result = EX_OK;
                } else if (response == SPACES_WORKER_ABSENCE_RESPONSE_REJECTED) {
                    context->result = EX_PROTOCOL;
                }
            }
            dispatch_semaphore_signal(context->completed);
            spaces_worker_reply_context_release(context);
        }
    );
    xpc_release(message);
    int32_t result = EX_TEMPFAIL;
    if (dispatch_semaphore_wait(
        context->completed,
        dispatch_time(DISPATCH_TIME_NOW, spaces_worker_force_cleanup_proof_timeout)
    ) == 0) result = context->result;
    spaces_worker_reply_context_release(context);
    dispatch_semaphore_signal(client->force_lock);
    dispatch_group_leave(client->in_flight);
    return result;
}

int32_t spaces_worker_broker_client_recovery_successor_teardown(
    spaces_worker_broker_client_t client,
    uint64_t generation,
    const void *cancellation_request_sha256,
    size_t cancellation_request_sha256_length
) {
    if (client == NULL || generation == 0 || cancellation_request_sha256 == NULL
        || cancellation_request_sha256_length
            != spaces_worker_interruption_digest_bytes) {
        return EX_USAGE;
    }
    dispatch_group_enter(client->in_flight);
    dispatch_semaphore_wait(client->force_lock, DISPATCH_TIME_FOREVER);
    dispatch_semaphore_wait(client->state_lock, DISPATCH_TIME_FOREVER);
    bool queryable = !client->closing && !client->finishing
        && client->stage == SPACES_WORKER_IDLE && client->generation == 0;
    dispatch_semaphore_signal(client->state_lock);
    if (!queryable) {
        dispatch_semaphore_signal(client->force_lock);
        dispatch_group_leave(client->in_flight);
        return EX_PROTOCOL;
    }

    xpc_object_t message = xpc_dictionary_create_empty();
    xpc_dictionary_set_string(
        message, "operation",
        spaces_worker_recovery_successor_teardown_operation
    );
    xpc_dictionary_set_uint64(message, "generation", generation);
    xpc_dictionary_set_data(
        message, "cancellation_request_sha256", cancellation_request_sha256,
        spaces_worker_interruption_digest_bytes
    );
    spaces_worker_reply_context_t *context = calloc(1, sizeof(*context));
    if (context == NULL) {
        xpc_release(message);
        dispatch_semaphore_signal(client->force_lock);
        dispatch_group_leave(client->in_flight);
        return EX_OSERR;
    }
    context->completed = dispatch_semaphore_create(0);
    atomic_init(&context->references, 2);
    context->result = EX_DATAERR;
    memcpy(
        context->expected_digest, cancellation_request_sha256,
        spaces_worker_interruption_digest_bytes
    );
    xpc_session_send_message_with_reply_async(
        client->session, message,
        ^(xpc_object_t reply, xpc_rich_error_t error) {
            if (error != NULL) {
                context->result = EX_TEMPFAIL;
            } else {
                spaces_worker_absence_response_t response =
                    spaces_worker_validate_recovery_teardown_response(
                        reply, generation, context->expected_digest
                    );
                if (response == SPACES_WORKER_ABSENCE_RESPONSE_PROOF) {
                    context->result = EX_OK;
                } else if (
                    response == SPACES_WORKER_ABSENCE_RESPONSE_REJECTED
                ) {
                    context->result = EX_PROTOCOL;
                }
            }
            dispatch_semaphore_signal(context->completed);
            spaces_worker_reply_context_release(context);
        }
    );
    xpc_release(message);
    int32_t result = EX_TEMPFAIL;
    if (dispatch_semaphore_wait(
        context->completed,
        dispatch_time(DISPATCH_TIME_NOW, spaces_worker_force_cleanup_reply_timeout)
    ) == 0) result = context->result;
    spaces_worker_reply_context_release(context);
    dispatch_semaphore_signal(client->force_lock);
    dispatch_group_leave(client->in_flight);
    return result;
}

int32_t spaces_worker_broker_client_force_cleanup(
    spaces_worker_broker_client_t client,
    uint64_t generation,
    const void *interruption_sha256,
    size_t interruption_sha256_length
) {
    if (client == NULL || generation == 0 || interruption_sha256 == NULL
        || interruption_sha256_length != spaces_worker_interruption_digest_bytes) {
        return EX_USAGE;
    }
    dispatch_group_enter(client->in_flight);
    dispatch_semaphore_wait(client->force_lock, DISPATCH_TIME_FOREVER);
    dispatch_semaphore_wait(client->state_lock, DISPATCH_TIME_FOREVER);
    if (client->closing) {
        dispatch_semaphore_signal(client->state_lock);
        dispatch_semaphore_signal(client->force_lock);
        dispatch_group_leave(client->in_flight);
        return EX_TEMPFAIL;
    }
    bool replay = client->forced_proof_generation == generation
        && memcmp(
            client->forced_proof_digest, interruption_sha256,
            spaces_worker_interruption_digest_bytes
        ) == 0;
    bool changed_proof = client->forced_proof_generation != 0 && !replay;
    bool active = !client->closing && !client->finishing
        && client->stage == SPACES_WORKER_ACTIVE && client->generation == generation;
    if (changed_proof || (!replay && !active)) {
        dispatch_semaphore_signal(client->state_lock);
        dispatch_semaphore_signal(client->force_lock);
        dispatch_group_leave(client->in_flight);
        return EX_PROTOCOL;
    }
    if (!replay) client->finishing = true;
    dispatch_semaphore_signal(client->state_lock);

    xpc_object_t message = xpc_dictionary_create_empty();
    xpc_dictionary_set_string(message, "operation", spaces_worker_force_cleanup_operation);
    xpc_dictionary_set_uint64(message, "generation", generation);
    xpc_dictionary_set_data(
        message, "interruption_sha256", interruption_sha256,
        spaces_worker_interruption_digest_bytes
    );
    spaces_worker_reply_context_t *context = calloc(1, sizeof(*context));
    if (context == NULL) {
        xpc_release(message);
        dispatch_semaphore_wait(client->state_lock, DISPATCH_TIME_FOREVER);
        client->cancelled = true;
        dispatch_semaphore_signal(client->state_lock);
        xpc_session_cancel(client->session);
        dispatch_semaphore_signal(client->force_lock);
        dispatch_group_leave(client->in_flight);
        return EX_OSERR;
    }
    context->completed = dispatch_semaphore_create(0);
    atomic_init(&context->references, 2);
    context->result = EX_DATAERR;
    memcpy(
        context->expected_digest, interruption_sha256,
        spaces_worker_interruption_digest_bytes
    );
    xpc_session_send_message_with_reply_async(
        client->session, message,
        ^(xpc_object_t reply, xpc_rich_error_t error) {
            if (error != NULL) {
                context->result = EX_TEMPFAIL;
            } else {
                spaces_worker_force_cleanup_response_t response =
                    spaces_worker_validate_force_cleanup_response(
                        reply, generation, context->expected_digest
                    );
                if (response == SPACES_WORKER_FORCE_CLEANUP_RESPONSE_PROOF) {
                    context->result = EX_OK;
                } else if (response == SPACES_WORKER_FORCE_CLEANUP_RESPONSE_REJECTED) {
                    context->result = EX_PROTOCOL;
                }
            }
            dispatch_semaphore_signal(context->completed);
            spaces_worker_reply_context_release(context);
        }
    );
    xpc_release(message);
    int32_t result = EX_TEMPFAIL;
    if (dispatch_semaphore_wait(
        context->completed,
        dispatch_time(DISPATCH_TIME_NOW, spaces_worker_force_cleanup_reply_timeout)
    ) == 0) {
        result = context->result;
    }
    spaces_worker_reply_context_release(context);

    dispatch_semaphore_wait(client->state_lock, DISPATCH_TIME_FOREVER);
    if (result == EX_OK) {
        client->forced_proof_generation = generation;
        memcpy(
            client->forced_proof_digest, interruption_sha256,
            spaces_worker_interruption_digest_bytes
        );
        client->stage = SPACES_WORKER_IDLE;
        client->generation = 0;
        client->next_sequence = 1;
    } else if (result != EX_PROTOCOL) {
        client->cancelled = true;
    }
    dispatch_semaphore_signal(client->state_lock);
    if (result != EX_OK && result != EX_PROTOCOL) xpc_session_cancel(client->session);
    dispatch_semaphore_signal(client->force_lock);
    dispatch_group_leave(client->in_flight);
    return result;
}

int32_t spaces_worker_broker_client_interrupt(
    spaces_worker_broker_client_t client,
    uint64_t generation,
    const void *body,
    size_t body_length,
    void **reply_body,
    size_t *reply_body_length
) {
    if (client == NULL || generation == 0 || body == NULL || body_length == 0
        || body_length > spaces_worker_maximum_frame_bytes
        || reply_body == NULL || reply_body_length == NULL) return EX_USAGE;
    dispatch_group_enter(client->in_flight);
    dispatch_semaphore_wait(client->control_lock, DISPATCH_TIME_FOREVER);
    dispatch_semaphore_wait(client->state_lock, DISPATCH_TIME_FOREVER);
    bool active = !client->closing && !client->finishing
        && client->stage == SPACES_WORKER_ACTIVE && client->generation == generation;
    dispatch_semaphore_signal(client->state_lock);
    if (!active) {
        dispatch_semaphore_signal(client->control_lock);
        dispatch_group_leave(client->in_flight);
        return EX_PROTOCOL;
    }
    *reply_body = NULL;
    *reply_body_length = 0;
    xpc_object_t message = xpc_dictionary_create_empty();
    xpc_dictionary_set_string(message, "operation", spaces_worker_interrupt_operation);
    xpc_dictionary_set_uint64(message, "generation", generation);
    xpc_dictionary_set_data(message, "body", body, body_length);
    spaces_worker_reply_context_t *context = calloc(1, sizeof(*context));
    if (context == NULL) {
        xpc_release(message);
        dispatch_semaphore_signal(client->control_lock);
        dispatch_group_leave(client->in_flight);
        return EX_OSERR;
    }
    context->completed = dispatch_semaphore_create(0);
    atomic_init(&context->references, 2);
    context->result = EX_PROTOCOL;
    xpc_session_send_message_with_reply_async(
        client->session, message,
        ^(xpc_object_t reply, xpc_rich_error_t error) {
            if (error == NULL && spaces_worker_validate_interrupt_reply(
                reply, generation, &context->reply_body, &context->reply_body_length
            )) context->result = EX_OK;
            dispatch_semaphore_signal(context->completed);
            spaces_worker_reply_context_release(context);
        }
    );
    xpc_release(message);
    int32_t result = EX_TEMPFAIL;
    if (dispatch_semaphore_wait(
        context->completed, dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC)
    ) == 0) {
        result = context->result;
        if (result == EX_OK) {
            *reply_body = context->reply_body;
            *reply_body_length = context->reply_body_length;
            context->reply_body = NULL;
            context->reply_body_length = 0;
        }
    }
    spaces_worker_reply_context_release(context);
    dispatch_semaphore_wait(client->state_lock, DISPATCH_TIME_FOREVER);
    bool still_active = client->stage == SPACES_WORKER_ACTIVE
        && client->generation == generation;
    dispatch_semaphore_signal(client->state_lock);
    if (!still_active) {
        free(*reply_body);
        *reply_body = NULL;
        *reply_body_length = 0;
        result = EX_PROTOCOL;
    }
    bool should_cancel = false;
    if (result != EX_OK) {
        dispatch_semaphore_wait(client->state_lock, DISPATCH_TIME_FOREVER);
        if (!client->finishing && !client->cancelled) {
            client->cancelled = true;
            should_cancel = true;
        }
        dispatch_semaphore_signal(client->state_lock);
    }
    if (should_cancel) xpc_session_cancel(client->session);
    dispatch_semaphore_signal(client->control_lock);
    dispatch_group_leave(client->in_flight);
    return result;
}

void spaces_worker_broker_client_cancel(spaces_worker_broker_client_t client) {
    if (client == NULL) return;
    dispatch_semaphore_wait(client->state_lock, DISPATCH_TIME_FOREVER);
    client->closing = true;
    bool should_cancel = !client->cancelled;
    client->cancelled = true;
    // A closed client authorizes nothing further; the admitted seal dies with it.
    dispatch_semaphore_signal(client->state_lock);
    if (should_cancel) xpc_session_cancel(client->session);
}

void spaces_worker_broker_client_destroy(spaces_worker_broker_client_t client) {
    if (client == NULL) return;
    spaces_worker_broker_client_cancel(client);
    dispatch_group_wait(client->in_flight, DISPATCH_TIME_FOREVER);
    xpc_release(client->session);
    free(client);
}

void spaces_worker_broker_reply_destroy(void *reply_body) {
    free(reply_body);
}

static bool spaces_validate_probe_reply(
    xpc_object_t reply,
    const char *expected_component_identifier
) {
    if (reply == NULL || xpc_get_type(reply) != XPC_TYPE_DICTIONARY) {
        return false;
    }
    const char *status = xpc_dictionary_get_string(reply, "status");
    const char *nonce = xpc_dictionary_get_string(reply, "nonce");
    const char *component = xpc_dictionary_get_string(reply, "component");
    return status != NULL && strcmp(status, "ok") == 0
        && nonce != NULL && strcmp(nonce, spaces_probe_nonce) == 0
        && component != NULL && strcmp(component, expected_component_identifier) == 0;
}

#include "IntelligencePromptTransport.inc"
#include "EnrollmentBrokerClientFacade.inc"
