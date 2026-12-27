#include "worker-claude-installed-image-policy.h"
#include "worker-installed-image-policy.h"

#include <fcntl.h>
#include <grp.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static bool facts_equal(const struct stat *left, const struct stat *right) {
    return left->st_dev == right->st_dev && left->st_ino == right->st_ino
        && left->st_mode == right->st_mode && left->st_uid == right->st_uid
        && left->st_gid == right->st_gid && left->st_nlink == right->st_nlink
        && left->st_size == right->st_size
        && left->st_mtimespec.tv_sec == right->st_mtimespec.tv_sec
        && left->st_mtimespec.tv_nsec == right->st_mtimespec.tv_nsec;
}

static bool member_of_admin(void) {
    struct group record;
    struct group *found = NULL;
    char buffer[4096];
    if (getgrgid_r(80, &record, buffer, sizeof(buffer), &found) != 0
        || found == NULL || found->gr_gid != 80) return false;
    if (getegid() == 80) return true;
    int count = getgroups(0, NULL);
    if (count < 0) return false;
    gid_t *groups = calloc((size_t)count + 1, sizeof(*groups));
    if (groups == NULL) return false;
    bool member = getgroups(count, groups) >= 0;
    for (int index = 0; member && index < count; index += 1) {
        if (groups[index] == 80) { free(groups); return true; }
    }
    free(groups);
    return false;
}

static bool ancestor_safe(
    const struct stat *status, uid_t euid, bool admin_member, bool root
) {
    if (!S_ISDIR(status->st_mode) || (status->st_mode & 0002) != 0
        || (status->st_mode & 06000) != 0
        || (status->st_uid != 0 && status->st_uid != euid)) return false;
    if (root && (status->st_uid != 0 || status->st_gid != 0)) return false;
    return (status->st_mode & 0020) == 0
        || (status->st_uid == euid && status->st_gid == 80 && admin_member);
}

static bool leaf_safe(const struct stat *status, uid_t euid) {
    return S_ISREG(status->st_mode) && status->st_nlink == 1
        && (status->st_uid == 0 || status->st_uid == euid)
        && (status->st_mode & 0111) != 0
        && (status->st_mode & 06022) == 0;
}

bool spaces_worker_claude_code_retained_leaf_matches(
    const char *path, int leaf_fd, const struct stat *expected
) {
    struct stat held;
    struct stat named;
    return path != NULL && leaf_fd >= 0 && expected != NULL
        && fstat(leaf_fd, &held) == 0 && lstat(path, &named) == 0
        && facts_equal(&held, expected) && facts_equal(&named, &held)
        && spaces_worker_fd_has_no_extended_acl(leaf_fd);
}

bool spaces_worker_claude_code_installed_image_namespace_is_safe(
    const char *path, int *leaf_fd, struct stat *leaf_status
) {
    if (path == NULL || path[0] != '/' || leaf_fd == NULL || leaf_status == NULL) return false;
    *leaf_fd = -1;
    char *copy = strdup(path + 1);
    if (copy == NULL) return false;
    int parent = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    struct stat root;
    bool admin_member = member_of_admin();
    bool valid = parent >= 0 && fstat(parent, &root) == 0
        && ancestor_safe(&root, geteuid(), admin_member, true)
        && spaces_worker_fd_has_no_extended_acl(parent);
    char *cursor = NULL;
    char *component = valid ? strtok_r(copy, "/", &cursor) : NULL;
    while (valid && component != NULL) {
        char *next = strtok_r(NULL, "/", &cursor);
        struct stat named;
        valid = component[0] != '\0' && strcmp(component, ".") != 0
            && strcmp(component, "..") != 0
            && fstatat(parent, component, &named, AT_SYMLINK_NOFOLLOW) == 0;
        if (!valid) break;
        if (next == NULL) {
            valid = leaf_safe(&named, geteuid());
            int leaf = valid ? openat(parent, component, O_RDONLY | O_CLOEXEC | O_NOFOLLOW) : -1;
            struct stat held;
            valid = leaf >= 0 && fstat(leaf, &held) == 0 && facts_equal(&named, &held)
                && spaces_worker_fd_has_no_extended_acl(leaf);
            if (valid) { *leaf_fd = leaf; *leaf_status = held; }
            else if (leaf >= 0) close(leaf);
            component = NULL;
            break;
        }
        valid = ancestor_safe(&named, geteuid(), admin_member, false);
        int child = valid ? openat(parent, component,
            O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW) : -1;
        struct stat held;
        valid = child >= 0 && fstat(child, &held) == 0 && facts_equal(&named, &held)
            && spaces_worker_fd_has_no_extended_acl(child);
        if (child >= 0) { close(parent); parent = child; }
        component = next;
    }
    if (parent >= 0) close(parent);
    free(copy);
    return valid && component == NULL && *leaf_fd >= 0;
}

#if SPACES_WORKER_SPAWN_TEST_SEAM
bool spaces_worker_claude_code_ancestor_tuple_is_safe_for_testing(
    uid_t owner, gid_t group, mode_t mode, uid_t euid, bool member_of_admin_value
) {
    struct stat status = { .st_uid = owner, .st_gid = group,
        .st_mode = S_IFDIR | (mode & 07777) };
    return ancestor_safe(&status, euid, member_of_admin_value, false);
}

bool spaces_worker_claude_code_leaf_tuple_is_safe_for_testing(
    uid_t owner, mode_t mode, nlink_t links, uid_t euid
) {
    struct stat status = { .st_uid = owner, .st_nlink = links,
        .st_mode = S_IFREG | (mode & 07777) };
    return leaf_safe(&status, euid);
}
#endif
