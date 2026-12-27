#include <pthread.h>

#define SPACES_INTELLIGENCE_REQUEST_LIMIT 65900
#define SPACES_INTELLIGENCE_REPLY_CAPACITY 262400
#define SPACES_INTELLIGENCE_MESSAGE_KEY "spaces.intelligence.prompt/1"
#define SPACES_INTELLIGENCE_AVAILABILITY_KEY "spaces.intelligence.availability/1"

static atomic_int spaces_intelligence_reply_box_live_count = 0;

typedef struct spaces_intelligence_reply_box {
    pthread_mutex_t lock;
    atomic_int references;
    bool abandoned;
    uint8_t *reply;
    size_t reply_capacity;
    size_t *reply_length;
    dispatch_semaphore_t completed;
    int32_t result;
} spaces_intelligence_reply_box_t;

static void spaces_intelligence_reply_box_release_internal(spaces_intelligence_reply_box_t *box) {
    if (atomic_fetch_sub(&box->references, 1) == 1) {
        pthread_mutex_destroy(&box->lock);
        dispatch_release(box->completed);
        free(box);
        atomic_fetch_sub(&spaces_intelligence_reply_box_live_count, 1);
    }
}

spaces_intelligence_reply_box_t *spaces_intelligence_reply_box_create(
    uint8_t *reply, size_t reply_capacity, size_t *reply_length
) {
    if (reply == NULL || reply_length == NULL) return NULL;
    spaces_intelligence_reply_box_t *box = calloc(1, sizeof(*box));
    if (box == NULL) return NULL;
    atomic_fetch_add(&spaces_intelligence_reply_box_live_count, 1);
    pthread_mutex_init(&box->lock, NULL);
    atomic_init(&box->references, 2);
    box->reply = reply; box->reply_capacity = reply_capacity; box->reply_length = reply_length;
    box->completed = dispatch_semaphore_create(0); box->result = EX_PROTOCOL;
    if (box->completed == NULL) {
        pthread_mutex_destroy(&box->lock); free(box);
        atomic_fetch_sub(&spaces_intelligence_reply_box_live_count, 1);
        return NULL;
    }
    return box;
}

void spaces_intelligence_reply_box_abandon(spaces_intelligence_reply_box_t *box) {
    if (box == NULL) return;
    pthread_mutex_lock(&box->lock); box->abandoned = true; pthread_mutex_unlock(&box->lock);
}
void spaces_intelligence_reply_box_settle(spaces_intelligence_reply_box_t *box) {
    if (box == NULL) return;
    dispatch_semaphore_signal(box->completed);
    spaces_intelligence_reply_box_release_internal(box);
}
void spaces_intelligence_reply_box_release(spaces_intelligence_reply_box_t *box) {
    if (box != NULL) spaces_intelligence_reply_box_release_internal(box);
}

int spaces_intelligence_reply_box_live_count_for_testing(void) {
    return atomic_load(&spaces_intelligence_reply_box_live_count);
}

static bool spaces_intelligence_message_data(
    xpc_object_t message, const char *message_key, size_t maximum_length, const uint8_t **data, size_t *length
) {
    if (message == NULL || xpc_get_type(message) != XPC_TYPE_DICTIONARY
        || data == NULL || length == NULL) return false;
    __block size_t count = 0;
    __block bool exact = true;
    xpc_dictionary_apply(message, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        if (strcmp(key, message_key) != 0
            || xpc_get_type(value) != XPC_TYPE_DATA) exact = false;
        return true;
    });
    if (!exact || count != 1) return false;
    *data = xpc_dictionary_get_data(
        message, message_key, length
    );
    return *data != NULL && *length > 0 && *length <= maximum_length;
}

bool spaces_intelligence_availability_message_is_valid_for_testing(xpc_object_t message) {
    const uint8_t *data = NULL; size_t length = 0;
    return spaces_intelligence_message_data(message, SPACES_INTELLIGENCE_AVAILABILITY_KEY,
        1, &data, &length) && length == 1 && data[0] == 1;
}

bool spaces_intelligence_message_key_is_valid_for_testing(xpc_object_t message) {
    const uint8_t *data = NULL; size_t length = 0;
    return spaces_intelligence_message_data(
        message, SPACES_INTELLIGENCE_MESSAGE_KEY, SPACES_INTELLIGENCE_REQUEST_LIMIT, &data, &length);
}

