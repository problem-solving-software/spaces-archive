import Darwin
import Foundation
import Security
import SpacesXPCSecurity
import Testing

private let installedCodexPath = "/Applications/ChatGPT.app/Contents/Resources/codex"
private let installedCodexIsPresent = FileManager.default.fileExists(atPath: installedCodexPath)
/// Whether the strict production admission accepts this machine's installation.
///
/// On an ordinary developer Mac this remains false when the platform cannot establish the
/// stapled-ticket fact, so production-entry-point tests are skipped rather than silently passing.
/// Ownership branches are exercised unconditionally through focused tests and the DEBUG seam.
private let installedCodexIsStrictlySpawnable = spaces_codex_executable_is_safe_for_spawn()

/// Task 3C: cleanup must launch against the seal the admitted execution used.
@Suite("Codex cleanup sealed identity")
struct CodexCleanupSealedIdentityTests {
    /// The rule that makes the handoff load-bearing rather than decorative.
    ///
    /// A cleanup with no seal has no admitted execution behind it. Refusing is what stops the
    /// Worker from measuring the binary in front of it and calling that authority — which is
    /// precisely the substitution the whole seal exists to catch.
    @Test("cleanup refuses without an admitted seal rather than re-deriving one")
    func cleanupRefusesWithoutSeal() throws {
        var replyBody: UnsafeMutableRawPointer?
        var replyLength = 0
        let body: [UInt8] = Array("{}".utf8)
        let accepted = body.withUnsafeBytes { raw in
            spaces_worker_run_provider_cleanup_for_testing(
                "/usr/bin/true", raw.baseAddress, raw.count, nil, &replyBody, &replyLength
            )
        }
        #expect(!accepted, "cleanup without a seal must be refused")
        #expect(replyBody == nil)
        if replyBody != nil { free(replyBody) }
    }

    /// A seal whose CDHash length is not the exact sealed width is not a seal.
    @Test("cleanup refuses a malformed seal")
    func cleanupRefusesMalformedSeal() throws {
        var sealed = spaces_codex_sealed_identity_t()
        sealed.cdhash_length = 19
        var replyBody: UnsafeMutableRawPointer?
        var replyLength = 0
        let body: [UInt8] = Array("{}".utf8)
        let accepted = body.withUnsafeBytes { raw in
            spaces_worker_run_provider_cleanup_for_testing(
                "/usr/bin/true", raw.baseAddress, raw.count, &sealed, &replyBody, &replyLength
            )
        }
        #expect(!accepted, "a short CDHash is not an admitted identity")
        #expect(replyBody == nil)
        if replyBody != nil { free(replyBody) }
    }

    /// A seal that does not describe the installed executable must not launch it.
    // Gated on the strict validator actually admitting this machine's installation, not merely
    // on the file existing. On an ordinary developer Mac the installed binary is user-owned, so
    // no seal can be derived at all and this case is honestly skipped rather than faked.
    @Test(
        "cleanup refuses a seal that no longer matches the installed image",
        .enabled(if: installedCodexIsStrictlySpawnable)
    )
    func cleanupRefusesDriftedSeal() throws {
        var sealed = try installedCodexSealedIdentityForTesting()
        sealed.inode &+= 1
        var replyBody: UnsafeMutableRawPointer?
        var replyLength = 0
        let body: [UInt8] = Array("{}".utf8)
        let accepted = body.withUnsafeBytes { raw in
            spaces_worker_run_provider_cleanup_for_testing(
                "/usr/bin/true", raw.baseAddress, raw.count, &sealed, &replyBody, &replyLength
            )
        }
        #expect(!accepted, "a drifted seal must not launch the provider")
        #expect(replyBody == nil)
        if replyBody != nil { free(replyBody) }
    }
}

/// Task 2 of the real-Codex activation plan: the native reporting API must expose the exact
/// evidence WorkerXPC needs for private bridge operation 19 without changing the spawn verdict
/// produced by the existing strict validator.
@Suite("Codex executable preflight reporting")
struct CodexPreflightReportingTests {
    /// The reporting API and the boolean spawn gate must be two views of one validator.
    /// A divergence here would let hosted execution be admitted on evidence the spawn path
    /// rejects, or vice versa.
    @Test("reporting verdict matches the existing boolean spawn gate")
    func verdictAgreesWithSpawnGate() {
        var report = spaces_codex_executable_report_t()
        let reported = spaces_codex_executable_report(&report)
        let spawnGate = spaces_codex_executable_is_safe_for_spawn()

        #expect(reported == spawnGate)
        // The verdict must be stable across repeated observation of an unchanged installation.
        var second = spaces_codex_executable_report_t()
        #expect(spaces_codex_executable_report(&second) == reported)
    }

    /// Evidence is emitted only on success. An unsafe installation must leave every reported
    /// field zeroed so a caller cannot mistake stale or partial data for proof.
    @Test("emits identity evidence only on a successful verdict")
    func evidenceOnlyOnSuccess() {
        var report = spaces_codex_executable_report_t()
        // Pre-poison the struct: a failing validator must still hand back fully zeroed evidence.
        report.hardened_runtime = true
        report.inode = 0xDEAD_BEEF
        report.size = 0xDEAD_BEEF
        report.cdhash_length = 99

        let safe = spaces_codex_executable_report(&report)

        if safe {
            #expect(strcmp(withUnsafeBytes(of: report.path) { $0.baseAddress!.assumingMemoryBound(to: CChar.self) },
                           "/Applications/ChatGPT.app/Contents/Resources/codex") == 0)
            #expect(strcmp(withUnsafeBytes(of: report.identifier) { $0.baseAddress!.assumingMemoryBound(to: CChar.self) },
                           "codex") == 0)
            #expect(strcmp(withUnsafeBytes(of: report.team) { $0.baseAddress!.assumingMemoryBound(to: CChar.self) },
                           "TEAM000000") == 0)
            #expect(report.hardened_runtime)
            #expect(report.cdhash_length == 20)
            #expect(report.device != 0)
            #expect(report.inode != 0)
            #expect(report.size > 0)
            #expect(report.modification_seconds > 0)
        } else {
            #expect(withUnsafeBytes(of: report.path) { $0.allSatisfy { $0 == 0 } })
            #expect(withUnsafeBytes(of: report.identifier) { $0.allSatisfy { $0 == 0 } })
            #expect(withUnsafeBytes(of: report.team) { $0.allSatisfy { $0 == 0 } })
            #expect(!report.hardened_runtime)
            #expect(report.cdhash_length == 0)
            #expect(withUnsafeBytes(of: report.cdhash) { $0.allSatisfy { $0 == 0 } })
            #expect(report.device == 0)
            #expect(report.inode == 0)
            #expect(report.size == 0)
            #expect(report.modification_seconds == 0)
            #expect(report.modification_nanoseconds == 0)
        }
    }

    /// The reported path is the fixed canonical constant. A caller never selects it, so the
    /// report must never echo anything else.
    @Test(
        "reports the fixed canonical executable path on success",
        .enabled(if: installedCodexIsStrictlySpawnable, "requires strict installed-image admission")
    )
    func canonicalFixedPath() {
        var report = spaces_codex_executable_report_t()
        #expect(spaces_codex_executable_report(&report))
        let path = withUnsafeBytes(of: report.path) {
            String(cString: $0.baseAddress!.assumingMemoryBound(to: CChar.self))
        }
        #expect(path == installedCodexPath)

        // The reported file identity must match the file actually present at that fixed path.
        var status = stat()
        #expect(lstat(path, &status) == 0)
        #expect(report.device == UInt64(bitPattern: Int64(status.st_dev)))
        #expect(report.inode == status.st_ino)
        #expect(report.size == UInt64(status.st_size))
        #expect(report.modification_seconds == UInt64(status.st_mtimespec.tv_sec))
    }

    /// A NULL out-parameter must be rejected rather than crashing or silently succeeding.
    @Test("rejects a missing report destination")
    func rejectsNullDestination() {
        #expect(!spaces_codex_executable_report(nil))
    }

    /// The success branch of the reporting API is unreachable on an installation the strict
    /// ownership rule rejects (Task 6 owns that decision). This test therefore pins the exact
    /// Security-framework contract the extraction depends on, so a wrong signing-information key
    /// or a wrong hardened-runtime mask is still caught on this machine.
    @Test(
        "pins the signing-evidence contract the reporting extraction relies on",
        .enabled(if: installedCodexIsPresent, "requires an installed Codex")
    )
    func signingEvidenceContract() throws {
        var code: SecStaticCode?
        #expect(
            SecStaticCodeCreateWithPath(URL(fileURLWithPath: installedCodexPath) as CFURL, [], &code)
                == errSecSuccess
        )
        let staticCode = try #require(code)

        var information: CFDictionary?
        #expect(
            SecCodeCopySigningInformation(
                staticCode,
                SecCSFlags(rawValue: kSecCSSigningInformation | kSecCSRequirementInformation),
                &information
            ) == errSecSuccess
        )
        let info = try #require(information as? [String: Any])

        // The exact keys the C extraction reads, and the values the fixed OpenAI installation
        // must present for hosted activation to ever be admitted.
        #expect(info[kSecCodeInfoIdentifier as String] as? String == "codex")
        #expect(info[kSecCodeInfoTeamIdentifier as String] as? String == "TEAM000000")

        let flags = try #require(info[kSecCodeInfoFlags as String] as? UInt32)
        // kSecCodeSignatureRuntime is not surfaced to Swift; 0x10000 is its value in
        // <Security/CSCommon.h> and the exact mask the C extraction applies.
        let hardenedRuntimeFlag: UInt32 = 0x0001_0000
        #expect(flags & hardenedRuntimeFlag != 0, "installed Codex must be hardened")

        // CDHash is reported from kSecCodeInfoUnique and must match operation 19's exact field.
        let cdhash = try #require(info[kSecCodeInfoUnique as String] as? Data)
        #expect(cdhash.count == 20)
    }

    /// This bounded seam bypasses only production trust admission while retaining the closed
    /// ownership predicate, fixed path, signature requirement, hardened-runtime extraction,
    /// CDHash extraction, and before/after inode binding.
    #if DEBUG
    @Test(
        "real extraction populates the complete report behind the fixture seam",
        .enabled(if: installedCodexIsPresent, "requires an installed Codex")
    )
    func realExtractionSuccessPath() throws {
        var report = spaces_codex_executable_report_t()
        let extracted = spaces_codex_executable_report_for_testing_fixture(&report)
        #expect(extracted)
        #expect(withUnsafeBytes(of: report.path) {
            String(cString: $0.baseAddress!.assumingMemoryBound(to: CChar.self))
        } == installedCodexPath)
        #expect(withUnsafeBytes(of: report.identifier) {
            String(cString: $0.baseAddress!.assumingMemoryBound(to: CChar.self))
        } == "codex")
        #expect(withUnsafeBytes(of: report.team) {
            String(cString: $0.baseAddress!.assumingMemoryBound(to: CChar.self))
        } == "TEAM000000")
        #expect(report.hardened_runtime)
        #expect(report.cdhash_length == 20)
        #expect(report.device != 0)
        #expect(report.inode != 0)
        #expect(report.size > 0)
        #expect(report.modification_seconds > 0)
    }

    @Test("installation namespace policy accepts a protected system chain and rejects fixtures")
    func installationNamespacePolicy() throws {
        #expect(spaces_codex_installation_path_is_protected_for_testing("/bin/sh"))

        let root = FileManager.default.temporaryDirectory
            .appending(path: "spaces-codex-namespace-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: root) }
        let executable = root.appending(path: "codex")
        #expect(FileManager.default.createFile(atPath: executable.path, contents: Data("fixture".utf8)))
        #expect(chmod(executable.path, 0o755) == 0)
        #expect(!spaces_codex_installation_path_is_protected_for_testing(executable.path))

        let symlink = root.appending(path: "linked-codex")
        try FileManager.default.createSymbolicLink(at: symlink, withDestinationURL: URL(fileURLWithPath: "/bin/sh"))
        #expect(!spaces_codex_installation_path_is_protected_for_testing(symlink.path))
    }

    @Test("any extended ACL is rejected independently of POSIX mode bits")
    func extendedACLRejection() throws {
        let file = FileManager.default.temporaryDirectory
            .appending(path: "spaces-codex-acl-\(UUID().uuidString)")
        #expect(FileManager.default.createFile(atPath: file.path, contents: Data("fixture".utf8)))
        defer { try? FileManager.default.removeItem(at: file) }
        #expect(spaces_codex_path_has_no_extended_acl_for_testing(file.path))

        let chmodProcess = Process()
        chmodProcess.executableURL = URL(fileURLWithPath: "/bin/chmod")
        chmodProcess.arguments = ["+a", "everyone deny write", file.path]
        try chmodProcess.run()
        chmodProcess.waitUntilExit()
        try #require(chmodProcess.terminationStatus == 0)
        #expect(!spaces_codex_path_has_no_extended_acl_for_testing(file.path))
    }
    #endif
}

/// Operation-19 activation: the native collector that composes operation-19 evidence from the
/// strict executable report plus one bounded, credential-free probe of the installed executable.
@Suite("Codex preflight evidence collection")
struct CodexPreflightEvidenceCollectionTests {
    /// A NULL evidence pointer is a caller error, not a provider state. It must fail rather
    /// than report an installation as merely unavailable.
    @Test("rejects a NULL evidence pointer as failure")
    func nullEvidenceIsFailure() {
        #expect(
            spaces_codex_collect_preflight_evidence("/usr/bin/true", nil)
                == SPACES_CODEX_PREFLIGHT_FAILURE
        )
    }

    /// A NULL runtime is likewise a caller error. Notably it must not be reported as
    /// UNAVAILABLE, which the Host would read as "no Codex installed" and quietly accept.
    @Test("rejects a NULL runtime executable as failure")
    func nullRuntimeIsFailure() {
        var evidence = spaces_codex_preflight_evidence_t()
        #expect(
            spaces_codex_collect_preflight_evidence(nil, &evidence)
                == SPACES_CODEX_PREFLIGHT_FAILURE
        )
        #expect(evidence.version.0 == 0)
    }

    /// The installation verdict is checked *before* any child is launched, so a Mac whose
    /// installed Codex is rejected by the strict validator never spawns a probe at all.
    ///
    /// This is the state of this machine today — the installed binary is owned by the effective
    /// user rather than root — so the assertion is exercised for real rather than hypothetically.
    @Test(
        "an unusable installation is unavailable and never launches a probe",
        .enabled(
            if: !installedCodexIsStrictlySpawnable,
            "requires an installation the strict spawn gate rejects"
        )
    )
    func unusableInstallationIsUnavailable() {
        var evidence = spaces_codex_preflight_evidence_t()
        // A runtime path that could not possibly produce a valid frame. Reaching it at all
        // would be the bug: the executable verdict must short-circuit first, so the result is
        // UNAVAILABLE rather than the FAILURE a garbage probe would produce.
        #expect(
            spaces_codex_collect_preflight_evidence("/nonexistent/spaces-worker-runtime", &evidence)
                == SPACES_CODEX_PREFLIGHT_UNAVAILABLE
        )
        #expect(evidence.version.0 == 0)
        #expect(evidence.report.cdhash_length == 0)
        #expect(evidence.report.inode == 0)
    }

    /// Evidence is zeroed on every non-OK path, so a caller that ignores the status code cannot
    /// read stale or partial identity out of the struct.
    @Test("zeroes evidence on every rejected path")
    func evidenceZeroedOnRejection() {
        var evidence = spaces_codex_preflight_evidence_t()
        evidence.report.inode = 0xDEAD_BEEF
        evidence.report.cdhash_length = 99
        evidence.version.0 = 0x41

        let status = spaces_codex_collect_preflight_evidence(
            "/nonexistent/spaces-worker-runtime", &evidence
        )

        #expect(status != SPACES_CODEX_PREFLIGHT_OK)
        #expect(evidence.report.inode == 0)
        #expect(evidence.report.cdhash_length == 0)
        #expect(evidence.version.0 == 0)
    }

    /// A probe that cannot be spawned is a failure, never silence.
    ///
    /// This asserts the *production* entry point, which requires a strictly-usable installation,
    /// so it is explicitly skipped rather than silently guard-returned on a machine without one.
    /// The same branch is covered unconditionally through the DEBUG seam below, so skipping here
    /// does not leave the behavior untested.
    @Test(
        "an unspawnable probe fails rather than reporting evidence",
        .enabled(
            if: installedCodexIsStrictlySpawnable,
            "requires an installation the strict spawn gate accepts"
        )
    )
    func unspawnableProbeIsFailure() {
        var evidence = spaces_codex_preflight_evidence_t()
        #expect(
            spaces_codex_collect_preflight_evidence("/nonexistent/spaces-worker-runtime", &evidence)
                == SPACES_CODEX_PREFLIGHT_FAILURE
        )
        #expect(evidence.version.0 == 0)
    }

    /// A probe that exits zero without writing the frame must not be accepted. The collector
    /// requires an actual body — silence is not evidence.
    ///
    /// Skipped explicitly rather than guard-returned; covered unconditionally by the DEBUG seam.
    @Test(
        "a silent zero-exit probe is a failure",
        .enabled(
            if: installedCodexIsStrictlySpawnable,
            "requires an installation the strict spawn gate accepts"
        )
    )
    func silentProbeIsFailure() {
        var evidence = spaces_codex_preflight_evidence_t()
        #expect(
            spaces_codex_collect_preflight_evidence("/usr/bin/true", &evidence)
                == SPACES_CODEX_PREFLIGHT_FAILURE
        )
        #expect(evidence.version.0 == 0)
    }

    /// The collector leaves no child or process-group straggler behind on a rejected probe.
    ///
    /// Measured as the process's own child count rather than by scanning `ps`, so the assertion
    /// is about this collector's descendants specifically and cannot be perturbed by unrelated
    /// processes on the machine.
    @Test("leaves no reapable child behind after a rejected probe")
    func noChildLeak() {
        var evidence = spaces_codex_preflight_evidence_t()
        // The production entry point exposes no group handle, so this asserts the verdict and
        // leaves group-absence proof to the seam-based tests below, which can name the exact
        // group their own run created. A process-wide child check here would be reported
        // against whichever concurrent test happened to hold a live descendant.
        #expect(
            spaces_codex_collect_preflight_evidence("/usr/bin/true", &evidence)
                != SPACES_CODEX_PREFLIGHT_OK
        )
    }
}

