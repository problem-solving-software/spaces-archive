/* The complete native argv must match installedCodexCommand in shared/ts.
 * worker-spawn-codex-authority.test.ts compares the actual child argv to it. */
static const char *const spaces_codex_restricted_arguments[] = {
    "app-server", "--listen", "stdio://", "--strict-config",
    "-c", "mcp_servers={}",
    "-c", "features.shell_tool=false",
    "-c", "features.unified_exec=false",
    "-c", "features.apps=false",
    "-c", "features.browser_use=false",
    "-c", "features.computer_use=false",
    "-c", "features.image_generation=false",
    "-c", "features.multi_agent=false",
    "-c", "features.enable_fanout=false",
};
#define SPACES_CODEX_RESTRICTED_ARGUMENT_COUNT \
    (sizeof(spaces_codex_restricted_arguments) / sizeof(spaces_codex_restricted_arguments[0]))
