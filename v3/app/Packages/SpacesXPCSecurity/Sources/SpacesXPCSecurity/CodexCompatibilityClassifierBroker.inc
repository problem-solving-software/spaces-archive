static bool spaces_worker_classifier_fd_has_access(int descriptor, int expected_access) {
    int flags = descriptor >= 0 ? fcntl(descriptor, F_GETFL) : -1;
    return flags >= 0 && (flags & O_ACCMODE) == expected_access;
}

static bool spaces_worker_classifier_identity_stable(
    const spaces_codex_transaction_file_identity_t *before,
    const spaces_codex_transaction_file_identity_t *after,
    bool size_may_change
) {
    return before != NULL && after != NULL
        && before->device == after->device && before->inode == after->inode
        && before->owner == after->owner && before->mode == after->mode
        && before->link_count == after->link_count
        && (size_may_change || before->size == after->size);
}

static void spaces_worker_send_transaction_reply(
    xpc_session_t peer, xpc_object_t message, const char *operation,
    const spaces_codex_transaction_credentials_t *credentials,
    xpc_rich_error_t *send_error
) {
    *send_error = (xpc_rich_error_t)1;
    xpc_object_t reply = xpc_dictionary_create_reply(message);
    if (reply == NULL) return;
    xpc_dictionary_set_string(reply, "status", "ok");
    xpc_dictionary_set_string(reply, "operation", operation);
    xpc_dictionary_set_data(reply, "transaction_nonce",
        credentials->nonce, sizeof(credentials->nonce));
    xpc_dictionary_set_uint64(reply, "generation", credentials->generation);
    xpc_dictionary_set_data(reply, "transaction_token",
        credentials->token, sizeof(credentials->token));
    *send_error = xpc_session_send_message(peer, reply);
    xpc_release(reply);
}

typedef struct {
    xpc_session_t peer;
    xpc_object_t message;
    const spaces_codex_transaction_credentials_t *credentials;
} spaces_worker_finalize_reply_context_t;

static bool spaces_worker_send_finalize_reply(void *opaque) {
    spaces_worker_finalize_reply_context_t *context = opaque;
    xpc_rich_error_t send_error = NULL;
    spaces_worker_send_transaction_reply(
        context->peer, context->message, SPACES_CODEX_COMPATIBILITY_FINALIZE_ROUTE,
        context->credentials, &send_error);
    return send_error == NULL;
}

