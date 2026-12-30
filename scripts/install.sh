#!/usr/bin/env sh
# Mangosteen idempotent user-level installer for macOS, Linux, and WSL2.
# Installs the standalone `mgs` binary into ~/.local/bin (no sudo required)
# and optionally starts the Hub Runtime service, migrates a legacy `mgs node`
# service into a full Runtime, enables outbound node export, or joins as a
# headless remote execution node.

set -eu

REPO="${MANGOSTEEN_REPO:-Jackie733/mangosteen}"
VERSION="${MANGOSTEEN_VERSION:-latest}"
INSTALL_DIR="${MANGOSTEEN_INSTALL_DIR:-$HOME/.local/bin}"
HUB_DIR="${MANGOSTEEN_HUB_DIR:-$HOME/.mangosteen-hub}"
BASE_URL="${MANGOSTEEN_RELEASE_BASE_URL:-}"
MODE=""
HUB_HOST="127.0.0.1"
HUB_PORT="4318"
NODE_HUB_URL=""
NODE_ID=""
NODE_TOKEN=""
MIGRATE_NODE=0
ENABLE_EXPORT=0
ALLOW_INSECURE_LAN=0
JSON_OUTPUT=0

require_arg() {
  if [ "$2" -lt 2 ]; then
    echo "Option $1 requires a value" >&2
    exit 2
  fi
}

while [ $# -gt 0 ]; do
  case "$1" in
    --repo) require_arg "$1" $#; REPO="$2"; shift 2 ;;
    --version) require_arg "$1" $#; VERSION="$2"; shift 2 ;;
    --install-dir) require_arg "$1" $#; INSTALL_DIR="$2"; shift 2 ;;
    --base-url) require_arg "$1" $#; BASE_URL="$2"; shift 2 ;;
    --hub) MODE="hub"; shift 1 ;;
    --host) require_arg "$1" $#; HUB_HOST="$2"; shift 2 ;;
    --port) require_arg "$1" $#; HUB_PORT="$2"; shift 2 ;;
    --migrate-node) MIGRATE_NODE=1; shift 1 ;;
    --enable-export) ENABLE_EXPORT=1; shift 1 ;;
    --allow-insecure-lan) ALLOW_INSECURE_LAN=1; shift 1 ;;
    --node-export)
      MODE="node-export"
      if [ $# -ge 2 ]; then
        case "$2" in
          --*) shift 1 ;;
          *) NODE_HUB_URL="$2"; shift 2 ;;
        esac
      else
        shift 1
      fi
      ;;
    --node-join) require_arg "$1" $#; MODE="node"; NODE_HUB_URL="$2"; shift 2 ;;
    --node-id) require_arg "$1" $#; NODE_ID="$2"; shift 2 ;;
    --node-token) require_arg "$1" $#; NODE_TOKEN="$2"; shift 2 ;;
    --json) JSON_OUTPUT=1; shift 1 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

if [ "$MIGRATE_NODE" -eq 1 ]; then
  if [ -z "$MODE" ]; then
    MODE="hub"
  elif [ "$MODE" != "hub" ]; then
    echo "--migrate-node can only be used with --hub" >&2
    exit 2
  fi
fi

if [ "$MODE" = "node" ]; then
  if [ -z "$NODE_HUB_URL" ] || [ -z "$NODE_ID" ] || [ -z "$NODE_TOKEN" ]; then
    echo "Node join requires --node-join <hubUrl> --node-id <id> --node-token <token>" >&2
    exit 2
  fi
fi

if [ "$MODE" = "node-export" ]; then
  if [ -n "$NODE_HUB_URL" ] || [ -n "$NODE_ID" ] || [ -n "$NODE_TOKEN" ]; then
    if [ -z "$NODE_HUB_URL" ] || [ -z "$NODE_ID" ] || [ -z "$NODE_TOKEN" ]; then
      echo "--node-export with credentials requires <hubUrl>, --node-id <id>, and --node-token <token>" >&2
      exit 2
    fi
  elif [ ! -f "${HUB_DIR}/node_client.json" ]; then
    echo "--node-export requires <hubUrl> --node-id <id> --node-token <token> (or an existing ${HUB_DIR}/node_client.json)" >&2
    exit 2
  fi
fi

log() {
  if [ "$JSON_OUTPUT" -eq 1 ]; then
    echo "$*" >&2
  else
    echo "$*"
  fi
}

json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr '\n' ' '
}

