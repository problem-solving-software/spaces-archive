#include "CodexCompatibilityClassifierRoute.h"

#include <fcntl.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static bool identity_equal(
    const spaces_codex_transaction_file_identity_t *left,
    const spaces_codex_transaction_file_identity_t *right
) {
    return left != NULL && right != NULL
        && left->device == right->device && left->inode == right->inode
        && left->size == right->size && left->owner == right->owner
        && left->mode == right->mode && left->link_count == right->link_count;
}

static bool identity_distinct(
    const spaces_codex_transaction_file_identity_t *left,
    const spaces_codex_transaction_file_identity_t *right
) {
    return left != NULL && right != NULL
        && (left->device != right->device || left->inode != right->inode);
}

static bool credentials_equal(
    const spaces_codex_transaction_fence_t *fence,
    const spaces_codex_transaction_credentials_t *credentials
) {
    return fence != NULL && credentials != NULL
        && credentials->generation == fence->binding.credentials.generation
        && credentials->authenticated_peer
            == fence->binding.credentials.authenticated_peer
        && memcmp(credentials->nonce, fence->binding.credentials.nonce,
            SPACES_CODEX_TRANSACTION_NONCE_LENGTH) == 0
        && memcmp(credentials->token, fence->binding.credentials.token,
            SPACES_CODEX_TRANSACTION_TOKEN_LENGTH) == 0;
}

bool spaces_codex_transaction_credentials_match(
    const spaces_codex_transaction_fence_t *fence,
    const spaces_codex_transaction_credentials_t *credentials
) {
    return credentials_equal(fence, credentials);
}

static bool require_credentials(
    spaces_codex_transaction_fence_t *fence,
    const spaces_codex_transaction_credentials_t *credentials
) {
    if (credentials_equal(fence, credentials)) return true;
    if (fence != NULL && fence->state != SPACES_CODEX_TRANSACTION_IDLE) {
        fence->state = SPACES_CODEX_TRANSACTION_QUARANTINED;
        fence->provider_process_reserved = false;
    }
    return false;
}

void spaces_codex_transaction_initialize(spaces_codex_transaction_fence_t *fence) {
    if (fence == NULL) return;
    memset(fence, 0, sizeof(*fence));
    fence->state = SPACES_CODEX_TRANSACTION_IDLE;
}

bool spaces_codex_transaction_identity_from_fd(
    int descriptor, spaces_codex_transaction_file_identity_t *identity
) {
    if (descriptor < 0 || identity == NULL) return false;
    struct stat facts;
    int descriptor_flags = fcntl(descriptor, F_GETFD);
    if (fstat(descriptor, &facts) != 0 || !S_ISREG(facts.st_mode)
        || facts.st_uid != geteuid() || facts.st_nlink != 1
        || (facts.st_mode & 07777) != 0600 || facts.st_size < 0
        || descriptor_flags < 0 || (descriptor_flags & FD_CLOEXEC) == 0) return false;
    *identity = (spaces_codex_transaction_file_identity_t){
        .device = (uint64_t)facts.st_dev,
        .inode = (uint64_t)facts.st_ino,
        .size = (uint64_t)facts.st_size,
        .owner = facts.st_uid,
        .mode = facts.st_mode,
        .link_count = (uint64_t)facts.st_nlink,
    };
    return true;
}

bool spaces_codex_transaction_rejects(
    const spaces_codex_transaction_fence_t *fence,
    spaces_codex_transaction_conflict_t conflict
) {
    return fence == NULL
        || conflict < SPACES_CODEX_TRANSACTION_CONFLICT_RECOVERY
        || conflict > SPACES_CODEX_TRANSACTION_CONFLICT_DIAGNOSTIC
        || fence->state != SPACES_CODEX_TRANSACTION_IDLE;
}

bool spaces_codex_transaction_begin_provider(
    spaces_codex_transaction_fence_t *fence,
    const void *nonce, size_t nonce_length,
    uint64_t generation, uintptr_t authenticated_peer,
    const spaces_codex_transaction_file_identity_t *artifact
) {
    if (fence == NULL || nonce == NULL
        || nonce_length != SPACES_CODEX_TRANSACTION_NONCE_LENGTH
        || generation == 0 || generation <= fence->last_generation
        || authenticated_peer == 0 || artifact == NULL
        || fence->state != SPACES_CODEX_TRANSACTION_IDLE) return false;
    memset(&fence->binding, 0, sizeof(fence->binding));
    memcpy(fence->binding.credentials.nonce, nonce,
        SPACES_CODEX_TRANSACTION_NONCE_LENGTH);
    arc4random_buf(fence->binding.credentials.token,
        SPACES_CODEX_TRANSACTION_TOKEN_LENGTH);
    fence->binding.credentials.generation = generation;
    fence->binding.credentials.authenticated_peer = authenticated_peer;
    fence->binding.artifact = *artifact;
    fence->state = SPACES_CODEX_TRANSACTION_PROVIDER_ACTIVE;
    fence->provider_process_reserved = true;
    return true;
}

