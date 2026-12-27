#include "worker-spawn-image.h"
#include "worker-spawn-claude-code.h"
#include "worker-claude-installed-image-policy.h"
#include "worker-installed-image-policy.h"

#include <Security/Security.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* This module exists because of one gap that cannot be closed from TypeScript.
 * Validating a file on disk and then execing it is a time-of-check/time-of-use
 * race: between the check and the first instruction, the path can be swapped,
 * the file replaced, or a different image loaded. The only way to close that
 * gap is to hold the child between posix_spawn and its first instruction and
 * ask the kernel what image it actually loaded. */

/* Authority is deliberately absent. There is no generic spawn, caller-supplied
 * argv, caller-supplied environment, or path authority: the path argument is an
 * untrusted hint that must equal a compiled-in canonical path, and argv is fixed.
 * A caller can start only one of the two compiled-in provider images. The returned
 * handle is opaque, not a pid: JavaScript never learns a number it could signal. */

#ifndef SPACES_WORKER_SPAWN_TEST_SEAM
#define SPACES_WORKER_SPAWN_TEST_SEAM 0
#endif
#ifndef SPACES_WORKER_SPAWN_FAIL_LIVE_VALIDATION
#define SPACES_WORKER_SPAWN_FAIL_LIVE_VALIDATION 0
#endif
#if SPACES_WORKER_SPAWN_TEST_SEAM && defined(SPACES_WORKER_SPAWN_TEST_EXECUTABLE)
#define SPACES_CODEX_EXECUTABLE SPACES_WORKER_SPAWN_TEST_EXECUTABLE
#else
#define SPACES_CODEX_EXECUTABLE "/Applications/ChatGPT.app/Contents/Resources/codex"
#endif

extern const CFStringRef kSecCodeInfoCdHashesFull;
static const char codex_requirement[] =
    "anchor apple generic and identifier \"codex\" "
    "and certificate 1[field.1.2.840.113635.100.6.2.6] exists "
    "and certificate leaf[field.1.2.840.113635.100.6.1.13] exists "
    "and certificate leaf[subject.OU] = \"TEAM000000\"";

static bool codex_home_safe(const char *home) {
    if (!spaces_worker_path_has_no_symlink_components(home) || strcmp(home, "/") == 0) return false;
    struct stat status;
    if (lstat(home, &status) != 0 || !S_ISDIR(status.st_mode)
        || (status.st_mode & 0022) != 0 || status.st_uid != geteuid()) return false;
    char child[4096];
    int written = snprintf(child, sizeof(child), "%s/.codex", home);
    return written > 0 && written < (int)sizeof(child)
        && spaces_worker_path_has_no_symlink_components(child)
        && lstat(child, &status) == 0 && S_ISDIR(status.st_mode)
        && (status.st_mode & 0022) == 0 && status.st_uid == geteuid();
}

static spaces_spawn_image_descriptor_t codex_image = {
    SPACES_CODEX_EXECUTABLE, codex_requirement, "codex", "TEAM000000",
    NULL, NULL, false, codex_home_safe
};
static spaces_spawn_image_descriptor_t claude_image;

const spaces_spawn_image_descriptor_t *spaces_spawn_codex_image(void) { return &codex_image; }
const spaces_spawn_image_descriptor_t *spaces_spawn_claude_code_image(void) {
    claude_image = (spaces_spawn_image_descriptor_t) {
        spaces_spawn_claude_code_executable(), spaces_spawn_claude_code_requirement(),
        spaces_spawn_claude_code_identifier(), spaces_spawn_claude_code_team(),
        spaces_spawn_claude_code_pinned_cdhash(), spaces_spawn_claude_code_full_cdhash(),
        true, spaces_spawn_claude_code_provider_home_is_safe
    };
    return &claude_image;
}

static bool copy_cdhash(CFDictionaryRef information, uint8_t destination[20]) {
    CFDataRef value = CFDictionaryGetValue(information, kSecCodeInfoUnique);
    if (value == NULL || CFGetTypeID(value) != CFDataGetTypeID() || CFDataGetLength(value) != 20) return false;
    CFDataGetBytes(value, CFRangeMake(0, 20), destination);
    return true;
}

static bool is_hardened(CFDictionaryRef information) {
    CFNumberRef value = CFDictionaryGetValue(information, kSecCodeInfoFlags);
    uint32_t flags = 0;
    return value != NULL && CFGetTypeID(value) == CFNumberGetTypeID()
        && CFNumberGetValue(value, kCFNumberSInt32Type, &flags)
        && (flags & kSecCodeSignatureRuntime) != 0;
}