compact_json() {
  printf '%s' "$1" | tr -d ' \t\r\n'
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
    curl -fsSL --retry 3 --connect-timeout 15 --max-time 30 -H "Accept: application/vnd.github+json" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- --timeout=30 --tries=2 --header="Accept: application/vnd.github+json" "$url"
  else
    echo "Neither curl nor wget is available." >&2
    exit 1
  fi
}

download_file() {
  url="$1"
  dest="$2"
  _progress_pid=""
  (
    _last_bytes=0
    while true; do
      sleep 15
      if [ -f "$dest" ]; then
        _cur_bytes="$(wc -c < "$dest" 2>/dev/null | tr -d '[:space:]' || echo 0)"
        case "$_cur_bytes" in
          ''|*[!0-9]*) _cur_bytes=0 ;;
        esac
        if [ "$_cur_bytes" -gt "$_last_bytes" ]; then
          _last_bytes="$_cur_bytes"
          _mb_x10=$(( _cur_bytes * 10 / 1048576 ))
          printf '[mangosteen] downloading... (%d.%d MB)\n' $(( _mb_x10 / 10 )) $(( _mb_x10 % 10 ))
        fi
      fi
    done
  ) &
  _progress_pid=$!

  _dl_status=0
  if command -v curl >/dev/null 2>&1; then
    # Use stall detection (--speed-limit/--speed-time) + resume (-C -) instead of a short hard
    # wall-clock --max-time so slow-but-active downloads do not abort prematurely.
    curl -fsSL -C - --retry 3 --retry-delay 2 --connect-timeout 15 --speed-limit 1024 --speed-time 60 -o "$dest" "$url" || _dl_status=$?
  elif command -v wget >/dev/null 2>&1; then
    wget -q -c -O "$dest" --dns-timeout=15 --connect-timeout=15 --read-timeout=60 --tries=3 "$url" || _dl_status=$?
  else
    kill "$_progress_pid" 2>/dev/null || true
    wait "$_progress_pid" 2>/dev/null || true
    echo "Neither curl nor wget is available." >&2
    exit 1
  fi

  kill "$_progress_pid" 2>/dev/null || true
  wait "$_progress_pid" 2>/dev/null || true
  return "$_dl_status"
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

# Protect source-repo symlinks (e.g. `bun link` -> src/cli/index.ts) from being overwritten.
is_source_install_binary() {
  _probe="$1"
  _depth=0
  if [ ! -L "$_probe" ]; then
    return 1
  fi
  while [ -L "$_probe" ] && [ "$_depth" -lt 8 ]; do
    _target="$(readlink "$_probe" 2>/dev/null || true)"
    case "$_target" in
      "") return 1 ;;
      *.ts) return 0 ;;
      /*) _probe="$_target" ;;
      *) _probe="$(dirname "$_probe")/$_target" ;;
    esac
    _depth=$((_depth + 1))
  done
  case "$_probe" in
    *.ts) return 0 ;;
  esac
  return 1
}

has_active_tasks_in_json() {
  _compact="$(compact_json "$1")"
  case "$_compact" in
    *'"isRunning":true'*|*'"derivedStatus":"running"'*|*'"activeTasks":'[1-9]*|*'"activeRunsCount":'[1-9]*|*'"activeRuns":[{'*|*'"activeRuns":["'*)
      return 0
      ;;
  esac
  return 1
}

has_live_run_file_in_root() {
  _root="$1"
  _tasks_dir="${_root}/.mangosteen/tasks"
  if [ ! -d "$_tasks_dir" ]; then
    return 1
  fi
  for _run_file in "${_tasks_dir}"/task-*/runs/*.json; do
    [ -f "$_run_file" ] || continue
    _rc="$(compact_json "$(cat "$_run_file" 2>/dev/null || true)")"
    case "$_rc" in
      *'"status":"running"'*)
        _pid="$(printf '%s' "$_rc" | sed -n 's/.*"hubPid":\([0-9][0-9]*\).*/\1/p')"
        if [ -n "$_pid" ] && kill -0 "$_pid" 2>/dev/null; then
          return 0
        fi
        ;;
    esac
  done
  return 1
}