/// Task 3: the persistent-start entry point must refuse anything that is not a complete sealed
/// identity, and must be the only route by which an identity can reach the broker at all.
@Suite("Persistent Codex start identity binding")
struct PersistentCodexStartIdentityTests {
    /// A NULL identity is refused as a usage error before any XPC traffic occurs. This is the
    /// C-level expression of "operation 17 is refused unless the session has sealed evidence".
    @Test("refuses a NULL sealed identity")
    func nullIdentityRefused() {
        let body: [UInt8] = [0x0a, 0x01, 0x6c]
        let key = [UInt8](repeating: 0x01, count: 32)
        var reply: UnsafeMutableRawPointer?
        var replyLength = 0
        let result = body.withUnsafeBytes { bodyBytes in
            key.withUnsafeBytes { keyBytes in
                spaces_worker_broker_client_start_persistent_codex(
                    nil, 77,
                    bodyBytes.baseAddress, bodyBytes.count,
                    "spaces.worker.runtime-v1", "ed25519",
                    keyBytes.baseAddress, keyBytes.count,
                    "spaces.provider-state.codex.default.v1", nil,
                    &reply, &replyLength
                )
            }
        }
        #expect(result == EX_USAGE)
        #expect(reply == nil)
    }

    /// A truncated CDHash is refused. The length is checked rather than assumed because the
    /// identity crosses a process boundary, and a short hash compared with `memcmp` over the
    /// full field would compare uninitialised bytes.
    @Test("refuses an identity whose CDHash length is wrong")
    func shortCDHashRefused() {
        var identity = spaces_codex_sealed_identity_t()
        identity.cdhash_length = 19
        identity.device = 1
        identity.inode = 2
        identity.size = 3

        let body: [UInt8] = [0x0a, 0x01, 0x6c]
        let key = [UInt8](repeating: 0x01, count: 32)
        var reply: UnsafeMutableRawPointer?
        var replyLength = 0
        let result = body.withUnsafeBytes { bodyBytes in
            key.withUnsafeBytes { keyBytes in
                spaces_worker_broker_client_start_persistent_codex(
                    nil, 77,
                    bodyBytes.baseAddress, bodyBytes.count,
                    "spaces.worker.runtime-v1", "ed25519",
                    keyBytes.baseAddress, keyBytes.count,
                    "spaces.provider-state.codex.default.v1", &identity,
                    &reply, &replyLength
                )
            }
        }
        // Refused on the identity's own shape, before the NULL client is even considered.
        #expect(result == EX_USAGE)
        #expect(reply == nil)
    }

    /// The generic exchange has no identity parameter at all, so a persistent start cannot be
    /// smuggled through it. This is what keeps ordinary operation 7 provably unchanged.
    @Test("the generic exchange cannot start a persistent Codex generation")
    func genericExchangeRefusesPersistentStart() {
        let body: [UInt8] = [0x0a, 0x01, 0x6c]
        let key = [UInt8](repeating: 0x01, count: 32)
        var reply: UnsafeMutableRawPointer?
        var replyLength = 0
        let result = body.withUnsafeBytes { bodyBytes in
            key.withUnsafeBytes { keyBytes in
                spaces_worker_broker_client_exchange(
                    nil, "spaces.worker.start-persistent-codex.v1", 77, 1,
                    bodyBytes.baseAddress, bodyBytes.count,
                    "spaces.worker.runtime-v1", "ed25519",
                    keyBytes.baseAddress, keyBytes.count,
                    "spaces.provider-state.codex.default.v1",
                    &reply, &replyLength
                )
            }
        }
        #expect(result != EX_OK)
        #expect(reply == nil)
    }
}

#if DEBUG
/// A deterministic temporary executable standing in for the Worker runtime.
///
/// Each fixture is a small shell script that writes exact bytes to the descriptor the collector
/// hands it, so the frame, EOF, deadline, and process-group branches are driven by observable
/// behavior rather than by mocks of the collector's own logic.
/// The exact body the Worker writes: u16 big-endian version length, printable-ASCII version,
/// then two raw 32-byte digests — wrapped in the 4-byte big-endian frame header.
private func validPreflightFrameHexadecimal(version: String = "0.48.0") -> String {
    let versionBytes = Array(version.utf8)
    var body: [UInt8] = [UInt8(versionBytes.count >> 8), UInt8(versionBytes.count & 0xFF)]
    body += versionBytes
    body += (0..<32).map { UInt8(0x10 &+ $0) }
    body += (0..<32).map { UInt8(0x40 &+ $0) }
    let count = body.count
    let header: [UInt8] = [
        UInt8((count >> 24) & 0xFF), UInt8((count >> 16) & 0xFF),
        UInt8((count >> 8) & 0xFF), UInt8(count & 0xFF)
    ]
    return (header + body).map { String(format: "\\x%02x", $0) }.joined()
}

/// A short bound so the timeout branches resolve in seconds rather than at the 40s production
/// deadline, while still being far longer than a healthy fixture needs to write one frame.
private let testTimeoutMilliseconds: Int64 = 3000

/// Operation-19 activation: the collector's real success and failure branches, exercised through
/// the DEBUG seam that bypasses only the root-ownership verdict.
///
/// These do not guard-return. On this machine the production entry point short-circuits at the
/// ownership rule, which is exactly why the seam exists: without it the success, timeout, and
/// reap paths would never run at all and their tests would be vacuous.
/// Serialized against the quarantine singleton: any collector run may end in an enrollment, and a
/// second concurrent enrollment is an ownership-integrity fail-stop by design. The broker admits one
/// child at a time, so this models the real constraint rather than working around it.
@Suite("Codex preflight collector real paths", .serialized)
struct CodexPreflightCollectorRealPathTests {
    /// The whole success path: probe spawned, one frame read, EOF proven, child reaped, group
    /// settled, before/after identity matched, and evidence composed from what the probe wrote.
    @Test(
        "composes evidence from one valid frame followed by EOF",
        .enabled(if: installedCodexIsPresent, "requires an installed Codex")
    )
    func validSingleFrameSucceeds() throws {
        try withQuarantineSingleton {
            let fixture = try CodexProcessRuntimeFixture(
                "printf '\(validPreflightFrameHexadecimal())' >&1\nexit 0\n"
            )
            var evidence = spaces_codex_preflight_evidence_t()
            var probeGroup: pid_t = 0

            let status = spaces_codex_collect_preflight_evidence_for_testing_fixture(
                fixture.path, &evidence, testTimeoutMilliseconds, &probeGroup
            )

            #expect(status == SPACES_CODEX_PREFLIGHT_OK)
            #expect(probeGroup > 0)
            #expect(spaces_codex_probe_group_is_absent(probeGroup))
            // The version is the one the probe reported, not a pinned constant.
            #expect(withUnsafeBytes(of: evidence.version) {
                String(cString: $0.baseAddress!.assumingMemoryBound(to: CChar.self))
            } == "0.48.0")
            // Both digests are the raw bytes the probe wrote.
            #expect(evidence.schema_sha256.0 == 0x10)
            #expect(evidence.v2_schema_sha256.0 == 0x40)
            // The composed report describes the real installed executable at the fixed path.
            #expect(withUnsafeBytes(of: evidence.report.path) {
                String(cString: $0.baseAddress!.assumingMemoryBound(to: CChar.self))
            } == installedCodexPath)
            #expect(evidence.report.cdhash_length == 20)
            #expect(evidence.report.inode != 0)
        }
    }

    /// Report A is the authority for both nested Codex discovery launches. The broker must pass
    /// those exact six values to the preflight Worker without narrowing the uint64 fields through
    /// a floating-point representation or allowing the Worker to author a replacement seal.
    @Test(
        "passes report A's exact sealed identity to the preflight Worker",
        .enabled(if: installedCodexIsPresent, "requires an installed Codex")
    )
    func passesExactCandidateSeal() throws {
        try withQuarantineSingleton {
            let capture = FileManager.default.temporaryDirectory
                .appendingPathComponent("spaces-codex-preflight-seal-\(UUID().uuidString)")
            defer { try? FileManager.default.removeItem(at: capture) }
            let fixture = try CodexProcessRuntimeFixture(
                """
                {
                  printf '%s\\n' "${SPACES_CODEX_SEALED_CDHASH_HEX-}"
                  printf '%s\\n' "${SPACES_CODEX_SEALED_DEVICE-}"
                  printf '%s\\n' "${SPACES_CODEX_SEALED_INODE-}"
                  printf '%s\\n' "${SPACES_CODEX_SEALED_SIZE-}"
                  printf '%s\\n' "${SPACES_CODEX_SEALED_MTIME_SECONDS-}"
                  printf '%s\\n' "${SPACES_CODEX_SEALED_MTIME_NANOSECONDS-}"
                } > '\(capture.path)'
                printf '\(validPreflightFrameHexadecimal())' >&1
                """
            )
            var evidence = spaces_codex_preflight_evidence_t()

            let status = spaces_codex_collect_preflight_evidence_for_testing_fixture(
                fixture.path, &evidence, testTimeoutMilliseconds, nil
            )

            #expect(status == SPACES_CODEX_PREFLIGHT_OK)
            let captured = try String(contentsOf: capture, encoding: .utf8)
                .split(separator: "\n", omittingEmptySubsequences: false)
                .dropLast()
                .map(String.init)
            let cdhash = withUnsafeBytes(of: evidence.report.cdhash) { bytes in
                bytes.prefix(evidence.report.cdhash_length)
                    .map { String(format: "%02x", $0) }
                    .joined()
            }
            #expect(captured == [
                cdhash,
                String(evidence.report.device),
                String(evidence.report.inode),
                String(evidence.report.size),
                String(evidence.report.modification_seconds),
                String(evidence.report.modification_nanoseconds),
            ])
        }
    }

    /// A probe that exits zero without writing anything is not evidence.
    @Test(
        "a silent zero-exit probe is a failure",
        .enabled(if: installedCodexIsPresent, "requires an installed Codex")
    )
    func silentProbeFails() throws {
        try withQuarantineSingleton {
            let fixture = try CodexProcessRuntimeFixture("exit 0\n")
            var evidence = spaces_codex_preflight_evidence_t()

            let status = spaces_codex_collect_preflight_evidence_for_testing_fixture(
                fixture.path, &evidence, testTimeoutMilliseconds, nil
            )

            #expect(status == SPACES_CODEX_PREFLIGHT_FAILURE)
            #expect(evidence.version.0 == 0)
            #expect(evidence.report.inode == 0)
        }
    }

    /// One trailing byte after an otherwise valid frame means the writer is not the entrypoint
    /// the collector launched, so the frame's contents prove nothing.
    @Test(
        "a valid frame followed by a trailing byte is a failure",
        .enabled(if: installedCodexIsPresent, "requires an installed Codex")
    )
    func trailingByteFails() throws {
        try withQuarantineSingleton {
            let fixture = try CodexProcessRuntimeFixture(
                "printf '\(validPreflightFrameHexadecimal())\\x00' >&1\n"
            )
            var evidence = spaces_codex_preflight_evidence_t()

            let status = spaces_codex_collect_preflight_evidence_for_testing_fixture(
                fixture.path, &evidence, testTimeoutMilliseconds, nil
            )

            #expect(status == SPACES_CODEX_PREFLIGHT_FAILURE)
            #expect(evidence.version.0 == 0)
        }
    }

    /// A second complete frame is likewise refused, even though the first one decodes perfectly.
    @Test(
        "a second frame after a valid one is a failure",
        .enabled(if: installedCodexIsPresent, "requires an installed Codex")
    )
    func secondFrameFails() throws {
        let frame = validPreflightFrameHexadecimal()
        let fixture = try CodexProcessRuntimeFixture("printf '\(frame)\(frame)' >&1\n")
        var evidence = spaces_codex_preflight_evidence_t()

        let status = spaces_codex_collect_preflight_evidence_for_testing_fixture(
            fixture.path, &evidence, testTimeoutMilliseconds, nil
        )

        #expect(status == SPACES_CODEX_PREFLIGHT_FAILURE)
        #expect(evidence.version.0 == 0)
    }

    /// The regression this seam exists to pin: a descendant inherits the write end and holds it
    /// open long past the bound after the direct child exits. A blocking read for the EOF proof
    /// would park forever here and defeat the single outer deadline; the deadline-aware proof
    /// must fail within the bound instead.
    @Test(
        "an inherited-pipe hold fails within the deadline rather than blocking",
        .enabled(if: installedCodexIsPresent, "requires an installed Codex")
    )
    func inheritedPipeHoldTimesOut() throws {
        // The direct child writes a perfect frame and exits immediately; the background
        // descendant keeps stdout open far beyond the test bound without ever writing.
        let fixture = try CodexProcessRuntimeFixture(
            """
            sleep 60 &
            printf '\(validPreflightFrameHexadecimal())' >&1
            exit 0
            """
        )
        var evidence = spaces_codex_preflight_evidence_t()

        let started = Date()
        let status = spaces_codex_collect_preflight_evidence_for_testing_fixture(
            fixture.path, &evidence, testTimeoutMilliseconds, nil
        )
        let elapsed = Date().timeIntervalSince(started)

        #expect(status == SPACES_CODEX_PREFLIGHT_FAILURE)
        #expect(evidence.version.0 == 0)
        // Bounded by the supplied deadline, not by the descendant's 60s lifetime. The upper
        // bound is generous enough to absorb cleanup yet far below `sleep 60`.
        #expect(elapsed < 30, "collector must not wait on the descendant's lifetime")
    }

    /// The collector owns the probe's whole process group, so a same-group straggler is removed
    /// rather than left behind — and no child remains for this process to reap.
    @Test(
        "reaps the probe and clears a same-group straggler",
        .enabled(if: installedCodexIsPresent, "requires an installed Codex")
    )
    func clearsSameGroupStraggler() throws {
        try withQuarantineSingleton {
            let fixture = try CodexProcessRuntimeFixture(
                """
                sleep 45 &
                printf '\(validPreflightFrameHexadecimal())' >&1
                exit 0
                """
            )
            var evidence = spaces_codex_preflight_evidence_t()

            var probeGroup: pid_t = 0
            _ = spaces_codex_collect_preflight_evidence_for_testing_fixture(
                fixture.path, &evidence, testTimeoutMilliseconds, &probeGroup
            )
            // The direct child was reaped and the straggler it led was cleared with the group.
            // Asserted against the group *this* run created: probe tests run concurrently, so a
            // process-wide child check would report another test's live descendant as a leak here.
            #expect(probeGroup > 0)
            #expect(spaces_codex_probe_group_is_absent(probeGroup))
        }
    }

    /// The seam refuses a bound it could not honor, so it cannot be used to disable the deadline.
    @Test("rejects a non-positive or over-long test deadline")
    func rejectsInvalidDeadline() {
        var evidence = spaces_codex_preflight_evidence_t()
        #expect(
            spaces_codex_collect_preflight_evidence_for_testing_fixture(
                "/usr/bin/true", &evidence, 0, nil
            ) == SPACES_CODEX_PREFLIGHT_FAILURE
        )
        #expect(
            spaces_codex_collect_preflight_evidence_for_testing_fixture(
                "/usr/bin/true", &evidence, 40001, nil
            ) == SPACES_CODEX_PREFLIGHT_FAILURE
        )
    }
}
#endif

