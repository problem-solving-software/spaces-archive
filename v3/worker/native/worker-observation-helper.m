#import <Foundation/Foundation.h>
#import "worker-observation-normalize.h"
#import "worker-observation-submit.h"
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdlib.h>
#include <unistd.h>

// A hook can withhold EOF. Bound the entire one-shot process, including stdin,
// framework initialization and the NSXPC exchange; no provider content is logged.
static void timedOut(int signalNumber) { (void)signalNumber; _exit(69); }
static int fail(int status) {
    const char *message = status == 69 ? "OBSERVATION_UNAVAILABLE\n" : "OBSERVATION_REFUSED\n";
    (void)write(STDERR_FILENO, message, strlen(message));
    return status;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        signal(SIGALRM, timedOut);
        alarm(9);
        if (argc != 5 || strcmp(argv[1], "--source") != 0 || strcmp(argv[3], "--provider") != 0 ||
            (strcmp(argv[4], "claude") != 0 && strcmp(argv[4], "codex") != 0)) return fail(64);
        BOOL codex = strcmp(argv[4], "codex") == 0;
        NSString *source = [NSString stringWithUTF8String:argv[2]];
        if (!source || source.length != 36 || [source rangeOfString:
            @"^obr_[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$"
            options:NSRegularExpressionSearch].location == NSNotFound) return fail(64);
        if (isatty(STDIN_FILENO)) return fail(64);
        NSMutableData *input = [NSMutableData data];
        uint8_t buffer[4096];
        while (YES) {
            struct pollfd descriptor = {STDIN_FILENO, POLLIN, 0};
            int ready = poll(&descriptor, 1, 2000);
            if (ready < 0 && errno == EINTR) continue;
            if (ready <= 0 || (descriptor.revents & (POLLERR | POLLNVAL))) return fail(69);
            ssize_t count = read(STDIN_FILENO, buffer, sizeof(buffer));
            if (count < 0 && errno == EINTR) continue;
            if (count < 0) return fail(69);
            if (count == 0) break;
            if (input.length + (NSUInteger)count > 64 * 1024) return fail(65);
            [input appendBytes:buffer length:(NSUInteger)count];
        }
        NSError *error = nil;
        NSDictionary *observation = codex ? SpacesWorkerNormalizeCodexObservation(input, &error)
                                         : SpacesWorkerNormalizeClaudeObservation(input, &error);
        [input resetBytesInRange:NSMakeRange(0, input.length)];
        if (error) return fail(65);
        if (!observation) return 0;
        // One key for this invocation, retained across any transport uncertainty.
        NSString *key = NSUUID.UUID.UUIDString.lowercaseString;
        const char *entrypoint = getenv("CLAUDE_CODE_ENTRYPOINT");
        uint8_t classification = !codex && entrypoint && strcmp(entrypoint, "claude-desktop") == 0 ? 2 : 1;
        int status = SpacesWorkerSubmitSourceObservation(source, codex ? @"codex" : @"claude", key,
                                                        observation, classification);
        return status == 0 ? 0 : fail(status == 1 ? 77 : 69);
    }
}
