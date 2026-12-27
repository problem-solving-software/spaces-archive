#ifndef SPACES_PROVIDER_PROFILE_H
#define SPACES_PROVIDER_PROFILE_H

#include <stdbool.h>
#include <sys/types.h>

typedef enum {
    SPACES_PROVIDER_PROFILE_ABSENT = 0,
    SPACES_PROVIDER_PROFILE_PARTIAL = 1,
    SPACES_PROVIDER_PROFILE_UNSAFE = 2,
    SPACES_PROVIDER_PROFILE_READY = 3
} spaces_provider_profile_state_t;

typedef struct {
    const char *root_name;
    const char *store_name;
    const char *selector;
} spaces_provider_profile_descriptor_t;

typedef struct {
    const spaces_provider_profile_descriptor_t *descriptor;
    char *provider_home;
    char *temporary_directory;
    const char *selector;
} spaces_provider_profile_t;

typedef void (*spaces_provider_profile_post_create_hook_t)(const char *, void *);

/* Creates only the fixed private setup ancestors beneath an existing user home. */
bool spaces_prepare_provider_profile_ancestors(
    const spaces_provider_profile_descriptor_t *descriptor,
    const char *user_home, uid_t expected_owner);

spaces_provider_profile_state_t spaces_provider_profile_state(
    const spaces_provider_profile_descriptor_t *descriptor,
    const char *provider_home, uid_t expected_owner);
spaces_provider_profile_state_t spaces_prepare_provider_profile_layout(
    const spaces_provider_profile_descriptor_t *descriptor,
    const char *provider_home, uid_t expected_owner,
    spaces_provider_profile_post_create_hook_t post_create_hook, void *hook_context);
bool spaces_resolve_provider_profile(
    const spaces_provider_profile_descriptor_t *descriptor,
    const char *user_home, uid_t expected_owner, bool create,
    char **provider_home, char **temporary_directory);

#endif