check_no_active_tasks() {
  _bin="$1"
  if [ -n "$_bin" ] && [ -x "$_bin" ]; then
    _node_st="$("$_bin" node status --json 2>/dev/null || true)"
    if has_active_tasks_in_json "$_node_st"; then
      echo "Refusing migration: active tasks detected via 'mgs node status'. Wait for running tasks to finish and retry." >&2
      exit 1
    fi
    _hub_st="$("$_bin" status --json 2>/dev/null || true)"
    if has_active_tasks_in_json "$_hub_st"; then
      echo "Refusing migration: active tasks detected via 'mgs status'. Wait for running tasks to finish and retry." >&2
      exit 1
    fi
    _gen_tasks="$("$_bin" tasks --general --json 2>/dev/null || true)"
    if has_active_tasks_in_json "$_gen_tasks"; then
      echo "Refusing migration: active general workspace tasks detected. Wait for running tasks to finish and retry." >&2
      exit 1
    fi
  fi

  if has_live_run_file_in_root "${HUB_DIR}/general-workspace"; then
    echo "Refusing migration: active general workspace run detected on disk. Wait for running tasks to finish and retry." >&2
    exit 1
  fi

  if [ -f "${HUB_DIR}/hub.json" ]; then
    _roots="$(tr ',{' '\n\n' < "${HUB_DIR}/hub.json" 2>/dev/null | sed -n 's/.*"root"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' || true)"
    if [ -n "$_roots" ]; then
      _old_ifs="$IFS"
      IFS='
'
      set -f
      for _proj_root in $_roots; do
        set +f
        IFS="$_old_ifs"
        [ -d "$_proj_root" ] || continue
        if [ -n "$_bin" ] && [ -x "$_bin" ]; then
          _proj_tasks="$("$_bin" tasks --root "$_proj_root" --json 2>/dev/null || true)"
          if has_active_tasks_in_json "$_proj_tasks"; then
            echo "Refusing migration: active tasks detected in project ${_proj_root}. Wait for running tasks to finish and retry." >&2
            exit 1
          fi
        fi
        if has_live_run_file_in_root "$_proj_root"; then
          echo "Refusing migration: active task run detected in project ${_proj_root}. Wait for running tasks to finish and retry." >&2
          exit 1
        fi
      done
      set +f
      IFS="$_old_ifs"
    fi
  fi
}

detect_legacy_node_service() {
  _bin="$1"
  LEGACY_NODE_DETECTED=0
  LEGACY_NODE_ACTIVE=0
  if [ -n "$_bin" ] && [ -x "$_bin" ]; then
    _ns="$(compact_json "$("$_bin" node status --json 2>/dev/null || true)")"
    case "$_ns" in
      *'"installed":true'*) LEGACY_NODE_DETECTED=1 ;;
    esac
    case "$_ns" in
      *'"active":true'*)
        LEGACY_NODE_DETECTED=1
        LEGACY_NODE_ACTIVE=1
        ;;
    esac
  fi
  if [ -f "${HUB_DIR}/node_service.json" ]; then
    LEGACY_NODE_DETECTED=1
  fi
  if [ "$HUB_DIR" = "${HOME}/.mangosteen-hub" ]; then
    _xdg_cfg="${XDG_CONFIG_HOME:-$HOME/.config}"
    if [ -f "${_xdg_cfg}/systemd/user/mangosteen-node.service" ] || [ -f "${HOME}/Library/LaunchAgents/io.mangosteen.node.plist" ]; then
      LEGACY_NODE_DETECTED=1
    fi
  fi
}

has_full_hub_runtime() {
  _bin="$1"
  if [ -f "${HUB_DIR}/service.json" ]; then
    return 0
  fi
  if [ -n "$_bin" ] && [ -x "$_bin" ]; then
    _svc="$(compact_json "$("$_bin" service status --json 2>/dev/null || true)")"
    case "$_svc" in
      *'"installed":true'*|*'"active":true'*|*'"healthy":true'*)
        return 0
        ;;
    esac
    _st="$(compact_json "$("$_bin" status --json 2>/dev/null || true)")"
    case "$_st" in
      *'"running":true'*|*'"installed":true'*|*'"active":true'*|*'"healthy":true'*)
        return 0
        ;;
    esac
  fi
  return 1
}

backup_hub_configs() {
  BACKUP_DIR=""
  _has_any=0
  for _cfg in hub.json node_client.json node_export.json; do
    if [ -f "${HUB_DIR}/${_cfg}" ]; then
      _has_any=1
      break
    fi
  done
  if [ "$_has_any" -eq 0 ] && [ "$LEGACY_NODE_DETECTED" -eq 0 ]; then
    return 0
  fi

  _ts="$(date -u +%Y%m%dT%H%M%SZ)"
  _backup_base="${HUB_DIR}/backups"
  _target="${_backup_base}/pre-runtime-migration-${_ts}"
  if [ -e "$_target" ]; then
    _target="${_target}-$$"
  fi

  (
    umask 077
    mkdir -p "$HUB_DIR" "$_backup_base" "$_target"
  )
  chmod 700 "$_backup_base" "$_target"

  for _cfg in hub.json node_client.json node_export.json; do
    if [ -f "${HUB_DIR}/${_cfg}" ]; then
      (
        umask 077
        cp "${HUB_DIR}/${_cfg}" "${_target}/${_cfg}"
      )
      chmod 600 "${_target}/${_cfg}"
    fi
  done

  BACKUP_DIR="$_target"
  log "Backed up Mangosteen config files to ${BACKUP_DIR}"
}

