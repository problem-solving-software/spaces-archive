#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import "worker-observation-submit.h"
#include <stdbool.h>
#include <stdint.h>
#include <time.h>

// The helper is a one-shot hook process. Never call this blocking API from a
// hosted execution generation or use it as a persistent observation daemon.
@protocol SpacesObservationSubmitting
- (void)submitObservation:(NSData *)body reply:(void (^)(NSInteger))reply;
- (void)sourceCredential:(NSData *)request reply:(void (^)(NSInteger, NSData *))reply;
@end

@interface SpacesObservationReply : NSObject
@property(nonatomic) BOOL finished;
@property(nonatomic) NSInteger status;
@property(nonatomic) uint64_t deadline;
@property(nonatomic, strong) dispatch_semaphore_t signal;
- (void)complete:(NSInteger)status;
@end
@implementation SpacesObservationReply
- (instancetype)init {
    if ((self = [super init])) {
        _status = 2;
        _deadline = clock_gettime_nsec_np(CLOCK_UPTIME_RAW) + 6 * NSEC_PER_SEC;
        _signal = dispatch_semaphore_create(0);
    }
    return self;
}
- (void)complete:(NSInteger)status {
    @synchronized(self) {
        if (_finished) return;
        _finished = YES;
        _status = status >= 0 && status <= 2 && clock_gettime_nsec_np(CLOCK_UPTIME_RAW) < _deadline ? status : 2;
        dispatch_semaphore_signal(_signal);
    }
}
@end

static NSString *ownTeam(void) {
    SecCodeRef code = NULL;
    SecStaticCodeRef staticCode = NULL;
    CFDictionaryRef information = NULL;
    NSString *team = nil;
    if (SecCodeCopySelf(kSecCSDefaultFlags, &code) == errSecSuccess &&
        SecCodeCopyStaticCode(code, kSecCSDefaultFlags, &staticCode) == errSecSuccess &&
        SecCodeCopySigningInformation(staticCode, kSecCSSigningInformation, &information) == errSecSuccess) {
        id value = ((__bridge NSDictionary *)information)[(__bridge NSString *)kSecCodeInfoTeamIdentifier];
        if ([value isKindOfClass:NSString.class] && [value length] == 10 &&
            [value rangeOfString:@"^[A-Z0-9]{10}$" options:NSRegularExpressionSearch].location != NSNotFound) {
            team = [value copy];
        }
    }
    if (information) CFRelease(information);
    if (staticCode) CFRelease(staticCode);
    if (code) CFRelease(code);
    return team;
}

static int performRequest(void (^request)(id<SpacesObservationSubmitting>, SpacesObservationReply *)) {
    NSString *team = ownTeam();
    if (!team) return 2;
    // options:0 resolves in the caller's user bootstrap namespace, not a
    // privileged system service. The fixed server requirement precedes traffic.
    NSXPCConnection *connection = [[NSXPCConnection alloc]
        initWithMachServiceName:@"dev.spaceskit.Spaces.host-agent.observation" options:0];
    SpacesObservationReply *result = [[SpacesObservationReply alloc] init];
    @try {
        [connection setCodeSigningRequirement:[NSString stringWithFormat:
            @"identifier \"dev.spaceskit.Spaces.host-agent\" and anchor apple generic and certificate leaf[subject.OU] = \"%@\"", team]];
        connection.remoteObjectInterface = [NSXPCInterface interfaceWithProtocol:@protocol(SpacesObservationSubmitting)];
        connection.interruptionHandler = ^{ [result complete:2]; };
        connection.invalidationHandler = ^{ [result complete:2]; };
        [connection activate];
        id<SpacesObservationSubmitting> proxy = [connection remoteObjectProxyWithErrorHandler:^(NSError *error) {
            (void)error; // Never expose framework diagnostics or submitted content.
            [result complete:2];
        }];
        request(proxy, result);
        uint64_t now = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
        uint64_t remaining = result.deadline > now ? result.deadline - now : 0;
        if (dispatch_semaphore_wait(result.signal, dispatch_time(DISPATCH_TIME_NOW, (int64_t)remaining)) != 0) {
            [result complete:2];
        }
    } @catch (NSException *exception) {
        (void)exception;
        [result complete:2];
    }
    [connection invalidate];
    @synchronized(result) { return (int)result.status; }
}


