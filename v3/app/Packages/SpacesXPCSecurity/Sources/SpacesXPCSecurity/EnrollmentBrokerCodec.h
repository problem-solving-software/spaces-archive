#ifndef SPACES_ENROLLMENT_BROKER_CODEC_H
#define SPACES_ENROLLMENT_BROKER_CODEC_H

#include "CodexEnrollmentBroker.h"

/* `alternate_provider_state_ref` is an optional second admitted account source. When NULL the
 * grammar is exactly as before: one selector, no alternative. When present, either selector is
 * admitted and `fields->local_account_source` reports which one the request actually named. It is
 * never a prefix, pattern or fallback — both are exact, and an unrecognized selector is refused. */
bool spaces_enrollment_parse_provider_request(
    uint16_t operation, const void *body, size_t length,
    const char *harness_ref, const char *provider_state_ref,
    const char *alternate_provider_state_ref, const char *mode_ref,
    spaces_codex_enrollment_fields_t *fields
);

#endif