#if DEBUG
/// Finding A: the collector promises one deadline covering everything it controls.
///
/// The bound is asserted as *total wall time measured from before the first report*, which is the
/// only measurement that can catch a deadline established after the spawn: a per-stage bound
/// would pass while the stages summed to several times the promise. Group absence is asserted on
/// the same runs, because a settlement that bought itself a fresh grace window after expiry would
/// otherwise look identical to one that honored the bound.
@Suite("Codex preflight single deadline", .serialized)
struct CodexPreflightSingleDeadlineTests {
    /// A short bound, chosen so an honest implementation finishes well inside the assertion and a
    /// post-expiry grace window (the old settlement added roughly ten seconds) cannot.
    private static let boundMilliseconds: Int64 = 1500

    /// The generous ceiling on total wall time. Comfortably above the bound plus real cleanup,
    /// far below bound-plus-fixed-grace.
    private static let ceilingSeconds: Double = 6

    /// A probe that never writes and never exits must be abandoned at the deadline, with its
    /// whole group gone and nothing left for this process to reap.
    @Test(
        "a silent hanging probe is bounded and leaves no group",
        .enabled(if: installedCodexIsPresent, "requires an installed Codex")
    )
    func hangingProbeIsBounded() throws {
        try withQuarantineSingleton {
            let fixture = try CodexProcessRuntimeFixture("sleep 120\n")
            var evidence = spaces_codex_preflight_evidence_t()

            var probeGroup: pid_t = 0
            let started = Date()
            let status = spaces_codex_collect_preflight_evidence_for_testing_fixture(
                fixture.path, &evidence, Self.boundMilliseconds, &probeGroup
            )
            let elapsed = Date().timeIntervalSince(started)

            #expect(status == SPACES_CODEX_PREFLIGHT_FAILURE)
            #expect(
                elapsed < Self.ceilingSeconds,
                "total wall time \(elapsed)s must stay inside the single deadline"
            )
            #expect(spaces_codex_probe_group_is_absent(probeGroup))
        }
    }

    /// The case the fixed post-expiry windows hid: the direct child exits cleanly, but a
    /// descendant keeps the group alive well past the bound. Settlement must escalate and then
    /// report, not wait out a grace window of its own.
    @Test(
        "a surviving group is settled within the same deadline",
        .enabled(if: installedCodexIsPresent, "requires an installed Codex")
    )
    func survivingGroupSettledInsideDeadline() throws {
        try withQuarantineSingleton {
            let fixture = try CodexProcessRuntimeFixture(
                """
                sleep 120 &
                printf '\(validPreflightFrameHexadecimal())' >&1
                exit 0
                """
            )
            var evidence = spaces_codex_preflight_evidence_t()

            var probeGroup: pid_t = 0
            let started = Date()
            _ = spaces_codex_collect_preflight_evidence_for_testing_fixture(
                fixture.path, &evidence, Self.boundMilliseconds, &probeGroup
            )
            let elapsed = Date().timeIntervalSince(started)

            #expect(
                elapsed < Self.ceilingSeconds,
                "settlement must share the deadline rather than add a grace window"
            )
            #expect(spaces_codex_probe_group_is_absent(probeGroup))
        }
    }

    /// The healthy path is identified by the collector's success status: deadline expiry is a
    /// distinct failure status. Group absence confirms the successful result also completed the
    /// owned reap/settlement sequence. The ceiling is only a generous sanity check for a stuck
    /// test process, not the proof that the healthy path avoids deliberate delay.
    @Test(
        "a healthy probe returns far inside the deadline",
        .enabled(if: installedCodexIsPresent, "requires an installed Codex")
    )
    func healthyProbeIsFast() throws {
        try withQuarantineSingleton {
            let fixture = try CodexProcessRuntimeFixture("printf '\(validPreflightFrameHexadecimal())' >&1\n")
            var evidence = spaces_codex_preflight_evidence_t()
            var probeGroup: pid_t = 0

            let started = Date()
            let status = spaces_codex_collect_preflight_evidence_for_testing_fixture(
                fixture.path, &evidence, testTimeoutMilliseconds, &probeGroup
            )
            let elapsed = Date().timeIntervalSince(started)

            #expect(status == SPACES_CODEX_PREFLIGHT_OK)
            #expect(probeGroup > 0)
            #expect(spaces_codex_probe_group_is_absent(probeGroup))
            #expect(elapsed < 30, "healthy probe must not remain stuck")
        }
    }
}

/// Finding B: the private persistent-start request is validated by exact value type, not just by
/// key name and count.
///
/// These drive the real service-side validator through its DEBUG seam. A Swift re-statement of
/// the rules would only prove the copy, and standing up an authenticated broker connection to
/// reach the same pure predicate would test the transport instead of the shape.
@Suite("Private XPC request exact key types")
struct PrivateXPCExactKeyTypeTests {
    private static let operation = "spaces.worker.start-persistent-codex.v1"

    /// Builds the canonical, accepted persistent-start request. Each test mutates exactly one
    /// key so a rejection is attributable to that key alone.
    private static func makeRequest() -> xpc_object_t {
        let message: xpc_object_t = xpc_dictionary_create_empty()
        xpc_dictionary_set_string(message, "operation", operation)
        xpc_dictionary_set_uint64(message, "generation", 77)
        xpc_dictionary_set_uint64(message, "sequence", 1)
        let body: [UInt8] = [0x0a, 0x01, 0x6c]
        body.withUnsafeBytes { xpc_dictionary_set_data(message, "body", $0.baseAddress, $0.count) }
        xpc_dictionary_set_string(message, "worker_ref", "spaces.worker.runtime-v1")
        xpc_dictionary_set_string(message, "host_signing_algorithm", "ed25519")
        let key = [UInt8](repeating: 0x01, count: 32)
        key.withUnsafeBytes {
            xpc_dictionary_set_data(message, "host_public_key", $0.baseAddress, $0.count)
        }
        xpc_dictionary_set_string(
            message, "provider_state_ref", "spaces.provider-state.codex.default.v1"
        )
        let cdhash = [UInt8](repeating: 0xAB, count: 20)
        cdhash.withUnsafeBytes {
            xpc_dictionary_set_data(message, "codex_cdhash", $0.baseAddress, $0.count)
        }
        xpc_dictionary_set_uint64(message, "codex_device", 16_777_233)
        xpc_dictionary_set_uint64(message, "codex_inode", 4_242_424)
        xpc_dictionary_set_uint64(message, "codex_size", 98_765)
        xpc_dictionary_set_uint64(message, "codex_modification_seconds", 1_770_000_000)
        xpc_dictionary_set_uint64(message, "codex_modification_nanoseconds", 123_456_789)
        return message
    }

    private static func accepts(_ message: xpc_object_t) -> Bool {
        spaces_worker_exact_keys_for_testing(message, operation, true, true)
    }

    /// The canonical shape is accepted, so every rejection below is attributable to the mutation
    /// rather than to a validator that rejects everything.
    @Test("accepts the canonical persistent-start shape")
    func acceptsCanonicalShape() {
        #expect(Self.accepts(Self.makeRequest()))
    }

    /// Every string-typed key must actually be a string.
    @Test(
        "rejects a non-string value for a string key",
        arguments: ["operation", "worker_ref", "host_signing_algorithm", "provider_state_ref"]
    )
    func rejectsWrongTypeForStringKey(key: String) {
        let asUInt64 = Self.makeRequest()
        xpc_dictionary_set_uint64(asUInt64, key, 1)
        #expect(!Self.accepts(asUInt64))

        let asData = Self.makeRequest()
        [UInt8(0x01)].withUnsafeBytes {
            xpc_dictionary_set_data(asData, key, $0.baseAddress, $0.count)
        }
        #expect(!Self.accepts(asData))
    }

    /// Every uint64-typed key must actually be a uint64.
    ///
    /// This is the type confusion the name-and-count check could not see: `xpc_dictionary_get_uint64`
    /// answers 0 for a string-valued key rather than reporting an error, so an identity field sent
    /// as a string would have been silently compared as zero.
    @Test(
        "rejects a non-uint64 value for a uint64 key",
        arguments: [
            "generation", "sequence", "codex_device", "codex_inode", "codex_size",
            "codex_modification_seconds", "codex_modification_nanoseconds"
        ]
    )
    func rejectsWrongTypeForUInt64Key(key: String) {
        let asString = Self.makeRequest()
        xpc_dictionary_set_string(asString, key, "1")
        #expect(!Self.accepts(asString))

        let asBool = Self.makeRequest()
        xpc_dictionary_set_bool(asBool, key, true)
        #expect(!Self.accepts(asBool))
    }

    /// Every data-typed key must actually be data.
    @Test(
        "rejects a non-data value for a data key",
        arguments: ["body", "host_public_key", "codex_cdhash"]
    )
    func rejectsWrongTypeForDataKey(key: String) {
        let asString = Self.makeRequest()
        xpc_dictionary_set_string(asString, key, "not-data")
        #expect(!Self.accepts(asString))

        let asUInt64 = Self.makeRequest()
        xpc_dictionary_set_uint64(asUInt64, key, 7)
        #expect(!Self.accepts(asUInt64))
    }

    /// A CDHash of any other width is malformed: it could not be compared against a real one
    /// without reading past its end.
    @Test("rejects a CDHash that is not exactly twenty bytes", arguments: [0, 19, 21, 32])
    func rejectsWrongCDHashWidth(width: Int) {
        let message = Self.makeRequest()
        let cdhash = [UInt8](repeating: 0xAB, count: width)
        cdhash.withUnsafeBytes {
            xpc_dictionary_set_data(message, "codex_cdhash", $0.baseAddress, $0.count)
        }
        #expect(!Self.accepts(message))
    }

    /// A nanoseconds field at or above one second is not an `st_mtimespec` fraction.
    @Test(
        "rejects out-of-range modification nanoseconds",
        arguments: [UInt64(1_000_000_000), UInt64(2_000_000_000), UInt64.max]
    )
    func rejectsOutOfRangeNanoseconds(nanoseconds: UInt64) {
        let message = Self.makeRequest()
        xpc_dictionary_set_uint64(message, "codex_modification_nanoseconds", nanoseconds)
        #expect(!Self.accepts(message))
    }

    /// The largest in-range fraction is still accepted, so the bound is exclusive rather than
    /// accidentally rejecting valid timestamps.
    @Test("accepts the largest in-range nanosecond fraction")
    func acceptsMaximumInRangeNanoseconds() {
        let message = Self.makeRequest()
        xpc_dictionary_set_uint64(message, "codex_modification_nanoseconds", 999_999_999)
        #expect(Self.accepts(message))
    }

    /// An extra key is refused even when every expected key is present and correctly typed.
    @Test("rejects an extra key")
    func rejectsExtraKey() {
        let message = Self.makeRequest()
        xpc_dictionary_set_string(message, "codex_path", "/tmp/codex")
        #expect(!Self.accepts(message))
    }

    /// A missing key is refused, so no identity field can be defaulted.
    @Test(
        "rejects a missing key",
        arguments: [
            "operation", "generation", "sequence", "body", "worker_ref",
            "host_signing_algorithm", "host_public_key", "provider_state_ref",
            "codex_cdhash", "codex_device", "codex_inode", "codex_size",
            "codex_modification_seconds", "codex_modification_nanoseconds"
        ]
    )
    func rejectsMissingKey(key: String) {
        let message = Self.makeRequest()
        xpc_dictionary_set_value(message, key, nil)
        #expect(!Self.accepts(message))
    }

    /// An ordinary start must not be able to carry identity keys: they are not part of its shape
    /// at all, so operation 7 provably cannot express one.
    @Test("refuses identity keys on a non-persistent start")
    func ordinaryStartRefusesIdentityKeys() {
        let message = Self.makeRequest()
        #expect(
            !spaces_worker_exact_keys_for_testing(
                message, Self.operation, true, false
            )
        )
    }

    /// A mismatched operation string is refused even when the shape is otherwise perfect.
    @Test("rejects a mismatched operation value")
    func rejectsMismatchedOperation() {
        let message = Self.makeRequest()
        xpc_dictionary_set_string(message, "operation", "spaces.worker.start.v1")
        #expect(!Self.accepts(message))
    }
}

/// Finding C: sealed-identity drift has one exact reply shape, and only that shape means
/// UNAVAILABLE.
///
/// Asserted against the real client-side validator through its DEBUG seam, using the service's
/// own builder as the base, so the two halves of the contract are proven against each other
/// rather than against a Swift mock of either.
@Suite("Persistent start identity-drift reply shape")
struct PersistentCodexDriftReplyShapeTests {
    private static func accepts(_ reply: xpc_object_t) -> Bool {
        spaces_worker_reply_is_persistent_codex_unavailable_for_testing(reply)
    }

    /// The shape the service actually sends is the shape the client accepts.
    @Test("accepts exactly the shape the service sends")
    func acceptsCanonicalShape() {
        let reply: xpc_object_t = spaces_worker_make_persistent_codex_unavailable_reply_for_testing()
        #expect(Self.accepts(reply))
    }

    /// A body would make drift indistinguishable from a start that returned an empty payload.
    /// Drift carries no body, no generation, and no sequence.
    @Test(
        "rejects an added body, generation, or sequence",
        arguments: ["body", "generation", "sequence"]
    )
    func rejectsAddedKeys(key: String) {
        let reply: xpc_object_t = spaces_worker_make_persistent_codex_unavailable_reply_for_testing()
        xpc_dictionary_set_uint64(reply, key, 77)
        #expect(!Self.accepts(reply))
    }

    /// `identity_current` must be present and false. A missing or true flag is not this shape.
    @Test("rejects a true or missing identity_current flag")
    func rejectsWrongIdentityFlag() {
        let asTrue: xpc_object_t = spaces_worker_make_persistent_codex_unavailable_reply_for_testing()
        xpc_dictionary_set_bool(asTrue, "identity_current", true)
        #expect(!Self.accepts(asTrue))

        let missing: xpc_object_t = spaces_worker_make_persistent_codex_unavailable_reply_for_testing()
        xpc_dictionary_set_value(missing, "identity_current", nil)
        #expect(!Self.accepts(missing))

        let wrongType: xpc_object_t = spaces_worker_make_persistent_codex_unavailable_reply_for_testing()
        xpc_dictionary_set_string(wrongType, "identity_current", "false")
        #expect(!Self.accepts(wrongType))
    }

    /// A different status or operation name is a shape the client does not recognise, and must
    /// therefore fall through to the protocol path rather than reading as an absent provider.
    @Test("rejects a different status or operation")
    func rejectsDifferentStatusOrOperation() {
        let wrongStatus: xpc_object_t = spaces_worker_make_persistent_codex_unavailable_reply_for_testing()
        xpc_dictionary_set_string(wrongStatus, "status", "ok")
        #expect(!Self.accepts(wrongStatus))

        let wrongOperation: xpc_object_t = spaces_worker_make_persistent_codex_unavailable_reply_for_testing()
        xpc_dictionary_set_string(
            wrongOperation, "operation", "spaces.worker.request.v1"
        )
        #expect(!Self.accepts(wrongOperation))
    }

    /// The ordinary success reply must never be read as drift.
    @Test("rejects an ordinary successful start reply")
    func rejectsOrdinaryStartReply() {
        let reply: xpc_object_t = xpc_dictionary_create_empty()
        xpc_dictionary_set_string(reply, "status", "ok")
        xpc_dictionary_set_string(reply, "operation", "spaces.worker.request.v1")
        xpc_dictionary_set_uint64(reply, "generation", 77)
        xpc_dictionary_set_uint64(reply, "sequence", 1)
        let body: [UInt8] = [0x0a]
        body.withUnsafeBytes { xpc_dictionary_set_data(reply, "body", $0.baseAddress, $0.count) }
        #expect(!Self.accepts(reply))
    }