int SpacesWorkerSubmitObservation(NSData *body) {
    if (![body isKindOfClass:NSData.class] || body.length > 1500) return 1;
    const uint8_t *header = body.bytes;
    if (body.length < 3 || header[1] != 0 || header[2] != 32) return 1;
    if ((header[0] == 1 && (body.length < 83 || body.length > 1488)) ||
        (header[0] == 2 && (body.length < 84 || body.length > 1489)) ||
        (header[0] != 1 && header[0] != 2)) return 1;
    return performRequest(^(id<SpacesObservationSubmitting> proxy, SpacesObservationReply *result) {
        [proxy submitObservation:body reply:^(NSInteger status) { [result complete:status]; }];
    });
}

static BOOL appendText(NSMutableData *body, NSString *text, NSUInteger maximum) {
    if (![text isKindOfClass:NSString.class]) return NO;
    NSData *encoded = [text dataUsingEncoding:NSUTF8StringEncoding allowLossyConversion:NO];
    if (!encoded || encoded.length == 0 || encoded.length > maximum) return NO;
    // Unicode Cc is exactly these two ranges; Cocoa's controlCharacterSet also
    // contains formatting characters and would reject valid opaque references.
    for (NSUInteger i = 0; i < text.length; i++) {
        unichar c = [text characterAtIndex:i];
        if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return NO;
    }
    uint8_t length[2] = {(uint8_t)(encoded.length >> 8), (uint8_t)encoded.length};
    [body appendBytes:length length:2];
    [body appendData:encoded];
    return YES;
}

int SpacesWorkerSubmitSourceObservation(NSString *sourceUID, NSString *providerRef,
    NSString *idempotencyKey, NSDictionary<NSString *, NSString *> *observation,
    uint8_t reportedLaunchClassification) {
    if (![sourceUID isKindOfClass:NSString.class] || sourceUID.length != 36 ||
        [sourceUID rangeOfString:@"^obr_[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$"
            options:NSRegularExpressionSearch].location == NSNotFound) return 1;
    if (![idempotencyKey isKindOfClass:NSString.class] || idempotencyKey.length == 0 ||
        idempotencyKey.length > 128) return 1;
    for (NSUInteger i = 0; i < idempotencyKey.length; i++) {
        unichar c = [idempotencyKey characterAtIndex:i];
        if (c < 0x20 || c > 0x7e) return 1;
    }
    if (![observation isKindOfClass:NSDictionary.class] || observation.count != 2 ||
        reportedLaunchClassification < 1 || reportedLaunchClassification > 3) return 1;
    NSArray *events = @[@"session_started", @"input_submitted", @"permission_requested",
        @"idle_prompt", @"response_stopped", @"session_ended"];
    NSUInteger kind = [events indexOfObject:observation[@"event"] ?: @""];
    if (kind == NSNotFound) return 1;
    NSMutableData *credentialRequest = [NSMutableData data];
    if (!appendText(credentialRequest, sourceUID, 36) || !appendText(credentialRequest, providerRef, 256)) return 1;
    NSMutableData *receipt = [credentialRequest mutableCopy];
    if (!appendText(receipt, idempotencyKey, 128) ||
        !appendText(receipt, observation[@"providerSessionRef"], 1024)) return 1;
    uint8_t evidence = (uint8_t)(kind + 1);
    [receipt appendBytes:&evidence length:1];
    [receipt appendBytes:&reportedLaunchClassification length:1];
    return performRequest(^(id<SpacesObservationSubmitting> proxy, SpacesObservationReply *result) {
        [proxy sourceCredential:credentialRequest reply:^(NSInteger status, NSData *token) {
            @synchronized(result) {
                if (result.finished) return;
                if (clock_gettime_nsec_np(CLOCK_UPTIME_RAW) >= result.deadline) { [result complete:2]; return; }
                if (status != 0) { [result complete:status == 1 ? 1 : 2]; return; }
                if (![token isKindOfClass:NSData.class] || token.length != 32) { [result complete:2]; return; }
                const uint8_t header[3] = {2, 0, 32};
                NSMutableData *body = [NSMutableData dataWithBytes:header length:3];
                [body appendData:token]; [body appendData:receipt];
                [proxy submitObservation:body reply:^(NSInteger submitted) { [result complete:submitted]; }];
            }
        }];
    });
}
