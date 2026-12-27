#include "CodexEnrollmentBroker.h"
#include "EnrollmentBrokerCodec.h"
#include "SpacesEnrollmentAuthorizationURL.h"
#include <CoreFoundation/CoreFoundation.h>

#include <errno.h>
#include <dispatch/dispatch.h>
#include <poll.h>
#include <stdlib.h>
#include <string.h>
#include <sysexits.h>
#include <time.h>
#include <unistd.h>

typedef struct { const uint8_t *bytes; size_t length; size_t offset; uint32_t prior_field; } cursor_t;

static bool exact_write(int fd, const void *input, size_t length) {
    const uint8_t *bytes = input;
    while (length) {
        ssize_t count = write(fd, bytes, length);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return false;
        bytes += count; length -= (size_t)count;
    }
    return true;
}
static bool exact_read(int fd, void *output, size_t length) {
    uint8_t *bytes = output;
    while (length) {
        ssize_t count = read(fd, bytes, length);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return false;
        bytes += count; length -= (size_t)count;
    }
    return true;
}
static bool monotonic_milliseconds(uint64_t *value) {
    struct timespec stamp;
    if (clock_gettime(CLOCK_MONOTONIC,&stamp)!=0) return false;
    *value=(uint64_t)stamp.tv_sec*1000+(uint64_t)stamp.tv_nsec/1000000;
    return true;
}
static bool exact_read_until(
    int fd, void *output, size_t length, uint64_t deadline, size_t *consumed
) {
    uint8_t *bytes = output;
    *consumed=0;
    while (length) {
        uint64_t now;
        if (!monotonic_milliseconds(&now)) return false;
        if (now >= deadline) return false;
        int remaining=(int)(deadline-now);
        struct pollfd item = {.fd=fd,.events=POLLIN,.revents=0};
        int ready;
        do { ready=poll(&item,1,remaining>0?remaining:1); } while (ready<0 && errno==EINTR);
        if (ready<=0 || !(item.revents&POLLIN)) return false;
        ssize_t count=read(fd,bytes,length);
        if (count<0 && errno==EINTR) continue;
        if (count<=0) return false;
        bytes+=count; length-=(size_t)count; *consumed+=(size_t)count;
    }
    return true;
}
static bool varint(cursor_t *cursor, uint64_t *value) {
    *value = 0;
    for (unsigned shift = 0; shift < 64 && cursor->offset < cursor->length; shift += 7) {
        uint8_t byte = cursor->bytes[cursor->offset++];
        if (shift == 63 && byte > 1) return false;
        *value |= (uint64_t)(byte & 0x7f) << shift;
        if (!(byte & 0x80)) return shift == 0 || byte != 0;
    }
    return false;
}
static bool key(cursor_t *cursor, uint32_t *field, uint8_t *wire) {
    uint64_t value = 0;
    if (!varint(cursor, &value) || value > UINT32_MAX) return false;
    *field = (uint32_t)(value >> 3); *wire = (uint8_t)(value & 7);
    if (*field == 0 || *field <= cursor->prior_field || (*wire != 0 && *wire != 2)) return false;
    cursor->prior_field = *field; return true;
}
static bool bytes(cursor_t *cursor, const uint8_t **value, size_t *length) {
    uint64_t size = 0;
    if (!varint(cursor, &size) || size > cursor->length - cursor->offset) return false;
    *value = cursor->bytes + cursor->offset; *length = (size_t)size;
    cursor->offset += (size_t)size; return true;
}
static bool copy_ref(const uint8_t *value, size_t length, spaces_codex_enrollment_fields_t *out) {
    if (!length || length > SPACES_CODEX_ENROLLMENT_MAX_REF || memchr(value, 0, length)) return false;
    memcpy(out->authentication_ref, value, length); out->authentication_ref[length] = 0;
    out->has_authentication_ref = true; return true;
}
static bool control_safe(const uint8_t *value, size_t length) {
    if (!length) return false;
    for (size_t index=0;index<length;index++) if (value[index]<0x20 || value[index]==0x7f) return false;
    return true;
}
static bool valid_timestamp(const uint8_t *value, size_t length) {
    cursor_t timestamp={value,length,0,0};
    while (timestamp.offset<timestamp.length) {
        uint32_t field; uint8_t wire; uint64_t number;
        if (!key(&timestamp,&field,&wire) || wire!=0 || !varint(&timestamp,&number)
            || !number || (field==1 && number>INT64_MAX)
            || (field==2 && number>999999999) || (field!=1 && field!=2)) return false;
    }
    return true;
}
static bool valid_failure(const uint8_t *value, size_t length) {
    static const char *allowed[]={"provider_login_failed","account_not_authenticated",
        "provider_protocol_violation","provider_process_exited","provider_unavailable"};
    for (size_t index=0;index<sizeof(allowed)/sizeof(allowed[0]);index++)
        if (strlen(allowed[index])==length && !memcmp(value,allowed[index],length)) return true;
    return false;
}

