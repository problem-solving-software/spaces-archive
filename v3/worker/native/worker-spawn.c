#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <spawn.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include "worker-installed-image-policy.h"
#include "worker-spawn-image.h"
#include "worker-spawn-claude-code.h"
#include "worker-spawn-claude-local-account.h"
#include "worker-spawn-codex-local-account.h"
#include "worker-browser-listener.h"
#include "codex-discovery-diagnostic-bridge.h"
typedef struct napi_env__ *napi_env;
typedef struct napi_value__ *napi_value;
typedef struct napi_callback_info__ *napi_callback_info;
typedef int32_t napi_status;
typedef napi_value (*napi_callback)(napi_env, napi_callback_info);
typedef void (*napi_finalize)(napi_env, void *, void *);
extern napi_status napi_get_cb_info(
    napi_env, napi_callback_info, size_t *, napi_value *, napi_value *, void **);
extern napi_status napi_create_int32(napi_env, int32_t, napi_value *);
extern napi_status napi_get_value_string_utf8(
    napi_env, napi_value, char *, size_t, size_t *);
extern napi_status napi_get_named_property(
    napi_env, napi_value, const char *, napi_value *);
extern napi_status napi_get_property_names(napi_env, napi_value, napi_value *);
extern napi_status napi_get_all_property_names(napi_env, napi_value, int, int, int, napi_value *);
extern napi_status napi_get_array_length(napi_env, napi_value, uint32_t *);
extern napi_status napi_get_element(napi_env, napi_value, uint32_t, napi_value *);
extern napi_status napi_set_named_property(
    napi_env, napi_value, const char *, napi_value);
extern napi_status napi_create_object(napi_env, napi_value *);
extern napi_status napi_get_boolean(napi_env, bool, napi_value *);
extern napi_status napi_get_value_bool(napi_env, napi_value, bool *);
extern napi_status napi_create_function(
    napi_env, const char *, size_t, napi_callback, void *, napi_value *);
extern napi_status napi_throw_error(napi_env, const char *, const char *);
extern napi_status napi_get_typedarray_info(
    napi_env, napi_value, int *, size_t *, void **, napi_value *, size_t *);
extern napi_status napi_is_typedarray(napi_env, napi_value, bool *);
extern napi_status napi_typeof(napi_env, napi_value, int *);
extern napi_status napi_create_external(
    napi_env, void *, napi_finalize, void *, napi_value *);
extern napi_status napi_get_value_external(napi_env, napi_value, void **);
extern napi_status napi_create_buffer_copy(
    napi_env, size_t, const void *, void **, napi_value *);
typedef struct napi_deferred__ *napi_deferred;
typedef struct napi_async_work__ *napi_async_work;
typedef struct napi_ref__ *napi_ref;
extern napi_status napi_create_reference(
    napi_env, napi_value, uint32_t, napi_ref *);
extern napi_status napi_get_reference_value(napi_env, napi_ref, napi_value *);
extern napi_status napi_delete_reference(napi_env, napi_ref);
extern napi_status napi_create_promise(napi_env, napi_deferred *, napi_value *);
extern napi_status napi_resolve_deferred(napi_env, napi_deferred, napi_value);
extern napi_status napi_reject_deferred(napi_env, napi_deferred, napi_value);
extern napi_status napi_create_string_utf8(
    napi_env, const char *, size_t, napi_value *);
extern napi_status napi_create_error(napi_env, napi_value, napi_value, napi_value *);
extern napi_status napi_create_async_work(
    napi_env, napi_value, napi_value,
    void (*)(napi_env, void *), void (*)(napi_env, napi_status, void *),
    void *, napi_async_work *);
extern napi_status napi_queue_async_work(napi_env, napi_async_work);
extern napi_status napi_delete_async_work(napi_env, napi_async_work);
extern napi_status napi_get_undefined(napi_env, napi_value *);
extern napi_status napi_get_value_bigint_uint64(
    napi_env, napi_value, uint64_t *, bool *);
