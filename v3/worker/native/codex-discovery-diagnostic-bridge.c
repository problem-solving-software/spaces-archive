#include "codex-discovery-diagnostic-bridge.h"

#include <string.h>

void spaces_codex_discovery_diagnostic_bridge_init(
    spaces_codex_discovery_diagnostic_bridge_t *bridge
) {
    memset(bridge, 0, sizeof(*bridge));
    bridge->custody.root_fd = -1;
    bridge->custody.root_parent_fd = -1;
    bridge->custody.schemas_fd = -1;
    bridge->custody.version_fd = -1;
    for (size_t index = 0; index < SPACES_CODEX_DISCOVERY_BODY_COUNT; index += 1) {
        bridge->custody.body_fd[index] = -1;
    }
}

bool spaces_codex_discovery_diagnostic_bridge_create(
    spaces_codex_discovery_diagnostic_bridge_t *bridge,
    int *root_fd,
    int *schemas_fd,
    char root_path[1024]
) {
    if (!spaces_codex_discovery_custody_create(
            &bridge->custody, SPACES_CODEX_DISCOVERY_BODY_SET_SIX)) return false;
    *root_fd = bridge->custody.root_fd;
    *schemas_fd = bridge->custody.schemas_fd;
    memcpy(root_path, bridge->custody.root_path, sizeof(bridge->custody.root_path));
    return true;
}

bool spaces_codex_discovery_diagnostic_bridge_take(
    const spaces_codex_discovery_diagnostic_bridge_t *bridge,
    spaces_codex_discovery_body_bytes_t output[SPACES_CODEX_DISCOVERY_BODY_COUNT]
) {
    return spaces_codex_discovery_custody_take(
        (spaces_codex_discovery_custody_t *)&bridge->custody, output);
}

bool spaces_codex_discovery_diagnostic_bridge_clear(
    spaces_codex_discovery_diagnostic_bridge_t *bridge
) {
    return spaces_codex_discovery_custody_clear(&bridge->custody);
}