#include "ProviderModelProbeCodec.inc"

bool spaces_codex_enrollment_parse_request(
    uint16_t operation, const void *body, size_t length, spaces_codex_enrollment_fields_t *out
) {
    if (operation == 20 || operation == 22) {
        return spaces_enrollment_parse_provider_request(
            operation, body, length, "openai.codex-app-server",
            "spaces.provider-state.codex.default.v1", NULL,
            operation == 20 ? "auth.host_login" : NULL, out);
    }
    if (operation == 28) {
        return spaces_enrollment_parse_provider_request(
            operation, body, length, "anthropic.claude-code",
            "spaces.provider-state.claude-code.default.v1", NULL, "auth.host_login", out);
    }
    if (!out || !body || !length || length > SPACES_CODEX_ENROLLMENT_MAX_BODY
        || (operation != 20 && operation != 21 && operation != 22 && operation != 24)) return false;
    memset(out, 0, sizeof(*out)); cursor_t cursor = {body, length, 0, 0};
    while (cursor.offset < cursor.length) {
        uint32_t field; uint8_t wire; uint64_t number; const uint8_t *value; size_t size;
        if (!key(&cursor, &field, &wire)) return false;
        if (field == 1 && wire == 0 && varint(&cursor, &number)) out->generation = number;
        else if ((operation == 21 || operation == 24) && field == 2 && wire == 2
                 && bytes(&cursor, &value, &size) && copy_ref(value, size, out)) {}
        else if (operation == 24 && field == 3 && wire == 0 && varint(&cursor, &number)
                 && number == 1) out->acknowledge_terminal = true;
        else return false;
    }
    if (!out->generation) return false;
    return operation == 21 || out->has_authentication_ref;
}

