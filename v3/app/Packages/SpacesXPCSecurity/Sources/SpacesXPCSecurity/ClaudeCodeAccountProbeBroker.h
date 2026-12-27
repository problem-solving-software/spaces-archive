#ifndef SPACES_CLAUDE_CODE_ACCOUNT_PROBE_BROKER_H
#define SPACES_CLAUDE_CODE_ACCOUNT_PROBE_BROKER_H

#include "CodexEnrollmentBroker.h"

#define SPACES_CLAUDE_ACCOUNT_PROBE_OPERATION 29

bool spaces_claude_account_probe_parse_request(
    const void *body, size_t length, spaces_codex_enrollment_fields_t *fields
);
bool spaces_claude_account_probe_parse_response(
    const void *body, size_t length, spaces_codex_enrollment_fields_t *fields
);
bool spaces_claude_account_probe_write_inner(
    int descriptor, const void *body, size_t length
);
int32_t spaces_claude_account_probe_client_exchange_impl(
    xpc_session_t session, const void *body, size_t body_length,
    void **reply_body, size_t *reply_body_length
);

#if DEBUG
bool spaces_claude_account_probe_body_valid_for_testing(
    bool response, const void *body, size_t body_length
);
bool spaces_claude_account_probe_write_inner_for_testing(
    int descriptor, const void *body, size_t body_length
);
int32_t spaces_claude_account_probe_request_source_for_testing(
    const void *body, size_t body_length
);
#endif

#endif