bool spaces_intelligence_message_data_for_testing(
    const uint8_t *input, size_t input_length, uint8_t **output, size_t *output_length
) {
    if (input == NULL || output == NULL || output_length == NULL || input_length == 0
        || input_length > SPACES_INTELLIGENCE_REQUEST_LIMIT) return false;
    uint8_t *copy = malloc(input_length);
    if (copy == NULL) return false;
    memcpy(copy, input, input_length); *output = copy; *output_length = input_length;
    return true;
}

bool spaces_intelligence_reply_data_for_testing(
    const uint8_t *input, size_t input_length, uint8_t **output, size_t *output_length
) {
    if (input == NULL || output == NULL || output_length == NULL || input_length == 0
        || input_length > SPACES_INTELLIGENCE_REPLY_CAPACITY) return false;
    uint8_t *copy = malloc(input_length);
    if (copy == NULL) return false;
    memcpy(copy, input, input_length); *output = copy; *output_length = input_length;
    return true;
}

static int32_t spaces_run_peer_restricted_xpc_service_with_optional_handler(
    const char *service_identifier,
    const char *peer_signing_identifier,
    const char *component_identifier,
    spaces_xpc_data_handler_t handler,
    spaces_xpc_data_handler_t availability_handler,
    void *context
) {
    if (service_identifier == NULL || peer_signing_identifier == NULL
        || component_identifier == NULL) return EX_CONFIG;
    char *component_identifier_copy = strdup(component_identifier);
    if (component_identifier_copy == NULL) return EX_OSERR;

    xpc_rich_error_t requirement_error = NULL;
    xpc_peer_requirement_t requirement = xpc_peer_requirement_create_team_identity(
        peer_signing_identifier, &requirement_error
    );
    if (requirement == NULL) {
        free(component_identifier_copy);
        return EX_NOPERM;
    }

    xpc_rich_error_t listener_error = NULL;
    xpc_listener_create_flags_t flags =
        XPC_LISTENER_CREATE_INACTIVE | XPC_LISTENER_CREATE_FORCE_XPCSERVICE;
    xpc_listener_t listener = xpc_listener_create(
        service_identifier, dispatch_get_main_queue(), flags,
        ^(xpc_session_t peer) {
            xpc_session_set_incoming_message_handler(peer, ^(xpc_object_t message) {
                if (handler == NULL) {
                    if (xpc_get_type(message) != XPC_TYPE_DICTIONARY) {
                        xpc_session_cancel(peer);
                        return;
                    }
                    const char *operation = xpc_dictionary_get_string(message, "operation");
                    const char *nonce = xpc_dictionary_get_string(message, "nonce");
                    if (operation == NULL || strcmp(operation, spaces_probe_operation) != 0
                        || nonce == NULL || strcmp(nonce, spaces_probe_nonce) != 0) {
                        xpc_session_cancel(peer);
                        return;
                    }
                    xpc_object_t reply = xpc_dictionary_create_reply(message);
                    if (reply == NULL) {
                        xpc_session_cancel(peer);
                        return;
                    }
                    xpc_dictionary_set_string(reply, "status", "ok");
                    xpc_dictionary_set_string(reply, "nonce", spaces_probe_nonce);
                    xpc_dictionary_set_string(reply, "component", component_identifier_copy);
                    xpc_rich_error_t send_error = xpc_session_send_message(peer, reply);
                    xpc_release(reply);
                    if (send_error != NULL) xpc_session_cancel(peer);
                    return;
                }
                const uint8_t *request = NULL;
                size_t request_length = 0;
                const char *message_key = SPACES_INTELLIGENCE_MESSAGE_KEY;
                spaces_xpc_data_handler_t selected_handler = handler;
                size_t reply_limit = SPACES_INTELLIGENCE_REPLY_CAPACITY;
                if (availability_handler != NULL && spaces_intelligence_message_data(
                    message, SPACES_INTELLIGENCE_AVAILABILITY_KEY, 1, &request, &request_length
                )) {
                    if (request[0] != 1) { xpc_session_cancel(peer); return; }
                    message_key = SPACES_INTELLIGENCE_AVAILABILITY_KEY;
                    selected_handler = availability_handler;
                    reply_limit = 1;
                } else if (!spaces_intelligence_message_data(
                    message, SPACES_INTELLIGENCE_MESSAGE_KEY, SPACES_INTELLIGENCE_REQUEST_LIMIT,
                    &request, &request_length
                )) {
                    xpc_session_cancel(peer);
                    return;
                }
                uint8_t *reply_bytes = malloc(reply_limit);
                if (reply_bytes == NULL) {
                    xpc_session_cancel(peer);
                    return;
                }
                size_t reply_length = 0;
                int32_t result = selected_handler(
                    context, request, request_length, reply_bytes,
                    reply_limit, &reply_length
                );
                if (result != EX_OK || reply_length == 0
                    || reply_length > reply_limit) {
                    free(reply_bytes);
                    xpc_session_cancel(peer);
                    return;
                }
                xpc_object_t reply = xpc_dictionary_create_reply(message);
                if (reply == NULL) {
                    free(reply_bytes);
                    xpc_session_cancel(peer);
                    return;
                }
                xpc_dictionary_set_data(
                    reply, message_key, reply_bytes, reply_length
                );
                xpc_rich_error_t send_error = xpc_session_send_message(peer, reply);
                xpc_release(reply);
                free(reply_bytes);
                if (send_error != NULL) xpc_session_cancel(peer);
            });
        }, &listener_error
    );
    if (listener == NULL) {
        free(component_identifier_copy);
        return EX_UNAVAILABLE;
    }
    xpc_listener_set_peer_requirement(listener, requirement);
    if (!xpc_listener_activate(listener, &listener_error)) {
        free(component_identifier_copy);
        return EX_UNAVAILABLE;
    }
    dispatch_main();
}