static bool spaces_worker_process_classifier(
    spaces_worker_generation_t *generation, xpc_session_t peer,
    xpc_object_t message, const char *runtime_executable
) {
    if (generation == NULL || peer == NULL || runtime_executable == NULL
        || !spaces_codex_classifier_message_is_exact(message)) return false;
    int artifact_fd = xpc_dictionary_dup_fd(message, "artifact_fd");
    int receipt_fd = xpc_dictionary_dup_fd(message, "receipt_fd");
    int classification_fd = xpc_dictionary_dup_fd(message, "classification_fd");
    spaces_codex_transaction_file_identity_t artifact = {0}, receipt = {0};
    spaces_codex_transaction_file_identity_t classification = {0};
    bool descriptors_valid = spaces_worker_classifier_fd_has_access(artifact_fd, O_RDONLY)
        && spaces_worker_classifier_fd_has_access(receipt_fd, O_RDONLY)
        && spaces_worker_classifier_fd_has_access(classification_fd, O_WRONLY)
        && spaces_codex_transaction_identity_from_fd(artifact_fd, &artifact)
        && spaces_codex_transaction_identity_from_fd(receipt_fd, &receipt)
        && spaces_codex_transaction_identity_from_fd(classification_fd, &classification);
    size_t preparation_length = 0, release_length = 0;
    const void *preparation = xpc_dictionary_get_data(
        message, "preparation_receipt_sha256", &preparation_length);
    const void *release = xpc_dictionary_get_data(
        message, "release_bindings_sha256", &release_length);
    spaces_codex_transaction_credentials_t credentials = {0};
    bool credentials_valid = spaces_worker_transaction_credentials_from_message(
        message, (uintptr_t)peer, &credentials);
    dispatch_semaphore_wait(
        generation->diagnostic_transaction_lock, DISPATCH_TIME_FOREVER);
    bool admitted = descriptors_valid && credentials_valid
        && spaces_codex_transaction_begin_classifier(
            &generation->diagnostic_transaction_fence, &credentials,
            &artifact, &receipt, &classification,
            preparation, preparation_length, release, release_length);
    dispatch_semaphore_signal(generation->diagnostic_transaction_lock);
    if (!admitted) goto failure;

    bool ran = spaces_worker_spawn_classifier(
        runtime_executable, artifact_fd, receipt_fd, classification_fd,
        &credentials, preparation, release);
    spaces_codex_transaction_file_identity_t artifact_after = {0}, receipt_after = {0};
    spaces_codex_transaction_file_identity_t classification_after = {0};
    bool stable = ran
        && spaces_codex_transaction_identity_from_fd(artifact_fd, &artifact_after)
        && spaces_codex_transaction_identity_from_fd(receipt_fd, &receipt_after)
        && spaces_codex_transaction_identity_from_fd(classification_fd, &classification_after)
        && spaces_worker_classifier_identity_stable(&artifact, &artifact_after, false)
        && spaces_worker_classifier_identity_stable(&receipt, &receipt_after, false)
        && spaces_worker_classifier_identity_stable(
            &classification, &classification_after, true)
        && classification_after.size > 0;
    dispatch_semaphore_wait(
        generation->diagnostic_transaction_lock, DISPATCH_TIME_FOREVER);
    bool settled = spaces_codex_transaction_classifier_settled(
        &generation->diagnostic_transaction_fence, &credentials, stable);
    dispatch_semaphore_signal(generation->diagnostic_transaction_lock);
    if (!settled) goto failure;

    xpc_rich_error_t send_error = NULL;
    spaces_worker_send_transaction_reply(
        peer, message, SPACES_CODEX_COMPATIBILITY_CLASSIFIER_ROUTE,
        &credentials, &send_error);
    close(artifact_fd); close(receipt_fd); close(classification_fd);
    if (send_error != NULL) spaces_worker_transaction_peer_died(generation, peer);
    return send_error == NULL;

failure:
    if (artifact_fd >= 0) close(artifact_fd);
    if (receipt_fd >= 0) close(receipt_fd);
    if (classification_fd >= 0) close(classification_fd);
    spaces_worker_transaction_peer_died(generation, peer);
    return false;
}

static bool spaces_worker_process_diagnostic_finalize(
    spaces_worker_generation_t *generation, xpc_session_t peer, xpc_object_t message
) {
    if (generation == NULL || peer == NULL
        || !spaces_codex_finalize_message_is_exact(message)) return false;
    spaces_codex_transaction_credentials_t credentials = {0};
    if (!spaces_worker_transaction_credentials_from_message(
            message, (uintptr_t)peer, &credentials)) return false;
    bool publication_succeeded = xpc_dictionary_get_bool(
        message, "publication_succeeded");
    bool rollback_proven = xpc_dictionary_get_bool(message, "rollback_proven");
    spaces_worker_finalize_reply_context_t reply_context = {
        .peer = peer,
        .message = message,
        .credentials = &credentials,
    };
    dispatch_semaphore_wait(
        generation->diagnostic_transaction_lock, DISPATCH_TIME_FOREVER);
    spaces_codex_transaction_state_t state =
        generation->diagnostic_transaction_fence.state;
    bool admissible = (state == SPACES_CODEX_TRANSACTION_PUBLICATION_PENDING
            || (state == SPACES_CODEX_TRANSACTION_CLASSIFICATION_PENDING
                && rollback_proven && !publication_succeeded))
        && spaces_codex_transaction_credentials_match(
            &generation->diagnostic_transaction_fence, &credentials);
    bool finalized = admissible && spaces_codex_transaction_finalize_with_reply(
        &generation->diagnostic_transaction_fence, &credentials,
        publication_succeeded, rollback_proven,
        spaces_worker_send_finalize_reply, &reply_context);
    dispatch_semaphore_signal(generation->diagnostic_transaction_lock);
    if (!admissible) {
        spaces_worker_transaction_peer_died(generation, peer);
        return false;
    }
    return finalized;
}
