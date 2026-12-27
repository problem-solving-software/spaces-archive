#ifndef SPACES_AUTHENTICATED_PEER_H
#define SPACES_AUTHENTICATED_PEER_H
#include <stdbool.h>
#include <stdint.h>
#include <xpc/xpc.h>
#ifdef __cplusplus
extern "C" {
#endif

// Resolve the actual sender of a received XPC dictionary, never a PID or request-authored identity.
// Expected identity is listener-owned configuration; production callers require a signed team.
// Empty team preserves the existing ad-hoc diagnostic listener contract only.
// On refusal the output is zeroed. Does not grant user presence or authorize an operation.
bool spaces_copy_authenticated_peer_digest(
    xpc_object_t message, const char *expected_identifier,
    const char *expected_team, uint8_t digest[32]);
// Connected AF_UNIX peer, authenticated exclusively through its kernel audit token.
// Requires a nonempty signed team and current euid. Outputs are zeroed on refusal.
// The caller must compare the digest to its admitted bundle and bind PID + version to live custody.
// This is identity evidence only, not enrollment admission, user presence, or URL authorization.
bool spaces_copy_authenticated_socket_peer_digest(
    int descriptor, const char *expected_identifier, const char *expected_team,
    uint8_t digest[32], pid_t *peer_pid, int *peer_pid_version);
// Verify a caller-selected local code file with Apple Developer ID trust and exact
// identity/team, producing the same digest used for live peers. The caller owns
// bundle/path admission; this does not prove a live peer or grant any authority.
bool spaces_copy_verified_code_file_digest(
    const char *path, const char *expected_identifier,
    const char *expected_team, uint8_t digest[32]);
#ifdef __cplusplus
}
#endif
#endif
