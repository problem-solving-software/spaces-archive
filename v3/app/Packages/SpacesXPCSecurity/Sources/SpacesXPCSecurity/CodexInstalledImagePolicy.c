#include "CodexInstalledImagePolicy.h"
#include "CodexGatekeeperAssessment.h"
#include "CodexOwnerChainPolicy.h"

#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>
#include <sys/acl.h>
#include <sys/stat.h>
#include <unistd.h>

static const char *spaces_codex_executable =
    "/Applications/ChatGPT.app/Contents/Resources/codex";
static const char *spaces_codex_bundle = "/Applications/ChatGPT.app";
static const char *spaces_codex_leaf_requirement =
    "anchor apple generic and identifier \"codex\" "
    "and certificate 1[field.1.2.840.113635.100.6.2.6] exists "
    "and certificate leaf[field.1.2.840.113635.100.6.1.13] exists "
    "and certificate leaf[subject.OU] = \"TEAM000000\"";
static const char *spaces_codex_bundle_requirement =
    "anchor apple generic and identifier \"com.openai.codex\" "
    "and certificate 1[field.1.2.840.113635.100.6.2.6] exists "
    "and certificate leaf[field.1.2.840.113635.100.6.1.13] exists "
    "and certificate leaf[subject.OU] = \"TEAM000000\"";
