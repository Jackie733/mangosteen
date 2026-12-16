#!/usr/bin/env sh
# Mangosteen idempotent user-level installer for macOS, Linux, and WSL2.
# Installs the standalone `mgs` binary into ~/.local/bin (no sudo required)
# and optionally starts the Hub service or joins as a remote execution node.

set -eu

REPO="${MANGOSTEEN_REPO:-tsien-dev/mangosteen}"
VERSION="${MANGOSTEEN_VERSION:-latest}"
INSTALL_DIR="${MANGOSTEEN_INSTALL_DIR:-$HOME/.local/bin}"
BASE_URL="${MANGOSTEEN_RELEASE_BASE_URL:-}"
MODE=""
HUB_HOST="127.0.0.1"
HUB_PORT="4318"
NODE_HUB_URL=""
NODE_ID=""
NODE_TOKEN=""
JSON_OUTPUT=0

while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPO="$2"; shift 2 ;;
    --version) VERSION="$2"; shift 2 ;;
    --install-dir) INSTALL_DIR="$2"; shift 2 ;;
    --base-url) BASE_URL="$2"; shift 2 ;;
    --hub) MODE="hub"; shift 1 ;;
    --host) HUB_HOST="$2"; shift 2 ;;
    --port) HUB_PORT="$2"; shift 2 ;;
    --node-join) MODE="node"; NODE_HUB_URL="$2"; shift 2 ;;
    --node-id) NODE_ID="$2"; shift 2 ;;
    --node-token) NODE_TOKEN="$2"; shift 2 ;;
    --json) JSON_OUTPUT=1; shift 1 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

log() {
  if [ "$JSON_OUTPUT" -eq 1 ]; then
    echo "$*" >&2
  else
    echo "$*"
  fi
}

detect_target() {
  os="$(uname -s | tr '[:upper:]' '[:lower:]')"
  arch="$(uname -m)"
  case "$os" in
    darwin) os_name="darwin" ;;
    linux) os_name="linux" ;;
    *) echo "Unsupported OS: $os (only macOS, Linux, and WSL2 are supported)" >&2; exit 1 ;;
  esac
  case "$arch" in
    x86_64|amd64) arch_name="x64" ;;
    arm64|aarch64) arch_name="arm64" ;;
    *) echo "Unsupported architecture: $arch" >&2; exit 1 ;;
  esac
  echo "mgs-${os_name}-${arch_name}"
}

http_get() {
  url="$1"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --connect-timeout 15 -H "Accept: application/vnd.github+json" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- --header="Accept: application/vnd.github+json" "$url"
  else
    echo "Neither curl nor wget is available." >&2
    exit 1
  fi
}

download_file() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --connect-timeout 15 -o "$dest" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    echo "Neither curl nor wget is available." >&2
    exit 1
  fi
}

# Resolve the newest published Hub binary URL explicitly (skipping desktop-v* releases).
resolve_latest_hub_binary_url() {
  target="$1"
  api_url="https://api.github.com/repos/${REPO}/releases?per_page=20"
  json="$(http_get "$api_url" 2>/dev/null || true)"
  if [ -n "$json" ]; then
    # Extract the first browser_download_url ending in /<target> (not inside a desktop-v* tag).
    found="$(printf '%s\n' "$json" | tr ',' '\n' | grep '"browser_download_url"' | grep "/${target}\"" | grep -v '/download/desktop-v' | head -n 1 | sed -E 's/.*"browser_download_url"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/' || true)"
    if [ -n "$found" ]; then
      printf '%s\n' "$found"
      return 0
    fi
  fi
  return 1
}

TARGET="$(detect_target)"
mkdir -p "$INSTALL_DIR"

if [ -n "$BASE_URL" ]; then
  DOWNLOAD_URL="${BASE_URL%/}/${TARGET}"
elif [ "$VERSION" = "latest" ]; then
  if ! DOWNLOAD_URL="$(resolve_latest_hub_binary_url "$TARGET")"; then
    echo "Failed to resolve a published Hub release for ${TARGET} in ${REPO}. Pass --version <hub-tag> if GitHub API is rate-limited." >&2
    exit 1
  fi
else
  DOWNLOAD_URL="https://github.com/${REPO}/releases/download/${VERSION}/${TARGET}"
fi

BIN_PATH="${INSTALL_DIR}/mgs"
TMP_BIN="${INSTALL_DIR}/.mgs.tmp.$$"

log "Downloading ${TARGET} from ${DOWNLOAD_URL}..."
download_file "$DOWNLOAD_URL" "$TMP_BIN"
chmod 755 "$TMP_BIN"
mv -f "$TMP_BIN" "$BIN_PATH"
log "Installed mgs -> ${BIN_PATH}"

export PATH="${INSTALL_DIR}:${PATH}"

if [ "$MODE" = "hub" ]; then
  log "Starting Mangosteen Hub (${HUB_HOST}:${HUB_PORT})..."
  if "$BIN_PATH" service install --host "$HUB_HOST" --port "$HUB_PORT" >/dev/null 2>&1; then
    SERVICE_MODE="service"
  else
    log "User service manager unavailable; starting background daemon instead..."
    "$BIN_PATH" start --host "$HUB_HOST" --port "$HUB_PORT" >/dev/null
    SERVICE_MODE="daemon"
  fi
  HUB_URL="http://${HUB_HOST}:${HUB_PORT}"
  if [ "$HUB_HOST" = "0.0.0.0" ]; then
    HUB_URL="http://127.0.0.1:${HUB_PORT}"
  fi
  if [ "$JSON_OUTPUT" -eq 1 ]; then
    printf '{"ok":true,"mode":"hub","binary":"%s","url":"%s","serviceMode":"%s"}\n' "$BIN_PATH" "$HUB_URL" "$SERVICE_MODE"
  else
    log "Mangosteen Hub ready at ${HUB_URL} (${SERVICE_MODE})"
  fi
elif [ "$MODE" = "node" ]; then
  if [ -z "$NODE_HUB_URL" ] || [ -z "$NODE_ID" ] || [ -z "$NODE_TOKEN" ]; then
    echo "Node join requires --node-join <hubUrl> --node-id <id> --node-token <token>" >&2
    exit 2
  fi
  log "Connecting execution node ${NODE_ID} -> ${NODE_HUB_URL}..."
  "$BIN_PATH" node connect "$NODE_HUB_URL" --id "$NODE_ID" --token "$NODE_TOKEN" --save-only >/dev/null
  if "$BIN_PATH" node service install >/dev/null 2>&1; then
    NODE_MODE="service"
  else
    nohup "$BIN_PATH" node run >/dev/null 2>&1 &
    NODE_MODE="daemon"
  fi
  if [ "$JSON_OUTPUT" -eq 1 ]; then
    printf '{"ok":true,"mode":"node","binary":"%s","nodeId":"%s","serviceMode":"%s"}\n' "$BIN_PATH" "$NODE_ID" "$NODE_MODE"
  else
    log "Mangosteen Node ${NODE_ID} connected (${NODE_MODE})"
  fi
else
  if [ "$JSON_OUTPUT" -eq 1 ]; then
    printf '{"ok":true,"mode":"install","binary":"%s"}\n' "$BIN_PATH"
  else
    log "Run 'mgs start' or 'mgs service install' to launch Mangosteen Hub."
  fi
fi
