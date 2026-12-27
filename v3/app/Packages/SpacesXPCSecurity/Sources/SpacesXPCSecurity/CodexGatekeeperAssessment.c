#include "CodexGatekeeperAssessment.h"

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static char *spaces_codex_empty_environment[] = { NULL };

static bool spaces_codex_reap_child(pid_t child, int *status) {
    if (kill(child, SIGKILL) != 0 && errno != ESRCH) return false;
    for (;;) {
        pid_t result = waitpid(child, status, 0);
        if (result == child) return true;
        if (result < 0 && errno == EINTR) continue;
        return false;
    }
}

bool spaces_codex_gatekeeper_assessment(const char *path) {
    int output_pipe[2];
    if (path == NULL || pipe(output_pipe) != 0) return false;
    posix_spawn_file_actions_t actions;
    if (posix_spawn_file_actions_init(&actions) != 0
        || posix_spawn_file_actions_adddup2(&actions, output_pipe[1], STDOUT_FILENO) != 0
        || posix_spawn_file_actions_adddup2(&actions, output_pipe[1], STDERR_FILENO) != 0
        || posix_spawn_file_actions_addclose(&actions, output_pipe[0]) != 0
        || posix_spawn_file_actions_addclose(&actions, output_pipe[1]) != 0) {
        close(output_pipe[0]);
        close(output_pipe[1]);
        return false;
    }
    posix_spawnattr_t attributes;
    if (posix_spawnattr_init(&attributes) != 0) {
        posix_spawn_file_actions_destroy(&actions);
        close(output_pipe[0]); close(output_pipe[1]);
        return false;
    }
    if (posix_spawnattr_setflags(&attributes, POSIX_SPAWN_CLOEXEC_DEFAULT) != 0) {
        posix_spawnattr_destroy(&attributes);
        posix_spawn_file_actions_destroy(&actions);
        close(output_pipe[0]); close(output_pipe[1]);
        return false;
    }
    char *arguments[] = {
        "/usr/sbin/spctl", "--assess", "--type", "execute", "--verbose=4",
        (char *)path, NULL
    };
    pid_t child = 0;
    int spawn_result = posix_spawn(
        &child, "/usr/sbin/spctl", &actions, &attributes, arguments,
        spaces_codex_empty_environment
    );
    posix_spawnattr_destroy(&attributes);
    posix_spawn_file_actions_destroy(&actions);
    close(output_pipe[1]);
    if (spawn_result != 0) { close(output_pipe[0]); return false; }
    int flags = fcntl(output_pipe[0], F_GETFL, 0);
    if (flags < 0 || fcntl(output_pipe[0], F_SETFL, flags | O_NONBLOCK) != 0) {
        int ignored_status = 0;
        (void)spaces_codex_reap_child(child, &ignored_status);
        close(output_pipe[0]);
        return false;
    }
    char output[4096] = {0};
    char discard[256];
    size_t used = 0;
    int status = 0;
    bool child_done = false, output_complete = false, overflow = false, hard_error = false;
    struct timespec started;
    if (clock_gettime(CLOCK_MONOTONIC, &started) != 0) {
        (void)spaces_codex_reap_child(child, &status);
        close(output_pipe[0]);
        return false;
    }
    for (;;) {
        char *destination = used + 1 < sizeof(output) ? output + used : discard;
        size_t capacity = used + 1 < sizeof(output) ? sizeof(output) - used - 1 : sizeof(discard);
        ssize_t count = read(output_pipe[0], destination, capacity);
        if (count > 0) {
            if (destination == output + used) used += (size_t)count;
            else overflow = true;
        } else if (count == 0) output_complete = true;
        else if (errno != EAGAIN && errno != EINTR) { output_complete = true; hard_error = true; }
        if (!child_done) {
            pid_t result = waitpid(child, &status, WNOHANG);
            if (result == child) child_done = true;
            else if (result < 0 && errno != EINTR) { hard_error = true; break; }
        }
        struct timespec now;
        if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) { hard_error = true; break; }
        int elapsed_ms = (int)((now.tv_sec - started.tv_sec) * 1000
            + (now.tv_nsec - started.tv_nsec) / 1000000);
        if (elapsed_ms >= 2000) { hard_error = true; break; }
        if (child_done && output_complete) break;
        struct pollfd descriptor = { output_pipe[0], POLLIN | POLLHUP, 0 };
        int poll_result = poll(&descriptor, 1, 20);
        if (poll_result < 0 && errno != EINTR) { hard_error = true; break; }
    }
    if (!child_done && !spaces_codex_reap_child(child, &status)) hard_error = true;
    close(output_pipe[0]);
    output[used] = '\0';
    return !hard_error && child_done && output_complete && !overflow
        && WIFEXITED(status) && WEXITSTATUS(status) == 0
        && strstr(output, "accepted") != NULL
        && strstr(output, "source=Notarized Developer ID") != NULL;
}
