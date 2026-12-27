#import <Foundation/Foundation.h>
#include <stdint.h>

// Returns 0 committed, 1 refused, 2 unavailable (which does not establish non-commit).
int SpacesWorkerSubmitObservation(NSData *body);
int SpacesWorkerSubmitSourceObservation(NSString *sourceUID, NSString *providerRef,
    NSString *idempotencyKey, NSDictionary<NSString *, NSString *> *observation,
    uint8_t reportedLaunchClassification);