bool spaces_codex_enrollment_parse_response(
    uint16_t operation, const void *body, size_t length, spaces_codex_enrollment_fields_t *out,
    bool *terminal, bool *reaped
) {
    if (!out || !terminal || !reaped || length > SPACES_CODEX_ENROLLMENT_MAX_BODY
        || (length && !body)) return false;
    memset(out, 0, sizeof(*out)); *terminal = false; *reaped = false;
    cursor_t cursor = {body, length, 0, 0}; uint64_t state = 0;
    bool has_state=false, has_expiry=false, has_url=false, account=false;
    bool has_display=false, has_failure=false;
    size_t model_count = 0;
    char model_refs[64][129] = {{0}};
    bool model_error = false;
    while (cursor.offset < cursor.length) {
        uint32_t field; uint8_t wire; uint64_t number; const uint8_t *value; size_t size;
        if (operation == 22 && cursor.prior_field == 3 && cursor.bytes[cursor.offset] == 0x1a)
            cursor.prior_field = 2; /* Only the repeated model field admits equal keys. */
        if (!key(&cursor, &field, &wire)) return false;
        if (((operation == 21 && field == 1) || (operation == 24 && field == 1))
            && wire == 0 && varint(&cursor, &number)) out->generation = number;
        else if ((((operation == 20 || operation == 28) && field == 1)
                  || ((operation == 21 || operation == 24) && field == 2))
                 && wire == 2 && bytes(&cursor, &value, &size) && copy_ref(value, size, out)) {}
        else if ((operation == 20 || operation == 28) && field == 2 && wire == 2
                 && bytes(&cursor, &value, &size)
                 && (operation == 20
                     ? spaces_codex_authorization_url_valid(value,size)
                     : spaces_claude_browser_authorization_url_valid(value,size))) has_url=true;
        else if ((operation == 20 || operation == 28) && field == 3 && wire == 2
                 && bytes(&cursor, &value, &size) && valid_timestamp(value,size)) has_expiry=true;
        else if ((((operation == 20 || operation == 28) && field == 4)
                   || (operation == 24 && field == 3))
                 && wire == 0 && varint(&cursor, &number) && number) {
            state=number; has_state=true;
        }
        else if (((operation == 22 && field == 1) || (operation == 24 && field == 4))
                 && wire == 0 && varint(&cursor, &number) && number == 1) account=true;
        else if ((((operation == 20 || operation == 28) && field == 5)
                  || (operation == 22 && field == 2)
                 || (operation == 24 && field == 5)) && wire == 2
                 && bytes(&cursor, &value, &size) && size <= 256
                 && control_safe(value,size)) has_display=true;
        else if (((operation == 21 && field == 3) || (operation == 24 && field == 6))
                 && wire == 0 && varint(&cursor, &number) && number == 1) *reaped=true;
        else if (operation == 24 && field == 7 && wire == 2
                 && bytes(&cursor, &value, &size) && valid_failure(value,size)) has_failure=true;
        else if (operation == 22 && field == 3 && wire == 2 && bytes(&cursor, &value, &size)
                 && model_count < 64 && model_descriptor(value, size, model_refs[model_count])) {
            for (size_t i = 0; i < model_count; i++)
                if (!strcmp(model_refs[i], model_refs[model_count])) return false;
            model_count++;
        }
        else if (operation == 22 && field == 4 && wire == 2 && bytes(&cursor, &value, &size)
                 && size == strlen("provider.models_unavailable")
                 && !memcmp(value, "provider.models_unavailable", size)) model_error = true;
        else return false;
    }
    out->account_present = account;
    out->has_model_catalogue = model_count != 0 || model_error;
    if (has_display) {
        /* The display value was bounded and control-safe above; retain it for
         * provider-neutral account-probe callers without changing validation. */
        cursor_t copy_cursor = {body, length, 0, 0};
        while (copy_cursor.offset < copy_cursor.length) {
            uint32_t copy_field; uint8_t copy_wire; uint64_t copy_number;
            const uint8_t *copy_value; size_t copy_size;
            if (!key(&copy_cursor, &copy_field, &copy_wire)) break;
            if (copy_field == (operation == 22 ? 2 : 5) && copy_wire == 2
                && bytes(&copy_cursor, &copy_value, &copy_size)
                && copy_size < sizeof(out->account_display_name)) {
                memcpy(out->account_display_name, copy_value, copy_size);
                out->account_display_name[copy_size] = 0;
                out->has_account_display_name = true;
                break;
            }
            if (copy_wire == 0 && !varint(&copy_cursor, &copy_number)) break;
            if (copy_wire == 2 && !bytes(&copy_cursor, &copy_value, &copy_size)) break;
        }
    }
    if (operation == 22) return (account || (!has_display && !model_count && !model_error))
        && !(model_count && model_error);
    if (operation == 20 || operation == 28) return out->has_authentication_ref && has_expiry && has_state
        && ((state == 1 && has_url && !has_display) || (state == 2 && !has_url));
    if (operation == 21) { *terminal = true; return out->generation && *reaped; }
    if (operation == 24) {
        *terminal = state >= 4 && state <= 7;
        bool projection = state >= 1 && state <= 3
            ? !account && !has_display && !has_failure && !*reaped
            : state == 4 ? account && !has_failure && *reaped
            : (state == 5 || state == 6)
                ? !account && !has_display && !has_failure && *reaped
                : state == 7 ? !account && !has_display && has_failure && *reaped : false;
        return out->generation && out->has_authentication_ref && has_state && projection;
    }
    return false;
}

