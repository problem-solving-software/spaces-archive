#ifndef SPACES_CODEX_DISCOVERY_CUSTODY_H
#define SPACES_CODEX_DISCOVERY_CUSTODY_H

#include <stdbool.h>
#include <stddef.h>
#include <sys/stat.h>

#define SPACES_CODEX_DISCOVERY_BODY_COUNT 6
#define SPACES_CODEX_DISCOVERY_MAX_BODY_BYTES (16U * 1024U * 1024U)

typedef enum {
    SPACES_CODEX_DISCOVERY_BODY_SET_SIX = 6
} spaces_codex_discovery_body_set_t;

typedef struct {
    void *bytes;
    size_t length;
} spaces_codex_discovery_body_bytes_t;

typedef struct {
    int root_fd;
    int root_parent_fd;
    int schemas_fd;
    int version_fd;
    int body_fd[SPACES_CODEX_DISCOVERY_BODY_COUNT];
    struct stat root_stat;
    struct stat schemas_stat;
    struct stat version_stat;
    struct stat body_stat[SPACES_CODEX_DISCOVERY_BODY_COUNT];
    char root_path[1024];
    char root_name[256];
    bool valid;
    bool created;
} spaces_codex_discovery_custody_t;

bool spaces_codex_discovery_custody_create(
    spaces_codex_discovery_custody_t *custody,
    spaces_codex_discovery_body_set_t body_set
);
bool spaces_codex_discovery_custody_take(
    spaces_codex_discovery_custody_t *custody,
    spaces_codex_discovery_body_bytes_t output[SPACES_CODEX_DISCOVERY_BODY_COUNT]
);
bool spaces_codex_discovery_custody_clear(spaces_codex_discovery_custody_t *custody);

#endif