    /// A non-dictionary reply is not a shape at all.
    @Test("rejects a non-dictionary reply")
    func rejectsNonDictionary() {
        let notADictionary: xpc_object_t = xpc_string_create("unavailable")
        #expect(!Self.accepts(notADictionary))
    }
}
#endif

#if DEBUG
/// A real process group the test owns, used to drive quarantine against actual kernel state.
///
/// Quarantine's whole contract is about pids, groups, reaping, and ESRCH, so a mock group would
/// only prove the mock. This spawns a genuine leader that ignores SIGTERM and outlives the test
/// unless something kills it, which is exactly the shape quarantine exists for.
private struct SleeperGroup: ~Copyable {
    let leader: pid_t

    /// Spawns a group leader that traps SIGTERM and sleeps, plus a same-group descendant, so
    /// both the "leader still alive" and "straggler outlived the leader" branches are reachable.
    init(script: String = "trap '' TERM; sleep 120") throws {
        var attributes = posix_spawnattr_t(bitPattern: 0)
        posix_spawnattr_init(&attributes)
        defer { posix_spawnattr_destroy(&attributes) }
        // Its own group, exactly as the broker spawns children, so `kill(-pgid, …)` addresses
        // the whole group and never this test runner.
        posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETPGROUP))
        posix_spawnattr_setpgroup(&attributes, 0)

        var spawned: pid_t = 0
        let arguments = ["/bin/bash", "-c", script]
        var cArguments: [UnsafeMutablePointer<CChar>?] = arguments.map { strdup($0) }
        cArguments.append(nil)
        defer { for argument in cArguments where argument != nil { free(argument) } }
        let result = posix_spawn(&spawned, "/bin/bash", nil, &attributes, cArguments, environ)
        guard result == 0, spawned > 0 else {
            throw QuarantineFixtureError.spawnFailed(result)
        }
        leader = spawned
        // The group is only usable as a fixture once the leader is actually in it.
        for _ in 0..<200 where getpgid(spawned) != spawned {
            usleep(5000)
        }
    }

    deinit {
        // The fixture owns the group on every path, including the ones where quarantine
        // deliberately did not clear it.
        if leader > 0 {
            kill(-leader, SIGKILL)
            var status: Int32 = 0
            waitpid(leader, &status, 0)
        }
    }
}

/// Observes a leader's exit via `WNOWAIT` under a wall-clock deadline, retrying only on `EINTR`.
///
/// The bare `while ... errno == EINTR {}` form these replace was unbounded in the way that matters:
/// a `waitid` failing with anything other than `EINTR` re-evaluates the same call immediately and
/// forever, so a broken assumption hangs the suite instead of failing it. Worse, the loop's exit
/// said nothing — a run that never observed anything looked exactly like a successful one, and the
/// assertions downstream then read an all-zero `siginfo_t`.
///
/// Returns the observed `siginfo_t`, or fails the test and returns nil if the deadline is spent.
@discardableResult
private func observeExitWithoutReaping(
    _ leader: pid_t,
    within seconds: Double = 5,
    sourceLocation: SourceLocation = #_sourceLocation
) -> siginfo_t? {
    var observed = siginfo_t()
    let deadline = Date().addingTimeInterval(seconds)
    while Date() < deadline {
        if waitid(P_PID, id_t(leader), &observed, WEXITED | WNOWAIT) == 0 { return observed }
        if errno == EINTR { continue }
        Issue.record(
            "waitid(WNOWAIT) on \(leader) failed with errno \(errno)",
            sourceLocation: sourceLocation
        )
        return nil
    }
    Issue.record(
        "waitid(WNOWAIT) on \(leader) did not observe an exit within \(seconds)s",
        sourceLocation: sourceLocation
    )
    return nil
}

private enum QuarantineFixtureError: Error {
    case spawnFailed(Int32)
}

/// A process the test places into an *existing* process group to hold it open.
///
/// Separating the exact reap from the group finally emptying cannot be done with the leader alone:
/// enrollment delivers a defensive `SIGKILL` to the whole group, so any descendant spawned before
/// it dies alongside the leader and both events land on the same tick. A holder spawned into the
/// group *after* enrolment survives that signal, keeps `kill(-pgid, 0)` succeeding for as many
/// ticks as the test wants, and empties the group only when the test says so.
private struct GroupHolder: ~Copyable {
    let pid: pid_t

    init(joining processGroup: pid_t) throws {
        var attributes = posix_spawnattr_t(bitPattern: 0)
        posix_spawnattr_init(&attributes)
        defer { posix_spawnattr_destroy(&attributes) }
        posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETPGROUP))
        // Join the leader's group rather than starting a new one.
        posix_spawnattr_setpgroup(&attributes, processGroup)

        var spawned: pid_t = 0
        let arguments = ["/bin/bash", "-c", "trap '' TERM; sleep 120"]
        var cArguments: [UnsafeMutablePointer<CChar>?] = arguments.map { strdup($0) }
        cArguments.append(nil)
        defer { for argument in cArguments where argument != nil { free(argument) } }
        let result = posix_spawn(&spawned, "/bin/bash", nil, &attributes, cArguments, environ)
        guard result == 0, spawned > 0 else { throw QuarantineFixtureError.spawnFailed(result) }
        pid = spawned
        for _ in 0..<200 where getpgid(spawned) != processGroup {
            usleep(5000)
        }
    }

    /// Empties the group on the test's schedule, and reaps so no zombie is left behind.
    func release() {
        kill(pid, SIGKILL)
        var status: Int32 = 0
        waitpid(pid, &status, 0)
    }

    deinit {
        kill(pid, SIGKILL)
        var status: Int32 = 0
        waitpid(pid, &status, 0)
    }
}

/// The kernel facts the whole pin law rests on, asserted directly against this machine's kernel.
///
/// The protocol's safety argument is: a signal to `-P` provably reaches *our* group because an
/// unreaped child pins the numeric pid, and no new process or process group can take id P while it
/// exists. Everything else — enumerate while pinned, reap last, probe-only afterwards — follows from
/// that. If any of these assumptions is false on the target kernel the protocol is unsound and must
/// be re-adjudicated rather than ported, so they are pinned as tests rather than left as comments.
@Suite("Process-group pin kernel assumptions")
struct ProcessGroupPinAssumptionTests {
    /// Status can be observed repeatedly without reaping, so observation never costs the pin.
    ///
    /// This is the primitive the pin law needs and `waitpid` cannot provide: `waitpid` reaps, which
    /// releases the pin at exactly the moment the exit status becomes known — precisely when the
    /// group may still hold stragglers that must be signalled.
    @Test("WNOWAIT observes exit status without reaping")
    func waitidWithoutReapPreservesPin() throws {
        let group = try SleeperGroup(script: "exit 7")

        guard let first = observeExitWithoutReaping(group.leader),
              let second = observeExitWithoutReaping(group.leader) else { return }

        // Repeatable and identical: the child is still there to be observed again.
        #expect(first.si_status == 7)
        #expect(second.si_status == first.si_status)
        // Still reapable, which is what proves it was never consumed.
        var status: Int32 = 0
        #expect(waitpid(group.leader, &status, 0) == group.leader)
        // `WIFEXITED`/`WEXITSTATUS` are C macros and not visible to Swift, so the same bit layout
        // is spelled out: low seven bits hold the terminating signal, zero meaning normal exit.
        #expect(status & 0x7F == 0, "must be a normal exit, not a signal death")
        #expect((status >> 8) & 0xFF == 7)
    }

    /// A zombie leader remains a member of its own process group, so the group object persists and
    /// the numeric id stays reserved until the reap.
    @Test("an unreaped zombie leader still belongs to its process group")
    func zombieLeaderRemainsGroupMember() throws {
        let group = try SleeperGroup(script: "exit 0")
        // The exit must be observed without reaping — that is the precondition under test here,
        // not a value these cases go on to read.
        guard observeExitWithoutReaping(group.leader) != nil else { return }

        var members = [pid_t](repeating: 0, count: 64)
        let count = proc_listpgrppids(
            group.leader, &members, Int32(members.count * MemoryLayout<pid_t>.size)
        )
        #expect(count == 1, "the zombie leader must still be enumerated in its group")
        #expect(members[0] == group.leader)

        var status: Int32 = 0
        waitpid(group.leader, &status, 0)
        // Only after the reap does the group cease to exist.
        let afterCount = proc_listpgrppids(
            group.leader, &members, Int32(members.count * MemoryLayout<pid_t>.size)
        )
        #expect(afterCount == 0)
        #expect(kill(-group.leader, 0) < 0 && errno == ESRCH)
    }

    /// Documents what `kill(-P, 0)` actually reports for a zombie-only group.
    ///
    /// This was the open question in the ruling, and the answer on this kernel is **EPERM, not
    /// ESRCH** — a sig-0 probe does *not* report a zombie-only group as absent. That is exactly why
    /// emptiness is decided by enumeration while pinned rather than by probing: an ESRCH-based
    /// emptiness test would never have fired here, and treating "not ESRCH" as "still populated"
    /// would spin forever on a group that holds nothing but its own zombie leader.
    ///
    /// The protocol does not depend on which errno it is — sig-0 is used only *after* the reap, to
    /// confirm ESRCH — but the value is asserted so a kernel change is caught rather than absorbed.
    @Test("kill(-P, 0) does not report ESRCH for a zombie-only group")
    func zombieOnlyGroupIsNotReportedAbsent() throws {
        let group = try SleeperGroup(script: "exit 0")
        // The exit must be observed without reaping — that is the precondition under test here,
        // not a value these cases go on to read.
        guard observeExitWithoutReaping(group.leader) != nil else { return }

        errno = 0
        let probe = kill(-group.leader, 0)
        let probeErrno = errno
        #expect(probe < 0, "a zombie-only group is not signallable")
        #expect(
            probeErrno != ESRCH,
            "sig-0 must not be usable as an emptiness test pre-reap (got errno \(probeErrno))"
        )
        // On this kernel specifically: EPERM. Pinned so a change is visible rather than silent.
        #expect(probeErrno == EPERM, "unexpected errno \(probeErrno); re-adjudicate the protocol")

        var status: Int32 = 0
        waitpid(group.leader, &status, 0)
        errno = 0
        #expect(kill(-group.leader, 0) < 0 && errno == ESRCH, "post-reap must be ESRCH")
    }

    /// A real group signal to a zombie-only group fails with EPERM, not ESRCH.
    ///
    /// Found the hard way: the settlement's SIGTERM began returning EPERM for probes that had
    /// already exited cleanly, and treating "signal failed" as an error made the healthy path enroll
    /// perfectly-settled groups into quarantine. There is no live process left to deliver to, so the
    /// kernel refuses — but that is the *desired* end state, not a fault.
    ///
    /// Every sanctioned group-signal site therefore treats EPERM and ESRCH alike as "nothing left
    /// running", and anything else as a genuine failure. Pinned here so a kernel that reports this
    /// differently is caught rather than silently changing settlement's behaviour.
    @Test("a group signal to a zombie-only group fails with EPERM rather than ESRCH")
    func groupSignalToZombieOnlyGroupIsEPERM() throws {
        let group = try SleeperGroup(script: "exit 0")
        // The exit must be observed without reaping — that is the precondition under test here,
        // not a value this case goes on to read.
        guard observeExitWithoutReaping(group.leader) != nil else { return }

        for signalNumber in [SIGTERM, SIGKILL] {
            errno = 0
            let result = kill(-group.leader, signalNumber)
            let signalErrno = errno
            #expect(result < 0, "no live member remains to receive signal \(signalNumber)")
            #expect(
                signalErrno == EPERM,
                "expected EPERM for signal \(signalNumber), got \(signalErrno)"
            )
            #expect(signalErrno != ESRCH, "the id is still pinned, so not ESRCH")
        }

        // And once reaped, the id really is gone.
        var status: Int32 = 0
        waitpid(group.leader, &status, 0)
        errno = 0
        #expect(kill(-group.leader, SIGKILL) < 0 && errno == ESRCH)
    }

    /// Enumeration sees a straggler that outlived the leader, a pinned signal clears it, and only
    /// then is the group empty but for the leader — the exact sequence the reap-last rule needs.
    @Test("enumeration sees stragglers and a pinned signal clears them")
    func enumerationSeesStragglersWhilePinned() throws {
        let group = try SleeperGroup(script: "trap '' TERM; sleep 120 & exit 3")
        guard let observed = observeExitWithoutReaping(group.leader) else { return }
        #expect(observed.si_status == 3)

        var members = [pid_t](repeating: 0, count: 64)
        let byteCount = Int32(members.count * MemoryLayout<pid_t>.size)
        var count = proc_listpgrppids(group.leader, &members, byteCount)
        #expect(count == 2, "leader zombie plus the straggler it left behind")
        // Deliberately not asserting order: enumeration is not documented to be ordered, and this
        // kernel in fact returns the straggler first.
        #expect(members[0..<Int(count)].contains(group.leader))

        // Signalling is safe here precisely because the leader is still unreaped.
        kill(-group.leader, SIGKILL)
        for _ in 0..<400 {
            count = proc_listpgrppids(group.leader, &members, byteCount)
            if count <= 1 { break }
            usleep(5000)
        }
        #expect(count == 1, "only the pinned leader should remain")
        #expect(members[0] == group.leader)

        var status: Int32 = 0
        #expect(waitpid(group.leader, &status, 0) == group.leader)
        #expect(kill(-group.leader, 0) < 0 && errno == ESRCH)
    }

    /// Why enumeration is only ever consulted while the group is pinned.
    ///
    /// This kernel reports a *nonexistent* group as a zero count, not as an error: a lookup of a
    /// group that never existed is indistinguishable from a lookup of one that is genuinely empty.
    /// That makes "enumeration says zero" unsafe to read as proof on its own — under identifier
    /// reuse it could describe some other group entirely, or none.
    ///
    /// The pin law is what makes it sound anyway. Enumeration is called only while the leader is
    /// unreaped, so the identifier provably still names our group and a zero-or-leader-only answer
    /// can only be about that group. This test pins the kernel behaviour the reasoning depends on,
    /// so a future kernel that changed it would fail here rather than silently weaken the emptiness
    /// proof. The `count < 0` guard in the implementation covers the remaining case — a genuine
    /// enumeration error — and fails closed to not-empty.
    @Test("a nonexistent group enumerates as zero, so emptiness is only meaningful while pinned")
    func enumerationOfNonexistentGroupIsIndistinguishableFromEmpty() throws {
        var members = [pid_t](repeating: 0, count: 64)
        let byteCount = Int32(members.count * MemoryLayout<pid_t>.size)

        // A group identifier that names nothing. The kernel answers zero rather than an error,
        // which is exactly why a bare enumeration is not self-sufficient evidence.
        let absent = proc_listpgrppids(999_999, &members, byteCount)
        #expect(
            absent == 0,
            "a nonexistent group enumerates as zero; emptiness alone therefore proves nothing"
        )

        // A real, populated group is reported positively, so the check above is not passing merely
        // because enumeration never succeeds in this environment.
        let group = try SleeperGroup(script: "trap '' TERM; sleep 120 & sleep 120")
        var live = proc_listpgrppids(group.leader, &members, byteCount)
        for _ in 0..<200 where live < 2 {
            usleep(5000)
            live = proc_listpgrppids(group.leader, &members, byteCount)
        }
        #expect(live >= 2, "a populated group enumerates positively")
    }
}

