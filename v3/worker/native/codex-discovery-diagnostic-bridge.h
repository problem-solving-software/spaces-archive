#ifndef SPACES_CODEX_DISCOVERY_DIAGNOSTIC_BRIDGE_H
#define SPACES_CODEX_DISCOVERY_DIAGNOSTIC_BRIDGE_H

#include "codex-discovery-custody.h"

typedef struct {
    spaces_codex_discovery_custody_t custody;
} spaces_codex_discovery_diagnostic_bridge_t;

void spaces_codex_discovery_diagnostic_bridge_init(
    spaces_codex_discovery_diagnostic_bridge_t *bridge
);
bool spaces_codex_discovery_diagnostic_bridge_create(
    spaces_codex_discovery_diagnostic_bridge_t *bridge,
    int *root_fd,
    int *schemas_fd,
    char root_path[1024]
);
bool spaces_codex_discovery_diagnostic_bridge_take(
    const spaces_codex_discovery_diagnostic_bridge_t *bridge,
    spaces_codex_discovery_body_bytes_t output[SPACES_CODEX_DISCOVERY_BODY_COUNT]
);
bool spaces_codex_discovery_diagnostic_bridge_clear(
    spaces_codex_discovery_diagnostic_bridge_t *bridge
);

#endif
