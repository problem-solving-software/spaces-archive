#include <dirent.h>

static bool spaces_discovery_custody_close(int descriptor) {
#if defined(SPACES_WORKER_TEST_FAIL_CLOSE)
    (void)descriptor;
    errno = EIO;
    return false;
#else
    // Do not retry EINTR: the descriptor's post-EINTR state is unspecified.
    return close(descriptor) == 0;
#endif
}

#define SPACES_DISCOVERY_CLEANUP_MAX_DEPTH 16
#define SPACES_DISCOVERY_CLEANUP_MAX_ENTRIES 4096
typedef bool (*spaces_discovery_cleanup_entry_validator)(int, const char *, const struct stat *, void *);

static bool spaces_discovery_cleanup_safe(const struct stat *facts, dev_t device) {
    if (facts->st_dev != device || facts->st_uid != geteuid()) return false;
    if ((facts->st_mode & (S_IWGRP | S_IWOTH | S_ISUID | S_ISGID | S_ISVTX)) != 0) return false;
    if (S_ISDIR(facts->st_mode)) return (facts->st_mode & 0777) == 0700
        || (facts->st_mode & 0777) == 0755;
    return S_ISREG(facts->st_mode) && facts->st_nlink == 1
        && ((facts->st_mode & 0777) == 0600 || (facts->st_mode & 0777) == 0644);
}

static bool spaces_discovery_cleanup_scan(
    int directory_fd, dev_t device, unsigned depth, size_t *entry_count,
    spaces_discovery_cleanup_entry_validator validator, void *context
) {
    if (depth > SPACES_DISCOVERY_CLEANUP_MAX_DEPTH) return false;
    int scan_fd = openat(directory_fd, ".", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (scan_fd < 0) return false;
    DIR *directory = fdopendir(scan_fd);
    if (directory == NULL) { (void)close(scan_fd); return false; }
    bool result = true;
    struct dirent *entry;
    while (result) {
        errno = 0;
        entry = readdir(directory);
        if (entry == NULL) { if (errno != 0) result = false; break; }
        if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) continue;
        if (++*entry_count > SPACES_DISCOVERY_CLEANUP_MAX_ENTRIES) { result = false; break; }
        struct stat named;
        if (fstatat(directory_fd, entry->d_name, &named, AT_SYMLINK_NOFOLLOW) != 0
            || !spaces_discovery_cleanup_safe(&named, device)
            || (validator != NULL && !validator(directory_fd, entry->d_name, &named, context))) { result = false; break; }
        if (S_ISDIR(named.st_mode)) {
            int child_fd = openat(directory_fd, entry->d_name,
                O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
            struct stat opened = {0};
            bool valid = child_fd >= 0 && fstat(child_fd, &opened) == 0
                && spaces_discovery_directory_identity_matches(&opened, &named);
            valid = valid && spaces_discovery_cleanup_scan(child_fd, device, depth + 1, entry_count, validator, context);
            struct stat final_opened, final_named;
            valid = valid && fstat(child_fd, &final_opened) == 0
                && spaces_discovery_directory_identity_matches(&final_opened, &opened)
                && fstatat(directory_fd, entry->d_name, &final_named, AT_SYMLINK_NOFOLLOW) == 0
                && spaces_discovery_directory_identity_matches(&final_opened, &final_named)
                && spaces_discovery_cleanup_safe(&final_named, device)
                && (validator == NULL || validator(directory_fd, entry->d_name, &final_named, context))
                && unlinkat(directory_fd, entry->d_name, AT_REMOVEDIR) == 0;
            if (child_fd >= 0 && !spaces_discovery_custody_close(child_fd)) valid = false;
            if (!valid) result = false;
        } else {
            int file_fd = openat(directory_fd, entry->d_name,
                O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC);
            struct stat opened, final_named;
            bool valid = file_fd >= 0 && fstat(file_fd, &opened) == 0
                && S_ISREG(opened.st_mode) && opened.st_nlink == 1
                && spaces_discovery_directory_identity_matches(&opened, &named)
                && spaces_discovery_cleanup_safe(&opened, device)
                && fstatat(directory_fd, entry->d_name, &final_named, AT_SYMLINK_NOFOLLOW) == 0
                && spaces_discovery_directory_identity_matches(&opened, &final_named)
                && spaces_discovery_cleanup_safe(&final_named, device)
                && (validator == NULL || validator(directory_fd, entry->d_name, &final_named, context))
                && unlinkat(directory_fd, entry->d_name, 0) == 0;
            if (file_fd < 0 || !spaces_discovery_custody_close(file_fd)) valid = false;
            if (!valid) result = false;
        }
    }
    if (closedir(directory) != 0) result = false;
    return result;
}