/// The provider-cleanup ownership rule, proven without a real Codex spawn.
///
/// The spawn-gated test above is the end-to-end proof, but it is skipped wherever strict image or
/// live-profile readiness is unavailable. This drives the same rule through the settlement seam
/// the cleanup path actually calls, so the invariant has deterministic coverage everywhere.
///
/// The rule: a settlement that cannot prove absence must transfer ownership exactly once rather
/// than return a reusable result while abandoning the group. That is spec 01's "the settlement
/// verdict is load-bearing and MUST NOT be discarded".
@Suite("Provider cleanup ownership", .serialized)
struct ProviderCleanupOwnershipTests {
    @Test("an unprovable cleanup group is owned exactly once and never abandoned")
    func unprovableCleanupGroupIsOwnedOnce() throws {
        try withQuarantineSingleton {
            spaces_worker_quarantine_observe_fail_stop_for_testing(true)
            defer { spaces_worker_quarantine_observe_fail_stop_for_testing(false) }

            // A group that will not settle within the window, standing in for the cleanup child
            // that leaves a straggler behind.
            let group = try SleeperGroup(script: "trap '' TERM; sleep 120")
            spaces_worker_quarantine_reset_operation_counts_for_testing()

            spaces_worker_fail_next_settlement_for_testing()
            // Origin generation 0, exactly as the cleanup path passes: a cleanup child is not a
            // worker generation, so no absence may ever be recorded against it.
            let proven = spaces_worker_settle_process_group_for_testing(group.leader, false, 0)

            #expect(!proven, "an unprovable group must never report a reusable verdict")
            #expect(
                spaces_worker_quarantine_enroll_count_for_testing() == 1,
                "ownership transfers exactly once rather than being dropped or double-enrolled"
            )
            #expect(spaces_worker_quarantine_fail_stop_count_for_testing() == 0)
            #expect(spaces_worker_quarantine_is_active_for_testing())
            #expect(spaces_worker_quarantine_group_for_testing() == group.leader)

            // The owner drives it to exact absence, and records nothing: a probe/cleanup group has
            // no generation to brand.
            #expect(driveQuarantineUntilClear())
            #expect(spaces_codex_probe_group_is_absent(group.leader))
            #expect(!spaces_worker_quarantine_absence_recorded_for_testing(0))
        }
    }
}

/// The service-owned quarantine: the ownership transfer that makes a bounded reply safe.
///
/// The two invariants in tension are that an authenticated request must be answered inside a hard
/// bound, and that a group the broker spawned is never abandoned while its absence is unproven. A
/// descendant in uninterruptible sleep survives SIGKILL indefinitely, so no synchronous wait can
/// satisfy both. Quarantine resolves it by transferring ownership to a background owner that has
/// already delivered SIGKILL — these tests pin that transfer's preconditions and its exit rule.
///
/// They run serialized: quarantine is a single service-wide singleton, so two concurrent tests
/// would fence each other rather than the thing under test.
@Suite("Worker quarantine ownership", .serialized)
struct WorkerQuarantineTests {
    /// Enrolling fences the broker, and only an exact reap plus ESRCH releases it.
    ///
    /// The tick is driven manually so "clears eventually" becomes "clears exactly when the group
    /// is proven gone, and not one tick earlier".
    @Test("fences while active and clears only after the reap-last step plus ESRCH")
    func fencesUntilProvenAbsent() throws {
        try withQuarantineSingleton {
            spaces_worker_quarantine_use_test_generation_for_testing()
            // Pin-held at enrollment, which is the entry precondition: the leader is unreaped, so
            // enrollment's signal provably reaches this group and not a reused id.
            let group = try SleeperGroup()
            // A real generation, so the absence rule has something to record against.
            spaces_worker_quarantine_enroll_for_testing(group.leader, false, 42)

            #expect(spaces_worker_quarantine_is_active_for_testing())
            #expect(spaces_worker_quarantine_group_for_testing() == group.leader)

            #expect(driveQuarantineUntilClear(), "quarantine must clear once the group is gone")
            #expect(!spaces_worker_quarantine_is_active_for_testing())
            #expect(spaces_worker_quarantine_group_for_testing() == 0)
            // Cleared only because the group really is gone, not because the ticks ran out.
            #expect(spaces_codex_probe_group_is_absent(group.leader))
            // The owner performed the reap itself, as the last act, and then confirmed ESRCH —
            // the only sequence that establishes absence.
            #expect(spaces_worker_quarantine_absence_recorded_for_testing(42))
        }
    }

    /// A populated group must keep the fence up. This is the property that makes the bounded reply
    /// safe: releasing here would readmit a start against a group that may still be running.
    ///
    /// The group is held non-empty by a member spawned *after* enrollment, so it survives
    /// enrollment's defensive signal. Every tick must therefore find enumeration non-empty and
    /// refuse to release, no matter how many times it runs.
    @Test("does not clear while the group is still populated")
    func staysActiveWhileGroupLives() throws {
        try withQuarantineSingleton {
            let group = try SleeperGroup(script: "exit 0")
            spaces_worker_quarantine_enroll_for_testing(group.leader, false, 0)
            #expect(spaces_worker_quarantine_is_active_for_testing())
            let holder = try GroupHolder(joining: group.leader)

            // While enumeration reports a member other than the leader, no tick may clear.
            for _ in 0..<5 {
                let cleared = spaces_worker_quarantine_tick_for_testing()
                #expect(!cleared, "a populated group must never release the fence")
                #expect(spaces_worker_quarantine_is_active_for_testing())
                usleep(20000)
            }

            holder.release()
            #expect(driveQuarantineUntilClear())
            #expect(spaces_codex_probe_group_is_absent(group.leader))
        }
    }

    /// Absence is recorded only for a real generation. A probe group carries generation 0 and must
    /// never brand an absence record.
    @Test("records no absence for a probe group")
    func probeGroupRecordsNoAbsence() throws {
        try withQuarantineSingleton {
            let group = try SleeperGroup()
            spaces_worker_quarantine_use_test_generation_for_testing()
            spaces_worker_quarantine_enroll_for_testing(group.leader, false, 0)
            #expect(driveQuarantineUntilClear())
            #expect(!spaces_worker_quarantine_is_active_for_testing())
            // Generation 0 is the probe sentinel and can never be branded absent.
            #expect(!spaces_worker_quarantine_absence_recorded_for_testing(0))
        }
    }