int32_t spaces_run_peer_restricted_xpc_service(
    const char *service_identifier,
    const char *peer_signing_identifier,
    const char *component_identifier
) {
    return spaces_run_peer_restricted_xpc_service_with_optional_handler(
        service_identifier, peer_signing_identifier, component_identifier, NULL, NULL, NULL
    );
}

int32_t spaces_run_peer_restricted_xpc_service_with_data_handler(
    const char *service_identifier,
    const char *peer_signing_identifier,
    const char *component_identifier,
    spaces_xpc_data_handler_t handler,
    void *context
) {
    if (handler == NULL) return EX_CONFIG;
    return spaces_run_peer_restricted_xpc_service_with_optional_handler(
        service_identifier, peer_signing_identifier, component_identifier, handler, NULL, context
    );
}

int32_t spaces_verify_peer_restricted_xpc_service(
    const char *service_identifier,
    const char *peer_signing_identifier,
    const char *expected_component_identifier
) {
    if (service_identifier == NULL || peer_signing_identifier == NULL
        || expected_component_identifier == NULL) return EX_CONFIG;
    char *expected_component_identifier_copy = strdup(expected_component_identifier);
    if (expected_component_identifier_copy == NULL) return EX_OSERR;
    xpc_rich_error_t requirement_error = NULL;
    xpc_peer_requirement_t requirement = xpc_peer_requirement_create_team_identity(
        peer_signing_identifier, &requirement_error
    );
    if (requirement == NULL) {
        free(expected_component_identifier_copy);
        return EX_NOPERM;
    }
    xpc_rich_error_t session_error = NULL;
    xpc_session_t session = xpc_session_create_xpc_service(
        service_identifier, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0),
        XPC_SESSION_CREATE_INACTIVE, &session_error
    );
    if (session == NULL) {
        free(expected_component_identifier_copy);
        return EX_UNAVAILABLE;
    }
    xpc_session_set_cancel_handler(session, ^(xpc_rich_error_t error) {});
    xpc_session_set_peer_requirement(session, requirement);
    if (!xpc_session_activate(session, &session_error)) {
        xpc_release(session);
        free(expected_component_identifier_copy);
        return EX_UNAVAILABLE;
    }
    xpc_object_t message = xpc_dictionary_create_empty();
    xpc_dictionary_set_string(message, "operation", spaces_probe_operation);
    xpc_dictionary_set_string(message, "nonce", spaces_probe_nonce);
    dispatch_semaphore_t completed = dispatch_semaphore_create(0);
    __block int32_t result = EX_PROTOCOL;
    xpc_session_send_message_with_reply_async(
        session, message, ^(xpc_object_t reply, xpc_rich_error_t error) {
            if (error == NULL && spaces_validate_probe_reply(
                reply, expected_component_identifier_copy
            )) result = EX_OK;
            dispatch_semaphore_signal(completed);
        }
    );
    xpc_release(message);
    if (dispatch_semaphore_wait(
        completed, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC)
    ) != 0) result = EX_TEMPFAIL;
    if (result == EX_OK) free(expected_component_identifier_copy);
    xpc_session_cancel(session);
    xpc_release(session);
    return result;
}

