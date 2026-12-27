#import "worker-observation-normalize.h"

NSString * const SpacesWorkerObservationNormalizeErrorDomain =
    @"dev.spaceskit.Spaces.worker-observation-normalize";

static const NSUInteger SpacesWorkerObservationMaximumInputBytes = 64 * 1024;
static const NSUInteger SpacesWorkerObservationMaximumSessionBytes = 1024;

static void SetError(NSError **error, SpacesWorkerObservationNormalizeError code) {
    if (error == NULL) return;
    *error = [NSError errorWithDomain:SpacesWorkerObservationNormalizeErrorDomain
                                 code:code
                             userInfo:nil];
}

// Foundation accepts BOM/trailing commas that JSON.parse rejects. Keep the
// shared provider boundary strict without replacing Foundation's JSON parser.
static BOOL HasStrictJSONSurface(NSData *input) {
    const uint8_t *bytes = input.bytes;
    if (input.length >= 3 && bytes[0] == 0xef && bytes[1] == 0xbb && bytes[2] == 0xbf) return NO;
    BOOL quoted = NO, escaped = NO;
    uint8_t previous = 0;
    for (NSUInteger i = 0; i < input.length; i++) {
        uint8_t c = bytes[i];
        if (quoted) {
            if (escaped) escaped = NO;
            else if (c == '\\') escaped = YES;
            else if (c == '"') { quoted = NO; previous = c; }
            continue;
        }
        if (c == '"') { quoted = YES; previous = c; continue; }
        if (c == ' ' || c == '\t' || c == '\n' || c == '\r') continue;
        if ((c == '}' || c == ']') && previous == ',') return NO;
        previous = c;
    }
    return YES;
}

static BOOL IsControlCharacter(unichar value) {
    return (value <= 0x1f) || (value >= 0x7f && value <= 0x9f);
}

static BOOL ValidSessionReference(id value, NSString **reference) {
    if (![value isKindOfClass:NSString.class]) return NO;
    NSString *candidate = (NSString *)value;
    if (candidate.length == 0) return NO;
    NSData *encoded = [candidate dataUsingEncoding:NSUTF8StringEncoding];
    if (encoded == nil || encoded.length > SpacesWorkerObservationMaximumSessionBytes) return NO;
    for (NSUInteger index = 0; index < candidate.length; index++) {
        if (IsControlCharacter([candidate characterAtIndex:index])) return NO;
    }
    if (reference != NULL) *reference = candidate;
    return YES;
}

static NSDictionary *DecodeObservation(NSData *input, NSError **error) {
    if (error != NULL) *error = nil;
    if (![input isKindOfClass:NSData.class]) {
        SetError(error, SpacesWorkerObservationNormalizeErrorMalformed);
        return nil;
    }
    if (input.length > SpacesWorkerObservationMaximumInputBytes) {
        SetError(error, SpacesWorkerObservationNormalizeErrorTooLarge);
        return nil;
    }
    NSString *json = [[NSString alloc] initWithData:input encoding:NSUTF8StringEncoding];
    if (json == nil || !HasStrictJSONSurface(input)) {
        SetError(error, SpacesWorkerObservationNormalizeErrorMalformed);
        return nil;
    }
    NSError *jsonError = nil;
    id object = [NSJSONSerialization JSONObjectWithData:input options:0 error:&jsonError];
    if (jsonError != nil || ![object isKindOfClass:NSDictionary.class]) {
        SetError(error, SpacesWorkerObservationNormalizeErrorMalformed);
        return nil;
    }
    return (NSDictionary *)object;
}

static NSDictionary<NSString *, NSString *> *NormalizeObservation(NSData *input, BOOL codex, NSError **error) {
    NSDictionary *record = DecodeObservation(input, error);
    if (record == nil) return nil;
    if (codex) {
        // Codex flattens child context into the parent session's hook input.
        // Ignore any present marker except an empty string; malformed markers
        // must not turn child evidence into an apparent parent transition.
        for (NSString *field in @[@"agent_id", @"agent_type"]) {
            id marker = record[field];
            if (marker != nil && (![marker isKindOfClass:NSString.class] || [marker length] > 0)) return nil;
        }
    }
    id eventName = record[@"hook_event_name"];
    if (![eventName isKindOfClass:NSString.class]) return nil;
    NSString *event = (NSString *)eventName;
    NSString *normalizedEvent = nil;
    if ([event isEqualToString:@"SessionStart"]) normalizedEvent = @"session_started";
    else if ([event isEqualToString:@"UserPromptSubmit"]) normalizedEvent = @"input_submitted";
    else if ([event isEqualToString:@"PermissionRequest"]) normalizedEvent = @"permission_requested";
    else if ([event isEqualToString:@"Stop"]) normalizedEvent = @"response_stopped";
    else if ([event isEqualToString:@"SessionEnd"]) normalizedEvent = @"session_ended";
    else if (!codex && [event isEqualToString:@"Notification"]) {
        id notification = record[@"notification_type"];
        if (![notification isKindOfClass:NSString.class]) return nil;
        if ([notification isEqualToString:@"permission_prompt"]) normalizedEvent = @"permission_requested";
        else if ([notification isEqualToString:@"idle_prompt"]) normalizedEvent = @"idle_prompt";
        else return nil;
    } else return nil;

    NSString *reference = nil;
    if (!ValidSessionReference(record[@"session_id"], &reference)) {
        SetError(error, SpacesWorkerObservationNormalizeErrorMalformed);
        return nil;
    }
    return @{ @"providerSessionRef": reference, @"event": normalizedEvent };
}

NSDictionary<NSString *, NSString *> * _Nullable
SpacesWorkerNormalizeClaudeObservation(NSData *input, NSError **error) {
    return NormalizeObservation(input, NO, error);
}

NSDictionary<NSString *, NSString *> * _Nullable
SpacesWorkerNormalizeCodexObservation(NSData *input, NSError **error) {
    return NormalizeObservation(input, YES, error);
}