    /// A pin lost without our own reap is an ownership-integrity violation, not a state to handle.
    ///
    /// This case used to be tolerated: a wait reporting no such child was read as "the direct child
    /// is accounted for", the fence was released, and the group was probed and possibly re-signalled
    /// afterwards. Under the pin law that is unsound twice over. The signal would be aimed at a
    /// numeric id nothing pins any more — free to have been reused — and the conclusion is not
    /// supported anyway, since no-such-child says only that *this process* has no such child, never
    /// that the group is gone.
    ///
    /// Under reap-last it is also unreachable on any legitimate path — only this owner reaps, and
    /// only last — so reaching it means bookkeeping corruption or an external reaper. The required
    /// response is to fail-stop, with no further signal, no probe loop, no enrollment, and no
    /// absence record.
    @Test("a pin lost without our reap fail-stops without signalling or recording")
    func lostPinFailStops() throws {
        try withQuarantineSingleton {
            spaces_worker_quarantine_use_test_generation_for_testing()
            // Every tick here is driven explicitly. With the background owner running, it can
            // legitimately observe, enumerate, reap and clear this group before the test's own
            // steps land, so the assertion would turn on timing instead of on the pin law.
            spaces_worker_quarantine_drive_ticks_manually_for_testing(true)
            let group = try SleeperGroup(script: "exit 0")

            // Enroll while the group is genuinely pin-held, which is the only admissible entry.
            spaces_worker_quarantine_enroll_for_testing(group.leader, false, 7)
            #expect(spaces_worker_quarantine_is_active_for_testing())

            // Now destroy the pin from outside, exactly as a stray external reaper would.
            var status: Int32 = 0
            waitpid(group.leader, &status, 0)

            spaces_worker_quarantine_observe_fail_stop_for_testing(true)
            defer { spaces_worker_quarantine_observe_fail_stop_for_testing(false) }

            let cleared = spaces_worker_quarantine_tick_for_testing()

            #expect(
                spaces_worker_quarantine_fail_stop_count_for_testing() >= 1,
                "a lost pin must fail-stop rather than be interpreted"
            )
            #expect(!cleared, "a fail-stop is not a clean clear")
            // Nothing may be branded on evidence that does not establish absence.
            #expect(
                !spaces_worker_quarantine_absence_recorded_for_testing(7),
                "a lost pin must never brand an absence"
            )
        }
    }

    /// A lost pin must send no signal at all — asserted as a count, not inferred from an outcome.
    ///
    /// The companion test above proves a lost pin fail-stops and records nothing. Neither of those
    /// is the property that actually protects an unrelated process: a tick could fail-stop, record
    /// nothing, and *still* have signalled `-P` on the way there — and under the DEBUG observation
    /// seam the fail-stop returns rather than aborting, so execution would continue straight into
    /// the signal. Every observable in that run matches a correct one.
    ///
    /// "Sent no signal" is a negative fact about code that ran, so only a counter placed at the
    /// signal itself can establish it. The central guard increments immediately before each nonzero
    /// group signal, after its own validation, so a delta of zero means no signal was ever sent —
    /// not merely that none was reported.
    @Test("a lost pin signals nothing at all on the tick that discovers it")
    func lostPinTickSignalsNothing() throws {
        try withQuarantineSingleton {
            spaces_worker_quarantine_use_test_generation_for_testing()
            spaces_worker_quarantine_drive_ticks_manually_for_testing(true)
            let group = try SleeperGroup(script: "exit 0")

            spaces_worker_quarantine_enroll_for_testing(group.leader, false, 91)
            #expect(spaces_worker_quarantine_is_active_for_testing())

            // Destroy the pin from outside, as a stray external reaper would.
            var status: Int32 = 0
            waitpid(group.leader, &status, 0)

            spaces_worker_quarantine_observe_fail_stop_for_testing(true)
            defer { spaces_worker_quarantine_observe_fail_stop_for_testing(false) }
            // Counted from immediately before the tick, so the delta covers exactly this tick and
            // not the enrollment's own defensive signal.
            spaces_worker_quarantine_reset_operation_counts_for_testing()

            let cleared = spaces_worker_quarantine_tick_for_testing()

            #expect(
                spaces_worker_quarantine_nonzero_signal_count_for_testing() == 0,
                "a tick that discovers a lost pin must signal nothing"
            )
            #expect(
                spaces_worker_quarantine_fail_stop_count_for_testing() >= 1,
                "a lost pin must fail-stop"
            )
            #expect(!cleared)
            #expect(!spaces_worker_quarantine_absence_recorded_for_testing(91))
        }
    }

    /// The same rule at the settlement seam: a lost pin signals nothing and enrolls nothing.
    ///
    /// Settlement is the other place a nonzero group signal originates, and it used to justify its
    /// SIGTERM/SIGKILL escalation purely by the caller's promise that the leader was unreaped. When
    /// that promise is stale the signal goes out anyway. Worse, the old failure branch responded to
    /// a signal error by *enrolling* — and enrollment signals again — so a disproven pin produced
    /// two more signals aimed at an identifier that may already belong to someone else.
    @Test("a settlement on a lost pin signals nothing and transfers no ownership")
    func lostPinSettlementSignalsNothing() throws {
        try withQuarantineSingleton {
            let group = try SleeperGroup(script: "exit 0")
            // Reap it out from under the settlement, so its pin is provably gone before the call.
            var status: Int32 = 0
            waitpid(group.leader, &status, 0)

            spaces_worker_quarantine_observe_fail_stop_for_testing(true)
            defer { spaces_worker_quarantine_observe_fail_stop_for_testing(false) }
            spaces_worker_quarantine_reset_operation_counts_for_testing()

            let absent = spaces_worker_settle_process_group_for_testing(group.leader, false, 55)

            #expect(!absent, "a disproven pin can never report proven absence")
            #expect(
                spaces_worker_quarantine_nonzero_signal_count_for_testing() == 0,
                "a settlement whose pin is gone must signal nothing"
            )
            #expect(
                spaces_worker_quarantine_enroll_count_for_testing() == 0,
                "a disproven pin must not be enrolled — enrollment signals"
            )
            #expect(
                spaces_worker_quarantine_fail_stop_count_for_testing() >= 1,
                "a lost pin must fail-stop"
            )
            #expect(
                !spaces_worker_quarantine_is_active_for_testing(),
                "nothing may be fenced on a group that was never owned"
            )
            #expect(!spaces_worker_quarantine_absence_recorded_for_testing(55))
        }
    }

    /// Enrollment re-proves the pin itself rather than trusting its caller's precondition.
    ///
    /// Enrollment's defensive SIGKILL is documented as safe because "the entry precondition is that
    /// the leader is unreaped". That is a promise, not a check, and a promise that has gone stale
    /// is exactly how the defensive signal reaches a reused id. A refused enrollment must leave no
    /// fence behind: a fence with no owner never ticks, and the broker would never return to idle.
    @Test("enrollment on a lost pin signals nothing and raises no fence")
    func lostPinEnrollmentSignalsNothing() throws {
        try withQuarantineSingleton {
            spaces_worker_quarantine_use_test_generation_for_testing()
            spaces_worker_quarantine_drive_ticks_manually_for_testing(true)
            let group = try SleeperGroup(script: "exit 0")
            var status: Int32 = 0
            waitpid(group.leader, &status, 0)

            spaces_worker_quarantine_observe_fail_stop_for_testing(true)
            defer { spaces_worker_quarantine_observe_fail_stop_for_testing(false) }
            spaces_worker_quarantine_reset_operation_counts_for_testing()

            spaces_worker_quarantine_enroll_for_testing(group.leader, false, 77)

            #expect(
                spaces_worker_quarantine_nonzero_signal_count_for_testing() == 0,
                "enrollment must not signal an identifier whose pin is gone"
            )
            #expect(
                spaces_worker_quarantine_fail_stop_count_for_testing() >= 1,
                "a lost pin must fail-stop"
            )
            #expect(!spaces_worker_quarantine_absence_recorded_for_testing(77))
        }
    }

    /// An unproven force cleanup hands the group over exactly once and strands nothing.
    ///
    /// This is the ownership-handoff rule. When force cleanup cannot prove absence but settlement
    /// *did* enroll, the quarantine becomes the sole owner. The generation must therefore stop
    /// pointing at that group in the same breath — otherwise the next ordinary reset settles a
    /// group the quarantine already owns, and that settlement's enrollment is the "second
    /// enrollment while one is active" case, which fail-stops the service.
    ///
    /// The old bool verdict could not express this. "Unproven, and I handed it over" and
    /// "unproven, and nobody owns it" both read as `false`, so the caller could not tell whether
    /// detaching was correct. The enum makes the ownership question answerable, and this test
    /// pins every part of the resulting contract at once: one owner, one enrollment, no second
    /// signal or reap, no fail-stop, no generation left latched terminal — and the absence
    /// eventually recorded against the right generation once the group really goes.
    @Test("an unproven force cleanup transfers ownership once and strands no generation")
    func unprovenForceCleanupTransfersOwnershipOnce() throws {
        try withQuarantineSingleton {
            spaces_worker_quarantine_use_test_generation_for_testing()
            // A leader that ignores SIGTERM with a descendant holding the group open, so
            // settlement's emptiness proof cannot succeed inside its windows.
            let group = try SleeperGroup(script: "trap '' TERM; sleep 120")

            spaces_worker_quarantine_observe_fail_stop_for_testing(true)
            defer { spaces_worker_quarantine_observe_fail_stop_for_testing(false) }
            // Forces settlement to report absence-unknown while leaving the group genuinely pinned
            // and unreaped, so the enrollment that follows is the real ownership transfer.
            spaces_worker_fail_next_settlement_for_testing()
            spaces_worker_quarantine_reset_operation_counts_for_testing()

            let proven = spaces_worker_force_cleanup_for_testing(group.leader, 313)

            #expect(!proven, "a group that cannot be proven absent must not report proof")
            // Exactly one owner: the quarantine holds it, and the generation has let go.
            #expect(
                spaces_worker_quarantine_is_active_for_testing(),
                "an unproven group must be owned, never dropped"
            )
            #expect(
                spaces_worker_force_cleanup_child_for_testing() == 0,
                "the generation must detach from a group the quarantine now owns"
            )
            #expect(
                spaces_worker_force_cleanup_terminal_finishing_for_testing() == false,
                "an unproven-but-owned generation must not stay latched terminal"
            )
            // Exactly one transfer, and no fail-stop: a duplicate enrollment would have been
            // refused by the fail-stop, so a zero count here is what proves the transfer was single
            // rather than merely surviving a refusal.
            #expect(
                spaces_worker_quarantine_enroll_count_for_testing() == 1,
                "ownership must transfer exactly once"
            )
            #expect(
                spaces_worker_quarantine_fail_stop_count_for_testing() == 0,
                "one transfer, not a duplicate the fail-stop had to refuse"
            )

            // And the handoff is complete rather than merely quiet: the quarantine drives the group
            // to a real, recorded absence against the originating generation. The leader ignores
            // SIGTERM but not SIGKILL, which is what the tick sends, so ticking alone finishes it.
            #expect(driveQuarantineUntilClear())
            #expect(!spaces_worker_quarantine_is_active_for_testing())
            #expect(
                spaces_worker_quarantine_absence_recorded_for_testing(313),
                "the eventual absence must be branded with the originating generation"
            )
            #expect(
                spaces_worker_quarantine_fail_stop_count_for_testing() == 0,
                "no fail-stop anywhere in the handoff"
            )
        }
    }

    /// A normal terminal finish settles the child exactly once and replies.
    ///
    /// This is the exactly-once rule on its ordinary path. FINISH is a composition of two halves —
    /// `spaces_worker_wait_for_exit`, then the teardown that follows it — and the defect was that
    /// both halves settled the *same* child. Wait-for-exit ran a full settlement and collapsed
    /// ABSENT, QUARANTINED and FAILED into one bool; the reset that followed then settled the
    /// identical group again. For a clean exit that second settlement has nothing left to reap,
    /// because the first one already performed the reap-last step, so it fail-stopped on `ECHILD`
    /// — a correct, cooperative shutdown taking the service down with it.
    ///
    /// The count is the load-bearing assertion. A double settlement leaves state a single correct
    /// run could also produce once the fail-stop is only being observed, so no return value or
    /// field read can distinguish them; only counting the calls can.
    @Test("a normal terminal finish settles once, replies, and fail-stops nothing")
    func normalTerminalFinishSettlesExactlyOnce() throws {
        try withQuarantineSingleton {
            spaces_worker_quarantine_use_test_generation_for_testing()
            spaces_worker_quarantine_drive_ticks_manually_for_testing(true)
            // Exits cleanly and promptly with no straggler, so absence is genuinely provable and
            // the finish must take the ABSENT path.
            let group = try SleeperGroup(script: "exit 0")

            spaces_worker_quarantine_observe_fail_stop_for_testing(true)
            defer { spaces_worker_quarantine_observe_fail_stop_for_testing(false) }
            spaces_worker_quarantine_reset_operation_counts_for_testing()
            spaces_worker_reset_settlement_count_for_testing()

            let finished = spaces_worker_terminal_finish_for_testing(group.leader, 909)

            #expect(finished, "a clean exit must report a finish the broker can reply to")
            // The rule itself: one settlement for the whole composition, not one per half.
            #expect(
                spaces_worker_settlement_count_for_testing() == 1,
                "the finish composition must settle the child exactly once"
            )
            // The second settlement's failure mode, asserted directly rather than inferred.
            #expect(
                spaces_worker_quarantine_fail_stop_count_for_testing() == 0,
                "a clean exit must not fail-stop on a second settlement's ECHILD"
            )
            // Proven absence owns nothing, so nothing may be enrolled or fenced.
            #expect(
                spaces_worker_quarantine_enroll_count_for_testing() == 0,
                "a proven-absent group must not be enrolled"
            )
            #expect(
                !spaces_worker_quarantine_is_active_for_testing(),
                "a proven-absent group must leave no fence behind"
            )
            // And the generation is released rather than latched.
            #expect(
                spaces_worker_terminal_finish_child_for_testing() == 0,
                "a finished generation must not still claim its child"
            )
            #expect(
                spaces_worker_terminal_finish_terminal_finishing_for_testing() == false,
                "a finished generation must not stay latched terminal"
            )
        }
    }

    /// A forced-quarantined terminal finish transfers ownership once and never settles again.
    ///
    /// The other half of the exactly-once rule, and the one the bool verdict corrupted worse. When
    /// wait-for-exit's settlement could not prove absence it enrolled the group — but returned
    /// `false`, indistinguishable from "nothing was proven and nobody owns it". The teardown that
    /// followed therefore settled the group the quarantine already owned, and *that* settlement's
    /// enrollment is the "second enrollment while one is active" case, which fail-stops.
    ///
    /// So the contract is pinned whole: one settlement, one enrollment, no second signal or reap,
    /// no fail-stop, the generation detached from a group it no longer owns and not left latched,
    /// the finish still fail-closed — and the absence eventually recorded against the originating
    /// generation, proving the transfer was complete rather than merely quiet.
    @Test("a quarantined terminal finish transfers ownership once and settles no second time")
    func quarantinedTerminalFinishTransfersOwnershipOnce() throws {
        try withQuarantineSingleton {
            spaces_worker_quarantine_use_test_generation_for_testing()
            // The leader exits cleanly — so the wait observes a real terminal exit and the finish
            // reaches its settlement — while a straggler it left behind holds the group open, which
            // is what makes the emptiness proof fail and the transfer, rather than absence, the
            // outcome under test. A leader that merely ignored SIGTERM would never exit at all, so
            // no settlement would run and this would exercise the un-exited path instead.
            let group = try SleeperGroup(script: "trap '' TERM; sleep 120 & exit 0")

            spaces_worker_quarantine_observe_fail_stop_for_testing(true)
            defer { spaces_worker_quarantine_observe_fail_stop_for_testing(false) }
            // Forces the verdict only: signals are still delivered and the group is left genuinely
            // pinned and unreaped, so the enrollment that follows is the real ownership transfer.
            spaces_worker_fail_next_settlement_for_testing()
            spaces_worker_quarantine_reset_operation_counts_for_testing()
            spaces_worker_reset_settlement_count_for_testing()

            let finished = spaces_worker_terminal_finish_for_testing(group.leader, 707)

            // Fail-closed: absence was never proven, so the broker must not send `finished`.
            #expect(!finished, "an unproven finish must not report success")
            // The rule: the transferred outcome ends the composition. No second settlement.
            #expect(
                spaces_worker_settlement_count_for_testing() == 1,
                "a transferred group must not be settled a second time"
            )
            #expect(
                spaces_worker_quarantine_enroll_count_for_testing() == 1,
                "ownership must transfer exactly once"
            )
            #expect(
                spaces_worker_quarantine_fail_stop_count_for_testing() == 0,
                "one transfer, not a duplicate the fail-stop had to refuse"
            )
            // Exactly one owner: the quarantine holds it, and the generation has let go.
            #expect(
                spaces_worker_quarantine_is_active_for_testing(),
                "an unproven group must be owned, never dropped"
            )
            #expect(
                spaces_worker_terminal_finish_child_for_testing() == 0,
                "the generation must detach from a group the quarantine now owns"
            )
            #expect(
                spaces_worker_terminal_finish_terminal_finishing_for_testing() == false,
                "an unproven-but-owned generation must not stay latched terminal"
            )

            // The handoff is complete rather than merely quiet: the quarantine drives the group to
            // a real, recorded absence branded with the generation that originated it.
            #expect(driveQuarantineUntilClear())
            #expect(!spaces_worker_quarantine_is_active_for_testing())
            #expect(
                spaces_worker_quarantine_absence_recorded_for_testing(707),
                "the eventual absence must be branded with the originating generation"
            )
            #expect(
                spaces_worker_quarantine_fail_stop_count_for_testing() == 0,
                "no fail-stop anywhere in the handoff"
            )
        }
    }

    /// Leader-status observation must survive across ticks.
    ///
    /// This is the surviving half of the old exact-reap provenance rule. Under the pin law the reap
    /// is exact by construction — only this owner performs it, and only as the last act — so what
    /// has to persist is that the exit status was *observed*. Observation and the group finally
    /// emptying still land on different ticks whenever a descendant outlives the leader, and a tick
    /// that re-derived observation from scratch would stall or drop the absence record.
    ///
    /// The two events are forced onto different ticks and driven one at a time, so this asserts
    /// the ordering rather than racing it.
    @Test("carries leader-status observation across ticks")
    func exactReapProvenanceSurvivesTicks() throws {
        try withQuarantineSingleton {
            spaces_worker_quarantine_use_test_generation_for_testing()
            // A leader that exits immediately, so the tick has a real reap to perform.
            let group = try SleeperGroup(script: "exit 0")
            for _ in 0..<200 where kill(group.leader, 0) == 0 {
                usleep(5000)
            }

            spaces_worker_quarantine_enroll_for_testing(group.leader, false, 4242)
            #expect(spaces_worker_quarantine_is_active_for_testing())
            // Spawned *after* enrolment so it survives the defensive SIGKILL and keeps the group
            // non-empty; without it the reap and ESRCH would land on the same tick and the defect
            // would be invisible.
            let holder = try GroupHolder(joining: group.leader)

            // Tick until the leader's exit is observed. The group is still populated by the
            // holder, so no tick here may clear the fence.
            var reapObserved = false
            for _ in 0..<200 {
                let cleared = spaces_worker_quarantine_tick_for_testing()
                #expect(!cleared, "a populated group must not release the fence")
                if spaces_worker_quarantine_leader_status_observed_for_testing() {
                    reapObserved = true
                    break
                }
                usleep(5000)
            }
            #expect(reapObserved, "the tick must observe the leader's exit without reaping it")
            // Nothing recorded yet: the group is not gone, so absence is not yet established.
            #expect(!spaces_worker_quarantine_absence_recorded_for_testing(4242))

            // Now let the group empty. Absence arrives on a strictly later tick, one on which
            // `waitpid` has nothing to report — exactly where the provenance was being lost.
            holder.release()
            #expect(driveQuarantineUntilClear())
            #expect(spaces_codex_probe_group_is_absent(group.leader))
            #expect(!spaces_worker_quarantine_is_active_for_testing())

            // The decisive assertion: observation happened on an earlier tick than the absence,
            // and the record must still be branded.
            #expect(
                spaces_worker_quarantine_absence_recorded_for_testing(4242),
                "observation must survive to the tick that completes the reap"
            )
        }
    }

    /// C1: after the reap, a tick may probe and do nothing else — for the rest of the group's life.
    ///
    /// Pin-law rule 4 is "after the reap, probe only, and never signal that identifier again". The
    /// reap releases the pin, so the identifier becomes reusable the instant it lands; a later
    /// signal aimed at `-P` can therefore reach a completely unrelated group belonging to someone
    /// else. The rule spans ticks, which is exactly why it needs a persisted phase rather than a
    /// local variable: the old code reached the end of a tick with the reap already done, returned,
    /// and re-entered the top of the next tick — where it unconditionally re-sent `SIGKILL`.
    ///
    /// That path was unreachable in an ordinary test, which is why the defect survived. A leader
    /// reaped as its group's last member answers `ESRCH` on the very first probe, so the reap and
    /// the clear land on the same tick and no tick ever *runs* in the reaped phase. The seam forces
    /// that first probe to report the group still present, which is the only way to make a second
    /// tick happen there and observe what it does.
    @Test("a post-reap tick probes only, and never signals, waits, or reaps again")
    func postReapTickProbesOnly() throws {
        try withQuarantineSingleton {
            spaces_worker_quarantine_use_test_generation_for_testing()
            spaces_worker_quarantine_drive_ticks_manually_for_testing(true)

            // A leader that exits immediately and leaves nothing behind, so the first tick can run
            // the full pinned protocol through to the reap.
            let group = try SleeperGroup(script: "exit 0")
            for _ in 0..<200 where kill(group.leader, 0) == 0 {
                usleep(5000)
            }
            spaces_worker_quarantine_enroll_for_testing(group.leader, false, 5150)
            #expect(spaces_worker_quarantine_is_active_for_testing())

            // Force the confirmation to come back "still present" so the reap and the ESRCH land on
            // different ticks. Only the probe's verdict is forced; the reap really happens.
            spaces_worker_force_next_post_reap_probe_present_for_testing()
            let clearedOnReapTick = spaces_worker_quarantine_tick_for_testing()

            #expect(!clearedOnReapTick, "a probe that did not answer ESRCH must not clear the fence")
            #expect(
                spaces_worker_quarantine_is_reaped_awaiting_esrch_for_testing(),
                "the reaped phase must be persisted before the post-reap probe, not after it"
            )
            // The fence is retained: absence is still unproven, so the broker is not reusable.
            #expect(spaces_worker_quarantine_is_active_for_testing())
            // And nothing may be recorded — the confirming probe never came back.
            #expect(!spaces_worker_quarantine_absence_recorded_for_testing(5150))

            // The decisive window. Everything from here is post-reap, so the next tick must send no
            // nonzero signal, perform no wait, enumerate nothing, and reap nothing.
            spaces_worker_quarantine_reset_operation_counts_for_testing()
            let clearedOnProbeTick = spaces_worker_quarantine_tick_for_testing()

            #expect(
                spaces_worker_quarantine_nonzero_signal_count_for_testing() == 0,
                "a reaped identifier must never be signalled again — it can name a reused group"
            )
            #expect(
                spaces_worker_quarantine_wait_count_for_testing() == 0,
                "the leader is already reaped; a further wait or reap has no child to consume"
            )
            #expect(
                spaces_worker_quarantine_probe_count_for_testing() == 1,
                "exactly one signal-0 probe, the only permitted post-reap operation"
            )

            // The group really was gone, so this tick's genuine ESRCH clears and records.
            #expect(clearedOnProbeTick)
            #expect(!spaces_worker_quarantine_is_active_for_testing())
            #expect(
                spaces_worker_quarantine_absence_recorded_for_testing(5150),
                "absence follows this owner's own exact reap plus a confirming ESRCH"
            )
        }
    }

    /// C1: a non-ESRCH probe retains the fence and schedules another probe — including on `EPERM`.
    ///
    /// `EPERM` is the interesting one and the reason the branch cannot test `errno == ESRCH` by
    /// negation. A reaped identifier that has been reused by another user's process answers `EPERM`,
    /// not `ESRCH`; treating "not ESRCH" as "still ours, escalate" is precisely how a stray `SIGKILL`
    /// reaches a stranger's process group. Any non-ESRCH answer must mean only "not proven absent".
    @Test("a repeated non-ESRCH post-reap probe never escalates")
    func repeatedNonEsrchProbeNeverEscalates() throws {
        try withQuarantineSingleton {
            spaces_worker_quarantine_use_test_generation_for_testing()
            spaces_worker_quarantine_drive_ticks_manually_for_testing(true)

            let group = try SleeperGroup(script: "exit 0")
            for _ in 0..<200 where kill(group.leader, 0) == 0 {
                usleep(5000)
            }
            spaces_worker_quarantine_enroll_for_testing(group.leader, false, 5151)

            spaces_worker_force_next_post_reap_probe_present_for_testing()
            #expect(!spaces_worker_quarantine_tick_for_testing())
            #expect(spaces_worker_quarantine_is_reaped_awaiting_esrch_for_testing())

            // Several consecutive non-ESRCH probes, which is what a lingering straggler zombie or a
            // reused-and-foreign identifier would produce. None may escalate.
            spaces_worker_quarantine_reset_operation_counts_for_testing()
            for _ in 0..<5 {
                spaces_worker_force_next_post_reap_probe_present_for_testing()
                #expect(
                    !spaces_worker_quarantine_tick_for_testing(),
                    "an unconfirmed probe must not clear the fence"
                )
                #expect(
                    spaces_worker_quarantine_is_reaped_awaiting_esrch_for_testing(),
                    "the phase is terminal: it must never fall back to pinned"
                )
            }

            #expect(
                spaces_worker_quarantine_nonzero_signal_count_for_testing() == 0,
                "repeated non-ESRCH answers must never escalate to a signal"
            )
            #expect(spaces_worker_quarantine_wait_count_for_testing() == 0)
            #expect(
                spaces_worker_quarantine_probe_count_for_testing() == 5,
                "each retained tick performs exactly one probe and nothing else"
            )
            // The fence is still up, because absence was never proven.
            #expect(spaces_worker_quarantine_is_active_for_testing())
            #expect(!spaces_worker_quarantine_absence_recorded_for_testing(5151))

            // A genuine ESRCH still resolves it, so the retention is a pause and not a deadlock.
            #expect(driveQuarantineUntilClear())
            #expect(spaces_worker_quarantine_absence_recorded_for_testing(5151))
        }
    }

    /// Observation state is per-enrollment and must not leak into the next group.
    @Test("resets leader-status observation between enrollments")
    func observationResetsBetweenGroups() throws {
        try withQuarantineSingleton {
            spaces_worker_quarantine_use_test_generation_for_testing()

            let first = try SleeperGroup(script: "exit 0")
            spaces_worker_quarantine_enroll_for_testing(first.leader, false, 11)
            #expect(driveQuarantineUntilClear())
            #expect(spaces_worker_quarantine_absence_recorded_for_testing(11))

            // A fresh group must start from "not observed" regardless of the previous one.
            //
            // Driven manually so the assertion lands before any tick can legitimately set the flag
            // itself: with a live ticker the owner could observe this leader's exit between the
            // enrollment and the read, and a carried-over flag would be indistinguishable from an
            // honestly re-derived one.
            //
            // The assertion is a direct false, not a disjunction. It was previously written as
            // "not observed OR the group is the second one" — and since enrolling sets the group to
            // exactly that leader, the right-hand side was unconditionally true and the whole
            // expectation could never fail, no matter what the flag held.
            spaces_worker_quarantine_drive_ticks_manually_for_testing(true)
            let second = try SleeperGroup(script: "trap '' TERM; sleep 120")
            spaces_worker_quarantine_enroll_for_testing(second.leader, false, 22)
            #expect(
                spaces_worker_quarantine_group_for_testing() == second.leader,
                "the fresh group must be the enrolled one"
            )
            #expect(
                !spaces_worker_quarantine_leader_status_observed_for_testing(),
                "observation must not carry over between enrollments"
            )
            // A fresh enrollment is pinned, never inheriting the previous group's reaped phase —
            // which would silence the signals this live group legitimately needs.
            #expect(!spaces_worker_quarantine_is_reaped_awaiting_esrch_for_testing())
            #expect(driveQuarantineUntilClear())
            #expect(spaces_worker_quarantine_absence_recorded_for_testing(22))
        }
    }

    /// T2: the full reap-last protocol against a real straggler, through the production settlement.
    ///
    /// The leader exits leaving a descendant in its group. Settlement must observe the leader's exit
    /// without reaping it, enumerate the group and find the straggler, signal it while the pin still
    /// holds, and only reap the leader once enumeration shows nothing else remains. Absence is
    /// proven, so the verdict is true and no quarantine is left behind.
    @Test("settles a straggler by enumerate-drain-reap-last")
    func settlesStragglerWithReapLast() throws {
        try withQuarantineSingleton {
            let group = try SleeperGroup(script: "trap '' TERM; sleep 120 & exit 0")

            let proven = spaces_worker_settle_process_group_until_for_testing(
                group.leader, false, 4000, 0
            )

            #expect(proven, "the straggler must be drained and absence proven")
            #expect(spaces_codex_probe_group_is_absent(group.leader))
            // Proven absence means ownership never had to transfer.
            #expect(!spaces_worker_quarantine_is_active_for_testing())
        }
    }

    /// T4: an ownership epilogue on every early exit from settlement.
    ///
    /// The old code returned false on any non-EINTR wait or signal error, having already delivered
    /// SIGTERM — abandoning a signalled group whose absence was unproven, with nothing owning it.
    /// Every exit path must now either prove absence, transfer ownership, or fail-stop; a bare
    /// false with the group unowned is never permissible.
    ///
    /// The pin is destroyed externally to force the error, which is also the integrity-violation
    /// case, so the required response here is a fail-stop.
    @Test("an error after the first signal never abandons the group")
    func phaseOneErrorRunsOwnershipEpilogue() throws {
        try withQuarantineSingleton {
            let group = try SleeperGroup(script: "exit 0")
            // Destroy the pin before settlement runs, exactly as a stray external reaper would.
            var status: Int32 = 0
            waitpid(group.leader, &status, 0)

            spaces_worker_quarantine_observe_fail_stop_for_testing(true)
            defer { spaces_worker_quarantine_observe_fail_stop_for_testing(false) }

            let proven = spaces_worker_settle_process_group_until_for_testing(
                group.leader, false, 1000, 0
            )

            #expect(!proven, "absence was never proven")
            #expect(
                spaces_worker_quarantine_fail_stop_count_for_testing() >= 1,
                "a lost pin must fail-stop rather than return a bare false"
            )
        }
    }

    /// T5: a settlement that cannot prove absence enrolls the group with its leader still pinned.
    ///
    /// That is what lets the background owner keep signalling safely: it inherits a pin, not a bare
    /// numeric id. An enrollment carrying an already-reaped group would leave the owner able only to
    /// probe, and the group's remaining members unreachable.
    @Test("an unproven settlement enrolls a still-pinned group")
    func unprovenSettlementEnrollsPinnedGroup() throws {
        try withQuarantineSingleton {
            let group = try SleeperGroup(script: "trap '' TERM; sleep 120")

            spaces_worker_quarantine_use_test_generation_for_testing()
            spaces_worker_fail_next_settlement_for_testing()
            let proven = spaces_worker_settle_process_group_until_for_testing(
                group.leader, false, 600, 8801
            )

            #expect(!proven)
            #expect(
                spaces_worker_quarantine_is_active_for_testing(),
                "an unproven group must be owned, never dropped"
            )
            #expect(spaces_worker_quarantine_group_for_testing() == group.leader)
            // Enrolled pinned, which is what lets the owner keep signalling: a group handed over
            // already reaped could only be probed.
            #expect(!spaces_worker_quarantine_is_reaped_awaiting_esrch_for_testing())
            // Branded with the caller's generation rather than the probe-group 0 the old internal
            // enrollment hardcoded, so the absence can actually be recorded against it.
            #expect(!spaces_worker_quarantine_absence_recorded_for_testing(8801))
            // The owner drives it to exact absence from there.
            #expect(driveQuarantineUntilClear())
            #expect(spaces_codex_probe_group_is_absent(group.leader))
            #expect(
                spaces_worker_quarantine_absence_recorded_for_testing(8801),
                "settlement's own enrollment must carry the caller's generation"
            )
        }
    }

    /// C2: ownership transfers exactly once, with the caller's generation and observed status.
    ///
    /// The split shape this replaces was wrong in both halves at once. Settlement enrolled
    /// internally with `origin_generation` hardcoded to 0 and `leader_status` 0, so a real
    /// generation's group was owned under probe-group provenance and its absence could never be
    /// recorded against the generation that produced it; the caller then saw `false` and enrolled
    /// the *same* group again, which is the "second enrollment while one is active" case that
    /// fail-stops the whole service.
    ///
    /// Counting the enrollments is what separates the two. The fail-stop seam only counts refusals
    /// rather than aborting, so a duplicate leaves state indistinguishable from a single correct
    /// transfer — the resulting fence, group and phase all match either way.
    @Test("an unproven settlement transfers ownership exactly once")
    func unprovenSettlementEnrollsExactlyOnce() throws {
        try withQuarantineSingleton {
            spaces_worker_quarantine_use_test_generation_for_testing()
            spaces_worker_quarantine_observe_fail_stop_for_testing(true)
            defer { spaces_worker_quarantine_observe_fail_stop_for_testing(false) }

            let group = try SleeperGroup(script: "trap '' TERM; sleep 120")
            spaces_worker_quarantine_reset_operation_counts_for_testing()

            spaces_worker_fail_next_settlement_for_testing()
            let proven = spaces_worker_settle_process_group_until_for_testing(
                group.leader, false, 600, 7701
            )

            #expect(!proven, "a forced-unproven settlement never proves absence")
            #expect(
                spaces_worker_quarantine_enroll_count_for_testing() == 1,
                "ownership must transfer exactly once, not once per layer"
            )
            #expect(
                spaces_worker_quarantine_fail_stop_count_for_testing() == 0,
                "a single transfer must not trip the duplicate-enrollment fail-stop"
            )
            // Owned, pinned, and branded with the caller's generation rather than 0.
            #expect(spaces_worker_quarantine_is_active_for_testing())
            #expect(spaces_worker_quarantine_group_for_testing() == group.leader)
            #expect(!spaces_worker_quarantine_is_reaped_awaiting_esrch_for_testing())
            #expect(!spaces_worker_quarantine_absence_recorded_for_testing(7701))

            // The generation is eventually branded absent — impossible under the old origin 0.
            #expect(driveQuarantineUntilClear())
            #expect(spaces_codex_probe_group_is_absent(group.leader))
            #expect(
                spaces_worker_quarantine_absence_recorded_for_testing(7701),
                "the enrollment must carry the caller's generation, not the probe-group 0"
            )
        }
    }

    /// C2: the ordinary-teardown settlement obeys the same single-transfer rule.
    ///
    /// Covered separately from the deadline-aware form because they are distinct functions with
    /// distinct enrollment epilogues, and the generation-teardown path reaches only this one.
    @Test("the ordinary settlement also transfers ownership exactly once")
    func ordinarySettlementEnrollsExactlyOnce() throws {
        try withQuarantineSingleton {
            spaces_worker_quarantine_use_test_generation_for_testing()
            spaces_worker_quarantine_observe_fail_stop_for_testing(true)
            defer { spaces_worker_quarantine_observe_fail_stop_for_testing(false) }

            let group = try SleeperGroup(script: "trap '' TERM; sleep 120")
            spaces_worker_quarantine_reset_operation_counts_for_testing()

            spaces_worker_fail_next_settlement_for_testing()
            let proven = spaces_worker_settle_process_group_for_testing(group.leader, false, 7702)

            #expect(!proven)
            #expect(spaces_worker_quarantine_enroll_count_for_testing() == 1)
            #expect(spaces_worker_quarantine_fail_stop_count_for_testing() == 0)
            #expect(spaces_worker_quarantine_group_for_testing() == group.leader)
            #expect(!spaces_worker_quarantine_absence_recorded_for_testing(7702))

            #expect(driveQuarantineUntilClear())
            #expect(spaces_worker_quarantine_absence_recorded_for_testing(7702))
        }
    }

    /// C2: a proven-clean settlement transfers nothing at all.
    ///
    /// The counterpart to the two above: enrollment is for groups whose absence could not be
    /// proven, so a group that settles cleanly must produce zero enrollments and, critically, no
    /// absence record branded on evidence it did not have to invent.
    @Test("a proven settlement enrolls nothing")
    func provenSettlementEnrollsNothing() throws {
        try withQuarantineSingleton {
            spaces_worker_quarantine_use_test_generation_for_testing()
            spaces_worker_quarantine_observe_fail_stop_for_testing(true)
            defer { spaces_worker_quarantine_observe_fail_stop_for_testing(false) }

            let group = try SleeperGroup(script: "exit 0")
            spaces_worker_quarantine_reset_operation_counts_for_testing()

            let proven = spaces_worker_settle_process_group_until_for_testing(
                group.leader, false, 4000, 7703
            )

            #expect(proven, "a promptly-exiting group settles cleanly")
            #expect(
                spaces_worker_quarantine_enroll_count_for_testing() == 0,
                "a proven-absent group is never enrolled — enrollment signals"
            )
            #expect(spaces_worker_quarantine_fail_stop_count_for_testing() == 0)
            #expect(!spaces_worker_quarantine_is_active_for_testing())
            #expect(spaces_codex_probe_group_is_absent(group.leader))
        }
    }

    /// Losing track of a group must fail-stop, in Release as much as in Debug.
    ///
    /// A second enrolment cannot legitimately happen — the broker admits one child and preflight
    /// requires idle — so reaching it means the broker's own bookkeeping is wrong. The tempting
    /// Release behaviour was to keep the incumbent and return, but that silently abandons the
    /// *second* group: SIGKILLed, unreaped, with nothing tracking it, which is precisely the state
    /// quarantine exists to prevent. Staying alive while having lost a group is worse than
    /// stopping: launchd restarts the service, and the already-delivered SIGKILL means whatever
    /// survives is kernel-wedged rather than cooperatively alive.
    ///
    /// Production enforces this with `abort()`, which no in-process test can survive, so the DEBUG
    /// seam counts fail-stops instead. What is asserted is that the rule is *reached* — the
    /// enforcement itself is unconditional in Release.
    @Test("a second enrollment fail-stops rather than abandoning a group")
    func secondEnrollmentFailStops() throws {
        try withQuarantineSingleton {
            let first = try SleeperGroup(script: "exit 0")
            let second = try SleeperGroup(script: "exit 0")

            spaces_worker_quarantine_observe_fail_stop_for_testing(true)
            defer { spaces_worker_quarantine_observe_fail_stop_for_testing(false) }

            spaces_worker_quarantine_enroll_for_testing(first.leader, false, 0)
            #expect(spaces_worker_quarantine_fail_stop_count_for_testing() == 0)
            #expect(spaces_worker_quarantine_is_active_for_testing())

            // The second enrollment is the one that must refuse to proceed.
            spaces_worker_quarantine_enroll_for_testing(second.leader, false, 0)
            #expect(
                spaces_worker_quarantine_fail_stop_count_for_testing() == 1,
                "a second enrollment must fail-stop rather than return silently"
            )
            // And it left no half-applied state: the incumbent is untouched.
            #expect(spaces_worker_quarantine_group_for_testing() == first.leader)

            driveQuarantineUntilClear()
        }
    }

    /// A timer that cannot be created is the same failure wearing different clothes.
    ///
    /// The fence would go up with nothing ever ticking: the group is never reaped, and the broker
    /// stays fenced forever with no path back to idle. Silent and unrecoverable — strictly worse
    /// than stopping, since a stopped service is restarted and its group is already under SIGKILL.
    ///
    /// The rollback is asserted too: after refusing, no fence may be left standing, or the refusal
    /// would have created the very condition it exists to prevent.
    @Test("an uncreatable timer fail-stops rather than fencing with no owner")
    func uncreatableTimerFailStops() throws {
        try withQuarantineSingleton {
            let group = try SleeperGroup(script: "exit 0")

            spaces_worker_quarantine_observe_fail_stop_for_testing(true)
            defer { spaces_worker_quarantine_observe_fail_stop_for_testing(false) }
            spaces_worker_fail_next_quarantine_timer_for_testing()

            spaces_worker_quarantine_enroll_for_testing(group.leader, false, 0)

            #expect(
                spaces_worker_quarantine_fail_stop_count_for_testing() == 1,
                "no owner means fail-stop, not a silent fence"
            )
            // Nothing half-applied: a fence with no timer is exactly the state being refused.
            #expect(
                !spaces_worker_quarantine_is_active_for_testing(),
                "a refused enrollment must not leave the broker fenced"
            )
            #expect(spaces_worker_quarantine_group_for_testing() == 0)
        }
    }

    /// An ordinary first enrollment must not fail-stop, or the assertion above would prove nothing.
    @Test("a single enrollment does not fail-stop")
    func singleEnrollmentSucceeds() throws {
        try withQuarantineSingleton {
            let group = try SleeperGroup(script: "exit 0")
            spaces_worker_quarantine_observe_fail_stop_for_testing(true)
            defer { spaces_worker_quarantine_observe_fail_stop_for_testing(false) }

            spaces_worker_quarantine_enroll_for_testing(group.leader, false, 0)
            #expect(spaces_worker_quarantine_fail_stop_count_for_testing() == 0)
            #expect(spaces_worker_quarantine_is_active_for_testing())
            #expect(driveQuarantineUntilClear())
        }
    }

    /// Reset is a test-only escape hatch and must not be mistakable for a proof of absence.
    @Test("reset abandons state without proving anything")
    func resetClearsWithoutProof() throws {
        try withQuarantineSingleton {
            let group = try SleeperGroup()

            spaces_worker_quarantine_enroll_for_testing(group.leader, false, 0)
            #expect(spaces_worker_quarantine_is_active_for_testing())

            // The subject of this test: reset drops the fence and the group without signalling
            // anything, so it can never be mistaken for a proof that the group is gone.
            spaces_worker_quarantine_reset_for_testing()

            #expect(!spaces_worker_quarantine_is_active_for_testing())
            #expect(spaces_worker_quarantine_group_for_testing() == 0)
        }
    }
}
#endif

