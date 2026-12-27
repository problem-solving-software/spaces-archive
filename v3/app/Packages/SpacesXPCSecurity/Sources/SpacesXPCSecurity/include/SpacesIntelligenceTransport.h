#ifndef SPACES_INTELLIGENCE_TRANSPORT_H
#define SPACES_INTELLIGENCE_TRANSPORT_H
#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>
#include <xpc/xpc.h>
bool spaces_intelligence_availability_message_is_valid_for_testing(xpc_object_t);

typedef int32_t (*spaces_xpc_data_handler_t)(
    void *context,
    const uint8_t *request,
    size_t request_length,
    uint8_t *reply,
    size_t reply_capacity,
    size_t *reply_length
);

int32_t spaces_run_peer_restricted_xpc_service_with_data_handler(
    const char *service_identifier,
    const char *peer_signing_identifier,
    const char *component_identifier,
    spaces_xpc_data_handler_t handler,
    void *context
);

int32_t spaces_run_intelligence_xpc_service(
    const char *, const char *, const char *, spaces_xpc_data_handler_t,
    spaces_xpc_data_handler_t, void *);
int32_t spaces_send_intelligence_availability(
    const char *, const char *, const char *, uint8_t *, size_t, size_t *);

int32_t spaces_send_peer_restricted_xpc_data(
    const char *service_identifier,
    const char *peer_signing_identifier,
    const char *expected_component_identifier,
    const uint8_t *request,
    size_t request_length,
    uint8_t *reply,
    size_t reply_capacity,
    size_t *reply_length,
    uint32_t timeout_milliseconds
);

#endif