static int32_t spaces_send_intelligence_data(
    const char *message_key, size_t request_limit, size_t response_limit,
    const char *service_identifier,
    const char *peer_signing_identifier,
    const char *expected_component_identifier,
    const uint8_t *request,
    size_t request_length,
    uint8_t *reply,
    size_t reply_capacity,
    size_t *reply_length,
    uint32_t timeout_milliseconds
) {
    if (service_identifier == NULL || peer_signing_identifier == NULL
        || expected_component_identifier == NULL || request == NULL || request_length == 0
        || request_length > request_limit || reply == NULL
        || reply_capacity != response_limit || reply_length == NULL
        || timeout_milliseconds == 0) return EX_USAGE;
    *reply_length = 0;
    xpc_rich_error_t requirement_error = NULL;
    xpc_peer_requirement_t requirement = xpc_peer_requirement_create_team_identity(
        peer_signing_identifier, &requirement_error
    );
    if (requirement == NULL) return EX_NOPERM;
    xpc_rich_error_t session_error = NULL;
    xpc_session_t session = xpc_session_create_xpc_service(
        service_identifier, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0),
        XPC_SESSION_CREATE_INACTIVE, &session_error
    );
    if (session == NULL) return EX_UNAVAILABLE;
    xpc_session_set_cancel_handler(session, ^(xpc_rich_error_t error) {});
    xpc_session_set_peer_requirement(session, requirement);
    if (!xpc_session_activate(session, &session_error)) {
        xpc_release(session);
        return EX_NOPERM;
    }
    xpc_object_t message = xpc_dictionary_create_empty();
    xpc_dictionary_set_data(message, message_key, request, request_length);
    spaces_intelligence_reply_box_t *box = spaces_intelligence_reply_box_create(
        reply, reply_capacity, reply_length);
    if (box == NULL) {
        xpc_release(message);
        xpc_session_cancel(session);
        xpc_release(session);
        return EX_OSERR;
    }
    xpc_session_send_message_with_reply_async(
        session, message, ^(xpc_object_t response, xpc_rich_error_t error) {
            const uint8_t *received = NULL;
            size_t received_length = 0;
            pthread_mutex_lock(&box->lock);
            if (!box->abandoned && error == NULL && spaces_intelligence_message_data(
                response, message_key, response_limit, &received, &received_length
            ) && received_length <= box->reply_capacity) {
                memcpy(box->reply, received, received_length);
                *box->reply_length = received_length;
                box->result = EX_OK;
            }
            pthread_mutex_unlock(&box->lock);
            spaces_intelligence_reply_box_settle(box);
        }
    );
    xpc_release(message);
    dispatch_time_t deadline = dispatch_time(
        DISPATCH_TIME_NOW, (int64_t)timeout_milliseconds * NSEC_PER_MSEC
    );
    if (dispatch_semaphore_wait(box->completed, deadline) != 0) {
        spaces_intelligence_reply_box_abandon(box);
        xpc_session_cancel(session);
        spaces_intelligence_reply_box_release(box);
        xpc_release(session);
        return EX_TEMPFAIL;
    }
    pthread_mutex_lock(&box->lock);
    int32_t result = box->result;
    pthread_mutex_unlock(&box->lock);
    spaces_intelligence_reply_box_release(box);
    xpc_session_cancel(session);
    xpc_release(session);
    return result;
}

int32_t spaces_run_intelligence_xpc_service(
    const char *service, const char *peer, const char *component,
    spaces_xpc_data_handler_t prompt, spaces_xpc_data_handler_t availability, void *context
) {
    if (prompt == NULL || availability == NULL) return EX_CONFIG;
    return spaces_run_peer_restricted_xpc_service_with_optional_handler(
        service, peer, component, prompt, availability, context);
}

int32_t spaces_send_peer_restricted_xpc_data(
    const char *service, const char *peer, const char *component,
    const uint8_t *request, size_t request_length, uint8_t *reply,
    size_t reply_capacity, size_t *reply_length, uint32_t timeout_milliseconds
) {
    return spaces_send_intelligence_data(SPACES_INTELLIGENCE_MESSAGE_KEY,
        SPACES_INTELLIGENCE_REQUEST_LIMIT, SPACES_INTELLIGENCE_REPLY_CAPACITY,
        service, peer, component, request, request_length, reply,
        reply_capacity, reply_length, timeout_milliseconds);
}

int32_t spaces_send_intelligence_availability(
    const char *service, const char *peer, const char *component,
    uint8_t *reply, size_t reply_capacity, size_t *reply_length
) {
    const uint8_t version = 1;
    return spaces_send_intelligence_data(SPACES_INTELLIGENCE_AVAILABILITY_KEY, 1, 1,
        service, peer, component, &version, 1, reply, reply_capacity, reply_length, 2000);
}
