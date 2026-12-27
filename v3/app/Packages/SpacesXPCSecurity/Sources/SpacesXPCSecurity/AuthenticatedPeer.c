#include "include/SpacesAuthenticatedPeer.h"
#include <CommonCrypto/CommonDigest.h>
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <string.h>
#include <os/log.h>
#include <bsm/libbsm.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

static bool copy_code_digest(SecCodeRef code, const char *expected_identifier,
                             const char *expected_team, uint8_t digest[32]);
static bool copy_information_digest(CFDictionaryRef info, const char *expected_identifier,
                                    const char *expected_team, uint8_t digest[32]);

bool spaces_copy_verified_code_file_digest(
    const char *path, const char *identifier, const char *team, uint8_t digest[32]
) {
    if (!digest) return false;
    memset(digest, 0, 32);
    if (!path || path[0] != '/' || !identifier || !identifier[0] || !team || !team[0] ||
        strnlen(path, 4097) > 4096 || strnlen(identifier, 129) > 128 || strnlen(team, 129) > 128) return false;
    CFURLRef url = CFURLCreateFromFileSystemRepresentation(NULL, (const UInt8 *)path, strlen(path), false);
    SecStaticCodeRef code = NULL; SecRequirementRef requirement = NULL; CFDictionaryRef info = NULL;
    // Trust is independent of the identifier/team comparison performed below.
    bool ok = url && SecStaticCodeCreateWithPath(url, kSecCSDefaultFlags, &code) == errSecSuccess &&
        SecRequirementCreateWithString(CFSTR("anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"),
            kSecCSDefaultFlags, &requirement) == errSecSuccess &&
        SecStaticCodeCheckValidity(code, kSecCSStrictValidate, requirement) == errSecSuccess &&
        SecCodeCopySigningInformation(code, kSecCSSigningInformation, &info) == errSecSuccess &&
        copy_information_digest(info, identifier, team, digest);
    if (info) CFRelease(info);
    if (requirement) CFRelease(requirement);
    if (code) CFRelease(code);
    if (url) CFRelease(url);
    return ok;
}

bool spaces_copy_authenticated_peer_digest(
    xpc_object_t message, const char *expected_identifier,
    const char *expected_team, uint8_t digest[32]
) {
    if (!digest) return false;
    memset(digest, 0, 32);
    if (!message || xpc_get_type(message) != XPC_TYPE_DICTIONARY ||
        !expected_identifier || !expected_identifier[0] || !expected_team ||
        strnlen(expected_identifier, 129) > 128 || strnlen(expected_team, 129) > 128) return false;
    SecCodeRef code = NULL;
    // Public Security API binds SecCode to the received message's audit token. Locally
    // manufactured dictionaries have no associated connection and must fail this lookup.
    OSStatus status = SecCodeCreateWithXPCMessage(message, kSecCSDefaultFlags, &code);
    if (status != errSecSuccess || !code) {
        os_log_error(OS_LOG_DEFAULT, "Spaces peer verification: message code unavailable (%{public}d)", (int)status);
        return false;
    }
    bool ok = copy_code_digest(code, expected_identifier, expected_team, digest);
    CFRelease(code); return ok;
}