#ifndef SPACES_WORKER_SPAWN_SKIP_STATIC_VALIDATION
#define SPACES_WORKER_SPAWN_SKIP_STATIC_VALIDATION 0
#endif
#ifndef SPACES_WORKER_SPAWN_FAIL_RESULT_BUILD
#define SPACES_WORKER_SPAWN_FAIL_RESULT_BUILD 0
#endif
#ifndef SPACES_WORKER_SPAWN_FAIL_LIVE_VALIDATION
#define SPACES_WORKER_SPAWN_FAIL_LIVE_VALIDATION 0
#endif
#ifndef SPACES_WORKER_SPAWN_FAIL_DISCARD
#define SPACES_WORKER_SPAWN_FAIL_DISCARD 0
#endif
#ifndef SPACES_WORKER_SPAWN_TEST_SEAM
#define SPACES_WORKER_SPAWN_TEST_SEAM 0
#endif
#ifndef SPACES_WORKER_SPAWN_TEST_GENERATION_EXHAUSTED
#define SPACES_WORKER_SPAWN_TEST_GENERATION_EXHAUSTED 0
#endif
#define SPACES_NAPI_UNDEFINED 0
#define SPACES_NAPI_BOOLEAN 2
#define SPACES_NAPI_STRING 4
#define SPACES_NAPI_EXTERNAL 8
#define SPACES_NAPI_BIGINT 9
#define SPACES_NAPI_UINT8_ARRAY 1
#define SPACES_SPAWN_CDHASH_LENGTH 20
#include "worker-spawn-codex-arguments.inc"
static const char *const spaces_spawn_version_argument = "--version";
static const char *const spaces_spawn_schema_argument_one = "app-server";
static const char *const spaces_spawn_schema_argument_two = "generate-json-schema";
static const char *const spaces_spawn_schema_argument_three = "--out";
static const char *const spaces_spawn_path_value = "PATH=/usr/bin:/bin";
static const char *const spaces_spawn_tmpdir_value = "TMPDIR=/private/tmp";
static const char *const spaces_spawn_lang_value = "LANG=C";
static const char *const spaces_spawn_lc_all_value = "LC_ALL=C";
static const char *const spaces_spawn_no_color_value = "NO_COLOR=1";
struct spaces_spawn_wait_request;
typedef enum {
    SPACES_SPAWN_PROVIDER = 0,
    SPACES_SPAWN_DISCOVERY_VERSION = 1,
    SPACES_SPAWN_DISCOVERY_SCHEMA = 2,
    SPACES_SPAWN_CLAUDE_CODE = 3,
    SPACES_SPAWN_CLAUDE_ACCOUNT_PROBE = 4,
    SPACES_SPAWN_CLAUDE_LOGIN = 5,
    /* Status only, against the existing local user's account. Never a turn, login or cleanup. */
    SPACES_SPAWN_CLAUDE_LOCAL_ACCOUNT_PROBE = 6,
    /* Read-only app-server child bound to one Spaces-owned Unix socket. */
    SPACES_SPAWN_CODEX_OBSERVER = 7,
} spaces_spawn_mode_t;
#define SPACES_DISCOVERY_SCHEMA_COUNT 4
#define SPACES_DIAGNOSTIC_SCHEMA_COUNT SPACES_CODEX_DISCOVERY_BODY_COUNT
#define SPACES_DISCOVERY_MAX_SCHEMA_BYTES (16U * 1024U * 1024U)
static const char *const spaces_discovery_schema_names[SPACES_DISCOVERY_SCHEMA_COUNT] = {
    "codex_app_server_protocol.schemas.json",
    "codex_app_server_protocol.v2.schemas.json",
    "ClientRequest.json",
    "ClientNotification.json",
};
typedef struct {
    spaces_spawn_mode_t mode;
    int root_fd;
    int codex_fd;
    int schemas_fd;
    char root_path[PATH_MAX];
    struct stat root_stat;
    struct stat codex_stat;
    struct stat schemas_stat;
    struct stat schema_files[SPACES_DISCOVERY_SCHEMA_COUNT];
    bool diagnostic;
    spaces_codex_discovery_diagnostic_bridge_t diagnostic_bridge;
} spaces_discovery_custody_t;
typedef struct {
    pid_t pid;
    bool live;
    bool reaped;
    bool fenced;
    uint64_t generation;
    const void *token;
    bool wait_started;
    struct spaces_spawn_wait_request *wait_request;
    spaces_discovery_custody_t custody;
    spaces_browser_listener_t *browser;
    bool browser_requested, browser_cancelled;
    spaces_spawn_identity_t browser_identity;
    int browser_image_fd;
    struct stat browser_image_status;
} spaces_spawn_slot_t;
static spaces_spawn_slot_t spaces_spawn_slot = {
    .pid = 0, .live = false, .reaped = true, .fenced = false,
    .generation = 0, .token = NULL, .wait_started = false, .wait_request = NULL,
    .browser_image_fd = -1,
    .custody = { .mode = SPACES_SPAWN_PROVIDER, .root_fd = -1,
        .codex_fd = -1, .schemas_fd = -1 },
};
static bool spaces_enrollment_main_output_attempted = false;
static int32_t spaces_enrollment_main_output_status = 0;
typedef struct {
    uint64_t generation;
} spaces_spawn_token_t;
static uint64_t spaces_spawn_next_generation =
#if SPACES_WORKER_SPAWN_TEST_GENERATION_EXHAUSTED
    UINT64_MAX;