bool spaces_installed_path_has_no_symlink_components(const char *path) {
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

bool spaces_installed_fd_has_no_extended_acl(int descriptor) {
    errno = 0;
    acl_t acl = acl_get_fd_np(descriptor, ACL_TYPE_EXTENDED);
    if (acl == NULL) return errno == ENOENT;
    acl_entry_t entry = NULL;
    errno = 0;
    int result = acl_get_entry(acl, ACL_FIRST_ENTRY, &entry);
    int saved_errno = errno;
    acl_free(acl);
    return result == -1 && saved_errno == EINVAL;
}

bool spaces_installed_path_has_no_extended_acl(const char *path) {
    int descriptor = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (descriptor < 0) return false;
    bool valid = spaces_installed_fd_has_no_extended_acl(descriptor);
    close(descriptor);
    return valid;
}

/* Walks the fixed bundle with descriptor-relative no-follow operations. */
static bool spaces_codex_ancestor_policy(
    uid_t *bundle_uid, gid_t *bundle_gid
) {
    const char *path = spaces_codex_executable;
    char *copy = strdup(path + 1);
    if (copy == NULL) return false;
    int parent = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    struct stat root_status;
    bool valid = parent >= 0
        && fstat(parent, &root_status) == 0
        && S_ISDIR(root_status.st_mode)
        && root_status.st_uid == 0 && root_status.st_gid == 0
        && (root_status.st_mode & 0022) == 0
        && spaces_installed_fd_has_no_extended_acl(parent);
    char *cursor = NULL;
    char *component = valid ? strtok_r(copy, "/", &cursor) : NULL;
    spaces_codex_owner_chain_state_t owner_state = {0};
    bool at_filesystem_root = true;
    while (valid && component != NULL) {
        char *next = strtok_r(NULL, "/", &cursor);
        if (next == NULL) break; /* the leaf is checked by the fd predicate */
        struct stat path_status;
        /* `/Applications` is identified by its position, never by a basename elsewhere. */
        bool applications = at_filesystem_root
            && strcmp(component, "Applications") == 0;
        bool bundle = strcmp(component, "ChatGPT.app") == 0;
        if (fstatat(parent, component, &path_status, AT_SYMLINK_NOFOLLOW) != 0
            || !spaces_codex_owner_chain_accept_component(
                &path_status, applications, bundle, geteuid(), &owner_state
            )
            || !spaces_installed_fd_has_no_extended_acl(parent)) {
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
        struct stat descriptor_status;
        valid = fstat(child, &descriptor_status) == 0
            && descriptor_status.st_dev == path_status.st_dev
            && descriptor_status.st_ino == path_status.st_ino
            && descriptor_status.st_mode == path_status.st_mode
            && descriptor_status.st_uid == path_status.st_uid
            && descriptor_status.st_gid == path_status.st_gid
            && descriptor_status.st_nlink == path_status.st_nlink
            && spaces_installed_fd_has_no_extended_acl(child);
        if (valid && bundle) {
            if (bundle_uid != NULL) *bundle_uid = owner_state.owner;
            if (bundle_gid != NULL) *bundle_gid = owner_state.group;
        }
        close(parent);
        parent = child;
        at_filesystem_root = false;
        component = next;
    }
    if (parent >= 0) close(parent);
    free(copy);
    return valid && component != NULL;
}

static bool spaces_codex_copy_string(
    CFStringRef value, char *destination, size_t capacity
) {
    return value != NULL && CFGetTypeID(value) == CFStringGetTypeID()
        && CFStringGetCString(value, destination, (CFIndex)capacity,
                              kCFStringEncodingUTF8)
        && destination[0] != '\0';
}

static bool spaces_codex_copy_signing_evidence(
    SecStaticCodeRef code, spaces_codex_executable_report_t *report
) {
    CFDictionaryRef information = NULL;
    if (SecCodeCopySigningInformation(
            code, kSecCSSigningInformation | kSecCSRequirementInformation,
            &information
        ) != errSecSuccess || information == NULL) return false;
    bool copied = spaces_codex_copy_string(
            CFDictionaryGetValue(information, kSecCodeInfoIdentifier),
            report->identifier, sizeof(report->identifier)
        ) && spaces_codex_copy_string(
            CFDictionaryGetValue(information, kSecCodeInfoTeamIdentifier),
            report->team, sizeof(report->team)
        );
    if (copied) {
        CFNumberRef flags = CFDictionaryGetValue(information, kSecCodeInfoFlags);
        uint32_t status_flags = 0;
        copied = flags != NULL && CFGetTypeID(flags) == CFNumberGetTypeID()
            && CFNumberGetValue(flags, kCFNumberSInt32Type, &status_flags);
        report->hardened_runtime = copied
            && (status_flags & kSecCodeSignatureRuntime) != 0;
    }
    if (copied) {
        CFDataRef cdhash = CFDictionaryGetValue(information, kSecCodeInfoUnique);
        copied = cdhash != NULL && CFGetTypeID(cdhash) == CFDataGetTypeID()
            && CFDataGetLength(cdhash) == SPACES_CODEX_REPORT_CDHASH_LENGTH;
        if (copied) {
            CFDataGetBytes(cdhash, CFRangeMake(0, SPACES_CODEX_REPORT_CDHASH_LENGTH),
                           report->cdhash);
            report->cdhash_length = SPACES_CODEX_REPORT_CDHASH_LENGTH;
        }
    }
    CFRelease(information);
    return copied && report->hardened_runtime;
}

static bool spaces_codex_requirement_passes(
    const char *path, const char *requirement_text, bool outer_bundle,
    bool require_stapled_ticket, bool require_runtime
) {
    CFURLRef url = CFURLCreateFromFileSystemRepresentation(
        kCFAllocatorDefault, (const UInt8 *)path, (CFIndex)strlen(path),
        outer_bundle
    );
    if (url == NULL) return false;
    SecStaticCodeRef code = NULL;
    OSStatus result = SecStaticCodeCreateWithPath(url, kSecCSDefaultFlags, &code);
    CFRelease(url);
    if (result != errSecSuccess || code == NULL) return false;
    CFStringRef text = CFStringCreateWithCString(
        kCFAllocatorDefault, requirement_text, kCFStringEncodingUTF8
    );
    SecRequirementRef requirement = NULL;
    result = text == NULL ? errSecAllocate
        : SecRequirementCreateWithString(text, kSecCSDefaultFlags, &requirement);
    if (text != NULL) CFRelease(text);
    if (result == errSecSuccess && requirement != NULL) {
        SecCSFlags flags = kSecCSStrictValidate | kSecCSCheckAllArchitectures;
        if (outer_bundle) flags |= kSecCSCheckNestedCode;
        CFErrorRef assessment_error = NULL;
        result = SecStaticCodeCheckValidityWithErrors(
            code, flags, requirement, &assessment_error
        );
        if (assessment_error != NULL) CFRelease(assessment_error);
        if (result == errSecSuccess && require_runtime) {
            CFDictionaryRef information = NULL;
            CFNumberRef signing_flags = NULL;
            uint32_t status_flags = 0;
            if (SecCodeCopySigningInformation(
                    code, kSecCSSigningInformation, &information
                ) != errSecSuccess || information == NULL
                || (signing_flags = CFDictionaryGetValue(
                    information, kSecCodeInfoFlags
                )) == NULL
                || CFGetTypeID(signing_flags) != CFNumberGetTypeID()
                || !CFNumberGetValue(
                    signing_flags, kCFNumberSInt32Type, &status_flags
                ) || (status_flags & kSecCodeSignatureRuntime) == 0) {
                result = errSecCSUnsigned;
            }
            if (information != NULL) CFRelease(information);
        }

    }
    bool ticket = false;
    if (outer_bundle && require_stapled_ticket && result == errSecSuccess) {
        CFDictionaryRef info = NULL;
        if (SecCodeCopySigningInformation(
                code, kSecCSSigningInformation | kSecCSContentInformation, &info
            ) == errSecSuccess && info != NULL) {
            CFTypeRef value = CFDictionaryGetValue(
                info, kSecCodeInfoStapledNotarizationTicket
            );
            ticket = value != NULL && CFGetTypeID(value) == CFDataGetTypeID()
                && CFDataGetLength((CFDataRef)value) > 0;
            CFRelease(info);
        }
        /* No public API proves staple provenance separately from assessment. */
        if (!ticket) result = errSecCSUnsigned;
    }
    if (requirement != NULL) CFRelease(requirement);
    CFRelease(code);
    return result == errSecSuccess;
}

static bool spaces_codex_copy_leaf_report(
    spaces_codex_executable_report_t *report
) {
    CFURLRef url = CFURLCreateFromFileSystemRepresentation(
        kCFAllocatorDefault, (const UInt8 *)spaces_codex_executable,
        (CFIndex)strlen(spaces_codex_executable), false
    );
    if (url == NULL) return false;
    SecStaticCodeRef code = NULL;
    OSStatus result = SecStaticCodeCreateWithPath(url, kSecCSDefaultFlags, &code);
    CFRelease(url);
    if (result != errSecSuccess || code == NULL) return false;
    bool copied = spaces_codex_copy_signing_evidence(code, report);
    CFRelease(code);
    return copied;
}

static bool spaces_codex_leaf_fd_policy(
    uid_t bundle_uid, gid_t bundle_gid,
    struct stat *final_status, int *retained_descriptor
) {
    struct stat path_status;
    bool root_leaf_safe = false;
    bool non_root_leaf_safe = false;
    if (lstat(spaces_codex_executable, &path_status) != 0
        || !S_ISREG(path_status.st_mode)
        || path_status.st_uid != bundle_uid || path_status.st_gid != bundle_gid
        || path_status.st_nlink != 1 || (path_status.st_mode & 0022) != 0
        || (path_status.st_mode & 0111) == 0
        || !spaces_installed_path_has_no_extended_acl(spaces_codex_executable)) return false;
    root_leaf_safe = path_status.st_uid == 0;
    non_root_leaf_safe = geteuid() == 502 && geteuid() != path_status.st_uid
        && path_status.st_uid == 501 && path_status.st_gid == 80
        && (path_status.st_mode & 07777) == 0755;
    if (!root_leaf_safe && !non_root_leaf_safe) return false;
    int descriptor = open(
        spaces_codex_executable, O_RDONLY | O_CLOEXEC | O_NOFOLLOW
    );
    if (descriptor < 0) return false;
    struct stat descriptor_status;
    bool valid = fstat(descriptor, &descriptor_status) == 0
        && descriptor_status.st_dev == path_status.st_dev
        && descriptor_status.st_ino == path_status.st_ino
        && descriptor_status.st_mode == path_status.st_mode
        && descriptor_status.st_uid == path_status.st_uid
        && descriptor_status.st_gid == path_status.st_gid
        && descriptor_status.st_nlink == path_status.st_nlink
        && spaces_installed_fd_has_no_extended_acl(descriptor);
    struct stat revalidated_path;
    valid = valid && lstat(spaces_codex_executable, &revalidated_path) == 0
        && revalidated_path.st_dev == descriptor_status.st_dev
        && revalidated_path.st_ino == descriptor_status.st_ino
        && revalidated_path.st_mode == descriptor_status.st_mode
        && revalidated_path.st_uid == descriptor_status.st_uid
        && revalidated_path.st_gid == descriptor_status.st_gid
        && revalidated_path.st_nlink == descriptor_status.st_nlink;
    if (valid && final_status != NULL) *final_status = descriptor_status;
    if (valid && retained_descriptor != NULL) {
        *retained_descriptor = descriptor;
        return true;
    }
    close(descriptor);
    return valid;
}

#if DEBUG
bool spaces_codex_fixed_namespace_is_safe_for_testing(void) {
    uid_t bundle_uid = (uid_t)-1;
    gid_t bundle_gid = (gid_t)-1;
    struct stat leaf_status;
    int leaf_descriptor = -1;
    bool valid = spaces_codex_ancestor_policy(&bundle_uid, &bundle_gid)
        && spaces_codex_leaf_fd_policy(
            bundle_uid, bundle_gid, &leaf_status, &leaf_descriptor
        );
    if (leaf_descriptor >= 0) close(leaf_descriptor);
    return valid;
}
#endif

static bool spaces_codex_installed_image_validate_impl(
    spaces_codex_executable_report_t *report,
    bool debug_fixture
) {
    spaces_codex_executable_report_t discarded;
    spaces_codex_executable_report_t *out = report == NULL ? &discarded : report;
    memset(out, 0, sizeof(*out));
    if (strcmp(spaces_codex_bundle, "/Applications/ChatGPT.app") != 0
        || !spaces_installed_path_has_no_symlink_components(spaces_codex_bundle)
        || !spaces_installed_path_has_no_symlink_components(spaces_codex_executable)) return false;
    uid_t bundle_uid = (uid_t)-1;
    gid_t bundle_gid = (gid_t)-1;
    struct stat leaf_status;
    int leaf_descriptor = -1;
    if (!spaces_codex_ancestor_policy(&bundle_uid, &bundle_gid)) goto fail;
    if (!spaces_codex_leaf_fd_policy(
            bundle_uid, bundle_gid, &leaf_status, &leaf_descriptor
        )) goto fail;
    if (!spaces_codex_requirement_passes(
            spaces_codex_bundle, spaces_codex_bundle_requirement, true,
            !debug_fixture, true
        )) goto fail;
    /* DEBUG's user-owned fixture seam bypasses only production admission gates. */
    if (!debug_fixture && !spaces_codex_gatekeeper_assessment(spaces_codex_bundle)) goto fail;
    if (!spaces_codex_requirement_passes(
            spaces_codex_executable, spaces_codex_leaf_requirement, false, true, true
        )) goto fail;
    if (!spaces_codex_copy_leaf_report(out)) goto fail;
    if (strlcpy(out->path, spaces_codex_executable, sizeof(out->path))
        >= sizeof(out->path)) {
        goto fail;
    }
    struct stat final_fd;
    struct stat current;
    if (fstat(leaf_descriptor, &final_fd) != 0
        || !S_ISREG(final_fd.st_mode)
        || final_fd.st_dev != leaf_status.st_dev
        || final_fd.st_ino != leaf_status.st_ino
        || final_fd.st_mode != leaf_status.st_mode
        || final_fd.st_uid != leaf_status.st_uid
        || final_fd.st_gid != leaf_status.st_gid
        || final_fd.st_nlink != leaf_status.st_nlink
        || !spaces_installed_fd_has_no_extended_acl(leaf_descriptor)
        || lstat(spaces_codex_executable, &current) != 0
        || current.st_dev != final_fd.st_dev
        || current.st_ino != final_fd.st_ino
        || current.st_mode != final_fd.st_mode
        || current.st_uid != final_fd.st_uid
        || current.st_gid != final_fd.st_gid
        || current.st_nlink != final_fd.st_nlink
        || current.st_size != final_fd.st_size
        || current.st_mtimespec.tv_sec != final_fd.st_mtimespec.tv_sec
        || current.st_mtimespec.tv_nsec != final_fd.st_mtimespec.tv_nsec
        || !spaces_installed_path_has_no_extended_acl(spaces_codex_executable)) goto fail;
    out->device = final_fd.st_dev;
    out->inode = final_fd.st_ino;
    out->size = final_fd.st_size;
    out->modification_seconds = final_fd.st_mtimespec.tv_sec;
    out->modification_nanoseconds = final_fd.st_mtimespec.tv_nsec;
    close(leaf_descriptor);
    return true;

fail:
    if (leaf_descriptor >= 0) close(leaf_descriptor);
    memset(out, 0, sizeof(*out));
    return false;
}

bool spaces_codex_installed_image_validate(spaces_codex_executable_report_t *report) {
    return spaces_codex_installed_image_validate_impl(report, false);
}

#if DEBUG
bool spaces_codex_installed_image_validate_for_testing(
    spaces_codex_executable_report_t *report
) {
    return spaces_codex_installed_image_validate_impl(report, true);
}
#endif