bool spaces_codex_enrollment_write_inner(
    int descriptor, uint16_t operation, const void *body, size_t length
) {
    if ((operation != 20 && operation != 21 && operation != 22 && operation != 24
         && operation != 28)
        || length > SPACES_CODEX_ENROLLMENT_MAX_BODY || (length && !body)) return false;
    uint8_t header[6] = {(uint8_t)(operation >> 8), (uint8_t)operation,
        (uint8_t)(length >> 24), (uint8_t)(length >> 16), (uint8_t)(length >> 8), (uint8_t)length};
    return exact_write(descriptor, header, sizeof(header)) && (!length || exact_write(descriptor, body, length));
}
void *spaces_codex_enrollment_read_inner(int descriptor, uint16_t expected, size_t *length) {
    uint8_t header[6];
    if (!length || !exact_read(descriptor, header, sizeof(header))) return NULL;
    uint16_t operation = ((uint16_t)header[0] << 8) | header[1];
    size_t size = ((size_t)header[2] << 24) | ((size_t)header[3] << 16) | ((size_t)header[4] << 8) | header[5];
    if (operation != expected || size > SPACES_CODEX_ENROLLMENT_MAX_BODY) return NULL;
    void *result = malloc(size ? size : 1);
    if (!result || (size && !exact_read(descriptor, result, size))) { free(result); return NULL; }
    *length = size; return result;
}
void *spaces_codex_enrollment_read_inner_deadline(
    int descriptor, uint16_t expected, size_t *length, uint32_t milliseconds,
    bool *protocol_failure
) {
    uint8_t header[6]; size_t consumed=0;
    if (!length || !protocol_failure || !milliseconds) return NULL;
    *protocol_failure=false;
    uint64_t started;
    if (!monotonic_milliseconds(&started)) return NULL;
    uint64_t deadline=started+milliseconds;
    if (!exact_read_until(descriptor,header,sizeof(header),deadline,&consumed)) {
        *protocol_failure=consumed>0; return NULL;
    }
    uint16_t operation=((uint16_t)header[0]<<8)|header[1];
    size_t size=((size_t)header[2]<<24)|((size_t)header[3]<<16)|((size_t)header[4]<<8)|header[5];
    if (operation!=expected || size>SPACES_CODEX_ENROLLMENT_MAX_BODY) {
        *protocol_failure=true; return NULL;
    }
    void *result=malloc(size?size:1);
    if (!result || (size && !exact_read_until(descriptor,result,size,deadline,&consumed))) {
        if (result) *protocol_failure=true;
        free(result); return NULL;
    }
    *length=size; return result;
}
void *spaces_codex_enrollment_read_inner_main(int descriptor, uint16_t expected, size_t *length) {
    void *result = spaces_codex_enrollment_read_inner(descriptor, expected, length);
    if (!result) return NULL;
    uint8_t trailing;
    ssize_t count;
    do { count = read(descriptor, &trailing, 1); } while (count < 0 && errno == EINTR);
    if (count != 0) { free(result); return NULL; }
    return result;
}

