#include "SpacesEnrollmentAuthorizationURL.h"

#include <string.h>

static int hex_value(uint8_t value) {
    if (value >= '0' && value <= '9') return value - '0';
    if (value >= 'A' && value <= 'F') return value - 'A' + 10;
    if (value >= 'a' && value <= 'f') return value - 'a' + 10;
    return -1;
}
static bool is_upper_hex(uint8_t value) {
    return (value >= '0' && value <= '9') || (value >= 'A' && value <= 'F');
}
static bool is_unreserved(uint8_t value) {
    return (value >= 'A' && value <= 'Z') || (value >= 'a' && value <= 'z')
        || (value >= '0' && value <= '9') || value == '-' || value == '.'
        || value == '_' || value == '~';
}
static bool component_byte(uint8_t value) {
    return is_unreserved(value) || value == '!' || value == '$' || value == '&'
        || value == '\'' || value == '(' || value == ')' || value == '*'
        || value == '+' || value == ',' || value == ';' || value == ':'
        || value == '=' || value == '@';
}
static bool dot_segment(const uint8_t *value, size_t length) {
    return (length == 1 && value[0] == '.')
        || (length == 2 && value[0] == '.' && value[1] == '.');
}
static bool valid_decoded_utf8(const uint8_t *value, size_t length) {
    for (size_t index = 0; index < length;) {
        uint8_t first = value[index]; size_t count; uint32_t minimum, scalar;
        if (first < 0x80) {
            if (first < 0x20 || first == 0x7f) return false;
            index++; continue;
        }
        if (first >= 0xc2 && first <= 0xdf) { count = 2; minimum = 0x80; }
        else if (first >= 0xe0 && first <= 0xef) { count = 3; minimum = 0x800; }
        else if (first >= 0xf0 && first <= 0xf4) { count = 4; minimum = 0x10000; }
        else return false;
        if (index + count > length) return false;
        scalar = first & (count == 2 ? 0x1f : count == 3 ? 0x0f : 0x07);
        for (size_t continuation = 1; continuation < count; continuation++) {
            uint8_t byte = value[index + continuation];
            if (byte < 0x80 || byte > 0xbf) return false;
            scalar = (scalar << 6) | (byte & 0x3f);
        }
        if (scalar < minimum || scalar > 0x10ffff
            || (scalar >= 0xd800 && scalar <= 0xdfff)
            || (scalar >= 0x80 && scalar <= 0x9f)
            || scalar == 0x2028 || scalar == 0x2029) return false;
        index += count;
    }
    return true;
}

static bool decode_form_component(const uint8_t *value, size_t length,
                                  uint8_t *decoded, size_t *decoded_length) {
    size_t output = 0;
    for (size_t index = 0; index < length; index++) {
        uint8_t byte = value[index];
        if (byte == '%') {
            if (index + 2 >= length || !is_upper_hex(value[index + 1])
                || !is_upper_hex(value[index + 2])) return false;
            byte = (uint8_t)(hex_value(value[index + 1]) * 16 + hex_value(value[index + 2]));
            index += 2;
        } else if (byte == '+') byte = ' ';
        decoded[output++] = byte;
    }
    *decoded_length = output;
    return valid_decoded_utf8(decoded, output);
}

static bool valid_authorization_url(const uint8_t *value, size_t length,
                                    const char *origin, size_t origin_length,
                                    uint8_t *decoded, size_t *decoded_length) {
    if (!value || !length || length > 2048 || length < origin_length
        || memcmp(value, origin, origin_length) != 0) return false;
    for (size_t index = 0; index < length; index++) {
        uint8_t byte = value[index];
        if (byte <= 0x20 || byte == 0x7f || byte >= 0x80 || byte == '\\'
            || byte == '"' || byte == '<' || byte == '>' || byte == '`') return false;
    }
    size_t output = 0, path_length = 0; unsigned state = 0; bool fragment = false;
    uint8_t path_segment[2048];
    for (size_t index = origin_length; index < length;) {
        uint8_t byte = value[index];
        if (byte == '%') {
            if (index + 2 >= length || !is_upper_hex(value[index + 1])
                || !is_upper_hex(value[index + 2])) return false;
            byte = (uint8_t)(hex_value(value[index + 1]) * 16 + hex_value(value[index + 2]));
            index += 2;
            if (is_unreserved(byte)) return false;
            decoded[output++] = byte;
            if (state == 0) {
                if (byte == '/') {
                    if (dot_segment(path_segment, path_length)) return false;
                    path_length = 0;
                } else path_segment[path_length++] = byte;
            }
            index++; continue;
        }
        if (byte == '#') {
            if (fragment) return false;
            if (state == 0 && dot_segment(path_segment, path_length)) return false;
            fragment = true; state = 2; decoded[output++] = byte; index++; continue;
        }
        if (byte == '?') {
            if (state == 0 && dot_segment(path_segment, path_length)) return false;
            if (state == 0) state = 1;
            decoded[output++] = byte; index++; continue;
        }
        if (byte == '/') {
            if (state == 0) {
                if (dot_segment(path_segment, path_length)) return false;
                path_length = 0;
            }
            decoded[output++] = byte; index++; continue;
        }
        if (!component_byte(byte)) return false;
        decoded[output++] = byte;
        if (state == 0) path_segment[path_length++] = byte;
        index++;
    }
    if (state == 0 && dot_segment(path_segment, path_length)) return false;
    if (!valid_decoded_utf8(decoded, output)) return false;
    *decoded_length = output;
    return true;
}