static bool identity_matches(
    const spaces_spawn_image_descriptor_t *image, CFDictionaryRef information
) {
#if SPACES_WORKER_SPAWN_TEST_SEAM
    (void)image; (void)information; return true;
#else
    CFStringRef identifier = CFDictionaryGetValue(information, kSecCodeInfoIdentifier);
    CFStringRef team = CFDictionaryGetValue(information, kSecCodeInfoTeamIdentifier);
    if (identifier == NULL || team == NULL || CFGetTypeID(identifier) != CFStringGetTypeID()
        || CFGetTypeID(team) != CFStringGetTypeID()) return false;
    CFStringRef expected_identifier = CFStringCreateWithCString(
        kCFAllocatorDefault, image->identifier, kCFStringEncodingUTF8);
    CFStringRef expected_team = CFStringCreateWithCString(
        kCFAllocatorDefault, image->team, kCFStringEncodingUTF8);
    bool matches = expected_identifier != NULL && expected_team != NULL
        && CFStringCompare(identifier, expected_identifier, 0) == kCFCompareEqualTo
        && CFStringCompare(team, expected_team, 0) == kCFCompareEqualTo;
    if (expected_identifier != NULL) CFRelease(expected_identifier);
    if (expected_team != NULL) CFRelease(expected_team);
    return matches;
#endif
}

static bool stat_matches(
    const spaces_spawn_image_descriptor_t *image, const struct stat *status,
    const spaces_spawn_identity_t *identity
) {
    if (!S_ISREG(status->st_mode) || status->st_nlink != 1
        || (status->st_mode & 0022) != 0 || (status->st_mode & 0111) == 0) return false;
#if !SPACES_WORKER_SPAWN_TEST_SEAM
    if (image->claude_code) {
        if (status->st_uid != 0 && status->st_uid != geteuid()) return false;
    } else if (status->st_uid != 0) {
        if (geteuid() != 502 || status->st_uid != 501 || status->st_gid != 80
            || (status->st_mode & 07777) != 0755) return false;
    }
#endif
    return (uint64_t)status->st_dev == identity->device
        && (uint64_t)status->st_ino == identity->inode
        && (uint64_t)status->st_size == identity->size
        && (uint64_t)status->st_mtimespec.tv_sec == identity->modification_seconds
        && (uint64_t)status->st_mtimespec.tv_nsec == identity->modification_nanoseconds;
}

static bool full_hash_matches(
    const spaces_spawn_image_descriptor_t *image, CFDictionaryRef information
) {
    if (image->pinned_full_cdhash == NULL) return true;
    CFTypeRef hashes = CFDictionaryGetValue(information, kSecCodeInfoCdHashesFull);
    if (hashes == NULL || CFGetTypeID(hashes) != CFDictionaryGetTypeID()) return false;
    int32_t algorithm = 2;
    CFNumberRef key = CFNumberCreate(kCFAllocatorDefault, kCFNumberSInt32Type, &algorithm);
    CFTypeRef value = key == NULL ? NULL : CFDictionaryGetValue((CFDictionaryRef)hashes, key);
    if (key != NULL) CFRelease(key);
    if (value == NULL || CFGetTypeID(value) != CFDataGetTypeID() || CFDataGetLength(value) != 32) return false;
    static const char hex[] = "0123456789abcdef";
    char observed[64];
    const uint8_t *bytes = CFDataGetBytePtr((CFDataRef)value);
    for (size_t index = 0; index < 32; index += 1) {
        observed[index * 2] = hex[bytes[index] >> 4]; observed[index * 2 + 1] = hex[bytes[index] & 15];
    }
    return memcmp(observed, image->pinned_full_cdhash, 64) == 0;
}

static bool signing_info_matches(
    const spaces_spawn_image_descriptor_t *image, CFDictionaryRef information,
    const spaces_spawn_identity_t *identity, bool live
) {
    uint8_t observed[20];
    bool hardened = is_hardened(information);
#if SPACES_WORKER_SPAWN_TEST_SEAM
    hardened = true;
#endif
    bool matches = identity_matches(image, information) && copy_cdhash(information, observed)
        && memcmp(observed, identity->cdhash, 20) == 0;
    if (image->claude_code) {
        matches = matches && hardened;
#if !SPACES_WORKER_SPAWN_TEST_SEAM
        matches = matches && full_hash_matches(image, information)
            && memcmp(observed, image->pinned_cdhash, 20) == 0;
#endif
    } else if (live) matches = matches && hardened;
    return matches;
}

static SecRequirementRef copy_requirement(const char *text) {
    CFStringRef value = CFStringCreateWithCString(kCFAllocatorDefault, text, kCFStringEncodingUTF8);
    SecRequirementRef requirement = NULL;
    if (value != NULL) {
        if (SecRequirementCreateWithString(value, kSecCSDefaultFlags, &requirement) != errSecSuccess) requirement = NULL;
        CFRelease(value);
    }
    return requirement;
}

static bool arm64_only(CFURLRef url) {
    CFArrayRef architectures = CFBundleCopyExecutableArchitecturesForURL(url);
    if (architectures == NULL || CFArrayGetCount(architectures) != 1) {
        if (architectures != NULL) CFRelease(architectures); return false;
    }
    CFNumberRef expected = CFNumberCreate(kCFAllocatorDefault, kCFNumberIntType,
        &(int){kCFBundleExecutableArchitectureARM64});
    bool matches = expected != NULL
        && CFEqual(CFArrayGetValueAtIndex(architectures, 0), expected);
    if (expected != NULL) CFRelease(expected); CFRelease(architectures); return matches;
}

