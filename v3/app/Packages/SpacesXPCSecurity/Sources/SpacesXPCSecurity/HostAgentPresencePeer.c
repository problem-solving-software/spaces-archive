#include "HostAgentPresencePeer.h"

#include <CommonCrypto/CommonDigest.h>
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <string.h>

/* Public LWCR dictionary equivalents documented by the macOS 26 SDK. */
enum { spaces_presence_developer_id_validation_category = 6 };
static const int64_t spaces_presence_valid_signed_flags = INT64_C(0x20000001);

static bool valid_text(const char *value) {
    return value && value[0] && strnlen(value, 129) <= 128;
}

bool spaces_copy_presence_peer_digest(
    xpc_object_t message, const char *expected_identifier, const char *expected_team,
    const uint8_t candidate_cdhash[20], uint8_t digest[32]
) {
    if (digest) memset(digest, 0, 32);
    if (!digest || !message || xpc_get_type(message) != XPC_TYPE_DICTIONARY ||
        !valid_text(expected_identifier) || !valid_text(expected_team) || !candidate_cdhash) return false;

    SecCodeRef provenance = NULL;
    if (SecCodeCreateWithXPCMessage(message, kSecCSDefaultFlags, &provenance) != errSecSuccess || !provenance) {
        if (provenance) CFRelease(provenance);
        return false;
    }
    CFRelease(provenance);

    xpc_object_t requirement = xpc_dictionary_create_empty();
    if (!requirement) return false;
    xpc_dictionary_set_string(requirement, "signing-identifier", expected_identifier);
    xpc_dictionary_set_string(requirement, "team-identifier", expected_team);
    xpc_dictionary_set_data(requirement, "cdhash", candidate_cdhash, 20);
    xpc_dictionary_set_int64(requirement, "validation-category",
        spaces_presence_developer_id_validation_category);
    xpc_object_t flags = xpc_dictionary_create_empty();
    if (!flags) { xpc_release(requirement); return false; }
    xpc_dictionary_set_int64(flags, "$flag-check", spaces_presence_valid_signed_flags);
    xpc_dictionary_set_value(requirement, "code-signing-flags", flags);
    xpc_release(flags);
    xpc_peer_requirement_t peer_requirement =
        xpc_peer_requirement_create_lwcr(requirement, NULL);
    xpc_release(requirement);
    if (!peer_requirement) return false;
    bool matched = xpc_peer_requirement_match_received_message(peer_requirement, message, NULL);
    xpc_release(peer_requirement);
    if (!matched) return false;

    CC_SHA256_CTX context;
    CC_SHA256_Init(&context);
    const uint8_t zero = 0;
    CC_SHA256_Update(&context, expected_identifier, (CC_LONG)strlen(expected_identifier));
    CC_SHA256_Update(&context, &zero, 1);
    CC_SHA256_Update(&context, expected_team, (CC_LONG)strlen(expected_team));
    CC_SHA256_Update(&context, &zero, 1);
    CC_SHA256_Update(&context, candidate_cdhash, 20);
    CC_SHA256_Final(digest, &context);
    return true;
}
