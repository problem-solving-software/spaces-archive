import Darwin
import Foundation
import SpacesXPCSecurity
import Testing

func installedCodexLiveProfilePaths(home: String) -> (
    providerHome: String, temporaryDirectory: String
) {
    let profile = "\(home)/Library/Application Support/Spaces/ProviderState/Codex/default-v1"
    return (profile, "\(profile)/tmp")
}

/// End-to-end cleanup requires both the admitted image and the already-existing live profile.
/// This probe only reads the exact effective-user paths; it never creates or repairs ambient state.
let installedCodexCleanupIsReady: Bool = {
    guard spaces_codex_executable_is_safe_for_spawn() else { return false }
    var record = passwd()
    var result: UnsafeMutablePointer<passwd>?
    var buffer = [CChar](repeating: 0, count: 16_384)
    guard getpwuid_r(geteuid(), &record, &buffer, buffer.count, &result) == 0,
          let homePointer = result?.pointee.pw_dir else { return false }
    let home = String(cString: homePointer)
    let paths = installedCodexLiveProfilePaths(home: home)
    return paths.providerHome.withCString { providerHome in
        paths.temporaryDirectory.withCString { temporaryDirectory in
            spaces_validate_codex_live_provider_profile_layout(
                providerHome, temporaryDirectory
            ) == EX_OK
        }
    }
}()

@Test("composes the exact live provider profile paths")
func installedCodexLiveProfilePathComposition() {
    let paths = installedCodexLiveProfilePaths(home: "/Users/example")
    #expect(
        paths.providerHome
            == "/Users/example/Library/Application Support/Spaces/ProviderState/Codex/default-v1"
    )
    #expect(
        paths.temporaryDirectory
            == "/Users/example/Library/Application Support/Spaces/ProviderState/Codex/default-v1/tmp"
    )
}
