// Included by PairingClient.c only in DEBUG builds; exercises the production parser.
int spaces_pairing_client_valid_reply_for_testing(uint32_t variant) {
    xpc_object_t reply = xpc_dictionary_create_empty();
    uint8_t *bytes = calloc(65536, 1);
    if (!bytes) { xpc_release(reply); return 0; }
    xpc_dictionary_set_bool(reply, "success", variant != 1 && variant != 7);
    if (variant == 0 || variant == 9) xpc_dictionary_set_data(reply, "qr", bytes, variant == 9 ? 65535 : 1);
    if (variant == 2) xpc_dictionary_set_string(reply, "extra", "unexpected");
    if (variant == 3) xpc_dictionary_set_string(reply, "qr", "wrong");
    if (variant == 4) xpc_dictionary_set_data(reply, "qr", bytes, 0);
    if (variant == 5) xpc_dictionary_set_data(reply, "qr", bytes, 65536);
    // variant 6: successful response without its required QR.
    if (variant == 7) xpc_dictionary_set_data(reply, "qr", bytes, 1);
    if (variant == 8) xpc_dictionary_set_string(reply, "success", "wrong");
    free(bytes);
    const uint8_t *qr = NULL; size_t length = 0; bool success = false;
    bool valid = valid_reply(reply, &qr, &length, &success);
    xpc_release(reply);
    return valid ? (success ? 1 : 2) : 0;
}

int spaces_pairing_client_valid_transcript_reply_for_testing(uint32_t variant) {
    xpc_object_t reply = xpc_dictionary_create_empty();
    size_t length = variant == 2 ? 16384 : variant == 3 ? 16385 : variant == 1 ? 1 : 0;
    uint8_t *bytes = calloc(length ? length : 1, 1);
    if (!reply || !bytes) { if (reply) xpc_release(reply); free(bytes); return 0; }
    xpc_dictionary_set_bool(reply, "success", variant != 7 && variant != 8);
    if (variant <= 3) xpc_dictionary_set_data(reply, "transcript", bytes, length);
    if (variant == 5) xpc_dictionary_set_string(reply, "qr", "wrong");
    if (variant == 6) xpc_dictionary_set_string(reply, "extra", "unexpected");
    if (variant == 7) xpc_dictionary_set_data(reply, "transcript", bytes, 1);
    if (variant == 8) xpc_dictionary_set_string(reply, "success", "wrong");
    free(bytes);
    const uint8_t *transcript = NULL; size_t actual = 0; bool success = false;
    bool valid = valid_transcript_reply(reply, &transcript, &actual, &success);
    xpc_release(reply);
    return valid ? 1 : 0;
}

int spaces_pairing_client_valid_approval_reply_for_testing(uint32_t variant) {
    xpc_object_t reply = xpc_dictionary_create_empty();
    if (!reply) return 0;
    if (variant == 0 || variant == 1) xpc_dictionary_set_bool(reply, "success", variant == 0);
    if (variant == 2) xpc_dictionary_set_string(reply, "success", "wrong");
    if (variant == 3) { xpc_dictionary_set_bool(reply, "success", true); xpc_dictionary_set_string(reply, "extra", "unexpected"); }
    bool success = false; bool valid = valid_approval_reply(reply, &success);
    xpc_release(reply); return valid ? (success ? 1 : 2) : 0;
}

bool spaces_pairing_client_valid_ceremony_uid_for_testing(const char *uid) { return valid_uid(uid); }

struct client_lifetime_counts { unsigned closed; unsigned released; };
static void test_closed(void *context) { ((struct client_lifetime_counts *)context)->closed++; }
static void test_released(void *context) { ((struct client_lifetime_counts *)context)->released++; }

bool spaces_pairing_client_lifetime_for_testing(void) {
    // An isolated nonexistent service is used only for XPC lifecycle; no request is sent.
    struct client_lifetime_counts counts = {0};
    pairing_client_t *client = calloc(1, sizeof(*client));
    if (!client) return false;
    client->queue = dispatch_queue_create("dev.spaceskit.pairing.client.lifetime-test", DISPATCH_QUEUE_SERIAL);
    pthread_mutex_init(&client->lock, NULL);
    atomic_init(&client->references, 2); // Caller plus simulated native cancellation callback.
    atomic_init(&client->closing, false); atomic_init(&client->notified, false);
    client->close = test_closed; client->release = test_released; client->context = &counts;
    xpc_rich_error_t error = NULL;
    client->session = xpc_session_create_mach_service("dev.spaceskit.pairing.lifetime-test.unregistered", client->queue, XPC_SESSION_CREATE_INACTIVE, &error);
    if (error) xpc_release(error);
    if (!client->session) { dispatch_release(client->queue); pthread_mutex_destroy(&client->lock); free(client); return false; }
    error = NULL;
    bool active = xpc_session_activate(client->session, &error);
    if (error) xpc_release(error);
    if (active) xpc_session_cancel(client->session); // Failed activation is already cancelled.
    dispatch_queue_t queue = client->queue; dispatch_retain(queue);
    // A remote closure must notify once without consuming the caller's reference.
    dispatch_sync(queue, ^{ notify_closed(client); cancellation_handler(client); });
    bool retained = counts.closed == 1 && counts.released == 0;
    spaces_pairing_client_close(client);
    dispatch_sync(queue, ^{}); // Drain close's retained work before inspecting stack-owned counts.
    dispatch_release(queue);
    return retained && counts.closed == 1 && counts.released == 1;
}
