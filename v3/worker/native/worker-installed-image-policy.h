#ifndef SPACES_WORKER_INSTALLED_IMAGE_POLICY_H
#define SPACES_WORKER_INSTALLED_IMAGE_POLICY_H

#include <stdbool.h>
#include <stdint.h>
#include <sys/types.h>

bool spaces_worker_fd_has_no_extended_acl(int descriptor);
bool spaces_worker_installed_image_namespace_is_safe(const char *path);
bool spaces_worker_path_has_no_symlink_components(const char *path);

#if defined(SPACES_WORKER_INSTALLED_IMAGE_POLICY_TEST_SEAM)
bool spaces_worker_owner_tuple_is_safe_for_testing(
    uid_t host_euid, uid_t owner, gid_t group, uint32_t mode, bool applications
);
#endif

#endif
