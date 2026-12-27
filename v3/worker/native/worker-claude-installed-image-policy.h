#ifndef SPACES_WORKER_CLAUDE_INSTALLED_IMAGE_POLICY_H
#define SPACES_WORKER_CLAUDE_INSTALLED_IMAGE_POLICY_H

#include <stdbool.h>
#include <sys/stat.h>
#include <sys/types.h>

bool spaces_worker_claude_code_installed_image_namespace_is_safe(
    const char *path, int *leaf_fd, struct stat *leaf_status);
bool spaces_worker_claude_code_retained_leaf_matches(
    const char *path, int leaf_fd, const struct stat *expected);

#if SPACES_WORKER_SPAWN_TEST_SEAM
bool spaces_worker_claude_code_ancestor_tuple_is_safe_for_testing(
    uid_t owner, gid_t group, mode_t mode, uid_t euid, bool member_of_admin);
bool spaces_worker_claude_code_leaf_tuple_is_safe_for_testing(
    uid_t owner, mode_t mode, nlink_t links, uid_t euid);
#endif

#endif
