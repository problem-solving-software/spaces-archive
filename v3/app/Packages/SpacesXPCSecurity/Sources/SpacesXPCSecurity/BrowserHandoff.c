#include "include/SpacesBrowserHandoff.h"
#include <Security/SecRandom.h>
#include <errno.h>
#include <poll.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

enum { challenge_size = 45, reply_header_size = 51, url_max = 2048 };

static void erase(void *bytes, size_t length) {
    volatile uint8_t *cursor = bytes;
    while (length--) *cursor++ = 0;
}

static bool now_ms(uint64_t *value) {
    struct timespec stamp;
    if (clock_gettime(CLOCK_MONOTONIC, &stamp) != 0) return false;
    *value = (uint64_t)stamp.tv_sec * 1000 + (uint64_t)stamp.tv_nsec / 1000000;
    return true;
}

static bool begin(int fd, uint64_t generation, uint32_t timeout, uint64_t *deadline) {
    uint64_t now;
    if (fd < 0 || !generation || !timeout || timeout > 10000 || !now_ms(&now)) return false;
    *deadline = now + timeout;
    return true;
}

static bool finish(int fd, bool result) {
    if (fd >= 0) shutdown(fd, SHUT_RDWR);
    return result;
}

static bool ready(int fd, short events, uint64_t deadline) {
    for (;;) {
        uint64_t now;
        if (!now_ms(&now) || now >= deadline) return false;
        struct pollfd item = {.fd = fd, .events = events};
        int result = poll(&item, 1, (int)(deadline - now));
        if (result < 0 && errno == EINTR) continue; // Recompute remaining time.
        if (result <= 0 || (item.revents & (POLLERR | POLLNVAL))) return false;
        return (item.revents & events) != 0 ||
            (events == POLLIN && (item.revents & POLLHUP) != 0);
    }
}

static bool transfer(int fd, uint8_t *bytes, size_t count, bool writing, uint64_t deadline) {
    while (count) {
        if (!ready(fd, writing ? POLLOUT : POLLIN, deadline)) return false;
        ssize_t size = writing
            ? send(fd, bytes, count, MSG_DONTWAIT | MSG_NOSIGNAL)
            : recv(fd, bytes, count, MSG_DONTWAIT);
        if (size < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) continue;
        if (size <= 0) return false;
        bytes += size; count -= (size_t)size;
    }
    return true;
}

static bool end_of_request(int fd, uint64_t deadline) {
    for (;;) {
        if (!ready(fd, POLLIN, deadline)) return false;
        uint8_t extra;
        ssize_t size = recv(fd, &extra, 1, MSG_DONTWAIT);
        if (size < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) continue;
        return size == 0;
    }
}

static void put_generation(uint8_t *bytes, uint64_t generation) {
    for (int i = 7; i >= 0; --i) { bytes[i] = (uint8_t)generation; generation >>= 8; }
}

bool spaces_browser_handoff_receive(
    int fd, uint64_t generation, uint32_t timeout_ms,
    spaces_browser_handoff_admit_t admit, void *context
) {
    uint64_t deadline = 0;
    if (!admit || !begin(fd, generation, timeout_ms, &deadline)) return finish(fd, false);
    uint8_t challenge[challenge_size] = {'S', 'C', 'B', 'H', 1};
    put_generation(challenge + 5, generation);
    if (SecRandomCopyBytes(kSecRandomDefault, 32, challenge + 13) != errSecSuccess ||
        !transfer(fd, challenge, sizeof(challenge), true, deadline)) return finish(fd, false);
    uint8_t reply[reply_header_size] = {0};
    uint8_t url[url_max] = {0};
    bool accepted = false;
    if (!transfer(fd, reply, sizeof(reply), false, deadline) ||
        memcmp(challenge, reply, sizeof(challenge)) != 0) goto done;
    uint32_t parent = ((uint32_t)reply[45] << 24) | ((uint32_t)reply[46] << 16) |
        ((uint32_t)reply[47] << 8) | reply[48];
    size_t length = ((size_t)reply[49] << 8) | reply[50];
    if (!parent || parent > INT32_MAX || !length || length > url_max ||
        !transfer(fd, url, length, false, deadline) || memchr(url, 0, length) ||
        !end_of_request(fd, deadline)) goto done;
    // The callback owns live generation, peer ancestry, cancellation and URL admission.
    // Do not retry after callback success, even if acknowledgement delivery fails.
    uint64_t now;
    if (!now_ms(&now) || now >= deadline || !admit(context, generation, (pid_t)parent, url, length)) goto done;
    uint8_t ack = 1;
    accepted = transfer(fd, &ack, 1, true, deadline);
done:
    erase(url, sizeof(url));
    erase(reply, sizeof(reply));
    erase(challenge, sizeof(challenge));
    return finish(fd, accepted);
}

bool spaces_browser_handoff_send(
    int fd, uint64_t generation, uint32_t timeout_ms, const uint8_t *url, size_t length
) {
    uint64_t deadline = 0;
    pid_t parent = getppid();
    if (!url || !length || length > url_max || memchr(url, 0, length) || parent <= 0 ||
        !begin(fd, generation, timeout_ms, &deadline)) return finish(fd, false);
    uint8_t reply[reply_header_size + url_max] = {0};
    uint8_t expected[13] = {'S', 'C', 'B', 'H', 1};
    put_generation(expected + 5, generation);
    bool accepted = false;
    if (!transfer(fd, reply, challenge_size, false, deadline) ||
        memcmp(reply, expected, sizeof(expected)) != 0) goto done;
    uint32_t pid = (uint32_t)parent;
    for (int i = 48; i >= 45; --i) { reply[i] = (uint8_t)pid; pid >>= 8; }
    reply[49] = (uint8_t)(length >> 8); reply[50] = (uint8_t)length;
    memcpy(reply + reply_header_size, url, length);
    if (!transfer(fd, reply, reply_header_size + length, true, deadline) ||
        shutdown(fd, SHUT_WR) != 0) goto done;
    uint8_t ack = 0;
    accepted = transfer(fd, &ack, 1, false, deadline) && ack == 1 && end_of_request(fd, deadline);
done:
    erase(reply, sizeof(reply));
    return finish(fd, accepted);
}