int32_t spaces_codex_enrollment_client_exchange_impl(
    xpc_session_t session, uint16_t operation, const void *body, size_t body_length,
    void **reply_body, size_t *reply_body_length
) {
    if (!session || !body || !body_length || body_length > SPACES_CODEX_ENROLLMENT_MAX_BODY
        || !reply_body || !reply_body_length) return EX_CONFIG;
    const char *route = operation == 20 ? "spaces.worker.codex-enrollment.begin.v1"
        : operation == 28 ? "spaces.worker.claude-code-enrollment.begin.v1"
        : operation == 21 ? "spaces.worker.codex-enrollment.cancel.v1"
        : operation == 22 ? "spaces.worker.codex-account-probe.v1"
        : operation == 24 ? "spaces.worker.codex-enrollment.poll.v1" : NULL;
    if (!route) return EX_CONFIG;
    *reply_body = NULL;
    *reply_body_length = 0;
    xpc_object_t message = xpc_dictionary_create_empty();
    xpc_dictionary_set_string(message, "operation", route);
    xpc_dictionary_set_data(message, "body", body, body_length);
    dispatch_semaphore_t completed = dispatch_semaphore_create(0);
    __block int32_t result = EX_PROTOCOL;
    __block void *copy = NULL;
    __block size_t copy_length = 0;
    xpc_session_send_message_with_reply_async(
        session, message, ^(xpc_object_t reply, xpc_rich_error_t error) {
            if (!error && xpc_get_type(reply) == XPC_TYPE_DICTIONARY) {
                __block size_t count = 0;
                __block bool keys = true;
                xpc_dictionary_apply(reply, ^bool(const char *key, xpc_object_t value) {
                    (void)value;
                    count++;
                    if (strcmp(key, "operation") && strcmp(key, "body")) keys = false;
                    return keys;
                });
                const char *reply_route = xpc_dictionary_get_string(reply, "operation");
                size_t length = 0;
                const void *bytes = xpc_dictionary_get_data(reply, "body", &length);
                if (keys && count == 2 && reply_route && !strcmp(reply_route, route)
                    && length <= SPACES_CODEX_ENROLLMENT_MAX_BODY && (bytes || !length)) {
                    copy = malloc(length ? length : 1);
                    if (copy) {
                        if (length) memcpy(copy, bytes, length);
                        copy_length = length;
                        result = EX_OK;
                    }
                }
            }
            dispatch_semaphore_signal(completed);
        }
    );
    xpc_release(message);
    if (dispatch_semaphore_wait(
            completed, dispatch_time(DISPATCH_TIME_NOW, 30 * NSEC_PER_SEC)
        ) != 0) {
        xpc_session_cancel(session);
        return EX_TEMPFAIL;
    }
    if (result == EX_OK) {
        *reply_body = copy;
        *reply_body_length = copy_length;
    } else {
        free(copy);
    }
    return result;
}

#if DEBUG
bool spaces_codex_authorization_url_valid_for_testing(const char *value, size_t length) {
    return value && spaces_codex_authorization_url_valid((const uint8_t *)value,length);
}
bool spaces_codex_enrollment_body_valid_for_testing(
    uint16_t operation, bool response, const void *body, size_t body_length
) {
    spaces_codex_enrollment_fields_t fields;
    bool terminal = false, reaped = false;
    return response
        ? spaces_codex_enrollment_parse_response(
            operation, body, body_length, &fields, &terminal, &reaped
        )
        : spaces_codex_enrollment_parse_request(operation, body, body_length, &fields);
}

bool spaces_codex_enrollment_write_inner_for_testing(
    int descriptor, uint16_t operation, const void *body, size_t body_length
) {
    return spaces_codex_enrollment_write_inner(descriptor, operation, body, body_length);
}

void *spaces_codex_enrollment_read_inner_for_testing(
    int descriptor, uint16_t operation, size_t *body_length
) {
    return spaces_codex_enrollment_read_inner(descriptor, operation, body_length);
}

void *spaces_codex_enrollment_read_inner_main_for_testing(
    int descriptor, uint16_t operation, size_t *body_length
) {
    return spaces_codex_enrollment_read_inner_main(descriptor, operation, body_length);
}
void *spaces_codex_enrollment_read_inner_deadline_for_testing(
    int descriptor, uint16_t operation, size_t *body_length,
    uint32_t timeout_milliseconds, bool *protocol_failure
) {
    return spaces_codex_enrollment_read_inner_deadline(
        descriptor,operation,body_length,timeout_milliseconds,protocol_failure);
}
#endif
