#include "worker-installed-image-policy.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>
#include <sys/acl.h>
#include <sys/stat.h>
#include <unistd.h>

bool spaces_worker_path_has_no_symlink_components(const char *path) {
    if (path == NULL || path[0] != '/') return false;
    size_t length = strlen(path);
    if (length == 0 || length >= PATH_MAX) return false;
    char probe[PATH_MAX];
    memcpy(probe, path, length + 1);
    for (size_t index = 1; index <= length; index += 1) {
        if (probe[index] != '/' && probe[index] != '\0') continue;
        char saved = probe[index];
        probe[index] = '\0';
        struct stat component;
        if (lstat(probe, &component) != 0 || S_ISLNK(component.st_mode)) return false;
        probe[index] = saved;
    }
    return true;
}

bool spaces_worker_fd_has_no_extended_acl(int descriptor) {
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

static bool spaces_worker_root_owner_tuple_is_safe(
    uid_t owner, gid_t group, uint32_t mode, bool applications
) {
    return applications
        ? owner == 0 && group == 80
            && ((mode & 07777) == 0755 || (mode & 07777) == 0775)
        : owner == 0 && (mode & 0022) == 0;
}

static bool spaces_worker_non_root_owner_tuple_is_safe(
    uid_t host_euid, uid_t owner, gid_t group, uint32_t mode
) {
    return host_euid == 502 && host_euid != owner
        && owner == 501 && group == 80 && (mode & 07777) == 0755;
}

static bool spaces_worker_non_root_directory_is_safe(const struct stat *status) {
    return S_ISDIR(status->st_mode)
        && geteuid() == 502 && geteuid() != status->st_uid
        && spaces_worker_non_root_owner_tuple_is_safe(
            geteuid(), status->st_uid, status->st_gid, status->st_mode
        );
}

#if defined(SPACES_WORKER_INSTALLED_IMAGE_POLICY_TEST_SEAM)
bool spaces_worker_owner_tuple_is_safe_for_testing(
    uid_t host_euid, uid_t owner, gid_t group, uint32_t mode, bool applications
) {
    bool root_safe = spaces_worker_root_owner_tuple_is_safe(owner, group, mode, applications);
    bool non_root_safe = !applications
        && spaces_worker_non_root_owner_tuple_is_safe(host_euid, owner, group, mode);
    return root_safe || non_root_safe;
}
#endif

bool spaces_worker_installed_image_namespace_is_safe(const char *path) {
    if (path == NULL || !spaces_worker_path_has_no_symlink_components(path)) return false;
    char *copy = strdup(path + 1);
    if (copy == NULL) return false;
    int parent = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    struct stat root_status;
    bool valid = parent >= 0 && fstat(parent, &root_status) == 0
        && S_ISDIR(root_status.st_mode) && root_status.st_uid == 0
        && root_status.st_gid == 0 && (root_status.st_mode & 0022) == 0
        && spaces_worker_fd_has_no_extended_acl(parent);
    char *cursor = NULL;
    char *component = valid ? strtok_r(copy, "/", &cursor) : NULL;
    uid_t owner_uid = (uid_t)-1;
    gid_t owner_gid = (gid_t)-1;
    bool non_root = false;
    bool after_applications = false;
    while (valid && component != NULL) {
        char *next = strtok_r(NULL, "/", &cursor);
        struct stat path_status;
        bool applications = !after_applications && strcmp(component, "Applications") == 0;
        if (fstatat(parent, component, &path_status, AT_SYMLINK_NOFOLLOW) != 0
            || !spaces_worker_fd_has_no_extended_acl(parent)) {
            valid = false;
            break;
        }
        if (next == NULL) {
            valid = S_ISREG(path_status.st_mode) && path_status.st_nlink == 1
                && (path_status.st_mode & 0111) != 0
                && path_status.st_uid == owner_uid
                && path_status.st_gid == owner_gid
                && ((!non_root && path_status.st_uid == 0
                     && (path_status.st_mode & 0022) == 0)
                    || (non_root && path_status.st_uid == 501
                        && path_status.st_gid == 80
                        && (path_status.st_mode & 07777) == 0755));
            if (valid) {
                int leaf = openat(parent, component, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
                struct stat leaf_status;
                valid = leaf >= 0 && fstat(leaf, &leaf_status) == 0
                    && leaf_status.st_dev == path_status.st_dev
                    && leaf_status.st_ino == path_status.st_ino
                    && leaf_status.st_mode == path_status.st_mode
                    && leaf_status.st_uid == path_status.st_uid
                    && leaf_status.st_gid == path_status.st_gid
                    && leaf_status.st_nlink == path_status.st_nlink
                    && spaces_worker_fd_has_no_extended_acl(leaf);
                if (leaf >= 0) close(leaf);
            }
            component = NULL;
            break;
        }
        bool root_safe = spaces_worker_root_owner_tuple_is_safe(
            path_status.st_uid, path_status.st_gid, path_status.st_mode, applications
        );
        bool non_root_safe = !applications
            && spaces_worker_non_root_directory_is_safe(&path_status);
        if (!root_safe && !non_root_safe) {
            valid = false;
            break;
        }
        if (strcmp(component, "ChatGPT.app") == 0) {
            non_root = non_root_safe;
            owner_uid = path_status.st_uid;
            owner_gid = path_status.st_gid;
        } else if (strcmp(component, "Contents") == 0
                   || strcmp(component, "Resources") == 0) {
            valid = path_status.st_uid == owner_uid
                && path_status.st_gid == owner_gid
                && (!non_root || (path_status.st_uid == 501
                                  && path_status.st_gid == 80
                                  && (path_status.st_mode & 07777) == 0755));
        }
        int child = openat(
            parent, component, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW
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
            && spaces_worker_fd_has_no_extended_acl(child);
        close(parent);
        parent = child;
        after_applications = true;
        component = next;
    }
    if (parent >= 0) close(parent);
    free(copy);
    return valid && component == NULL;
}
