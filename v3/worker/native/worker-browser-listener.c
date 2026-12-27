#include "worker-browser-listener.h"
#include "SpacesAuthenticatedPeer.h"
#include "SpacesBrowserHandoff.h"
#include "SpacesEnrollmentAuthorizationURL.h"
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <poll.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

struct spaces_browser_listener {
    atomic_uint references;
    pthread_mutex_t lock;
    bool cancelled, attempted, consumed;
    uint64_t generation;
    int listener, connection;
    char helper[PATH_MAX], directory[80], socket_path[104], team[129];
    uint8_t helper_digest[32];
};

static const char *helper_identifier = "dev.spaceskit.Spaces.browser-handoff";

static bool helper_identity(spaces_browser_listener_t *value) {
    SecCodeRef self = NULL; CFDictionaryRef info = NULL;
    bool ok = SecCodeCopySelf(kSecCSDefaultFlags, &self) == errSecSuccess &&
        SecCodeCopySigningInformation(self, kSecCSSigningInformation, &info) == errSecSuccess;
    CFTypeRef team = ok ? CFDictionaryGetValue(info, kSecCodeInfoTeamIdentifier) : NULL;
    ok = team && CFGetTypeID(team) == CFStringGetTypeID() &&
        CFStringGetCString(team, value->team, sizeof(value->team), kCFStringEncodingUTF8) &&
        strlen(value->team) == 10;
    if (info) CFRelease(info);
    if (self) CFRelease(self);
    if (!ok) return false;
    char path[PATH_MAX]; uint32_t size = sizeof(path); uint8_t digest[32];
    if (_NSGetExecutablePath(path, &size) != 0 || !realpath(path, value->helper) ||
        !spaces_copy_verified_code_file_digest(value->helper, "dev.spaceskit.Spaces.worker-runtime",
            value->team, digest)) return false;
    char *name = strrchr(value->helper, '/');
    if (!name || strcmp(name + 1, "SpacesWorkerRuntime") != 0) return false;
    if ((size_t)(name + 1 - value->helper) + strlen("SpacesBrowserHandoff") >= sizeof(value->helper)) return false;
    strcpy(name + 1, "SpacesBrowserHandoff");
    return realpath(value->helper, path) && !strcmp(path, value->helper) &&
        spaces_copy_verified_code_file_digest(value->helper, helper_identifier, value->team, value->helper_digest);
}

spaces_browser_listener_t *spaces_browser_listener_create(uint64_t generation) {
    if (!generation) return NULL;
    spaces_browser_listener_t *value = calloc(1, sizeof(*value));
    if (!value) return NULL;
    value->listener = value->connection = -1;
    value->generation = generation;
    atomic_init(&value->references, 1);
    if (pthread_mutex_init(&value->lock, NULL) != 0) { free(value); return NULL; }
    if (!helper_identity(value)) goto failed;
    strcpy(value->directory, "/private/tmp/spaces-claude-enrollment-XXXXXX");
    if (!mkdtemp(value->directory)) { value->directory[0] = 0; goto failed; }
    int count = snprintf(value->socket_path, sizeof(value->socket_path), "%s/socket", value->directory);
    if (count <= 0 || (size_t)count >= sizeof(value->socket_path)) goto failed;
    struct sockaddr_un address = {.sun_family = AF_UNIX};
    strcpy(address.sun_path, value->socket_path);
    value->listener = socket(AF_UNIX, SOCK_STREAM, 0);
    if (value->listener < 0 || fcntl(value->listener, F_SETFD, FD_CLOEXEC) != 0 ||
        fcntl(value->listener, F_SETFL, O_NONBLOCK) != 0 ||
        bind(value->listener, (struct sockaddr *)&address, sizeof(address)) != 0 ||
        chmod(value->socket_path, 0600) != 0 || listen(value->listener, 1) != 0) goto failed;
    return value;
failed:
    spaces_browser_listener_release(value);
    return NULL;
}

const char *spaces_browser_listener_helper(const spaces_browser_listener_t *value) { return value ? value->helper : NULL; }
const char *spaces_browser_listener_socket(const spaces_browser_listener_t *value) { return value ? value->socket_path : NULL; }
void spaces_browser_listener_retain(spaces_browser_listener_t *value) {
    if (value) atomic_fetch_add_explicit(&value->references, 1, memory_order_relaxed);
}
void spaces_browser_listener_cancel(spaces_browser_listener_t *value) {
    if (!value) return;
    pthread_mutex_lock(&value->lock);
    value->cancelled = true;
    if (value->connection >= 0) shutdown(value->connection, SHUT_RDWR);
    if (value->listener >= 0) shutdown(value->listener, SHUT_RDWR);
    pthread_mutex_unlock(&value->lock);
}
void spaces_browser_listener_release(spaces_browser_listener_t *value) {
    if (!value || atomic_fetch_sub_explicit(&value->references, 1, memory_order_acq_rel) != 1) return;
    if (value->connection >= 0) close(value->connection);
    if (value->listener >= 0) close(value->listener);
    if (value->socket_path[0]) unlink(value->socket_path);
    if (value->directory[0]) rmdir(value->directory);
    pthread_mutex_destroy(&value->lock);
    free(value);
}