bool spaces_codex_authorization_url_valid(const uint8_t *value, size_t length) {
    static const char first[] = "https://auth.openai.com/";
    static const char second[] = "https://chatgpt.com/";
    uint8_t decoded[2048]; size_t decoded_length = 0;
    if (!value) return false;
    if (length >= sizeof(first) - 1 && !memcmp(value, first, sizeof(first) - 1))
        return valid_authorization_url(value, length, first, sizeof(first) - 1,
                                       decoded, &decoded_length);
    if (length >= sizeof(second) - 1 && !memcmp(value, second, sizeof(second) - 1))
        return valid_authorization_url(value, length, second, sizeof(second) - 1,
                                       decoded, &decoded_length);
    return false;
}

bool spaces_claude_browser_authorization_url_valid(const uint8_t *value, size_t length) {
    static const char origin[] = "https://claude.com/";
    static const char path[] = "cai/oauth/authorize";
    uint8_t decoded[2048], parameter[2048]; size_t decoded_length = 0;
    if (!valid_authorization_url(value, length, origin, sizeof(origin) - 1,
                                 decoded, &decoded_length)) return false;
    size_t path_length = sizeof(path) - 1;
    size_t query_start = sizeof(origin) - 1 + path_length + 1;
    if (length <= query_start || memcmp(value + sizeof(origin) - 1, path, path_length) != 0
        || value[sizeof(origin) - 1 + path_length] != '?'
        || memchr(value + query_start, '#', length - query_start)) return false;
    size_t redirect_count = 0;
    for (size_t pair_start = query_start; pair_start <= length;) {
        size_t pair_end = pair_start;
        while (pair_end < length && value[pair_end] != '&') pair_end++;
        size_t equal = pair_start;
        while (equal < pair_end && value[equal] != '=') equal++;
        size_t name_length = 0;
        if (!decode_form_component(value + pair_start, equal - pair_start,
                                   parameter, &name_length)) return false;
        if (name_length == sizeof("redirect_uri") - 1
            && !memcmp(parameter, "redirect_uri", name_length)) {
            size_t value_start = equal < pair_end ? equal + 1 : pair_end;
            size_t value_length = 0;
            if (!decode_form_component(value + value_start, pair_end - value_start,
                                       parameter, &value_length)) return false;
            static const char prefix[] = "http://localhost:";
            static const char suffix[] = "/callback";
            size_t prefix_length = sizeof(prefix) - 1, suffix_length = sizeof(suffix) - 1;
            if (value_length <= prefix_length + suffix_length
                || memcmp(parameter, prefix, prefix_length) != 0
                || memcmp(parameter + value_length - suffix_length, suffix, suffix_length) != 0)
                return false;
            size_t port_start = prefix_length, port_end = value_length - suffix_length;
            if (port_end - port_start > 5 || parameter[port_start] == '0') return false;
            unsigned port = 0;
            for (size_t index = port_start; index < port_end; index++) {
                if (parameter[index] < '0' || parameter[index] > '9') return false;
                port = port * 10u + (unsigned)(parameter[index] - '0');
            }
            if (!port || port > 65535) return false;
            redirect_count++;
        }
        if (pair_end == length) break;
        pair_start = pair_end + 1;
    }
    return redirect_count == 1;
}
