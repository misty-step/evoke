#!/usr/bin/env bash
# Install (or remove) a macOS LaunchAgent that runs `evoke sync serenity --once`
# every few minutes. It ships local claude / codex / agy transcripts through the
# same scrubbed /v1/transcripts pipeline as every other host.
#
#   scripts/install-serenity-sync.sh              install and load
#   scripts/install-serenity-sync.sh --print      print the plist only
#   scripts/install-serenity-sync.sh --uninstall  unload and remove
#
# Secrets are never written here. The agent reads EVOKE_URL / EVOKE_API_TOKEN
# from ~/.config/evoke/evoke.env (chmod 600) at run time.
set -euo pipefail

LABEL="io.mistystep.evoke.sync"
INTERVAL="${EVOKE_SYNC_INTERVAL:-300}"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/evoke-sync.log"
ENV_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/evoke/evoke.env"
MODE="${1:-install}"

die() { echo "install-serenity-sync: $*" >&2; exit 1; }

case "$INTERVAL" in ''|*[!0-9]*) die "EVOKE_SYNC_INTERVAL must be a number of seconds" ;; esac
[ "$INTERVAL" -ge 60 ] || die "EVOKE_SYNC_INTERVAL must be at least 60"

NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
EVOKE_BIN="${EVOKE_BIN:-$(command -v evoke || true)}"
if [ -z "$EVOKE_BIN" ]; then
  # Fall back to the checkout this script lives in.
  EVOKE_BIN="$(cd "$(dirname "$0")/.." && pwd)/bin/evoke.mjs"
fi

xml_escape() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

plist() {
  local node evoke log path
  node="$(printf '%s' "$NODE_BIN" | xml_escape)"
  evoke="$(printf '%s' "$EVOKE_BIN" | xml_escape)"
  log="$(printf '%s' "$LOG" | xml_escape)"
  path="$(printf '%s' "$(dirname "$NODE_BIN"):/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin" | xml_escape)"
  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$node</string>
    <string>$evoke</string>
    <string>sync</string>
    <string>serenity</string>
    <string>--once</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$path</string>
    <key>EVOKE_HOST</key><string>serenity</string>
  </dict>
  <key>StartInterval</key><integer>$INTERVAL</integer>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>10</integer>
  <key>StandardOutPath</key><string>$log</string>
  <key>StandardErrorPath</key><string>$log</string>
</dict>
</plist>
PLIST
}

case "$MODE" in
  --print)
    [ -n "$NODE_BIN" ] || NODE_BIN="/usr/local/bin/node"
    plist
    ;;
  --uninstall)
    [ "$(uname -s)" = "Darwin" ] || die "LaunchAgents are macOS only"
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    echo "removed $LABEL"
    ;;
  install|--install)
    [ "$(uname -s)" = "Darwin" ] || die "LaunchAgents are macOS only (use --print to inspect the plist)"
    [ -n "$NODE_BIN" ] || die "node (>= 22) not found on PATH; set NODE_BIN"
    major="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
    [ "$major" -ge 22 ] || die "node >= 22 required (found $major)"
    [ -f "$EVOKE_BIN" ] || [ -x "$EVOKE_BIN" ] || die "evoke not found; npm i -g or set EVOKE_BIN"
    if [ ! -f "$ENV_FILE" ]; then
      echo "warning: $ENV_FILE does not exist; create it with EVOKE_API_TOKEN=... (chmod 600)" >&2
    elif [ "$(stat -f '%Lp' "$ENV_FILE")" != "600" ]; then
      chmod 600 "$ENV_FILE"
      echo "tightened $ENV_FILE to 600"
    fi
    mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"
    tmp="$(mktemp)"
    plist > "$tmp"
    plutil -lint "$tmp" >/dev/null
    mv "$tmp" "$PLIST"
    chmod 644 "$PLIST"
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$PLIST"
    launchctl kickstart -k "gui/$(id -u)/$LABEL" || true
    echo "installed $LABEL: evoke sync serenity --once every ${INTERVAL}s (log: $LOG)"
    ;;
  *)
    die "usage: $0 [--print | --uninstall]"
    ;;
esac
