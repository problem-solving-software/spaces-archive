#include "EnrollmentBrokerCodec.h"

#include <string.h>

typedef struct { const uint8_t *bytes; size_t length; size_t offset; uint32_t prior_field; } codec_cursor_t;

static bool codec_varint(codec_cursor_t *cursor, uint64_t *value) {
    *value = 0;
    for (unsigned shift = 0; shift < 64 && cursor->offset < cursor->length; shift += 7) {
        uint8_t byte = cursor->bytes[cursor->offset++];
        if (shift == 63 && byte > 1) return false;
        *value |= (uint64_t)(byte & 0x7f) << shift;
        if (!(byte & 0x80)) return shift == 0 || byte != 0;
    }
    return false;
}
static bool codec_key(codec_cursor_t *cursor, uint32_t *field, uint8_t *wire) {
    uint64_t value = 0;
    if (!codec_varint(cursor, &value) || value > UINT32_MAX) return false;
    *field = (uint32_t)(value >> 3); *wire = (uint8_t)(value & 7);
    if (*field == 0 || *field <= cursor->prior_field || (*wire != 0 && *wire != 2)) return false;
    cursor->prior_field = *field; return true;
}
static bool codec_bytes(codec_cursor_t *cursor, const uint8_t **value, size_t *length) {
    uint64_t size = 0;
    if (!codec_varint(cursor, &size) || size > cursor->length - cursor->offset) return false;
    *value = cursor->bytes + cursor->offset; *length = (size_t)size;
    cursor->offset += (size_t)size; return true;
}

static bool codec_matches_ref(const uint8_t *value, size_t size, const char *expected) {
    return expected != NULL && strlen(expected) == size && !memcmp(value, expected, size);
}

bool spaces_enrollment_parse_provider_request(
    uint16_t operation, const void *body, size_t length,
    const char *harness_ref, const char *provider_state_ref,
    const char *alternate_provider_state_ref, const char *mode_ref,
    spaces_codex_enrollment_fields_t *fields
) {
    bool start = mode_ref != NULL;
    if (!fields || !body || !length || length > SPACES_CODEX_ENROLLMENT_MAX_BODY
        || (start ? (operation != 20 && operation != 28) : (operation != 22 && operation != 29))
        || !harness_ref || !provider_state_ref
        /* An alternate that repeats the primary would make "which source" ambiguous. */
        || (alternate_provider_state_ref != NULL
            && strcmp(alternate_provider_state_ref, provider_state_ref) == 0)) return false;
    memset(fields, 0, sizeof(*fields));
    codec_cursor_t cursor = {body, length, 0, 0};
    bool harness = false, provider = false, mode = false, seal = false;
    while (cursor.offset < cursor.length) {
        uint32_t field; uint8_t wire; uint64_t number;
        const uint8_t *value; size_t size;
        if (!codec_key(&cursor, &field, &wire)) return false;
        if (field == 1 && wire == 0 && codec_varint(&cursor, &number)) {
            fields->generation = number;
        } else if (field == 2 && wire == 2 && codec_bytes(&cursor, &value, &size)) {
            harness = codec_matches_ref(value, size, harness_ref);
        } else if (field == 3 && wire == 2 && codec_bytes(&cursor, &value, &size)) {
            provider = codec_matches_ref(value, size, provider_state_ref);
            if (!provider && codec_matches_ref(value, size, alternate_provider_state_ref)) {
                provider = true; fields->local_account_source = true;
            }
        } else if (start && field == 4 && wire == 2 && codec_bytes(&cursor, &value, &size)) {
            mode = codec_matches_ref(value, size, mode_ref);
        } else if ((start ? field == 5 : field == 4) && wire == 2
                   && codec_bytes(&cursor, &value, &size)) {
            seal = size == sizeof(fields->seal_sha256);
            if (seal) memcpy(fields->seal_sha256, value, sizeof(fields->seal_sha256));
        } else return false;
    }
    if (fields->generation == 0 || !harness || !provider || !seal) return false;
    return !start || mode;
}