run_node_export_enable() {
  if [ "$ALLOW_INSECURE_LAN" -eq 1 ]; then
    "$BIN_PATH" node export enable --allow-insecure-lan >/dev/null
  else
    "$BIN_PATH" node export enable >/dev/null
  fi
}

BIN_PATH="${INSTALL_DIR}/mgs"
TMP_BIN="${INSTALL_DIR}/.mgs.tmp.$$"

# Preflight active-task check before modifying binaries or services during migration.
if [ "$MIGRATE_NODE" -eq 1 ]; then
  if [ -x "$BIN_PATH" ]; then
    check_no_active_tasks "$BIN_PATH"
  else
    check_no_active_tasks ""
  fi
fi

TARGET="$(detect_target)"
mkdir -p "$INSTALL_DIR"

if is_source_install_binary "$BIN_PATH"; then
  log "Detected source-repo install at ${BIN_PATH}; skipping binary overwrite."
else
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

  log "Downloading ${TARGET} from ${DOWNLOAD_URL}..."
  if ! download_file "$DOWNLOAD_URL" "$TMP_BIN"; then
    rm -f "$TMP_BIN"
    exit 1
  fi
  chmod 755 "$TMP_BIN"
  mv -f "$TMP_BIN" "$BIN_PATH"
  log "Installed mgs -> ${BIN_PATH}"
fi

export PATH="${INSTALL_DIR}:${PATH}"

if [ "$MODE" = "hub" ]; then
  MIGRATED_LEGACY_NODE=0
  EXPORT_ENABLED=0
  BACKUP_DIR=""
  HAD_NODE_CLIENT=0
  if [ -f "${HUB_DIR}/node_client.json" ]; then
    HAD_NODE_CLIENT=1
  fi

  if [ "$MIGRATE_NODE" -eq 1 ]; then
    check_no_active_tasks "$BIN_PATH"
    detect_legacy_node_service "$BIN_PATH"
    backup_hub_configs

    if [ "$LEGACY_NODE_DETECTED" -eq 1 ]; then
      log "Migrating legacy Mangosteen node service to full Runtime..."
      if [ "$LEGACY_NODE_ACTIVE" -eq 1 ]; then
        "$BIN_PATH" node stop >/dev/null
      else
        "$BIN_PATH" node stop >/dev/null 2>&1 || true
      fi
      "$BIN_PATH" node uninstall >/dev/null
      if [ "$HAD_NODE_CLIENT" -eq 1 ] && [ ! -f "${HUB_DIR}/node_client.json" ] && [ -n "$BACKUP_DIR" ] && [ -f "${BACKUP_DIR}/node_client.json" ]; then
        (
          umask 077
          cp "${BACKUP_DIR}/node_client.json" "${HUB_DIR}/node_client.json"
        )
        chmod 600 "${HUB_DIR}/node_client.json"
        log "Restored node_client.json from backup."
      fi
      MIGRATED_LEGACY_NODE=1
    fi
  fi

  log "Starting Mangosteen Hub (${HUB_HOST}:${HUB_PORT})..."
  if "$BIN_PATH" service install --host "$HUB_HOST" --port "$HUB_PORT" >/dev/null 2>&1; then
    SERVICE_MODE="service"
  else
    log "User service manager unavailable; starting background daemon instead..."
    "$BIN_PATH" start --host "$HUB_HOST" --port "$HUB_PORT" >/dev/null
    SERVICE_MODE="daemon"
  fi

  SHOULD_ENABLE_EXPORT=0
  if [ "$ENABLE_EXPORT" -eq 1 ]; then
    SHOULD_ENABLE_EXPORT=1
  elif [ "$MIGRATE_NODE" -eq 1 ] && [ "$HAD_NODE_CLIENT" -eq 1 ]; then
    SHOULD_ENABLE_EXPORT=1
  fi

  if [ "$SHOULD_ENABLE_EXPORT" -eq 1 ]; then
    if [ -n "$NODE_HUB_URL" ] && [ -n "$NODE_ID" ] && [ -n "$NODE_TOKEN" ]; then
      log "Saving outbound node connection config for ${NODE_ID}..."
      "$BIN_PATH" node connect "$NODE_HUB_URL" --id "$NODE_ID" --token "$NODE_TOKEN" --save-only >/dev/null
    fi
    log "Enabling outbound node export..."
    run_node_export_enable
    EXPORT_ENABLED=1
  fi

  HUB_URL="http://${HUB_HOST}:${HUB_PORT}"
  if [ "$HUB_HOST" = "0.0.0.0" ]; then
    HUB_URL="http://127.0.0.1:${HUB_PORT}"
  fi
  if [ "$JSON_OUTPUT" -eq 1 ]; then
    _migrated_json="false"
    [ "$MIGRATED_LEGACY_NODE" -eq 1 ] && _migrated_json="true"
    _export_json="false"
    [ "$EXPORT_ENABLED" -eq 1 ] && _export_json="true"
    if [ -n "$BACKUP_DIR" ]; then
      _backup_json="\"$(json_escape "$BACKUP_DIR")\""
    else
      _backup_json="null"
    fi
    printf '{"ok":true,"mode":"hub","binary":"%s","url":"%s","serviceMode":"%s","migratedLegacyNode":%s,"exportEnabled":%s,"backupDir":%s}\n' \
      "$(json_escape "$BIN_PATH")" \
      "$(json_escape "$HUB_URL")" \
      "$(json_escape "$SERVICE_MODE")" \
      "$_migrated_json" \
      "$_export_json" \
      "$_backup_json"
  else
    log "Mangosteen Hub ready at ${HUB_URL} (${SERVICE_MODE})"
  fi
