#!/usr/bin/env bash
set -euo pipefail

# Skill Dock cross-platform installer for macOS & Linux
# Installs zero-dependency plugin bundle into ~/.gemini/config/plugins/skill-dock/

PLUGIN_ID="skill-dock"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST_DIR="${HOME}/.gemini/config/plugins/${PLUGIN_ID}"
LIB_ROOT="${HOME}/.skill-dock"

echo "==> Installing Skill Dock for Antigravity (macOS / Linux)..."

# 1. Locate Node.js >= 18 (supports system PATH, Homebrew, ~/.local/bin, nvm, fnm, volta, asdf)
find_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  local candidates=(
    "${HOME}/.local/bin/node"
    "/opt/homebrew/bin/node"
    "/usr/local/bin/node"
    "${HOME}/.volta/bin/node"
    "${HOME}/.asdf/shims/node"
    "/usr/bin/node"
  )
  for c in "${candidates[@]}"; do
    if [[ -x "${c}" ]]; then
      echo "${c}"
      return 0
    fi
  done
  if [[ -d "${HOME}/.nvm/versions/node" ]]; then
    local latest
    latest="$(ls -1d "${HOME}/.nvm/versions/node"/v*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
    if [[ -n "${latest}" && -x "${latest}" ]]; then
      echo "${latest}"
      return 0
    fi
  fi
  return 1
}

NODE_BIN="$(find_node || true)"
if [[ -z "${NODE_BIN}" ]]; then
  echo "Error: Node.js (>= 18) was not found. Please install Node.js 18+ from https://nodejs.org/ and retry." >&2
  exit 1
fi

NODE_MAJOR="$("${NODE_BIN}" -p "process.versions.node.split('.')[0]")"
if [[ "${NODE_MAJOR}" -lt 18 ]]; then
  echo "Error: Node.js ${NODE_MAJOR} detected at ${NODE_BIN}, but Skill Dock requires Node.js >= 18." >&2
  exit 1
fi
echo "    Node.js : $("${NODE_BIN}" -v) (${NODE_BIN})"

# 2. Verify required pre-built zero-dependency files exist
for req in plugin.json mcp_config.json hooks.json dist/server.mjs dist/app.html scripts/session-check.mjs scripts/track-workspace.mjs; do
  if [[ ! -f "${SRC_DIR}/${req}" ]]; then
    echo "Error: Missing required file '${req}' in ${SRC_DIR}. Run 'npm install && npm run build' first if installing from source." >&2
    exit 1
  fi
done

# 3. Copy runtime bundle into ~/.gemini/config/plugins/skill-dock/ (safe if run in-place)
mkdir -p "${DEST_DIR}"
REAL_SRC="$(cd "${SRC_DIR}" && pwd -P)"
REAL_DEST="$(cd "${DEST_DIR}" && pwd -P)"

if [[ "${REAL_SRC}" == "${REAL_DEST}" ]]; then
  echo "    Source is already the target plugin directory; skipping copy."
else
  rm -rf "${DEST_DIR}/dist" "${DEST_DIR}/scripts" "${DEST_DIR}/assets" "${DEST_DIR}/skills"
  mkdir -p "${DEST_DIR}/dist" "${DEST_DIR}/scripts" "${DEST_DIR}/assets" "${DEST_DIR}/skills"
  cp -f "${SRC_DIR}/plugin.json" "${SRC_DIR}/mcp_config.json" "${SRC_DIR}/hooks.json" "${DEST_DIR}/"
  [[ -f "${SRC_DIR}/package.json" ]] && cp -f "${SRC_DIR}/package.json" "${DEST_DIR}/"
  [[ -f "${SRC_DIR}/README.md" ]] && cp -f "${SRC_DIR}/README.md" "${DEST_DIR}/"
  [[ -f "${SRC_DIR}/LICENSE" ]] && cp -f "${SRC_DIR}/LICENSE" "${DEST_DIR}/"
  cp -f "${SRC_DIR}/dist/server.mjs" "${SRC_DIR}/dist/app.html" "${DEST_DIR}/dist/"
  cp -f "${SRC_DIR}/scripts/session-check.mjs" "${SRC_DIR}/scripts/track-workspace.mjs" "${DEST_DIR}/scripts/"
  cp -R "${SRC_DIR}/assets/." "${DEST_DIR}/assets/"
  cp -R "${SRC_DIR}/skills/." "${DEST_DIR}/skills/"
fi

chmod +x "${DEST_DIR}/dist/server.mjs" "${DEST_DIR}/scripts/session-check.mjs" "${DEST_DIR}/scripts/track-workspace.mjs"

# 4. Pin detected absolute Node path in the installed copy so GUI apps without shell PATH work seamlessly
"${NODE_BIN}" -e '
const fs = require("node:fs");
const path = require("node:path");
const dest = process.argv[1];
const nodeBin = process.argv[2];

const mcpPath = path.join(dest, "mcp_config.json");
const mcp = JSON.parse(fs.readFileSync(mcpPath, "utf8"));
if (mcp?.mcpServers?.["skill-dock-server"]) {
  mcp.mcpServers["skill-dock-server"].command = nodeBin;
  fs.writeFileSync(mcpPath, JSON.stringify(mcp, null, 2) + "\n", "utf8");
}

const hooksPath = path.join(dest, "hooks.json");
const hooks = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
const quotedNode = /\s/.test(nodeBin) ? `"${nodeBin}"` : nodeBin;
for (const group of Object.values(hooks)) {
  if (!group || typeof group !== "object") continue;
  for (const entries of Object.values(group)) {
    if (!Array.isArray(entries)) continue;
    for (const item of entries) {
      if (typeof item?.command === "string" && item.command.startsWith("node ")) {
        item.command = `${quotedNode} ${item.command.slice(5)}`;
      }
    }
  }
}
fs.writeFileSync(hooksPath, JSON.stringify(hooks, null, 2) + "\n", "utf8");
' "${DEST_DIR}" "${NODE_BIN}"

# 5. Prepare local master libraries without touching existing user skills
mkdir -p "${LIB_ROOT}/library" "${LIB_ROOT}/mcp-library" "${LIB_ROOT}/plugin-library"

echo ""
echo "Skill Dock installed successfully!"
echo "  Plugin path    : ${DEST_DIR}"
echo "  Skill library  : ${LIB_ROOT}/library"
echo "  MCP library    : ${LIB_ROOT}/mcp-library"
echo "  Plugin library : ${LIB_ROOT}/plugin-library"
echo ""
echo "Next steps:"
echo "  1. Restart Antigravity (or refresh plugins / MCP servers)."
echo "  2. Click '+' in the side panel -> select 'Skill Dock', or ask the agent to 'open Skill Dock'."
echo "  3. Drop reusable Skill folders (containing SKILL.md) into ${LIB_ROOT}/library to browse them in Skill Dock."