bool spaces_spawn_file_facts_match(
    const spaces_spawn_image_descriptor_t *image, const spaces_spawn_identity_t *identity,
    int retained_fd, const struct stat *retained_status
) {
    struct stat status;
    if (!spaces_worker_path_has_no_symlink_components(image->executable)
        || lstat(image->executable, &status) != 0 || !stat_matches(image, &status, identity)) return false;
    if (image->claude_code) {
        // The seal must describe the retained descriptor itself, not only the pathname it
        // was resolved from: an ancestor swap between the two lstats would otherwise let a
        // byte-identical copy satisfy the path while the admitted descriptor stayed silent.
        struct stat held;
        if (fstat(retained_fd, &held) != 0 || !stat_matches(image, &held, identity)) return false;
        return spaces_worker_claude_code_retained_leaf_matches(
            image->executable, retained_fd, retained_status);
    }
#if !SPACES_WORKER_SPAWN_TEST_SEAM
    return spaces_worker_installed_image_namespace_is_safe(image->executable);
#else
    return true;
#endif
}

bool spaces_spawn_static_image_is_sealed(
    const spaces_spawn_image_descriptor_t *image, const spaces_spawn_identity_t *identity,
    int *retained_fd, struct stat *retained_status
) {
#if !SPACES_WORKER_SPAWN_TEST_SEAM
    if (!image->claude_code
        && !spaces_worker_installed_image_namespace_is_safe(image->executable)) return false;
#endif
    if (image->claude_code) {
        if (!spaces_worker_claude_code_installed_image_namespace_is_safe(
                image->executable, retained_fd, retained_status)) return false;
    }
    if (!spaces_spawn_file_facts_match(image, identity, *retained_fd, retained_status)) return false;
    CFURLRef url = CFURLCreateFromFileSystemRepresentation(kCFAllocatorDefault,
        (const UInt8 *)image->executable, (CFIndex)strlen(image->executable), false);
    if (url == NULL || (image->claude_code && !arm64_only(url))) { if (url != NULL) CFRelease(url); return false; }
    SecStaticCodeRef code = NULL;
    OSStatus result = SecStaticCodeCreateWithPath(url, kSecCSDefaultFlags, &code); CFRelease(url);
    if (result != errSecSuccess || code == NULL) return false;
#if !SPACES_WORKER_SPAWN_TEST_SEAM
    SecRequirementRef requirement = copy_requirement(image->requirement);
    result = requirement == NULL ? errSecParam : SecStaticCodeCheckValidity(
        code, kSecCSStrictValidate | kSecCSCheckAllArchitectures, requirement);
    if (requirement != NULL) CFRelease(requirement);
#else
    result = SecStaticCodeCheckValidity(code, kSecCSDefaultFlags, NULL);
#endif
    CFDictionaryRef information = NULL;
    bool sealed = result == errSecSuccess && SecCodeCopySigningInformation(code,
        kSecCSSigningInformation | kSecCSRequirementInformation, &information) == errSecSuccess
        && information != NULL && signing_info_matches(image, information, identity, false);
    if (information != NULL) CFRelease(information); CFRelease(code);
    return sealed && spaces_spawn_file_facts_match(image, identity, *retained_fd, retained_status);
}

bool spaces_spawn_live_image_is_sealed(
    const spaces_spawn_image_descriptor_t *image, pid_t pid, const spaces_spawn_identity_t *identity
) {
#if SPACES_WORKER_SPAWN_FAIL_LIVE_VALIDATION
    (void)image; (void)pid; (void)identity; return false;
#else
    CFNumberRef number = CFNumberCreate(kCFAllocatorDefault, kCFNumberIntType, &(int){pid});
    const void *keys[] = { kSecGuestAttributePid }; const void *values[] = { number };
    CFDictionaryRef attributes = number == NULL ? NULL : CFDictionaryCreate(kCFAllocatorDefault,
        keys, values, 1, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    if (number != NULL) CFRelease(number); if (attributes == NULL) return false;
    SecCodeRef guest = NULL;
    OSStatus result = SecCodeCopyGuestWithAttributes(NULL, attributes, kSecCSDefaultFlags, &guest);
    CFRelease(attributes); if (result != errSecSuccess || guest == NULL) return false;
#if !SPACES_WORKER_SPAWN_TEST_SEAM
    SecRequirementRef requirement = copy_requirement(image->requirement);
    result = requirement == NULL ? errSecParam : SecCodeCheckValidity(guest, kSecCSDefaultFlags, requirement);
    if (requirement != NULL) CFRelease(requirement);
#else
    result = SecCodeCheckValidity(guest, kSecCSDefaultFlags, NULL);
#endif
    CFDictionaryRef information = NULL;
    bool sealed = result == errSecSuccess && SecCodeCopySigningInformation((SecStaticCodeRef)guest,
        kSecCSSigningInformation | kSecCSRequirementInformation | kSecCSDynamicInformation,
        &information) == errSecSuccess && information != NULL
        && signing_info_matches(image, information, identity, true);
    if (information != NULL) CFRelease(information); CFRelease(guest); return sealed;
#endif
}
