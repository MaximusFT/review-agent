#!/usr/bin/env zsh
set -euo pipefail

ROOT="${0:A:h:h:h}"
LABEL="com.github.review-agent.team"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
STATE_DIR="$ROOT/.state"
LOCK_FILE="$STATE_DIR/review-agent.lock"
OUT_LOG="$STATE_DIR/launchd.out.log"
ERR_LOG="$STATE_DIR/launchd.err.log"
UID_VALUE="$(id -u)"

mkdir -p "$STATE_DIR"

default_node() {
  command -v node
}

write_plist() {
  local node_bin="$(default_node)"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>$LABEL</string>
    <key>ProgramArguments</key>
    <array>
      <string>$node_bin</string>
      <string>$ROOT/src/review-agent.js</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
      <key>PATH</key>
      <string>$(dirname "$node_bin"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    </dict>
    <key>WorkingDirectory</key>
    <string>$ROOT</string>
    <key>StartInterval</key>
    <integer>3600</integer>
    <key>StandardOutPath</key>
    <string>$OUT_LOG</string>
    <key>StandardErrorPath</key>
    <string>$ERR_LOG</string>
    <key>RunAtLoad</key>
    <true/>
  </dict>
</plist>
EOF
  local setting
  for setting in REVIEW_AGENT_AI_COMMAND REVIEW_AGENT_AI_MODEL REVIEW_AGENT_COPILOT_PATH REVIEW_AGENT_MCP_CONFIG REVIEW_AGENT_JIRA_MCP_COMMAND REVIEW_AGENT_JIRA_AC_FIELD; do
    local value="$(/usr/bin/printenv "$setting" 2>/dev/null || true)"
    if [[ -n "$value" ]]; then
      /usr/bin/plutil -insert "EnvironmentVariables.$setting" -string "$value" "$PLIST"
    fi
  done
}

is_loaded() {
  launchctl print "gui/$UID_VALUE/$LABEL" >/dev/null 2>&1
}

status_cmd() {
  echo "Service label: $LABEL"
  if [[ -f "$PLIST" ]]; then
    echo "Plist: present"
  else
    echo "Plist: missing"
  fi
  if is_loaded; then
    echo "Launchd: loaded"
  else
    echo "Launchd: not loaded"
  fi
  if [[ -f "$LOCK_FILE" ]]; then
    echo "Lock: present"
    local pid="$(/usr/bin/python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("pid", ""))' "$LOCK_FILE" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" >/dev/null 2>&1; then
      echo "Process: running ($pid)"
    else
      echo "Process: not running"
    fi
  else
    echo "Lock: none"
  fi
  local latest_report="$(ls -1t "$STATE_DIR"/report-*.json 2>/dev/null | head -n 1 || true)"
  echo "Latest report: ${latest_report:-none}"
  echo "Out log: $OUT_LOG"
  echo "Err log: $ERR_LOG"
}

start_cmd() {
  write_plist
  if is_loaded; then
    echo "already loaded"
    return 0
  fi
  launchctl bootstrap "gui/$UID_VALUE" "$PLIST"
  echo "started"
}

stop_cmd() {
  if is_loaded; then
    launchctl bootout "gui/$UID_VALUE/$LABEL"
    echo "stopped"
  else
    echo "already stopped"
  fi
}

restart_cmd() {
  stop_cmd || true
  start_cmd
}

logs_cmd() {
  echo "--- stdout ---"
  tail -n 120 "$OUT_LOG" 2>/dev/null || true
  echo "--- stderr ---"
  tail -n 120 "$ERR_LOG" 2>/dev/null || true
}

case "${1:-status}" in
  status) status_cmd ;;
  start) start_cmd ;;
  stop) stop_cmd ;;
  restart) restart_cmd ;;
  logs) logs_cmd ;;
  *) echo "Usage: $0 {status|start|stop|restart|logs}" >&2; exit 2 ;;
esac
