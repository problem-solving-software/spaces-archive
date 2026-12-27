#include "codex-discovery-custody.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <unistd.h>

static const char *const body_names[SPACES_CODEX_DISCOVERY_BODY_COUNT] = {
    "codex_app_server_protocol.schemas.json",
    "codex_app_server_protocol.v2.schemas.json",
    "ClientRequest.json",
    "ClientNotification.json",
    "ServerNotification.json",
    "InitializeResponse.json",
};

static void init_custody(spaces_codex_discovery_custody_t *custody) {
    memset(custody, 0, sizeof(*custody));
    custody->root_fd = -1;
    custody->root_parent_fd = -1;
    custody->schemas_fd = -1;
    custody->version_fd = -1;
    for (size_t index = 0; index < SPACES_CODEX_DISCOVERY_BODY_COUNT; index += 1) {
        custody->body_fd[index] = -1;
    }
}

static bool private_directory(const struct stat *facts) {
    return S_ISDIR(facts->st_mode) && facts->st_uid == geteuid()
        && (facts->st_mode & 07777) == 0700;
}

static bool directory_identity_equal(const struct stat *left, const struct stat *right) {
    return left->st_dev == right->st_dev && left->st_ino == right->st_ino
        && left->st_uid == right->st_uid && left->st_mode == right->st_mode;
}

static bool file_identity_equal(const struct stat *left, const struct stat *right) {
    return directory_identity_equal(left, right) && left->st_nlink == right->st_nlink
        && left->st_size == right->st_size;
}

#define spaces_discovery_directory_identity_matches directory_identity_equal

static int body_parent(const spaces_codex_discovery_custody_t *custody, size_t index) {
    return index == 5 ? custody->version_fd : custody->schemas_fd;
}

static bool named_body_identity(
    const spaces_codex_discovery_custody_t *custody, size_t index,
    const struct stat *retained
) {
    struct stat named;
    return fstatat(body_parent(custody, index), body_names[index], &named, AT_SYMLINK_NOFOLLOW) == 0
        && file_identity_equal(&named, retained);
}

static void clear_outputs(spaces_codex_discovery_body_bytes_t output[SPACES_CODEX_DISCOVERY_BODY_COUNT]) {
    for (size_t index = 0; index < SPACES_CODEX_DISCOVERY_BODY_COUNT; index += 1) {
        free(output[index].bytes);
        output[index].bytes = NULL;
        output[index].length = 0;
    }
}

static bool close_retained_descriptor(int descriptor) {
#if defined(SPACES_WORKER_TEST_FAIL_CLOSE)
    (void)descriptor;
    errno = EIO;
    return false;
#else
    // Do not retry EINTR: on Darwin the descriptor's post-EINTR state is
    // unspecified, so retrying could close an unrelated reused descriptor.
    return close(descriptor) == 0;
#endif
}

