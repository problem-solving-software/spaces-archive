#include "codex-discovery-schema-cleanup.inc"

static bool spaces_discovery_cleanup_named_child(
    int root_fd, const char *name, int child_fd, const struct stat *stored, dev_t device
) {
    struct stat named;
    if (child_fd < 0) return fstatat(root_fd, name, &named, AT_SYMLINK_NOFOLLOW) != 0
        && errno == ENOENT;
    return fstat(child_fd, &named) == 0 && S_ISDIR(named.st_mode)
        && (named.st_mode & 07777) == 0700 && named.st_uid == geteuid()
        && spaces_discovery_directory_identity_matches(&named, stored)
        && fstatat(root_fd, name, &named, AT_SYMLINK_NOFOLLOW) == 0
        && S_ISDIR(named.st_mode) && (named.st_mode & 07777) == 0700
        && named.st_uid == geteuid()
        && spaces_discovery_directory_identity_matches(&named, stored)
        && spaces_discovery_cleanup_safe(&named, device);
}

static bool spaces_discovery_custody_clear(spaces_discovery_custody_t *custody) {
#if defined(SPACES_WORKER_TEST_FAIL_CLEANUP)
    return false;
#endif
    if (custody->diagnostic) {
        bool ok = spaces_codex_discovery_diagnostic_bridge_clear(&custody->diagnostic_bridge);
        spaces_discovery_custody_init(custody);
        return ok;
    }
    bool any_state = custody->root_path[0] != '\0' || custody->root_fd >= 0
        || custody->codex_fd >= 0 || custody->schemas_fd >= 0;
    if (!any_state) { spaces_discovery_custody_init(custody); return true; }
    bool ok = true;
    struct stat root_now;
    bool root_valid = custody->root_fd >= 0 && custody->root_path[0] != '\0'
        && fstat(custody->root_fd, &root_now) == 0
        && S_ISDIR(root_now.st_mode) && root_now.st_uid == geteuid()
        && (root_now.st_mode & 07777) == 0700
        && spaces_discovery_directory_identity_matches(&root_now, &custody->root_stat)
        && lstat(custody->root_path, &root_now) == 0
        && S_ISDIR(root_now.st_mode) && root_now.st_uid == geteuid()
        && (root_now.st_mode & 07777) == 0700
        && spaces_discovery_directory_identity_matches(&root_now, &custody->root_stat);
    bool codex_valid = spaces_discovery_cleanup_named_child(custody->root_fd, ".codex",
        custody->codex_fd, &custody->codex_stat, custody->root_stat.st_dev);
    bool schemas_valid = spaces_discovery_cleanup_named_child(custody->root_fd, "schemas",
        custody->schemas_fd, &custody->schemas_stat, custody->root_stat.st_dev);
    if (!root_valid || !codex_valid || !schemas_valid) ok = false;
    size_t entries = 0;
    if (ok && custody->schemas_fd >= 0) {
        ok = spaces_discovery_cleanup_scan(custody->schemas_fd, custody->root_stat.st_dev, 0, &entries, NULL, NULL);
    }
    if (ok && custody->schemas_fd >= 0)
        ok = spaces_discovery_cleanup_named_child(custody->root_fd, "schemas",
            custody->schemas_fd, &custody->schemas_stat, custody->root_stat.st_dev)
            && unlinkat(custody->root_fd, "schemas", AT_REMOVEDIR) == 0;
    if (ok && custody->codex_fd >= 0)
        ok = spaces_discovery_cleanup_named_child(custody->root_fd, ".codex",
            custody->codex_fd, &custody->codex_stat, custody->root_stat.st_dev)
            && unlinkat(custody->root_fd, ".codex", AT_REMOVEDIR) == 0;
    if (custody->schemas_fd >= 0 && !spaces_discovery_custody_close(custody->schemas_fd)) ok = false;
    if (custody->codex_fd >= 0 && !spaces_discovery_custody_close(custody->codex_fd)) ok = false;
    if (custody->root_fd >= 0) {
        if (ok) {
            struct stat final_root;
            if (fstat(custody->root_fd, &final_root) != 0
                || !spaces_discovery_directory_identity_matches(&final_root, &custody->root_stat)
                || lstat(custody->root_path, &final_root) != 0
                || !spaces_discovery_directory_identity_matches(&final_root, &custody->root_stat)
                || rmdir(custody->root_path) != 0) ok = false;
        }
        if (!spaces_discovery_custody_close(custody->root_fd)) ok = false;
    }
    spaces_discovery_custody_init(custody);
    return ok;
}