elif [ "$MODE" = "node-export" ]; then
  if [ -n "$NODE_HUB_URL" ] && [ -n "$NODE_ID" ] && [ -n "$NODE_TOKEN" ]; then
    log "Configuring outbound node export ${NODE_ID} -> ${NODE_HUB_URL}..."
    "$BIN_PATH" node connect "$NODE_HUB_URL" --id "$NODE_ID" --token "$NODE_TOKEN" --save-only >/dev/null
  else
    log "Enabling outbound node export using existing node_client.json..."
  fi
  run_node_export_enable
  if [ "$JSON_OUTPUT" -eq 1 ]; then
    if [ -n "$NODE_ID" ]; then
      _node_id_json="\"$(json_escape "$NODE_ID")\""
    else
      _node_id_json="null"
    fi
    printf '{"ok":true,"mode":"node-export","binary":"%s","nodeId":%s,"serviceMode":"export","exportEnabled":true}\n' \
      "$(json_escape "$BIN_PATH")" \
      "$_node_id_json"
  else
    log "Mangosteen outbound node export enabled"
  fi
elif [ "$MODE" = "node" ]; then
  log "Connecting execution node ${NODE_ID} -> ${NODE_HUB_URL}..."
  "$BIN_PATH" node connect "$NODE_HUB_URL" --id "$NODE_ID" --token "$NODE_TOKEN" --save-only >/dev/null
  if has_full_hub_runtime "$BIN_PATH"; then
    log "Detected existing Mangosteen Hub Runtime; enabling outbound node export instead of installing mgs node service..."
    run_node_export_enable
    if [ "$JSON_OUTPUT" -eq 1 ]; then
      printf '{"ok":true,"mode":"node-export","binary":"%s","nodeId":"%s","serviceMode":"export","exportEnabled":true}\n' \
        "$(json_escape "$BIN_PATH")" \
        "$(json_escape "$NODE_ID")"
    else
      log "Mangosteen Node ${NODE_ID} enabled via Runtime outbound export"
    fi
  else
    if "$BIN_PATH" node install >/dev/null 2>&1; then
      NODE_MODE="service"
    else
      nohup "$BIN_PATH" node run >/dev/null 2>&1 &
      NODE_MODE="daemon"
    fi
    if [ "$JSON_OUTPUT" -eq 1 ]; then
      printf '{"ok":true,"mode":"node","binary":"%s","nodeId":"%s","serviceMode":"%s"}\n' \
        "$(json_escape "$BIN_PATH")" \
        "$(json_escape "$NODE_ID")" \
        "$(json_escape "$NODE_MODE")"
    else
      log "Mangosteen Node ${NODE_ID} connected (${NODE_MODE})"
    fi
  fi
else
  if [ "$JSON_OUTPUT" -eq 1 ]; then
    printf '{"ok":true,"mode":"install","binary":"%s"}\n' "$(json_escape "$BIN_PATH")"
  else
    log "Run 'mgs start' or 'mgs service install' to launch Mangosteen Hub."
  fi
fi