static bool validate_cleanup_entry(
    int parent, const char *name, const struct stat *named, void *context
) {
    spaces_codex_discovery_custody_t *custody = context;
    struct stat held, current;
    bool version_present = fstatat(custody->schemas_fd, "v1", &current, AT_SYMLINK_NOFOLLOW) == 0;
    if (!version_present && errno != ENOENT) return false;
    if (version_present && (fstat(custody->version_fd, &held) != 0
        || !directory_identity_equal(&held, &custody->version_stat)
        || !directory_identity_equal(&current, &held))) return false;
    for (size_t known = 0; known < SPACES_CODEX_DISCOVERY_BODY_COUNT; known += 1) {
        int known_parent = body_parent(custody, known);
        bool present = fstatat(known_parent, body_names[known], &current, AT_SYMLINK_NOFOLLOW) == 0;
        if (!present && errno == ENOENT) continue;
        struct stat parent_facts;
        if (!present || fstat(custody->body_fd[known], &held) != 0
            || fstat(known_parent, &parent_facts) != 0
            || !directory_identity_equal(&parent_facts,
                known == 5 ? &custody->version_stat : &custody->schemas_stat)
            || held.st_nlink != 1 || custody->body_stat[known].st_nlink != 1
            || !directory_identity_equal(&held, &custody->body_stat[known])
            || !directory_identity_equal(&current, &held)) return false;
    }
    if (parent == custody->schemas_fd && strcmp(name, "v1") == 0) {
        if (!version_present) return false;
        return fstat(custody->version_fd, &held) == 0
            && directory_identity_equal(&held, &custody->version_stat)
            && directory_identity_equal(named, &held);
    }
    for (size_t index = 0; index < SPACES_CODEX_DISCOVERY_BODY_COUNT; index += 1) {
        if (strcmp(name, body_names[index]) != 0) continue;
        struct stat held;
        struct stat parent_facts;
        struct stat expected_parent = index == 5 ? custody->version_stat : custody->schemas_stat;
        if (fstat(parent, &parent_facts) != 0
            || !directory_identity_equal(&parent_facts, &expected_parent)) continue;
        return fstat(custody->body_fd[index], &held) == 0
            && held.st_nlink == 1 && custody->body_stat[index].st_nlink == 1
            && directory_identity_equal(&held, &custody->body_stat[index])
            && directory_identity_equal(named, &held);
    }
    return true;
}

#include "codex-discovery-schema-cleanup.inc"

#if defined(SPACES_WORKER_TEST_BEFORE_SCAN)
void spaces_worker_test_before_scan(spaces_codex_discovery_custody_t *custody);
#endif

bool spaces_codex_discovery_custody_clear(spaces_codex_discovery_custody_t *custody) {
    if (custody == NULL) return false;
    bool cleanup_ok = custody->root_fd >= 0 && custody->root_parent_fd >= 0
        && custody->schemas_fd >= 0 && custody->version_fd >= 0;
    struct stat retained_root, named_root, retained_schemas, named_schemas;
    struct stat retained_version, named_version;
    cleanup_ok = cleanup_ok && fstat(custody->root_fd, &retained_root) == 0
        && fstatat(custody->root_parent_fd, custody->root_name, &named_root, AT_SYMLINK_NOFOLLOW) == 0
        && directory_identity_equal(&retained_root, &custody->root_stat)
        && directory_identity_equal(&named_root, &retained_root)
        && fstat(custody->schemas_fd, &retained_schemas) == 0
        && fstatat(custody->root_fd, "schemas", &named_schemas, AT_SYMLINK_NOFOLLOW) == 0
        && directory_identity_equal(&retained_schemas, &custody->schemas_stat)
        && directory_identity_equal(&named_schemas, &retained_schemas)
        && fstat(custody->version_fd, &retained_version) == 0
        && fstatat(custody->schemas_fd, "v1", &named_version, AT_SYMLINK_NOFOLLOW) == 0
        && directory_identity_equal(&retained_version, &custody->version_stat)
        && directory_identity_equal(&named_version, &retained_version);
    for (size_t index = 0; cleanup_ok && index < SPACES_CODEX_DISCOVERY_BODY_COUNT; index += 1) {
        struct stat retained, named;
        int parent = body_parent(custody, index);
        bool named_present = fstatat(parent, body_names[index], &named, AT_SYMLINK_NOFOLLOW) == 0;
        bool named_absent = !named_present && errno == ENOENT;
        cleanup_ok = fstat(custody->body_fd[index], &retained) == 0
            && (!named_present || retained.st_nlink == 1) && custody->body_stat[index].st_nlink == 1
            && directory_identity_equal(&retained, &custody->body_stat[index])
            && (named_absent || (named_present && directory_identity_equal(&named, &retained)));
    }
#if defined(SPACES_WORKER_TEST_BEFORE_SCAN)
    if (cleanup_ok) spaces_worker_test_before_scan(custody);
#endif
    size_t entries = 0;
    if (cleanup_ok) cleanup_ok = spaces_discovery_cleanup_scan(custody->schemas_fd,
        retained_root.st_dev, 0, &entries, validate_cleanup_entry, custody);
    if (cleanup_ok) {
        struct stat final_schemas, final_named_schemas;
        cleanup_ok = fstat(custody->schemas_fd, &final_schemas) == 0
            && fstatat(custody->root_fd, "schemas", &final_named_schemas, AT_SYMLINK_NOFOLLOW) == 0
            && directory_identity_equal(&final_schemas, &custody->schemas_stat)
            && directory_identity_equal(&final_named_schemas, &final_schemas)
            && unlinkat(custody->root_fd, "schemas", AT_REMOVEDIR) == 0;
    }
    if (custody->version_fd >= 0 && !close_retained_descriptor(custody->version_fd)) cleanup_ok = false;
    for (size_t index = 0; index < SPACES_CODEX_DISCOVERY_BODY_COUNT; index += 1)
        if (custody->body_fd[index] >= 0 && !close_retained_descriptor(custody->body_fd[index])) cleanup_ok = false;
    if (custody->schemas_fd >= 0 && !close_retained_descriptor(custody->schemas_fd)) cleanup_ok = false;
    if (cleanup_ok) {
        struct stat final_root, final_named_root;
        cleanup_ok = fstat(custody->root_fd, &final_root) == 0
            && fstatat(custody->root_parent_fd, custody->root_name,
                &final_named_root, AT_SYMLINK_NOFOLLOW) == 0
            && directory_identity_equal(&final_root, &custody->root_stat)
            && directory_identity_equal(&final_named_root, &final_root)
            && unlinkat(custody->root_parent_fd, custody->root_name, AT_REMOVEDIR) == 0;
    }
    if (custody->root_parent_fd >= 0 && !close_retained_descriptor(custody->root_parent_fd)) cleanup_ok = false;
    if (custody->root_fd >= 0 && !close_retained_descriptor(custody->root_fd)) cleanup_ok = false;
    init_custody(custody);
    custody->valid = cleanup_ok;
    return cleanup_ok;
}

