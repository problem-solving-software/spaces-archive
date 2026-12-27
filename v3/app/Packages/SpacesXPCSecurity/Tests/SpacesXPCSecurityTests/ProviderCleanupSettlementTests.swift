import Darwin
import Foundation
import SpacesXPCSecurity
import Testing

#if DEBUG
/// Provider cleanup must treat its settlement verdict as load-bearing.
///
/// Both call sites used to discard it with `(void)`: a cleanup child whose process group could not
/// be proven absent was abandoned outright — signalled, unowned, unreaped — while the function still
/// produced a reusable reply. That is the exact "a settlement that cannot prove absence MUST NOT
/// release the supervisor to a reusable state" violation, one layer away from where the rule was
/// already enforced.
///
/// Serialized with the other quarantine tests because an unproven cleanup enrolls, and enrollment is
/// a service-wide singleton.
@Suite("Provider cleanup settlement ownership", .serialized)
struct ProviderCleanupSettlementTests {
    /// A cleanup child that leaves a straggler behind must not yield a reusable result, and must
    /// leave the group owned rather than abandoned.
    /// Gated on strict installed-image admission and the exact live provider profile: cleanup
    /// resolves that profile before it can spawn, so absent ambient profile state must skip this
    /// end-to-end case. The synthetic settlement proof below remains unconditional.
    @Test(
        "an unproven cleanup enrolls its group and fails the call",
        .enabled(
            if: installedCodexCleanupIsReady,
            "requires strict image admission and the exact live provider profile"
        )
    )
    func unprovenCleanupEnrollsAndFails() throws {
        try withQuarantineSingleton {
            // Writes a well-formed reply, then leaves a descendant holding the group open so
            // settlement cannot prove absence within its windows.
            let fixture = try CodexProcessRuntimeFixture(
                """
                trap '' TERM
                sleep 120 &
                # A well-formed 4-byte big-endian length header plus body, so the reply itself is
                # valid and the only thing that can fail the call is the settlement verdict.
                printf '\\x00\\x00\\x00\\x02ok' >&1
                exit 0
                """
            )
            var replyBody: UnsafeMutableRawPointer?
            var replyLength = 0
            let body: [UInt8] = Array("{}".utf8)

            spaces_worker_quarantine_observe_fail_stop_for_testing(true)
            defer { spaces_worker_quarantine_observe_fail_stop_for_testing(false) }
            spaces_worker_quarantine_reset_operation_counts_for_testing()

            // Cleanup now launches against the seal the admitted execution used, so the test
            // presents the identity the installed executable actually has. Re-deriving it here is
            // the test's job, not the Worker's: the rule under test is that cleanup refuses
            // without a seal, not that it invents one.
            var sealed = try installedCodexSealedIdentityForTesting()
            // A healthy sleep process dies on SIGKILL. Force the absence-unknown verdict
            // through the existing thread-local seam while retaining real signals and reap.
            spaces_worker_fail_next_settlement_for_testing()
            let accepted = body.withUnsafeBytes { raw in
                spaces_worker_run_provider_cleanup_for_testing(
                    fixture.path, raw.baseAddress, raw.count, &sealed, &replyBody, &replyLength
                )
            }

            // The verdict is honoured: an unproven group can never produce a reusable result.
            #expect(!accepted, "an unproven cleanup must not return a reusable reply")
            #expect(replyBody == nil)
            if replyBody != nil { free(replyBody) }

            // And the group is owned rather than dropped. Whether it is still fenced when we look
            // depends on how fast the straggler dies, so the fence itself cannot be asserted
            // directly here — but "was ownership ever transferred" can, and that is the actual
            // rule. Counting the enrollment makes this non-vacuous: the old assertion accepted
            // both fenced and not-fenced, which together are every possible state, so it could not
            // fail even if the group had been abandoned outright.
            #expect(
                spaces_worker_quarantine_enroll_count_for_testing() == 1,
                "an unproven cleanup must transfer ownership exactly once, never drop the group"
            )
            #expect(
                spaces_worker_quarantine_fail_stop_count_for_testing() == 0,
                "one transfer, not a duplicate that the fail-stop had to refuse"
            )
            if spaces_worker_quarantine_is_active_for_testing() {
                #expect(driveQuarantineUntilClear())
            }
            #expect(!spaces_worker_quarantine_is_active_for_testing())
        }
    }
}
#endif