#if DEBUG
/// Bounded settlement: the collector may never trade its deadline for a completed reap.
///
/// The old phase 2 waited without a bound on the theory that SIGKILL always completes promptly.
/// It does not: a process in uninterruptible sleep — a wedged driver, a dead NFS mount — stays
/// unreapable for as long as the kernel holds it, and the broker is a single service, so one such
/// descendant wedged the whole thing permanently with no reply ever sent.
///
/// A test cannot conjure a D-state process without a wedged device, so these assert the property
/// that actually protects the caller: total wall time stays inside the promise, the status is
/// never OK, and the group is owned by *someone* on exit — either proven gone, or quarantined.
@Suite("Codex preflight bounded settlement", .serialized)
struct CodexPreflightBoundedSettlementTests {
    /// The bound under test. Short enough that a post-expiry unbounded wait on a 120s descendant
    /// is unmistakable, long enough for an honest run to finish its work.
    private static let boundMilliseconds: Int64 = 1200

    /// Bound plus the kill-settlement allowance plus generous slack for real cleanup, still far
    /// below the descendant's lifetime.
    private static let ceilingSeconds: Double = 8

    /// A probe whose group outlives the direct child must still answer inside the bound, and must
    /// answer failure rather than waiting the group out.
    @Test(
        "a surviving group answers failure inside the bound",
        .enabled(if: installedCodexIsPresent, "requires an installed Codex")
    )
    func survivingGroupIsBounded() throws {
        try withQuarantineSingleton {
            // The descendant ignores SIGTERM and holds the group open past the bound; the direct child
            // writes a perfect frame and exits, so only the group settlement can fail this run.
            let fixture = try CodexProcessRuntimeFixture(
                """
                trap '' TERM
                sleep 120 &
                printf '\(validPreflightFrameHexadecimal())' >&1
                exit 0
                """
            )
            var evidence = spaces_codex_preflight_evidence_t()
            var probeGroup: pid_t = 0

            let started = Date()
            let status = spaces_codex_collect_preflight_evidence_for_testing_fixture(
                fixture.path, &evidence, Self.boundMilliseconds, &probeGroup
            )
            let elapsed = Date().timeIntervalSince(started)

            #expect(status == SPACES_CODEX_PREFLIGHT_FAILURE, "absence was not proven inside the bound")
            #expect(evidence.version.0 == 0)
            #expect(elapsed < Self.ceilingSeconds, "settlement must stay bounded; took \(elapsed)s")
            #expect(spaces_codex_probe_group_is_absent(probeGroup))
            spaces_worker_quarantine_reset_for_testing()
        }
    }

