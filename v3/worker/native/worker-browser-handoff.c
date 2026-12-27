// One-shot Claude browser-request relay. No browser/Apple effects or URL logging.
#include "SpacesAuthenticatedPeer.h"
#include "SpacesBrowserHandoff.h"
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <mach-o/dyld.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sysexits.h>
#include <unistd.h>

static const char *runtime_identifier = "dev.spaceskit.Spaces.worker-runtime";
static void timeout_exit(int signal_number) { (void)signal_number; _exit(EX_UNAVAILABLE); }

static bool generation_value(const char *text, uint64_t *value) {
    if (!text || text[0] < '1' || text[0] > '9' || strnlen(text, 21) > 20) return false;
    *value = 0;
    for (; *text; ++text) {
        if (*text < '0' || *text > '9') return false;
        unsigned digit = (unsigned)(*text - '0');
        if (*value > (UINT64_MAX - digit) / 10) return false;
        *value = *value * 10 + digit;
    }
    return true;
}

static bool sibling_identity(char team[129], uint8_t runtime_digest[32]) {
    SecCodeRef self = NULL; CFDictionaryRef info = NULL;
    bool ok = SecCodeCopySelf(kSecCSDefaultFlags, &self) == errSecSuccess &&
        SecCodeCopySigningInformation(self, kSecCSSigningInformation, &info) == errSecSuccess;
    CFTypeRef value = ok ? CFDictionaryGetValue(info, kSecCodeInfoTeamIdentifier) : NULL;
    ok = value && CFGetTypeID(value) == CFStringGetTypeID() &&
        CFStringGetCString(value, team, 129, kCFStringEncodingUTF8) && strlen(team) == 10;
    if (info) CFRelease(info);
    if (self) CFRelease(self);
    if (!ok) return false;
    char executable[PATH_MAX], canonical[PATH_MAX]; uint32_t size = sizeof(executable);
    if (_NSGetExecutablePath(executable, &size) != 0 || !realpath(executable, canonical)) return false;
    uint8_t own_digest[32];
    if (!spaces_copy_verified_code_file_digest(canonical, "dev.spaceskit.Spaces.browser-handoff",
        team, own_digest)) return false;
    char *basename = strrchr(canonical, '/');
    if (!basename || strcmp(basename + 1, "SpacesBrowserHandoff") != 0) return false;
    const char *sibling = "SpacesWorkerRuntime";
    if ((size_t)(basename + 1 - canonical) + strlen(sibling) >= sizeof(canonical)) return false;
    strcpy(basename + 1, sibling);
    // A sibling alias must not redirect validation to another bundle.
    if (!realpath(canonical, executable) || strcmp(canonical, executable) != 0) return false;
    return spaces_copy_verified_code_file_digest(canonical, runtime_identifier, team, runtime_digest);
}

static bool private_socket(const char *path, struct sockaddr_un *address) {
    if (!path || path[0] != '/' || strnlen(path, sizeof(address->sun_path)) >= sizeof(address->sun_path)) return false;
    char canonical[PATH_MAX];
    if (!realpath(path, canonical) || strcmp(path, canonical) != 0) return false;
    struct stat status;
    if (lstat(path, &status) != 0 || !S_ISSOCK(status.st_mode) || status.st_uid != geteuid() ||
        (status.st_mode & 07777) != 0600) return false;
    char *last = strrchr(canonical, '/');
    if (!last || last == canonical) return false;
    *last = 0;
    if (lstat(canonical, &status) != 0 || !S_ISDIR(status.st_mode) || status.st_uid != geteuid() ||
        (status.st_mode & 07777) != 0700) return false;
    address->sun_family = AF_UNIX;
    strcpy(address->sun_path, path);
    return true;
}

int main(int argc, const char *argv[]) {
    signal(SIGALRM, timeout_exit); alarm(10);
    if (argc != 2 || !argv[1][0] || strnlen(argv[1], 2049) > 2048) return EX_USAGE;
    uint64_t generation;
    struct sockaddr_un address = {0}; char team[129] = {0}; uint8_t expected[32];
    if (!generation_value(getenv("SPACES_WORKER_GENERATION"), &generation) ||
        !private_socket(getenv("SPACES_CLAUDE_HANDOFF_SOCKET"), &address) ||
        !sibling_identity(team, expected)) return EX_UNAVAILABLE;
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return EX_UNAVAILABLE;
    bool ok = fcntl(fd, F_SETFD, FD_CLOEXEC) == 0 && fcntl(fd, F_SETFL, O_NONBLOCK) == 0;
    if (ok && connect(fd, (struct sockaddr *)&address, sizeof(address)) != 0) {
        ok = errno == EINPROGRESS;
        struct pollfd pending = {.fd = fd, .events = POLLOUT};
        int error = 0; socklen_t size = sizeof(error);
        ok = ok && poll(&pending, 1, 1000) > 0 &&
            getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &size) == 0 && error == 0;
    }
    uint8_t actual[32]; pid_t pid = 0; int version = 0;
    ok = ok && spaces_copy_authenticated_socket_peer_digest(fd, runtime_identifier, team,
        actual, &pid, &version) && memcmp(actual, expected, 32) == 0 &&
        spaces_browser_handoff_send(fd, generation, 8000, (const uint8_t *)argv[1], strlen(argv[1]));
    shutdown(fd, SHUT_RDWR); close(fd);
    return ok ? 0 : EX_UNAVAILABLE;
}