#else
    0;
#endif
static void spaces_spawn_token_finalize(napi_env env, void *data, void *hint) {
    (void)env;
    (void)hint;
    free(data);
}
static bool spaces_spawn_throw(napi_env env, const char *code) {
    (void)napi_throw_error(env, code, code);
    return false;
}
static void spaces_discovery_custody_init(spaces_discovery_custody_t *custody) {
    memset(custody, 0, sizeof(*custody));
    custody->mode = SPACES_SPAWN_PROVIDER;
    custody->root_fd = -1;
    custody->codex_fd = -1;
    custody->schemas_fd = -1;
    spaces_codex_discovery_diagnostic_bridge_init(&custody->diagnostic_bridge);
}
static bool spaces_discovery_directory_is_private(const struct stat *facts) {
    return S_ISDIR(facts->st_mode) && facts->st_uid == geteuid()
        && (facts->st_mode & 07777) == 0700;
}
static bool spaces_discovery_directory_identity_matches(
    const struct stat *left, const struct stat *right
) {
    return left->st_dev == right->st_dev && left->st_ino == right->st_ino
        && left->st_uid == right->st_uid
        && (left->st_mode & (S_IFMT | 07777)) == (right->st_mode & (S_IFMT | 07777));
}
#include "codex-discovery-custody-runtime.inc"
static bool spaces_discovery_create_custody(
    spaces_spawn_mode_t mode, spaces_discovery_custody_t *custody, bool diagnostic
) {
    spaces_discovery_custody_init(custody);
    custody->mode = mode;
    custody->diagnostic = diagnostic;
    if (diagnostic) {
        return spaces_codex_discovery_diagnostic_bridge_create(
            &custody->diagnostic_bridge, &custody->root_fd, &custody->schemas_fd,
            custody->root_path);
    }
    char template[] = "/private/tmp/spaces-codex-discovery.XXXXXX";
    char *created = mkdtemp(template);
    if (created == NULL || strlen(created) >= sizeof(custody->root_path)) return false;
    memcpy(custody->root_path, created, strlen(created) + 1);
    if (chmod(created, 0700) != 0
        || lstat(created, &custody->root_stat) != 0
        || !spaces_discovery_directory_is_private(&custody->root_stat)) goto fail;
    custody->root_fd = open(created, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    struct stat opened_root;
    if (custody->root_fd < 0 || fstat(custody->root_fd, &opened_root) != 0
        || !spaces_discovery_directory_identity_matches(&custody->root_stat, &opened_root)) goto fail;
    if (mkdirat(custody->root_fd, ".codex", 0700) != 0) goto fail;
    custody->codex_fd = openat(
        custody->root_fd, ".codex", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (custody->codex_fd < 0 || fstat(custody->codex_fd, &custody->codex_stat) != 0
        || !spaces_discovery_directory_is_private(&custody->codex_stat)) goto fail;
    if (mkdirat(custody->root_fd, "schemas", 0700) != 0) goto fail;
    custody->schemas_fd = openat(
        custody->root_fd, "schemas", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (custody->schemas_fd < 0
        || fstat(custody->schemas_fd, &custody->schemas_stat) != 0
        || !spaces_discovery_directory_is_private(&custody->schemas_stat)) goto fail;
    if (mode == SPACES_SPAWN_DISCOVERY_SCHEMA) {
        for (size_t index = 0; index < SPACES_DISCOVERY_SCHEMA_COUNT; index += 1) {
            int descriptor = openat(
                custody->schemas_fd, spaces_discovery_schema_names[index],
                O_CREAT | O_EXCL | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0600);
            if (descriptor < 0
                || fstat(descriptor, &custody->schema_files[index]) != 0) {
                if (descriptor >= 0) (void)close(descriptor);
                goto fail;
            }
            (void)close(descriptor);
        }
    }
    return true;
fail:
    spaces_discovery_custody_clear(custody);
    return false;
}
static void spaces_spawn_close_descriptor(int *descriptor) {
    if (*descriptor >= 0) {
        (void)close(*descriptor);
        *descriptor = -1;
    }
}
static void spaces_spawn_cancel_browser(void) {
    spaces_spawn_slot.browser_cancelled = true;
    if (spaces_spawn_slot.browser) spaces_browser_listener_cancel(spaces_spawn_slot.browser);
}
static void spaces_spawn_clear_browser(void) {
    spaces_spawn_cancel_browser();
    if (spaces_spawn_slot.browser) spaces_browser_listener_release(spaces_spawn_slot.browser);
    spaces_spawn_slot.browser = NULL;
    spaces_spawn_close_descriptor(&spaces_spawn_slot.browser_image_fd);
    spaces_spawn_slot.browser_requested = false;
}
static void spaces_spawn_fail_stop(void) {
    spaces_spawn_clear_browser();
    spaces_discovery_custody_clear(&spaces_spawn_slot.custody);
    spaces_spawn_slot.fenced = true; spaces_spawn_slot.live = false;
    spaces_spawn_slot.reaped = false; spaces_spawn_slot.pid = 0;
    spaces_spawn_slot.generation = 0; spaces_spawn_slot.token = NULL;
    spaces_spawn_slot.wait_started = false; spaces_spawn_slot.wait_request = NULL;
}
static bool spaces_spawn_release_slot(void) {
    spaces_spawn_clear_browser();
    bool cleanup_ok = spaces_discovery_custody_clear(&spaces_spawn_slot.custody);
    if (!cleanup_ok) {
        spaces_spawn_slot.fenced = true;
        spaces_spawn_slot.reaped = false;
        spaces_spawn_slot.live = false;
        spaces_spawn_slot.pid = 0;
        spaces_spawn_slot.generation = 0;
        spaces_spawn_slot.token = NULL;
        spaces_spawn_slot.wait_started = false;
        spaces_spawn_slot.wait_request = NULL;
        return false;
    }
    spaces_spawn_slot.reaped = true;
    spaces_spawn_slot.live = false;
    spaces_spawn_slot.pid = 0;
    spaces_spawn_slot.generation = 0;
    spaces_spawn_slot.token = NULL;
    spaces_spawn_slot.wait_started = false;
    spaces_spawn_slot.wait_request = NULL;
    return true;
}
static bool spaces_spawn_reap_exactly(pid_t pid, int *status) {
    if (pid <= 0) return false;
    pid_t reaped = -1;
    do {
        reaped = waitpid(pid, status, 0);
    } while (reaped < 0 && errno == EINTR);
    return reaped == pid;
}
static bool spaces_spawn_observe_exit_pinned(pid_t pid) {
    /* WNOWAIT is load-bearing: observe the exact child without consuming its
     * status, so the later owner can still reap that same positive pid. */
    if (pid <= 0) return false;
    siginfo_t information;
    int outcome = -1;
    do {
        memset(&information, 0, sizeof(information));
        outcome = waitid(P_PID, (id_t)pid, &information, WEXITED | WNOWAIT);
    } while (outcome != 0 && errno == EINTR);
    if (outcome != 0) return false;
    return information.si_pid == pid;
}
static bool spaces_spawn_discard_suspended_child(pid_t pid) {
    /* Every post-spawn failure has exactly two outcomes: this positive pid is
     * reaped, or fail-stop retains the singleton fence permanently closed.
     * There is no third outcome that releases the slot on a guess and permits
     * a respawn beside a child the Worker failed to account for. */
    /* Never signal -pid: the child shares the Worker's process group. */
    if (pid <= 0) return false;
    if (kill(pid, SIGKILL) != 0 && errno != ESRCH) return false;
    int status = 0;
    if (!spaces_spawn_reap_exactly(pid, &status)) return false;
#if SPACES_WORKER_SPAWN_FAIL_DISCARD
    return false;
#else
    return true;
#endif
}

#include "worker-spawn-launch.inc"
static pid_t spaces_spawn_resolve_handle(napi_env env, napi_callback_info info) {
    size_t argument_count = 1;
    napi_value argument = NULL;
    void *token = NULL;
    int type = -1;
    if (napi_get_cb_info(env, info, &argument_count, &argument, NULL, NULL) != 0
        || argument_count != 1) {
        return -1;
    }
    if (napi_typeof(env, argument, &type) != 0 || type != SPACES_NAPI_EXTERNAL) return -1;
    if (napi_get_value_external(env, argument, &token) != 0) return -1;
    if (token == NULL) return -1;
    if (spaces_spawn_slot.fenced) return -1;
    if (!spaces_spawn_slot.live || spaces_spawn_slot.reaped) return -1;
    if (spaces_spawn_slot.pid <= 0) return -1;
    if (token != spaces_spawn_slot.token) return -1;
    if (((const spaces_spawn_token_t *)token)->generation != spaces_spawn_slot.generation) {
        return -1;
    }
    if (spaces_spawn_slot.generation == 0) return -1;
    return spaces_spawn_slot.pid;
}
static napi_value spaces_spawn_signal(
    napi_env env,
    napi_callback_info info,
    int signal_number
) {
    pid_t pid = spaces_spawn_resolve_handle(env, info);
    napi_value result = NULL;
    if (pid <= 0) {
        spaces_spawn_throw(env, "SPAWN_HANDLE_INVALID");
        return NULL;
    }
    spaces_spawn_cancel_browser();
    int32_t outcome = kill(pid, signal_number) == 0 ? 0 : errno;
    if (napi_create_int32(env, outcome, &result) != 0) {
        spaces_spawn_throw(env, "SPAWN_RESULT_INVALID");
        return NULL;
    }
    return result;
}
static napi_value interrupt_child(napi_env env, napi_callback_info info) {
    return spaces_spawn_signal(env, info, SIGINT);
}
static napi_value terminate_child(napi_env env, napi_callback_info info) {
    return spaces_spawn_signal(env, info, SIGKILL);
}
static napi_value close_enrollment_main_output(napi_env env, napi_callback_info info) {
    size_t argument_count = 1;
    if (napi_get_cb_info(env, info, &argument_count, NULL, NULL, NULL) != 0
        || argument_count != 0) {
        spaces_spawn_throw(env, "SPAWN_REQUEST_INVALID");
        return NULL;
    }
    if (!spaces_enrollment_main_output_attempted) {
        // Mark before close: EINTR leaves the descriptor state ambiguous, so a retry could
        // close a descriptor that has since been reused by another operation.
        spaces_enrollment_main_output_attempted = true;
        if (close(STDOUT_FILENO) != 0) spaces_enrollment_main_output_status = errno;
    }
    int32_t outcome = spaces_enrollment_main_output_status;
    napi_value result = NULL;
    if (napi_create_int32(env, outcome, &result) != 0) {
        spaces_spawn_throw(env, "SPAWN_RESULT_INVALID");
        return NULL;
    }
    return result;
}
#include "worker-spawn-wait.inc"
#include "worker-spawn-browser.inc"
__attribute__((visibility("default")))
napi_value napi_register_module_v1(napi_env env, napi_value exports) {
    struct {
        const char *name;
        napi_callback callback;
    } entries[] = {
        {"spawnVerifiedInstalledCodex", spawn_verified_installed_codex},
#if !SPACES_WORKER_SPAWN_TEST_SEAM || defined(SPACES_WORKER_SPAWN_TEST_CODEX_OBSERVER)
        {"spawnVerifiedInstalledCodexObserver", spawn_verified_installed_codex_observer},
#endif
#if !SPACES_WORKER_SPAWN_TEST_SEAM || defined(SPACES_WORKER_SPAWN_TEST_CLAUDE_EXECUTABLE)
        {"spawnVerifiedInstalledClaudeCode", spawn_verified_installed_claude_code},
        {"spawnVerifiedInstalledClaudeCodeAccountProbe", spawn_verified_installed_claude_code_account_probe},
        {"spawnVerifiedInstalledClaudeCodeLocalAccountProbe", spawn_verified_installed_claude_code_local_account_probe},
        {"spawnVerifiedInstalledClaudeCodeLogin", spawn_verified_installed_claude_code_login},
        {"takeClaudeCodeBrowserRequest", take_claude_code_browser_request},
#endif
        {"spawnVerifiedInstalledCodexVersion", spawn_verified_installed_codex_version},
        {"spawnVerifiedInstalledCodexSchema", spawn_verified_installed_codex_schema},
        {"interrupt", interrupt_child},
        {"terminate", terminate_child},
        {"closeEnrollmentMainOutput", close_enrollment_main_output},
        {"wait", wait_for_child},
    };
    for (size_t index = 0; index < sizeof(entries) / sizeof(entries[0]); index += 1) {
        napi_value function = NULL;
        if (napi_create_function(
                env, entries[index].name, (size_t)-1,
                entries[index].callback, NULL, &function) != 0) {
            return NULL;
        }
        if (napi_set_named_property(env, exports, entries[index].name, function) != 0) {
            return NULL;
        }
    }
    return exports;
}