bool spaces_copy_authenticated_socket_peer_digest(
    int descriptor, const char *expected_identifier, const char *expected_team,
    uint8_t digest[32], pid_t *peer_pid, int *peer_pid_version
) {
    if (digest) memset(digest, 0, 32);
    if (peer_pid) *peer_pid = 0;
    if (peer_pid_version) *peer_pid_version = 0;
    if (!digest || !peer_pid || !peer_pid_version || descriptor < 0 ||
        !expected_identifier || !expected_identifier[0] || !expected_team || !expected_team[0] ||
        strnlen(expected_identifier, 129) > 128 || strnlen(expected_team, 129) > 128) return false;
    audit_token_t token = {0}; socklen_t size = sizeof(token);
    if (getsockopt(descriptor, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &size) != 0 ||
        size != sizeof(token) || audit_token_to_euid(token) != geteuid()) return false;
    pid_t pid = audit_token_to_pid(token); int version = audit_token_to_pidversion(token);
    if (pid <= 0 || version <= 0) return false;
    CFDataRef data = CFDataCreate(NULL, (const UInt8 *)&token, sizeof(token));
    if (!data) return false;
    const void *keys[] = {kSecGuestAttributeAudit}; const void *values[] = {data};
    CFDictionaryRef attributes = CFDictionaryCreate(NULL, keys, values, 1,
        &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    SecCodeRef code = NULL;
    OSStatus status = attributes ? SecCodeCopyGuestWithAttributes(NULL, attributes,
        kSecCSDefaultFlags, &code) : errSecAllocate;
    if (attributes) CFRelease(attributes); CFRelease(data);
    bool ok = status == errSecSuccess && code &&
        copy_code_digest(code, expected_identifier, expected_team, digest);
    if (code) CFRelease(code);
    if (ok) { *peer_pid = pid; *peer_pid_version = version; }
    return ok;
}

static bool copy_code_digest(SecCodeRef code, const char *expected_identifier,
                             const char *expected_team, uint8_t digest[32]) {
    CFDictionaryRef info = NULL;
    // Dynamic SecCode validation rejects static-code-only architecture flags.
    // Default flags still validate the audit-token-bound process and its host chain.
    OSStatus status = SecCodeCheckValidity(code, kSecCSDefaultFlags, NULL);
    if (status != errSecSuccess) {
        os_log_error(OS_LOG_DEFAULT, "Spaces peer verification: dynamic validity failed (%{public}d)", (int)status);
        return false;
    }
    status = SecCodeCopySigningInformation(code, kSecCSSigningInformation, &info);
    if (status != errSecSuccess) os_log_error(OS_LOG_DEFAULT, "Spaces peer verification: signing information failed (%{public}d)", (int)status);
    bool ok = status == errSecSuccess && info &&
        copy_information_digest(info, expected_identifier, expected_team, digest);
    if (info) CFRelease(info);
    return ok;
}

static bool copy_information_digest(CFDictionaryRef info, const char *expected_identifier,
                                    const char *expected_team, uint8_t digest[32]) {
    bool ok = false;
    if (info) {
        CFTypeRef identifier = CFDictionaryGetValue(info, kSecCodeInfoIdentifier);
        CFTypeRef team = CFDictionaryGetValue(info, kSecCodeInfoTeamIdentifier);
        CFTypeRef cdhash = CFDictionaryGetValue(info, kSecCodeInfoUnique);
        char identifier_text[129] = {0};
        char team_text[129] = {0};
        ok = identifier && CFGetTypeID(identifier) == CFStringGetTypeID()
            && CFStringGetCString((CFStringRef)identifier, identifier_text, sizeof(identifier_text), kCFStringEncodingUTF8)
            && strcmp(identifier_text, expected_identifier) == 0
            && (!team || (CFGetTypeID(team) == CFStringGetTypeID()
                && CFStringGetCString((CFStringRef)team, team_text, sizeof(team_text), kCFStringEncodingUTF8)))
            && strcmp(team_text, expected_team) == 0
            && cdhash && CFGetTypeID(cdhash) == CFDataGetTypeID()
            && CFDataGetLength((CFDataRef)cdhash) == 20;
        if (ok) {
            CC_SHA256_CTX sha;
            CC_SHA256_Init(&sha);
            const uint8_t zero = 0;
            CC_SHA256_Update(&sha, identifier_text, (CC_LONG)strlen(identifier_text));
            CC_SHA256_Update(&sha, &zero, 1);
            CC_SHA256_Update(&sha, team_text, (CC_LONG)strlen(team_text));
            CC_SHA256_Update(&sha, &zero, 1);
            CC_SHA256_Update(&sha, CFDataGetBytePtr((CFDataRef)cdhash), 20);
            CC_SHA256_Final(digest, &sha);
        }
    }
    return ok;
}