bool spaces_codex_discovery_custody_create(
    spaces_codex_discovery_custody_t *custody,
    spaces_codex_discovery_body_set_t body_set
) {
    if (custody == NULL || body_set != SPACES_CODEX_DISCOVERY_BODY_SET_SIX) return false;
    init_custody(custody);
    custody->root_parent_fd = open(
        "/private/tmp", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (custody->root_parent_fd < 0) goto fail;
    char template_path[] = "/private/tmp/spaces-codex-diagnostic.XXXXXX";
    char *created = mkdtemp(template_path);
    if (created == NULL || strlen(created) >= sizeof(custody->root_path)) goto fail;
    memcpy(custody->root_path, created, strlen(created) + 1);
    const char *leaf = strrchr(created, '/');
    if (leaf == NULL || strlen(leaf + 1) >= sizeof(custody->root_name)) goto fail;
    memcpy(custody->root_name, leaf + 1, strlen(leaf + 1) + 1);
    custody->root_fd = openat(
        custody->root_parent_fd, custody->root_name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (custody->root_fd < 0 || fstat(custody->root_fd, &custody->root_stat) != 0
        || !private_directory(&custody->root_stat)) goto fail;
    if (mkdirat(custody->root_fd, "schemas", 0700) != 0) goto fail;
    custody->schemas_fd = openat(
        custody->root_fd, "schemas", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (custody->schemas_fd < 0 || fstat(custody->schemas_fd, &custody->schemas_stat) != 0
        || !private_directory(&custody->schemas_stat)) goto fail;
    if (mkdirat(custody->schemas_fd, "v1", 0700) != 0) goto fail;
    custody->version_fd = openat(
        custody->schemas_fd, "v1", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (custody->version_fd < 0 || fstat(custody->version_fd, &custody->version_stat) != 0
        || !private_directory(&custody->version_stat)) goto fail;
    for (size_t index = 0; index < SPACES_CODEX_DISCOVERY_BODY_COUNT; index += 1) {
        int parent = body_parent(custody, index);
        const char *name = body_names[index];
        custody->body_fd[index] = openat(
            parent, name, O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
        if (custody->body_fd[index] < 0 || fstat(custody->body_fd[index], &custody->body_stat[index]) != 0
            || !S_ISREG(custody->body_stat[index].st_mode)
            || custody->body_stat[index].st_uid != geteuid()
            || (custody->body_stat[index].st_mode & 07777) != 0600
            || custody->body_stat[index].st_nlink != 1) goto fail;
    }
    if (fstat(custody->root_fd, &custody->root_stat) != 0
        || fstat(custody->schemas_fd, &custody->schemas_stat) != 0
        || fstat(custody->version_fd, &custody->version_stat) != 0) goto fail;
    custody->created = true;
    custody->valid = true;
    return true;
fail:
    spaces_codex_discovery_custody_clear(custody);
    return false;
}

bool spaces_codex_discovery_custody_take(
    spaces_codex_discovery_custody_t *custody,
    spaces_codex_discovery_body_bytes_t output[SPACES_CODEX_DISCOVERY_BODY_COUNT]
) {
    if (custody == NULL || output == NULL || !custody->created || !custody->valid) return false;
    memset(output, 0, sizeof(*output) * SPACES_CODEX_DISCOVERY_BODY_COUNT);
    struct stat current_root;
    struct stat current_schemas;
    struct stat current_version;
    if (fstat(custody->root_fd, &current_root) != 0
        || fstat(custody->schemas_fd, &current_schemas) != 0
        || fstat(custody->version_fd, &current_version) != 0
        || !directory_identity_equal(&current_root, &custody->root_stat)
        || !directory_identity_equal(&current_schemas, &custody->schemas_stat)
        || !directory_identity_equal(&current_version, &custody->version_stat)) return false;
    for (size_t index = 0; index < SPACES_CODEX_DISCOVERY_BODY_COUNT; index += 1) {
        struct stat before;
        if (fstat(custody->body_fd[index], &before) != 0
            || !S_ISREG(before.st_mode) || before.st_uid != geteuid()
            || (before.st_mode & 07777) != 0600 || before.st_nlink != 1
            || custody->body_stat[index].st_nlink != 1
            || before.st_size <= 0 || before.st_size > SPACES_CODEX_DISCOVERY_MAX_BODY_BYTES
            || !named_body_identity(custody, index, &before)
            || !directory_identity_equal(&before, &custody->body_stat[index])) goto fail;
        size_t length = (size_t)before.st_size;
        void *bytes = malloc(length);
        if (bytes == NULL) goto fail;
        if (lseek(custody->body_fd[index], 0, SEEK_SET) < 0) {
            free(bytes); goto fail;
        }
        size_t offset = 0;
        while (offset < length) {
            ssize_t count = read(custody->body_fd[index], (char *)bytes + offset, length - offset);
            if (count < 0 && errno == EINTR) continue;
            if (count <= 0) break;
            offset += (size_t)count;
        }
        char extra;
        ssize_t extra_count;
        do extra_count = read(custody->body_fd[index], &extra, 1); while (extra_count < 0 && errno == EINTR);
        struct stat after;
        bool stable = offset == length && extra_count == 0 && fstat(custody->body_fd[index], &after) == 0
            && file_identity_equal(&before, &after)
            && named_body_identity(custody, index, &after);
        if (!stable) { free(bytes); goto fail; }
        output[index].bytes = bytes;
        output[index].length = length;
    }
    return true;
fail:
    clear_outputs(output);
    custody->valid = false;
    return false;
}