typedef struct {
    spaces_browser_listener_t *value;
    pid_t child, helper_pid;
    int helper_version, connection;
    spaces_browser_child_check_t check;
    void *context;
    uint8_t *url;
    size_t *length;
} admission_t;

static bool admit(void *opaque, uint64_t generation, pid_t parent, const uint8_t *url, size_t length) {
    admission_t *state = opaque; spaces_browser_listener_t *value = state->value;
    if (generation != value->generation || parent != state->child || !length || length > 2048 ||
        !spaces_claude_browser_authorization_url_valid(url, length)) return false;
    uint8_t digest[32]; pid_t pid = 0; int version = 0; struct proc_bsdinfo process;
    if (!spaces_copy_authenticated_socket_peer_digest(state->connection, helper_identifier, value->team,
            digest, &pid, &version) || pid != state->helper_pid || version != state->helper_version ||
        memcmp(digest, value->helper_digest, 32) ||
        proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &process, sizeof(process)) != sizeof(process) ||
        process.pbi_ppid != (uint32_t)state->child || !state->check(state->context, state->child)) return false;
    pthread_mutex_lock(&value->lock);
    bool ok = !value->cancelled && !value->consumed;
    if (ok) {
        value->consumed = true;
        memcpy(state->url, url, length); *state->length = length;
    }
    pthread_mutex_unlock(&value->lock);
    return ok;
}

bool spaces_browser_listener_receive(
    spaces_browser_listener_t *value, pid_t child, uint32_t timeout_ms,
    spaces_browser_child_check_t check, void *context, uint8_t url[2048], size_t *length
) {
    if (url) memset(url, 0, 2048);
    if (length) *length = 0;
    if (!value || child <= 0 || !check || !url || !length || !timeout_ms || timeout_ms > 10000) return false;
    spaces_browser_listener_retain(value);
    pthread_mutex_lock(&value->lock);
    bool allowed = !value->cancelled && !value->attempted;
    if (allowed) value->attempted = true;
    pthread_mutex_unlock(&value->lock);
    if (!allowed) { spaces_browser_listener_release(value); return false; }
    bool ok = false;
    uint64_t started = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) / 1000000;
    uint64_t deadline = started + timeout_ms;
    int connection = -1;
    while (connection < 0) {
        pthread_mutex_lock(&value->lock);
        bool stopped = value->cancelled;
        pthread_mutex_unlock(&value->lock);
        if (stopped) goto done;
        uint64_t now = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) / 1000000;
        if (now >= deadline) goto done;
        struct pollfd pending = {.fd = value->listener, .events = POLLIN};
        // Darwin does not reliably wake poll when a listening socket is shut down.
        // Check cancellation within 50ms without closing/reusing a polled descriptor.
        int remaining = (int)(deadline - now);
        int ready = poll(&pending, 1, remaining < 50 ? remaining : 50);
        if (ready < 0 && errno == EINTR) continue;
        if (ready == 0) continue;
        if (ready < 0 || !(pending.revents & POLLIN)) goto done;
        connection = accept(value->listener, NULL, NULL);
        if (connection < 0 && errno != EINTR && errno != EAGAIN) goto done;
    }
    pthread_mutex_lock(&value->lock);
    value->connection = connection;
    bool cancelled = value->cancelled;
    pthread_mutex_unlock(&value->lock);
    admission_t state = {.value = value, .child = child, .connection = connection,
        .check = check, .context = context, .url = url, .length = length};
    uint8_t digest[32];
    if (cancelled || fcntl(connection, F_SETFD, FD_CLOEXEC) != 0 ||
        !spaces_copy_authenticated_socket_peer_digest(connection, helper_identifier, value->team,
            digest, &state.helper_pid, &state.helper_version) || memcmp(digest, value->helper_digest, 32)) goto done;
    uint64_t now = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) / 1000000;
    if (now >= deadline) goto done;
    ok = spaces_browser_handoff_receive(connection, value->generation, (uint32_t)(deadline - now), admit, &state);
done:
    spaces_browser_listener_cancel(value);
    pthread_mutex_lock(&value->lock);
    if (value->connection >= 0) { close(value->connection); value->connection = -1; }
    pthread_mutex_unlock(&value->lock);
    if (!ok) { memset(url, 0, 2048); *length = 0; }
    spaces_browser_listener_release(value);
    return ok;
}
