import Darwin
import SpacesXPCSecurity
import XCTest

final class EnrollmentAuthorizationURLTests: XCTestCase {
    func testClaudeBrowserAuthorizationURLBoundariesAndSharedLexicalRules() {
        for port in [1, 54321, 65535] {
            let callback = "http://localhost:\(port)/callback"
            let encoded = callback.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed)!
            XCTAssertTrue(valid("https://claude.com/cai/oauth/authorize?redirect_uri=\(encoded)&state=synthetic-state"))
        }
        for callback in [
            "https://platform.claude.com/oauth/code/callback", "http://localhost/callback",
            "http://localhost:0/callback", "http://localhost:01/callback",
            "http://localhost:65536/callback", "http://127.0.0.1:54321/callback",
            "http://localhost.evil.test:54321/callback", "http://user@localhost:54321/callback",
            "https://localhost:54321/callback", "http://localhost:54321/callback/",
            "http://localhost:54321/callback?x=1", "http://localhost:54321/callback#fragment",
            "http://LOCALHOST:54321/callback",
        ] {
            let encoded = callback.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed)!
            XCTAssertFalse(valid("https://claude.com/cai/oauth/authorize?redirect_uri=\(encoded)&state=synthetic-state"), callback)
        }
        let accepted = "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Fcallback&state=synthetic-state"
        XCTAssertTrue(valid(accepted + "&state=a%26redirect_uri%3Dbad"))
        XCTAssertTrue(valid(accepted + "&state=%23"))
        for rejected in [
            "https://claude.com/cai/oauth/authorize",
            "https://claude.com/cai/oauth/authorize?state=synthetic-state",
            accepted + "&redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Fcallback",
            accepted + "#fragment",
            accepted.replacingOccurrences(of: "cai/oauth/authorize", with: "cai%2Foauth%2Fauthorize"),
            accepted.replacingOccurrences(of: "%3A", with: "%3a"),
            accepted.replacingOccurrences(of: "localhost", with: "%6Cocalhost"),
            accepted.replacingOccurrences(of: "http%3A", with: "http%253A"),
            accepted + "&state=%00",
        ] {
            XCTAssertFalse(valid(rejected), rejected)
        }
    }

    func testCodexValidatorRemainsClosedAndNullSafe() {
        XCTAssertFalse(spaces_codex_authorization_url_valid(nil, 0))
        XCTAssertTrue(validCodex("https://auth.openai.com/authorize?state=ok"))
        XCTAssertFalse(validCodex("https://auth.openai.com/%2e%2e/authorize"))
    }

    private func valid(_ value: String) -> Bool {
        value.withCString { spaces_claude_browser_authorization_url_valid(
            UnsafeRawPointer($0).assumingMemoryBound(to: UInt8.self), strlen($0)
        ) }
    }

    private func validCodex(_ value: String) -> Bool {
        value.withCString { spaces_codex_authorization_url_valid(
            UnsafeRawPointer($0).assumingMemoryBound(to: UInt8.self), strlen($0)
        ) }
    }
}
