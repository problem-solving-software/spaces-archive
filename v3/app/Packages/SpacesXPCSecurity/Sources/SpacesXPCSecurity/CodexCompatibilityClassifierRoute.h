#ifndef SPACES_CODEX_COMPATIBILITY_CLASSIFIER_ROUTE_H
#define SPACES_CODEX_COMPATIBILITY_CLASSIFIER_ROUTE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <sys/types.h>
#include <xpc/xpc.h>

#define SPACES_CODEX_COMPATIBILITY_CLASSIFIER_ROUTE \
    "spaces.worker.codex-compatibility-classifier.v1"
#define SPACES_CODEX_COMPATIBILITY_FINALIZE_ROUTE \
    "spaces.worker.codex-compatibility-finalize.v1"
#define SPACES_CODEX_TRANSACTION_NONCE_LENGTH 32
#define SPACES_CODEX_TRANSACTION_TOKEN_LENGTH 32
#define SPACES_CODEX_TRANSACTION_DIGEST_LENGTH 32

typedef enum {
    SPACES_CODEX_TRANSACTION_IDLE = 0,
    SPACES_CODEX_TRANSACTION_PROVIDER_ACTIVE = 1,
    SPACES_CODEX_TRANSACTION_CLASSIFICATION_PENDING = 2,
    SPACES_CODEX_TRANSACTION_CLASSIFIER_ACTIVE = 3,
    SPACES_CODEX_TRANSACTION_PUBLICATION_PENDING = 4,
    SPACES_CODEX_TRANSACTION_QUARANTINED = 5,
} spaces_codex_transaction_state_t;

typedef enum {
    SPACES_CODEX_TRANSACTION_CONFLICT_RECOVERY = 0,
    SPACES_CODEX_TRANSACTION_CONFLICT_CLEANUP = 1,
    SPACES_CODEX_TRANSACTION_CONFLICT_PROFILE = 2,
    SPACES_CODEX_TRANSACTION_CONFLICT_ENROLLMENT = 3,
    SPACES_CODEX_TRANSACTION_CONFLICT_ACCOUNT = 4,
    SPACES_CODEX_TRANSACTION_CONFLICT_PROVIDER = 5,
    SPACES_CODEX_TRANSACTION_CONFLICT_OPERATION_19 = 6,
    SPACES_CODEX_TRANSACTION_CONFLICT_DIAGNOSTIC = 7,
} spaces_codex_transaction_conflict_t;

typedef struct {
    uint64_t device;
    uint64_t inode;
    uint64_t size;
    uid_t owner;
    mode_t mode;
    uint64_t link_count;
} spaces_codex_transaction_file_identity_t;

typedef struct {
    uint8_t nonce[SPACES_CODEX_TRANSACTION_NONCE_LENGTH];
    uint8_t token[SPACES_CODEX_TRANSACTION_TOKEN_LENGTH];
    uint64_t generation;
    uintptr_t authenticated_peer;
} spaces_codex_transaction_credentials_t;

typedef struct {
    spaces_codex_transaction_credentials_t credentials;
    spaces_codex_transaction_file_identity_t artifact;
    spaces_codex_transaction_file_identity_t receipt;
    spaces_codex_transaction_file_identity_t classification;
    uint8_t preparation_receipt_sha256[SPACES_CODEX_TRANSACTION_DIGEST_LENGTH];
    uint8_t release_bindings_sha256[SPACES_CODEX_TRANSACTION_DIGEST_LENGTH];
} spaces_codex_transaction_binding_t;

// Internal state-machine seam. It is intentionally absent from the public module header.
typedef struct {
    spaces_codex_transaction_state_t state;
    spaces_codex_transaction_binding_t binding;
    uint64_t last_generation;
    bool provider_process_reserved;
} spaces_codex_transaction_fence_t;

void spaces_codex_transaction_initialize(spaces_codex_transaction_fence_t *fence);
bool spaces_codex_transaction_identity_from_fd(
    int descriptor, spaces_codex_transaction_file_identity_t *identity);
bool spaces_codex_transaction_rejects(
    const spaces_codex_transaction_fence_t *fence,
    spaces_codex_transaction_conflict_t conflict);
bool spaces_codex_transaction_credentials_match(
    const spaces_codex_transaction_fence_t *fence,
    const spaces_codex_transaction_credentials_t *credentials);
bool spaces_codex_transaction_begin_provider(
    spaces_codex_transaction_fence_t *fence,
    const void *nonce, size_t nonce_length,
    uint64_t generation, uintptr_t authenticated_peer,
    const spaces_codex_transaction_file_identity_t *artifact);
bool spaces_codex_transaction_provider_settled(
    spaces_codex_transaction_fence_t *fence,
    const spaces_codex_transaction_credentials_t *credentials,
    const spaces_codex_transaction_file_identity_t *settled_artifact,
    bool process_absence_proven);
bool spaces_codex_transaction_begin_classifier(
    spaces_codex_transaction_fence_t *fence,
    const spaces_codex_transaction_credentials_t *credentials,
    const spaces_codex_transaction_file_identity_t *artifact,
    const spaces_codex_transaction_file_identity_t *receipt,
    const spaces_codex_transaction_file_identity_t *classification,
    const void *preparation_receipt_sha256, size_t preparation_receipt_sha256_length,
    const void *release_bindings_sha256, size_t release_bindings_sha256_length);
bool spaces_codex_transaction_classifier_settled(
    spaces_codex_transaction_fence_t *fence,
    const spaces_codex_transaction_credentials_t *credentials,
    bool acknowledgement_received);
bool spaces_codex_transaction_finalize(
    spaces_codex_transaction_fence_t *fence,
    const spaces_codex_transaction_credentials_t *credentials,
    bool publication_succeeded, bool rollback_proven,
    bool restore_acknowledged);
typedef bool (*spaces_codex_transaction_reply_fn)(void *context);
bool spaces_codex_transaction_finalize_with_reply(
    spaces_codex_transaction_fence_t *fence,
    const spaces_codex_transaction_credentials_t *credentials,
    bool publication_succeeded, bool rollback_proven,
    spaces_codex_transaction_reply_fn reply, void *reply_context);
void spaces_codex_transaction_peer_died(
    spaces_codex_transaction_fence_t *fence, uintptr_t authenticated_peer);

void spaces_codex_classifier_client_build_message(
    xpc_object_t message,
    int artifact_fd, int receipt_fd, int classification_fd,
    const void *nonce, size_t nonce_length, uint64_t generation,
    const void *token, size_t token_length,
    const void *preparation_receipt_sha256, size_t preparation_receipt_sha256_length,
    const void *release_bindings_sha256, size_t release_bindings_sha256_length);
bool spaces_codex_classifier_message_is_exact(xpc_object_t message);
void spaces_codex_finalize_client_build_message(
    xpc_object_t message,
    const void *nonce, size_t nonce_length, uint64_t generation,
    const void *token, size_t token_length,
    bool publication_succeeded, bool rollback_proven);
bool spaces_codex_finalize_message_is_exact(xpc_object_t message);

#endif