bool spaces_codex_transaction_provider_settled(
    spaces_codex_transaction_fence_t *fence,
    const spaces_codex_transaction_credentials_t *credentials,
    const spaces_codex_transaction_file_identity_t *settled_artifact,
    bool process_absence_proven
) {
    if (!require_credentials(fence, credentials)) return false;
    if (fence->state != SPACES_CODEX_TRANSACTION_PROVIDER_ACTIVE
        || !fence->provider_process_reserved || !process_absence_proven
        || settled_artifact == NULL
        || settled_artifact->device != fence->binding.artifact.device
        || settled_artifact->inode != fence->binding.artifact.inode
        || settled_artifact->owner != fence->binding.artifact.owner
        || settled_artifact->mode != fence->binding.artifact.mode
        || settled_artifact->link_count != fence->binding.artifact.link_count) {
        fence->state = SPACES_CODEX_TRANSACTION_QUARANTINED;
        fence->provider_process_reserved = false;
        return false;
    }
    fence->binding.artifact = *settled_artifact;
    fence->provider_process_reserved = false;
    fence->state = SPACES_CODEX_TRANSACTION_CLASSIFICATION_PENDING;
    return true;
}

bool spaces_codex_transaction_begin_classifier(
    spaces_codex_transaction_fence_t *fence,
    const spaces_codex_transaction_credentials_t *credentials,
    const spaces_codex_transaction_file_identity_t *artifact,
    const spaces_codex_transaction_file_identity_t *receipt,
    const spaces_codex_transaction_file_identity_t *classification,
    const void *preparation_receipt_sha256, size_t preparation_receipt_sha256_length,
    const void *release_bindings_sha256, size_t release_bindings_sha256_length
) {
    if (!require_credentials(fence, credentials)) return false;
    bool valid = fence->state == SPACES_CODEX_TRANSACTION_CLASSIFICATION_PENDING
        && !fence->provider_process_reserved
        && identity_equal(artifact, &fence->binding.artifact)
        && identity_distinct(artifact, receipt)
        && identity_distinct(artifact, classification)
        && identity_distinct(receipt, classification)
        && preparation_receipt_sha256 != NULL
        && preparation_receipt_sha256_length == SPACES_CODEX_TRANSACTION_DIGEST_LENGTH
        && release_bindings_sha256 != NULL
        && release_bindings_sha256_length == SPACES_CODEX_TRANSACTION_DIGEST_LENGTH;
    if (!valid) {
        fence->state = SPACES_CODEX_TRANSACTION_QUARANTINED;
        fence->provider_process_reserved = false;
        return false;
    }
    fence->binding.receipt = *receipt;
    fence->binding.classification = *classification;
    memcpy(fence->binding.preparation_receipt_sha256, preparation_receipt_sha256,
        SPACES_CODEX_TRANSACTION_DIGEST_LENGTH);
    memcpy(fence->binding.release_bindings_sha256, release_bindings_sha256,
        SPACES_CODEX_TRANSACTION_DIGEST_LENGTH);
    fence->state = SPACES_CODEX_TRANSACTION_CLASSIFIER_ACTIVE;
    return true;
}

bool spaces_codex_transaction_classifier_settled(
    spaces_codex_transaction_fence_t *fence,
    const spaces_codex_transaction_credentials_t *credentials,
    bool acknowledgement_received
) {
    if (!require_credentials(fence, credentials)) return false;
    if (fence->state != SPACES_CODEX_TRANSACTION_CLASSIFIER_ACTIVE
        || !acknowledgement_received) {
        fence->state = SPACES_CODEX_TRANSACTION_QUARANTINED;
        return false;
    }
    fence->state = SPACES_CODEX_TRANSACTION_PUBLICATION_PENDING;
    return true;
}