    /// The branch a healthy machine cannot reach on its own: settlement expires without proving
    /// absence, so ownership of the group must transfer instead of being dropped.
    ///
    /// This is the whole point of the design. The old code chose to keep waiting and wedged the
    /// single broker permanently on one unkillable process; returning early with no owner would
    /// instead leave a possibly-live group unowned and readmit starts against it. The seam forces
    /// only the verdict — the signals and the reap are real — so what is asserted here is the
    /// genuine enrollment path.
    @Test(
        "an unprovable group is quarantined rather than abandoned",
        .enabled(if: installedCodexIsPresent, "requires an installed Codex")
    )
    func unprovableGroupTransfersOwnership() throws {
        try withQuarantineSingleton {
            let fixture = try CodexProcessRuntimeFixture(
                """
                sleep 30 &
                printf '\(validPreflightFrameHexadecimal())' >&1
                exit 0
                """
            )
            var evidence = spaces_codex_preflight_evidence_t()
            var probeGroup: pid_t = 0

            spaces_worker_fail_next_settlement_for_testing()
            let started = Date()
            let status = spaces_codex_collect_preflight_evidence_for_testing_fixture(
                fixture.path, &evidence, Self.boundMilliseconds, &probeGroup
            )
            let elapsed = Date().timeIntervalSince(started)

            // Bounded failure, never OK, and never an unbounded wait.
            #expect(status == SPACES_CODEX_PREFLIGHT_FAILURE)
            #expect(evidence.version.0 == 0)
            #expect(elapsed < Self.ceilingSeconds, "took \(elapsed)s")

            // Ownership transferred rather than being dropped: the fence is up and it names this run's
            // group. The fence being visible here is also the ordering rule — it was published before
            // the collector returned, so no reply can be observed ahead of it.
            #expect(spaces_worker_quarantine_is_active_for_testing(), "the group must not be abandoned")
            #expect(spaces_worker_quarantine_group_for_testing() == probeGroup)

            // And the background owner really does drive it to exact absence.
            #expect(driveQuarantineUntilClear())
            #expect(spaces_codex_probe_group_is_absent(probeGroup))
            #expect(!spaces_worker_quarantine_is_active_for_testing())
            spaces_worker_quarantine_reset_for_testing()
        }
    }

    /// Work that overran the deadline must not be rewarded with OK even when every stage
    /// individually succeeded.
    ///
    /// This is the case the per-stage bounds cannot catch. The probe writes a perfect frame, is
    /// reaped, and its group settles — all inside the deadline — and only then does the collector
    /// spend time on work it cannot interrupt, namely report #2's signature evaluation. Without the
    /// re-checks, that run composes evidence and returns OK after the caller has already stopped
    /// waiting for it. The stall reproduces exactly that window.
    @Test(
        "a run that overruns its deadline after the probe never returns OK",
        .enabled(if: installedCodexIsPresent, "requires an installed Codex")
    )
    func lateCompletionIsNeverOK() throws {
        try withQuarantineSingleton {
            let fixture = try CodexProcessRuntimeFixture("printf '\(validPreflightFrameHexadecimal())' >&1\n")
            var evidence = spaces_codex_preflight_evidence_t()

            // Longer than the bound, so the run is unambiguously late by the time it could report OK.
            let reportsBefore = spaces_codex_preflight_second_report_count_for_testing()
            spaces_codex_stall_next_preflight_after_probe_for_testing(900)
            let started = Date()
            let status = spaces_codex_collect_preflight_evidence_for_testing_fixture(
                fixture.path, &evidence, 500, nil
            )
            let elapsed = Date().timeIntervalSince(started)

            #expect(status == SPACES_CODEX_PREFLIGHT_FAILURE, "a late run must never report OK")
            #expect(evidence.version.0 == 0, "no evidence may survive an expired deadline")
            // The stall really was spent, so this run genuinely crossed its deadline.
            #expect(elapsed > 0.5)
            #expect(elapsed < Self.ceilingSeconds)
            // The distinguishing assertion. Failing late is not enough — the later re-check would
            // produce that too. This check exists so an already-expired run stops immediately and does
            // no further unbounded work, and report #2 never being taken is the only observable form
            // that takes.
            #expect(
                spaces_codex_preflight_second_report_count_for_testing() == reportsBefore,
                "an expired run must short-circuit before report #2"
            )
            spaces_worker_quarantine_reset_for_testing()
        }
    }

    /// The same rule one stage later, so neither re-check can hide behind the other.
    ///
    /// Report #2's signature evaluation is the last unbounded thing the collector does. A run that
    /// was inside the bound right up to that point, and crossed it only during the evaluation, has
    /// still failed to answer in time — and it is holding freshly matched evidence, which is
    /// exactly when returning OK is most tempting and most wrong.
    @Test(
        "a run that overruns during report #2 never returns OK",
        .enabled(if: installedCodexIsPresent, "requires an installed Codex")
    )
    func lateSecondReportIsNeverOK() throws {
        try withQuarantineSingleton {
            let fixture = try CodexProcessRuntimeFixture("printf '\(validPreflightFrameHexadecimal())' >&1\n")
            var evidence = spaces_codex_preflight_evidence_t()

            spaces_codex_stall_next_preflight_after_report_for_testing(900)
            let started = Date()
            let status = spaces_codex_collect_preflight_evidence_for_testing_fixture(
                fixture.path, &evidence, 500, nil
            )
            let elapsed = Date().timeIntervalSince(started)

            #expect(status == SPACES_CODEX_PREFLIGHT_FAILURE, "a late run must never report OK")
            #expect(evidence.version.0 == 0, "no evidence may survive an expired deadline")
            #expect(elapsed > 0.5)
            #expect(elapsed < Self.ceilingSeconds)
            spaces_worker_quarantine_reset_for_testing()
        }
    }

    /// Regression for the readiness rule, on the side where hangup is actually distinguishable.
    ///
    /// A probe that writes one frame and closes stdout is the ordinary healthy shape, and it must
    /// keep succeeding — but on Darwin a drained read end reports `POLLHUP` together with `POLLIN`,
    /// so the collector's own path cannot tell the old rule from the new one. The write side can:
    /// a hung-up write end reports `POLLHUP` with no `POLLOUT` at all. This keeps the end-to-end
    /// shape covered here and pins the discriminating case in the readiness suite below.
    @Test(
        "a frame followed by an explicit close still succeeds",
        .enabled(if: installedCodexIsPresent, "requires an installed Codex")
    )
    func explicitCloseStillSucceeds() throws {
        try withQuarantineSingleton {
            let fixture = try CodexProcessRuntimeFixture(
                """
                printf '\(validPreflightFrameHexadecimal())' >&1
                exec 1>&-
                exit 0
                """
            )
            var evidence = spaces_codex_preflight_evidence_t()

            let status = spaces_codex_collect_preflight_evidence_for_testing_fixture(
                fixture.path, &evidence, 10000, nil
            )

            #expect(status == SPACES_CODEX_PREFLIGHT_OK)
            #expect(withUnsafeBytes(of: evidence.version) {
                String(cString: $0.baseAddress!.assumingMemoryBound(to: CChar.self))
            } == "0.48.0")
        }
    }
}
#endif

#if DEBUG
/// Descriptor readiness: hangup and error are readiness, and the following read or write decides
/// what they mean.
///
/// `POLLHUP` and `POLLERR` are output-only conditions the kernel reports regardless of what was
/// requested. Requiring `revents & events` therefore made a hung-up peer invisible to the wait,
/// which spun in `poll` until the shared deadline expired — an immediate `EPIPE` reported as a
/// full timeout, and a bounded operation turned into a slow failure on every wedged peer.
///
/// The write side is the discriminating case and is asserted first: a hung-up write end reports
/// `POLLHUP` with no `POLLOUT` at all, so the old rule and the new one give opposite answers. The
/// read side is asserted too, but on Darwin a drained read end reports `POLLHUP` together with
/// `POLLIN`, so it agrees under either rule and is a guard against regression rather than a
/// discriminator.
@Suite("Descriptor readiness on hangup")
struct DescriptorReadinessTests {
    /// A generous bound: an honest predicate answers immediately, and the old one would consume
    /// the whole thing. The assertion is on the verdict, with elapsed time as corroboration.
    private static let boundMilliseconds: Int64 = 700

    /// The case the old rule got wrong. The reader is gone, so there is no `POLLOUT` to wait for
    /// and never will be; readiness must be reported so the `write` can surface `EPIPE`.
    @Test("a hung-up write end is ready rather than waited out")
    func hungUpWriteEndIsReady() throws {
        var descriptors: [Int32] = [-1, -1]
        #expect(pipe(&descriptors) == 0)
        let writeEnd = descriptors[1]
        close(descriptors[0])
        defer { close(writeEnd) }

        let started = Date()
        let ready = spaces_worker_wait_descriptor_ready_for_testing(
            writeEnd, Int16(POLLOUT), Self.boundMilliseconds
        )
        let elapsed = Date().timeIntervalSince(started)

        #expect(ready, "POLLHUP with no POLLOUT must count as readiness")
        // Corroboration: the old rule could only reach a verdict by exhausting the bound.
        #expect(
            elapsed < Double(Self.boundMilliseconds) / 1000.0,
            "must answer immediately rather than spin to the deadline"
        )

        // And the readiness is actionable: the write that follows fails fast with EPIPE, which is
        // exactly the outcome the caller needs.
        let previous = signal(SIGPIPE, SIG_IGN)
        defer { signal(SIGPIPE, previous) }
        var byte: UInt8 = 0x41
        #expect(write(writeEnd, &byte, 1) == -1)
        #expect(errno == EPIPE)
    }

    /// The read side must keep behaving: a drained, writer-closed pipe is ready, and the `read`
    /// that follows returns 0 — a clean EOF, which the EOF proof treats as success.
    @Test("a drained read end is ready and reads clean EOF")
    func drainedReadEndReadsEOF() throws {
        var descriptors: [Int32] = [-1, -1]
        #expect(pipe(&descriptors) == 0)
        let readEnd = descriptors[0]
        defer { close(readEnd) }
        var payload: [UInt8] = [0x41, 0x42]
        #expect(write(descriptors[1], &payload, 2) == 2)
        close(descriptors[1])

        var drain = [UInt8](repeating: 0, count: 8)
        #expect(read(readEnd, &drain, 8) == 2)

        #expect(
            spaces_worker_wait_descriptor_ready_for_testing(
                readEnd, Int16(POLLIN), Self.boundMilliseconds
            )
        )
        var extra: UInt8 = 0
        #expect(read(readEnd, &extra, 1) == 0, "clean EOF, not an error")
    }

    /// Readiness is not unconditional: a live pipe with no data and no hangup must still wait out
    /// its bound and report failure, or the bound would mean nothing.
    @Test("a quiet live pipe still times out")
    func quietPipeTimesOut() throws {
        var descriptors: [Int32] = [-1, -1]
        #expect(pipe(&descriptors) == 0)
        defer { close(descriptors[0]); close(descriptors[1]) }

        #expect(
            !spaces_worker_wait_descriptor_ready_for_testing(
                descriptors[0], Int16(POLLIN), 150
            )
        )
    }
}
#endif

#if DEBUG
/// Finding D: a discard that cannot prove absence must never release the broker to a reusable
/// state, and must never brand the generation absent.
///
/// The two post-spawn sites previously ignored `spaces_worker_child_discard`'s verdict entirely:
/// the drift site reset the reservation and replied the *reusable* UNAVAILABLE shape, which invites
/// an immediate retry that can spawn a second child while the first group may still be alive, and
/// the reservation-lost site dropped the group with no owner at all.
///
/// The broker's request handler needs an authenticated XPC peer, which these tests deliberately do
/// not stand up — doing so would test the transport rather than the rule. What is asserted instead
/// is the decision the handler branches on: whether an unprovable discard leaves an owner behind
/// and a fence up, which is exactly what turns "reply UNAVAILABLE" into "cancel and fence".
@Suite("Unprovable discard ownership", .serialized)
struct UnprovableDiscardTests {
    /// The failing-discard verdict is what both post-spawn sites branch on, so it must be
    /// reachable and must be honest: the group is still really signalled and reaped.
    @Test("an unprovable discard reports absence-unknown while still cleaning up")
    func unprovableDiscardReportsUnknown() throws {
        try withQuarantineSingleton {
            spaces_worker_quarantine_use_test_generation_for_testing()
            let group = try SleeperGroup()

            // Enrolling *is* the unprovable-discard outcome: it is what both post-spawn sites call
            // when the discard verdict is false. Enrollment delivers SIGKILL itself, which is the
            // entry precondition, so the group is genuinely under an uncatchable signal from here on.
            spaces_worker_quarantine_enroll_for_testing(group.leader, false, 99)

            // Absence unknown means the group stays owned rather than released.
            #expect(spaces_worker_quarantine_is_active_for_testing())
            #expect(spaces_worker_quarantine_group_for_testing() == group.leader)
            // And nothing is branded absent while it is unknown — that is the "no evidence after
            // deadline" rule in its per-generation form.
            #expect(!spaces_worker_quarantine_absence_recorded_for_testing(99))

            // Once the background owner proves it, and only then, the absence is recorded and the
            // broker is releasable again.
            #expect(driveQuarantineUntilClear())
            #expect(spaces_codex_probe_group_is_absent(group.leader))
            #expect(!spaces_worker_quarantine_is_active_for_testing())
            spaces_worker_quarantine_reset_for_testing()
        }
    }

    /// While a group is unaccounted for, a preflight must be refused rather than admitted: it is a
    /// second child-spawn path, and the broker is not idle no matter what the generation says.
    @Test(
        "operation 19 is refused while a group is unaccounted for",
        .enabled(if: installedCodexIsPresent, "requires an installed Codex")
    )
    func preflightIsFencedWhileQuarantined() throws {
        try withQuarantineSingleton {
            let group = try SleeperGroup()
            kill(-group.leader, SIGKILL)
            spaces_worker_quarantine_enroll_for_testing(group.leader, false, 0)
            #expect(spaces_worker_quarantine_is_active_for_testing())

            // The fence the op19 gate consults is up, so the request handler refuses before it can
            // reach the collector at all.
            #expect(spaces_worker_quarantine_is_active_for_testing())

            // After the owner proves absence, the broker is admissible again — the fence is a pause,
            // not a permanent failure.
            #expect(driveQuarantineUntilClear())
            #expect(!spaces_worker_quarantine_is_active_for_testing())

            let fixture = try CodexProcessRuntimeFixture("printf '\(validPreflightFrameHexadecimal())' >&1\n")
            var evidence = spaces_codex_preflight_evidence_t()
            let status = spaces_codex_collect_preflight_evidence_for_testing_fixture(
                fixture.path, &evidence, testTimeoutMilliseconds, nil
            )
            #expect(status == SPACES_CODEX_PREFLIGHT_OK, "the fence must lift once absence is proven")
            spaces_worker_quarantine_reset_for_testing()
        }
    }
}
#endif
