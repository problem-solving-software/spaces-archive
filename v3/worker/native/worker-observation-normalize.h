#ifndef SPACES_WORKER_OBSERVATION_NORMALIZE_H
#define SPACES_WORKER_OBSERVATION_NORMALIZE_H

#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

FOUNDATION_EXPORT NSString * const SpacesWorkerObservationNormalizeErrorDomain;

typedef NS_ERROR_ENUM(SpacesWorkerObservationNormalizeErrorDomain,
                      SpacesWorkerObservationNormalizeError) {
    SpacesWorkerObservationNormalizeErrorMalformed = 1,
    SpacesWorkerObservationNormalizeErrorTooLarge = 2,
};

/// Returns only `providerSessionRef` and `event` for supported evidence.
/// Unknown event kinds and notification types return nil without an error.
FOUNDATION_EXPORT NSDictionary<NSString *, NSString *> * _Nullable
SpacesWorkerNormalizeClaudeObservation(NSData *input, NSError * _Nullable * _Nullable error);

/// Codex lifecycle hooks exclude notifications and child-agent transitions.
FOUNDATION_EXPORT NSDictionary<NSString *, NSString *> * _Nullable
SpacesWorkerNormalizeCodexObservation(NSData *input, NSError * _Nullable * _Nullable error);

NS_ASSUME_NONNULL_END

#endif