bool spaces_codex_transaction_finalize(
    spaces_codex_transaction_fence_t *fence,
    const spaces_codex_transaction_credentials_t *credentials,
    bool publication_succeeded, bool rollback_proven,
    bool restore_acknowledged
) {
    if (!require_credentials(fence, credentials)) return false;
    bool state_allows_finalization =
        fence->state == SPACES_CODEX_TRANSACTION_PUBLICATION_PENDING
        || (fence->state == SPACES_CODEX_TRANSACTION_CLASSIFICATION_PENDING
            && rollback_proven && !publication_succeeded);
    if (!state_allows_finalization
        || !restore_acknowledged
        || publication_succeeded == rollback_proven) {
        fence->state = SPACES_CODEX_TRANSACTION_QUARANTINED;
        return false;
    }
    fence->last_generation = fence->binding.credentials.generation;
    memset(&fence->binding, 0, sizeof(fence->binding));
    fence->provider_process_reserved = false;
    fence->state = SPACES_CODEX_TRANSACTION_IDLE;
    return true;
}

bool spaces_codex_transaction_finalize_with_reply(
    spaces_codex_transaction_fence_t *fence,
    const spaces_codex_transaction_credentials_t *credentials,
    bool publication_succeeded, bool rollback_proven,
    spaces_codex_transaction_reply_fn reply, void *reply_context
) {
    if (fence == NULL || reply == NULL) return false;
    spaces_codex_transaction_fence_t active = *fence;
    if (!spaces_codex_transaction_finalize(
            fence, credentials, publication_succeeded, rollback_proven, true)) return false;
    if (reply(reply_context)) return true;
    *fence = active;
    fence->provider_process_reserved = false;
    fence->state = SPACES_CODEX_TRANSACTION_QUARANTINED;
    return false;
}

void spaces_codex_transaction_peer_died(
    spaces_codex_transaction_fence_t *fence, uintptr_t authenticated_peer
) {
    if (fence != NULL && fence->state != SPACES_CODEX_TRANSACTION_IDLE
        && fence->binding.credentials.authenticated_peer == authenticated_peer) {
        fence->provider_process_reserved = false;
        fence->state = SPACES_CODEX_TRANSACTION_QUARANTINED;
    }
}

void spaces_codex_classifier_client_build_message(
    xpc_object_t message,
    int artifact_fd, int receipt_fd, int classification_fd,
    const void *nonce, size_t nonce_length, uint64_t generation,
    const void *token, size_t token_length,
    const void *preparation_receipt_sha256, size_t preparation_receipt_sha256_length,
    const void *release_bindings_sha256, size_t release_bindings_sha256_length
) {
    if (message == NULL || nonce == NULL
        || nonce_length != SPACES_CODEX_TRANSACTION_NONCE_LENGTH
        || token == NULL || token_length != SPACES_CODEX_TRANSACTION_TOKEN_LENGTH
        || preparation_receipt_sha256 == NULL
        || preparation_receipt_sha256_length != SPACES_CODEX_TRANSACTION_DIGEST_LENGTH
        || release_bindings_sha256 == NULL
        || release_bindings_sha256_length != SPACES_CODEX_TRANSACTION_DIGEST_LENGTH) return;
    xpc_dictionary_set_string(message, "operation",
        SPACES_CODEX_COMPATIBILITY_CLASSIFIER_ROUTE);
    xpc_dictionary_set_fd(message, "artifact_fd", artifact_fd);
    xpc_dictionary_set_fd(message, "receipt_fd", receipt_fd);
    xpc_dictionary_set_fd(message, "classification_fd", classification_fd);
    xpc_dictionary_set_data(message, "transaction_nonce", nonce, nonce_length);
    xpc_dictionary_set_uint64(message, "generation", generation);
    xpc_dictionary_set_data(message, "transaction_token", token, token_length);
    xpc_dictionary_set_data(message, "preparation_receipt_sha256",
        preparation_receipt_sha256, preparation_receipt_sha256_length);
    xpc_dictionary_set_data(message, "release_bindings_sha256",
        release_bindings_sha256, release_bindings_sha256_length);
}

