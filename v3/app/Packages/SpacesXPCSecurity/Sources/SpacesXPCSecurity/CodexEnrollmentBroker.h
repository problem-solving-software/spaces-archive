#ifndef SPACES_CODEX_ENROLLMENT_BROKER_H
#define SPACES_CODEX_ENROLLMENT_BROKER_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <xpc/xpc.h>

#define SPACES_CODEX_ENROLLMENT_MAX_BODY 1048576
#define SPACES_CODEX_ENROLLMENT_MAX_REF 128

typedef struct {
    uint64_t generation;
    char authentication_ref[SPACES_CODEX_ENROLLMENT_MAX_REF + 1];
    bool has_authentication_ref;
    bool acknowledge_terminal;
    uint8_t seal_sha256[32];
    bool account_present;
    /* Request-only: true when the admitted selector was the local-user account source. */
    bool local_account_source;
    bool has_model_catalogue;
    bool has_account_display_name;
    char account_display_name[257];
} spaces_codex_enrollment_fields_t;

bool spaces_codex_enrollment_parse_request(
    uint16_t operation, const void *body, size_t length,
    spaces_codex_enrollment_fields_t *fields
);
bool spaces_codex_enrollment_parse_response(
    uint16_t operation, const void *body, size_t length,
    spaces_codex_enrollment_fields_t *fields, bool *terminal, bool *reaped
);
bool spaces_codex_enrollment_write_inner(
    int descriptor, uint16_t operation, const void *body, size_t length
);
void *spaces_codex_enrollment_read_inner(
    int descriptor, uint16_t expected_operation, size_t *length
);
void *spaces_codex_enrollment_read_inner_main(
    int descriptor, uint16_t expected_operation, size_t *length
);
void *spaces_codex_enrollment_read_inner_deadline(
    int descriptor, uint16_t expected_operation, size_t *length, uint32_t timeout_milliseconds,
    bool *protocol_failure
);
int32_t spaces_codex_enrollment_client_exchange_impl(
    xpc_session_t session, uint16_t operation, const void *body, size_t body_length,
    void **reply_body, size_t *reply_body_length
);

#endif
