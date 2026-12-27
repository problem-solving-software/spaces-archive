#ifndef SPACES_HARNESS_ENROLLMENT_TESTING_H
#define SPACES_HARNESS_ENROLLMENT_TESTING_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct {
    bool accepted;
    bool busy;
    bool reply_published;
    bool reply_withheld_at_reap;
    bool peer_released;
    bool custody_fenced;
    bool child_reaped;
    bool second_attempt_rejected;
    bool expected_spawn_mode;
    bool retained_reference;
    uint32_t spawn_calls;
    uint32_t reap_calls;
    uint8_t operation;
    char spawn_mode[64];
    uint8_t identity_cdhash[20];
    uint64_t retained_generation;
    char retained_authentication_ref[129];
} spaces_harness_enrollment_begin_test_result_t;

bool spaces_harness_enrollment_begin_scenario_for_testing(
    uint8_t scenario, spaces_harness_enrollment_begin_test_result_t *result
);

#endif
