#ifndef SPACES_WORKER_SPAWN_IMAGE_H
#define SPACES_WORKER_SPAWN_IMAGE_H

#include <CoreFoundation/CoreFoundation.h>
#include <stdbool.h>
#include <stdint.h>
#include <sys/stat.h>
#include <sys/types.h>

#define SPACES_SPAWN_CDHASH_LENGTH 20

typedef struct {
    uint8_t cdhash[SPACES_SPAWN_CDHASH_LENGTH];
    uint64_t device, inode, size, modification_seconds, modification_nanoseconds;
} spaces_spawn_identity_t;

typedef struct spaces_spawn_image_descriptor {
    const char *executable;
    const char *requirement;
    const char *identifier;
    const char *team;
    const uint8_t *pinned_cdhash;
    const char *pinned_full_cdhash;
    bool claude_code;
    bool (*provider_home_is_safe)(const char *);
} spaces_spawn_image_descriptor_t;

const spaces_spawn_image_descriptor_t *spaces_spawn_codex_image(void);
const spaces_spawn_image_descriptor_t *spaces_spawn_claude_code_image(void);
bool spaces_spawn_file_facts_match(
    const spaces_spawn_image_descriptor_t *, const spaces_spawn_identity_t *,
    int retained_fd, const struct stat *retained_status);
bool spaces_spawn_static_image_is_sealed(
    const spaces_spawn_image_descriptor_t *, const spaces_spawn_identity_t *,
    int *retained_fd, struct stat *retained_status);
bool spaces_spawn_live_image_is_sealed(
    const spaces_spawn_image_descriptor_t *, pid_t, const spaces_spawn_identity_t *);

#endif
