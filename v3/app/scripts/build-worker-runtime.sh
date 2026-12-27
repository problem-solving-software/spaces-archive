#!/bin/bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
# shellcheck source=/dev/null
source "${SCRIPT_DIR}/payload-toolchain.sh"
entry="worker/src/production-entrypoint.ts"
basename="SpacesWorkerRuntime"
compiler="app/scripts/compile-worker-runtime.ts"

if (($# != 1)); then
  printf 'usage: build-worker-runtime.sh OUTPUT\n' >&2
  exit 64
fi

output="$1"
[[ "$(basename "${output}")" == "${basename}" ]] || {
  printf 'runtime output basename must be SpacesWorkerRuntime.\n' >&2
  exit 64
}

bun_executable="$(spaces_resolve_bun)"
mkdir -p "$(dirname "${output}")"
output="$(cd "$(dirname "${output}")" && pwd)/${basename}"
rm -f "${output}"
rm -f "$(dirname "${output}")/SpacesWorkerObservation.node"
compile_work="$(mktemp -d /tmp/spaces-bun-worker-runtime-compile.XXXXXX)"
compile_lock="/tmp/spaceskit-bun-compile-${SPACES_REQUIRED_BUN_VERSION}.lock"
trap 'rm -rf "${compile_work}"' EXIT
compile_output="${compile_work}/${basename}"
addon_source="worker/native/worker-spawn.c"
addon_image_source="worker/native/worker-spawn-image.c"
addon_claude_source="worker/native/worker-spawn-claude-code.c"
addon_claude_local_account_source="worker/native/worker-spawn-claude-local-account.c"
addon_codex_local_account_source="worker/native/worker-spawn-codex-local-account.c"
addon_claude_policy_source="worker/native/worker-claude-installed-image-policy.c"
addon_policy_source="worker/native/worker-installed-image-policy.c"
addon_custody_source="worker/native/codex-discovery-custody.c"
addon_diagnostic_bridge_source="worker/native/codex-discovery-diagnostic-bridge.c"
addon_browser_listener_source="worker/native/worker-browser-listener.c"
addon_output="${compile_work}/SpacesWorkerSpawn.node"
observation_submit_source="worker/native/worker-observation-submit.m"
observation_helper_source="worker/native/worker-observation-helper.m"
observation_normalize_source="worker/native/worker-observation-normalize.m"
observation_helper_output="${compile_work}/SpacesObservationHelper"
browser_handoff_source="worker/native/worker-browser-handoff.c"
browser_handoff_output="${compile_work}/SpacesBrowserHandoff"

cd "${ROOT_DIR}"
clang -arch arm64 -bundle -undefined dynamic_lookup -fvisibility=hidden \
  -Os -I "${ROOT_DIR}/app/Packages/SpacesXPCSecurity/Sources/SpacesXPCSecurity/include" \
  -framework Security -framework CoreFoundation -lbsm \
  -o "${addon_output}" "${addon_source}" "${addon_image_source}" "${addon_claude_source}" \
  "${addon_claude_local_account_source}" \
  "${addon_codex_local_account_source}" \
  "${addon_claude_policy_source}" "${addon_policy_source}" "${addon_custody_source}" \
  "${addon_diagnostic_bridge_source}" "${addon_browser_listener_source}" \
  "${ROOT_DIR}/app/Packages/SpacesXPCSecurity/Sources/SpacesXPCSecurity/AuthenticatedPeer.c" \
  "${ROOT_DIR}/app/Packages/SpacesXPCSecurity/Sources/SpacesXPCSecurity/BrowserHandoff.c" \
  "${ROOT_DIR}/app/Packages/SpacesXPCSecurity/Sources/SpacesXPCSecurity/EnrollmentAuthorizationURL.c" \
  "${ROOT_DIR}/app/Packages/SpacesXPCSecurity/Sources/SpacesXPCSecurity/ProviderProfile.c" \
  "${ROOT_DIR}/app/Packages/SpacesXPCSecurity/Sources/SpacesXPCSecurity/LocalProviderProfile.c" \
  "${ROOT_DIR}/app/Packages/SpacesXPCSecurity/Sources/SpacesXPCSecurity/LocalProviderRuntimeProfile.c"
/usr/bin/lockf -k -t 30 "${compile_lock}" "${bun_executable}" \
  "${compiler}" "${compile_output}"
install -m 0755 "${compile_output}" "${output}"
install -m 0644 "${addon_output}" "$(dirname "${output}")/SpacesWorkerSpawn.node"
clang -arch arm64 -fobjc-arc -Os -framework Foundation -framework Security \
  -o "${observation_helper_output}" "${observation_helper_source}" \
  "${observation_normalize_source}" "${observation_submit_source}"
install -m 0755 "${observation_helper_output}" "$(dirname "${output}")/SpacesObservationHelper"
clang -arch arm64 -Os -I "${ROOT_DIR}/app/Packages/SpacesXPCSecurity/Sources/SpacesXPCSecurity/include" \
  -framework Security -framework CoreFoundation -lbsm \
  -o "${browser_handoff_output}" "${browser_handoff_source}" \
  "${ROOT_DIR}/app/Packages/SpacesXPCSecurity/Sources/SpacesXPCSecurity/AuthenticatedPeer.c" \
  "${ROOT_DIR}/app/Packages/SpacesXPCSecurity/Sources/SpacesXPCSecurity/BrowserHandoff.c"
install -m 0755 "${browser_handoff_output}" "$(dirname "${output}")/SpacesBrowserHandoff"
