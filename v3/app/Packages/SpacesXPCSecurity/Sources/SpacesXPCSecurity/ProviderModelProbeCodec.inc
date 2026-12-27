/* Bounded metadata only, included after the enrollment cursor helpers. */
static bool model_reference(const uint8_t *value, size_t length) {
    if (!length || length > 128) return false;
    for (size_t i = 0; i < length; i++) {
        uint8_t c = value[i];
        bool alphanumeric = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
            || (c >= '0' && c <= '9');
        if (!alphanumeric && (i == 0 || !strchr("._:/+-", c) || c == 0)) return false;
    }
    return true;
}

static bool model_display(const uint8_t *value, size_t length) {
    if (!length || length > 128 || !control_safe(value, length)) return false;
    CFStringRef string = CFStringCreateWithBytes(kCFAllocatorDefault, value,
        (CFIndex)length, kCFStringEncodingUTF8, false);
    if (!string) return false;
    bool visible = false, valid = true;
    CFCharacterSetRef whitespace = CFCharacterSetGetPredefined(kCFCharacterSetWhitespaceAndNewline);
    for (CFIndex i = 0; i < CFStringGetLength(string); i++) {
        UniChar c = CFStringGetCharacterAtIndex(string, i);
        if (c >= 0x7f && c <= 0x9f) valid = false;
        if (!CFCharacterSetIsCharacterMember(whitespace, c)) visible = true;
    }
    CFRelease(string);
    return valid && visible;
}

static bool model_descriptor(const uint8_t *value, size_t length, char reference[129]) {
    cursor_t cursor = {value, length, 0, 0};
    bool provider = false, model = false, display = false;
    while (cursor.offset < cursor.length) {
        uint32_t field; uint8_t wire; uint64_t number;
        const uint8_t *text; size_t size;
        if (!key(&cursor, &field, &wire)) return false;
        if (field == 1 && wire == 2 && bytes(&cursor, &text, &size)
            && size == 6 && !memcmp(text, "openai", 6)) provider = true;
        else if (field == 2 && wire == 2 && bytes(&cursor, &text, &size) && model_reference(text, size)) {
            memcpy(reference, text, size); reference[size] = 0; model = true;
        } else if (field == 3 && wire == 2 && bytes(&cursor, &text, &size) && model_display(text, size)) display = true;
        else if (field == 4 && wire == 0 && varint(&cursor, &number) && number == 1) {}
        else return false;
    }
    return provider && model && display;
}