bool spaces_codex_classifier_message_is_exact(xpc_object_t message) {
    if (message == NULL || xpc_get_type(message) != XPC_TYPE_DICTIONARY) return false;
    __block size_t count = 0;
    __block bool valid = true;
    xpc_dictionary_apply(message, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        xpc_type_t expected = NULL;
        if (strcmp(key, "operation") == 0) expected = XPC_TYPE_STRING;
        else if (strcmp(key, "artifact_fd") == 0
            || strcmp(key, "receipt_fd") == 0
            || strcmp(key, "classification_fd") == 0) expected = XPC_TYPE_FD;
        else if (strcmp(key, "transaction_nonce") == 0
            || strcmp(key, "transaction_token") == 0
            || strcmp(key, "preparation_receipt_sha256") == 0
            || strcmp(key, "release_bindings_sha256") == 0) expected = XPC_TYPE_DATA;
        else if (strcmp(key, "generation") == 0) expected = XPC_TYPE_UINT64;
        else valid = false;
        valid = valid && value != NULL && xpc_get_type(value) == expected;
        return valid;
    });
    const char *operation = xpc_dictionary_get_string(message, "operation");
    size_t nonce_length = 0, token_length = 0;
    size_t preparation_length = 0, release_length = 0;
    const void *nonce = xpc_dictionary_get_data(
        message, "transaction_nonce", &nonce_length);
    const void *token = xpc_dictionary_get_data(
        message, "transaction_token", &token_length);
    const void *preparation = xpc_dictionary_get_data(
        message, "preparation_receipt_sha256", &preparation_length);
    const void *release = xpc_dictionary_get_data(
        message, "release_bindings_sha256", &release_length);
    return valid && count == 9 && operation != NULL
        && strcmp(operation, SPACES_CODEX_COMPATIBILITY_CLASSIFIER_ROUTE) == 0
        && xpc_dictionary_get_uint64(message, "generation") != 0
        && nonce != NULL && nonce_length == SPACES_CODEX_TRANSACTION_NONCE_LENGTH
        && token != NULL && token_length == SPACES_CODEX_TRANSACTION_TOKEN_LENGTH
        && preparation != NULL && preparation_length == SPACES_CODEX_TRANSACTION_DIGEST_LENGTH
        && release != NULL && release_length == SPACES_CODEX_TRANSACTION_DIGEST_LENGTH;
}

void spaces_codex_finalize_client_build_message(
    xpc_object_t message,
    const void *nonce, size_t nonce_length, uint64_t generation,
    const void *token, size_t token_length,
    bool publication_succeeded, bool rollback_proven
) {
    if (message == NULL || nonce == NULL
        || nonce_length != SPACES_CODEX_TRANSACTION_NONCE_LENGTH
        || token == NULL || token_length != SPACES_CODEX_TRANSACTION_TOKEN_LENGTH
        || generation == 0) return;
    xpc_dictionary_set_string(message, "operation",
        SPACES_CODEX_COMPATIBILITY_FINALIZE_ROUTE);
    xpc_dictionary_set_data(message, "transaction_nonce", nonce, nonce_length);
    xpc_dictionary_set_uint64(message, "generation", generation);
    xpc_dictionary_set_data(message, "transaction_token", token, token_length);
    xpc_dictionary_set_bool(message, "publication_succeeded", publication_succeeded);
    xpc_dictionary_set_bool(message, "rollback_proven", rollback_proven);
}

bool spaces_codex_finalize_message_is_exact(xpc_object_t message) {
    if (message == NULL || xpc_get_type(message) != XPC_TYPE_DICTIONARY) return false;
    __block size_t count = 0;
    __block bool valid = true;
    xpc_dictionary_apply(message, ^bool(const char *key, xpc_object_t value) {
        count += 1;
        xpc_type_t expected = NULL;
        if (strcmp(key, "operation") == 0) expected = XPC_TYPE_STRING;
        else if (strcmp(key, "transaction_nonce") == 0
            || strcmp(key, "transaction_token") == 0) expected = XPC_TYPE_DATA;
        else if (strcmp(key, "generation") == 0) expected = XPC_TYPE_UINT64;
        else if (strcmp(key, "publication_succeeded") == 0
            || strcmp(key, "rollback_proven") == 0) expected = XPC_TYPE_BOOL;
        else valid = false;
        valid = valid && value != NULL && xpc_get_type(value) == expected;
        return valid;
    });
    const char *operation = xpc_dictionary_get_string(message, "operation");
    size_t nonce_length = 0, token_length = 0;
    const void *nonce = xpc_dictionary_get_data(
        message, "transaction_nonce", &nonce_length);
    const void *token = xpc_dictionary_get_data(
        message, "transaction_token", &token_length);
    bool succeeded = xpc_dictionary_get_bool(message, "publication_succeeded");
    bool rolled_back = xpc_dictionary_get_bool(message, "rollback_proven");
    return valid && count == 6 && operation != NULL
        && strcmp(operation, SPACES_CODEX_COMPATIBILITY_FINALIZE_ROUTE) == 0
        && xpc_dictionary_get_uint64(message, "generation") != 0
        && nonce != NULL && nonce_length == SPACES_CODEX_TRANSACTION_NONCE_LENGTH
        && token != NULL && token_length == SPACES_CODEX_TRANSACTION_TOKEN_LENGTH
        && succeeded != rolled_back;
}
