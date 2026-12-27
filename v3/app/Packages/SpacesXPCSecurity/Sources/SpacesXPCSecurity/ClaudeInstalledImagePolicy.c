#include "ClaudeInstalledImagePolicy.h"

#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <mach-o/loader.h>
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static const char *spaces_claude_code_executable =
    "/opt/homebrew/Caskroom/claude-code/2.1.236/claude";
static const char *spaces_claude_code_version = "2.1.236";
static const char *spaces_claude_code_identifier = "com.anthropic.claude-code";
static const char *spaces_claude_code_team = "TEAM000001";
static const char *spaces_claude_code_requirement =
    "anchor apple generic and identifier \"com.anthropic.claude-code\" "
    "and certificate 1[field.1.2.840.113635.100.6.2.6] exists "
    "and certificate leaf[field.1.2.840.113635.100.6.1.13] exists "
    "and certificate leaf[subject.OU] = \"TEAM000001\"";
static const uint8_t spaces_claude_code_cdhash[20] = {
    0x7e, 0x19, 0x6c, 0x96, 0x2f, 0xe4, 0xfb, 0x0c, 0xd7, 0x0b,
    0x2d, 0xff, 0x52, 0x7a, 0x64, 0xad, 0x61, 0x4c, 0xe0, 0x05
};
static const char *spaces_claude_code_full_cdhash_sha256 =
    "7e196c962fe4fb0cd70b2dff527a64ad614ce005892f9e954b610d76f3ef258d";

extern const CFStringRef kSecCodeInfoCdHashesFull;

SecRequirementRef spaces_claude_code_copy_requirement(void) {
    CFStringRef text = CFStringCreateWithCString(
        kCFAllocatorDefault, spaces_claude_code_requirement, kCFStringEncodingUTF8);
    SecRequirementRef requirement = NULL;
    if (text != NULL) {
        if (SecRequirementCreateWithString(
                text, kSecCSDefaultFlags, &requirement) != errSecSuccess) {
            requirement = NULL;
        }
        CFRelease(text);
    }
    return requirement;
}

static bool spaces_claude_ancestor_is_safe(
    const struct stat *status, uid_t euid, bool member_of_admin
) {
    if (status == NULL || !S_ISDIR(status->st_mode)
        || (status->st_mode & 002) != 0
        || (status->st_uid != 0 && status->st_uid != euid)
        || (status->st_mode & 06000) != 0) return false;
    return (status->st_mode & 020) == 0
        || (status->st_uid == euid && status->st_gid == 80 && member_of_admin);
}

static bool spaces_claude_leaf_is_safe(
    uid_t owner, gid_t group, uint32_t mode, uint64_t link_count,
    bool regular, bool executable
) {
    (void)group;
    return regular && executable && link_count == 1
        && (owner == 0 || owner == geteuid())
        && (mode & 0022) == 0 && (mode & 06000) == 0;
}

static bool spaces_claude_member_of_admin(void) {
    int count = getgroups(0, NULL);
    if (getegid() == 80) return true;
    if (count < 0) return false;
    gid_t *groups = calloc((size_t)count + 1, sizeof(*groups));
    if (groups == NULL) return false;
    bool member = getgroups(count, groups) >= 0;
    if (member) {
        member = false;
        for (int index = 0; index < count; index += 1) {
            if (groups[index] == 80) { member = true; break; }
        }
    }
    free(groups);
    return member;
}

static bool spaces_claude_status_matches(
    const struct stat *left, const struct stat *right
) {
    return left != NULL && right != NULL
        && left->st_dev == right->st_dev && left->st_ino == right->st_ino
        && left->st_mode == right->st_mode && left->st_uid == right->st_uid
        && left->st_gid == right->st_gid && left->st_nlink == right->st_nlink
        && left->st_size == right->st_size
        && left->st_mtimespec.tv_sec == right->st_mtimespec.tv_sec
        && left->st_mtimespec.tv_nsec == right->st_mtimespec.tv_nsec;
}

static bool spaces_claude_open_retained_leaf(
    const char *root_path, const char *relative_path, bool require_system_root,
    int *retained_descriptor, struct stat *retained_status
) {
    if (root_path == NULL || relative_path == NULL || relative_path[0] == '\0'
        || retained_descriptor == NULL || retained_status == NULL) return false;
    *retained_descriptor = -1;
    char *copy = strdup(relative_path);
    if (copy == NULL) return false;
    bool member = spaces_claude_member_of_admin();
    int parent = open(root_path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    struct stat root;
    bool valid = parent >= 0 && fstat(parent, &root) == 0
        && (!require_system_root || (root.st_uid == 0 && root.st_gid == 0))
        && spaces_claude_ancestor_is_safe(&root, geteuid(), member)
        && spaces_installed_fd_has_no_extended_acl(parent);
    char *cursor = NULL;
    char *component = valid ? strtok_r(copy, "/", &cursor) : NULL;
    while (valid && component != NULL) {
        char *next = strtok_r(NULL, "/", &cursor);
        struct stat path_status;
        valid = component[0] != '\0' && strcmp(component, ".") != 0
            && strcmp(component, "..") != 0
            && fstatat(parent, component, &path_status, AT_SYMLINK_NOFOLLOW) == 0;
        if (valid && next == NULL) {
            valid = spaces_claude_leaf_is_safe(
                path_status.st_uid, path_status.st_gid, path_status.st_mode,
                path_status.st_nlink, S_ISREG(path_status.st_mode),
                (path_status.st_mode & 0111) != 0);
            int leaf = valid ? openat(parent, component,
                O_RDONLY | O_CLOEXEC | O_NOFOLLOW) : -1;
            struct stat descriptor_status;
            valid = leaf >= 0 && fstat(leaf, &descriptor_status) == 0
                && spaces_claude_status_matches(&descriptor_status, &path_status)
                && spaces_installed_fd_has_no_extended_acl(leaf);
            if (valid) {
                *retained_descriptor = leaf;
                *retained_status = descriptor_status;
            } else if (leaf >= 0) close(leaf);
            component = next;
            break;
        }
        valid = valid && spaces_claude_ancestor_is_safe(
            &path_status, geteuid(), member);
        int child = valid ? openat(parent, component,
            O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW) : -1;
        if (valid) {
            struct stat descriptor_status;
            valid = child >= 0 && fstat(child, &descriptor_status) == 0
                && spaces_claude_status_matches(&descriptor_status, &path_status)
                && spaces_installed_fd_has_no_extended_acl(child);
        }
        if (child >= 0) { close(parent); parent = child; }
        component = next;
    }
    if (parent >= 0) close(parent);
    free(copy);
    return valid && component == NULL && *retained_descriptor >= 0;
}

static bool spaces_claude_architecture_is_arm64_only(int descriptor) {
    struct mach_header_64 header;
    return pread(descriptor, &header, sizeof(header), 0) == (ssize_t)sizeof(header)
        && header.magic == MH_MAGIC_64 && header.cputype == CPU_TYPE_ARM64;
}

static bool spaces_claude_copy_report(
    SecStaticCodeRef code, spaces_codex_executable_report_t *report
) {
    CFDictionaryRef information = NULL;
    if (SecCodeCopySigningInformation(code, kSecCSSigningInformation, &information)
        != errSecSuccess || information == NULL) return false;
    CFStringRef identifier = CFDictionaryGetValue(information, kSecCodeInfoIdentifier);
    CFStringRef team = CFDictionaryGetValue(information, kSecCodeInfoTeamIdentifier);
    CFDataRef cdhash = CFDictionaryGetValue(information, kSecCodeInfoUnique);
    CFNumberRef flags = CFDictionaryGetValue(information, kSecCodeInfoFlags);
    uint32_t status_flags = 0;
    bool copied = identifier != NULL && team != NULL && cdhash != NULL && flags != NULL
        && CFGetTypeID(identifier) == CFStringGetTypeID()
        && CFGetTypeID(team) == CFStringGetTypeID()
        && CFGetTypeID(cdhash) == CFDataGetTypeID()
        && CFGetTypeID(flags) == CFNumberGetTypeID()
        && CFStringGetCString(identifier, report->identifier, sizeof(report->identifier), kCFStringEncodingUTF8)
        && CFStringGetCString(team, report->team, sizeof(report->team), kCFStringEncodingUTF8)
        && CFDataGetLength(cdhash) == 20
        && CFNumberGetValue(flags, kCFNumberSInt32Type, &status_flags)
        && (status_flags & 0x10000) != 0
        && spaces_claude_code_signing_hashes_match(
            information, spaces_claude_code_cdhash);
    if (copied) {
        CFDataGetBytes(cdhash, CFRangeMake(0, 20), report->cdhash);
        report->cdhash_length = 20; report->hardened_runtime = true;
    }
    CFRelease(information);
    return copied && strcmp(report->identifier, spaces_claude_code_identifier) == 0
        && strcmp(report->team, spaces_claude_code_team) == 0;
}

bool spaces_claude_code_signing_hashes_match(
    CFDictionaryRef information, const uint8_t expected_cdhash[20]
) {
    if (information == NULL || expected_cdhash == NULL) return false;
    CFDataRef truncated = CFDictionaryGetValue(information, kSecCodeInfoUnique);
    CFTypeRef full_hashes = CFDictionaryGetValue(information, kSecCodeInfoCdHashesFull);
    if (truncated == NULL || CFGetTypeID(truncated) != CFDataGetTypeID()
        || CFDataGetLength(truncated) != 20
        || memcmp(CFDataGetBytePtr(truncated), expected_cdhash, 20) != 0
        || full_hashes == NULL) return false;
    static const char hex[] = "0123456789abcdef";
    CFTypeRef candidates[1] = { NULL };
    CFIndex candidate_count = 0;
    if (CFGetTypeID(full_hashes) == CFArrayGetTypeID()) {
        candidate_count = CFArrayGetCount((CFArrayRef)full_hashes);
    } else if (CFGetTypeID(full_hashes) == CFDictionaryGetTypeID()) {
        int32_t sha256_algorithm = 2;
        CFNumberRef key = CFNumberCreate(
            kCFAllocatorDefault, kCFNumberSInt32Type, &sha256_algorithm);
        if (key != NULL) {
            candidates[0] = CFDictionaryGetValue((CFDictionaryRef)full_hashes, key);
            candidate_count = candidates[0] == NULL ? 0 : 1;
            CFRelease(key);
        }
    } else return false;
    for (CFIndex index = 0; index < candidate_count; index += 1) {
        CFTypeRef value = CFGetTypeID(full_hashes) == CFArrayGetTypeID()
            ? CFArrayGetValueAtIndex((CFArrayRef)full_hashes, index) : candidates[index];
        if (value == NULL || CFGetTypeID(value) != CFDataGetTypeID()
            || CFDataGetLength((CFDataRef)value) != 32) continue;
        const uint8_t *bytes = CFDataGetBytePtr((CFDataRef)value);
        char observed[64];
        for (size_t byte = 0; byte < 32; byte += 1) {
            observed[byte * 2] = hex[bytes[byte] >> 4];
            observed[byte * 2 + 1] = hex[bytes[byte] & 0x0f];
        }
        if (memcmp(observed, spaces_claude_code_full_cdhash_sha256,
                   sizeof(observed)) == 0) return true;
    }
    return false;
}

bool spaces_claude_code_installed_image_validate(spaces_codex_executable_report_t *report) {
    spaces_codex_executable_report_t discarded;
    spaces_codex_executable_report_t *out = report == NULL ? &discarded : report;
    memset(out, 0, sizeof(*out));
    struct stat before;
    int descriptor = -1;
    if (strcmp(spaces_claude_code_version, "2.1.236") != 0
        || !spaces_claude_open_retained_leaf(
            "/", spaces_claude_code_executable + 1, true, &descriptor, &before)
        || !spaces_claude_architecture_is_arm64_only(descriptor)
        || !spaces_claude_leaf_is_safe(before.st_uid, before.st_gid, before.st_mode,
                                       before.st_nlink, true, (before.st_mode & 0111) != 0)
        || !spaces_installed_fd_has_no_extended_acl(descriptor)) goto fail;
    CFURLRef url = CFURLCreateFromFileSystemRepresentation(
        kCFAllocatorDefault, (const UInt8 *)spaces_claude_code_executable,
        (CFIndex)strlen(spaces_claude_code_executable), false);
    SecStaticCodeRef code = NULL;
    SecRequirementRef requirement = spaces_claude_code_copy_requirement();
    OSStatus result = url == NULL ? errSecParam : SecStaticCodeCreateWithPath(url, kSecCSDefaultFlags, &code);
    if (url != NULL) CFRelease(url);
    if (result != errSecSuccess || code == NULL || requirement == NULL
        || SecStaticCodeCheckValidity(code,
            kSecCSStrictValidate | kSecCSCheckAllArchitectures, requirement) != errSecSuccess
        || !spaces_claude_copy_report(code, out)) goto fail;
    CFRelease(requirement); requirement = NULL; CFRelease(code); code = NULL;
    struct stat after;
    struct stat current;
    bool stable = fstat(descriptor, &after) == 0 && S_ISREG(after.st_mode)
        && spaces_claude_status_matches(&after, &before)
        && spaces_installed_fd_has_no_extended_acl(descriptor)
        && lstat(spaces_claude_code_executable, &current) == 0
        && spaces_claude_status_matches(&current, &after)
        && after.st_mtimespec.tv_nsec >= 0 && after.st_mtimespec.tv_nsec < 1000000000;
    if (!stable) goto fail;
    strlcpy(out->path, spaces_claude_code_executable, sizeof(out->path));
    out->device = after.st_dev; out->inode = after.st_ino; out->size = after.st_size;
    out->modification_seconds = after.st_mtimespec.tv_sec;
    out->modification_nanoseconds = after.st_mtimespec.tv_nsec;
    close(descriptor); return true;
fail:
    if (requirement != NULL) CFRelease(requirement);
    if (code != NULL) CFRelease(code);
    if (descriptor >= 0) close(descriptor);
    memset(out, 0, sizeof(*out)); return false;
}

#if DEBUG
bool spaces_claude_installation_ancestor_policy_for_testing(
    uid_t owner, gid_t group, uint32_t mode, uid_t euid, bool member_of_admin
) {
    struct stat status = { .st_mode = S_IFDIR | (mode & 07777),
        .st_uid = owner, .st_gid = group };
    return spaces_claude_ancestor_is_safe(&status, euid, member_of_admin);
}

bool spaces_claude_installation_leaf_policy_for_testing(
    uid_t owner, gid_t group, uint32_t mode, uint64_t link_count,
    bool regular, bool executable
) {
    return spaces_claude_leaf_is_safe(owner, group, mode, link_count, regular, executable);
}

bool spaces_claude_installed_namespace_for_testing(
    const char *root_path, spaces_claude_validation_phase_hook_t phase_hook,
    void *hook_context
) {
    if (root_path == NULL) return false;
    const char *relative = "opt/homebrew/Caskroom/claude-code/2.1.236/claude";
    char path[PATH_MAX] = {0};
    int written = snprintf(path, sizeof(path), "%s/%s", root_path, relative);
    struct stat before;
    int descriptor = -1;
    if (written <= 0 || (size_t)written >= sizeof(path)
        || !spaces_claude_open_retained_leaf(
            root_path, relative, false, &descriptor, &before)) return false;
    if (phase_hook != NULL) phase_hook(hook_context);
    struct stat after;
    struct stat path_status;
    bool valid = fstat(descriptor, &after) == 0
        && spaces_claude_status_matches(&after, &before)
        && spaces_installed_fd_has_no_extended_acl(descriptor)
        && lstat(path, &path_status) == 0
        && spaces_claude_status_matches(&path_status, &after);
    close(descriptor);
    return valid;
}

bool spaces_claude_signing_hashes_match_for_testing(
    const uint8_t *truncated_cdhash, size_t truncated_length,
    const uint8_t *full_cdhash, size_t full_length
) {
    if (truncated_cdhash == NULL || full_cdhash == NULL
        || truncated_length > LONG_MAX || full_length > LONG_MAX) return false;
    CFDataRef truncated = CFDataCreate(
        kCFAllocatorDefault, truncated_cdhash, (CFIndex)truncated_length);
    CFDataRef full = CFDataCreate(
        kCFAllocatorDefault, full_cdhash, (CFIndex)full_length);
    const void *full_values[] = { full };
    CFArrayRef full_hashes = full == NULL ? NULL : CFArrayCreate(
        kCFAllocatorDefault, full_values, 1, &kCFTypeArrayCallBacks);
    const void *keys[] = { kSecCodeInfoUnique, kSecCodeInfoCdHashesFull };
    const void *values[] = { truncated, full_hashes };
    CFDictionaryRef information = truncated == NULL || full_hashes == NULL ? NULL
        : CFDictionaryCreate(kCFAllocatorDefault, keys, values, 2,
            &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    bool matches = spaces_claude_code_signing_hashes_match(
        information, spaces_claude_code_cdhash);
    if (information != NULL) CFRelease(information);
    if (full_hashes != NULL) CFRelease(full_hashes);
    if (full != NULL) CFRelease(full);
    if (truncated != NULL) CFRelease(truncated);
    return matches;
}
#endif
