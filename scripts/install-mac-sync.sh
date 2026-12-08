#!/usr/bin/env bash
# One-line macOS log shipper for evoke.
#
#   curl -fsSL https://raw.githubusercontent.com/misty-step/evoke/master/scripts/install-mac-sync.sh | bash
#
# Installs (idempotently) a user LaunchAgent that keeps
# `evoke sync desktop --interval 60` running, shipping local claude / codex /
# agy transcripts through the scrubbed /v1/transcripts pipeline.
#
#   install-mac-sync.sh              install, or repair and restart
#   install-mac-sync.sh --dry-run    print every step and the plist; change nothing
#   install-mac-sync.sh --print      print the plist only
#   install-mac-sync.sh --uninstall  unload and remove the LaunchAgent (keeps evoke.env)
#
# Steps:
#   1. node >= 22 must be on PATH (or NODE_BIN).
#   2. evoke must be on PATH or at ~/.local/bin/evoke. If missing it is linked
#      from this checkout, or installed with `npm install -g --prefix ~/.local`.
#   3. ~/.config/evoke/evoke.env (mode 0600) holds EVOKE_URL / EVOKE_API_TOKEN.
#      If it is missing, the token comes from $EVOKE_API_TOKEN or a silent
#      prompt on /dev/tty. The token is never printed or put in the plist.
#   4. ~/Library/LaunchAgents/io.mistystep.evoke-sync.plist is written and
#      (re)loaded with `launchctl bootout` + `launchctl bootstrap gui/<uid>`.
#
# Environment: EVOKE_SYNC_INTERVAL (seconds, default 60), NODE_BIN, EVOKE_BIN,
# EVOKE_URL, EVOKE_API_TOKEN, EVOKE_NPM_SPEC (default github:misty-step/evoke).
# EVOKE_SYNC_NO_PROMPT=1 never prompts. Test hooks: LAUNCHCTL, PLUTIL,
# EVOKE_SYNC_ALLOW_NON_DARWIN=1.
set -euo pipefail
umask 077

LABEL="io.mistystep.evoke-sync"
LEGACY_LABEL="io.mistystep.evoke.sync" # scripts/install-desktop-sync.sh
INTERVAL="${EVOKE_SYNC_INTERVAL:-60}"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LEGACY_PLIST="$HOME/Library/LaunchAgents/$LEGACY_LABEL.plist"
LOG="$HOME/Library/Logs/evoke-sync.log"
CONFIG_DIR="${EVOKE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/evoke}"
ENV_FILE="$CONFIG_DIR/evoke.env"
LOCAL_BIN="$HOME/.local/bin"
NPM_SPEC="${EVOKE_NPM_SPEC:-github:misty-step/evoke}"
LAUNCHCTL="${LAUNCHCTL:-launchctl}"
PLUTIL="${PLUTIL:-plutil}"
MODE="install"

usage() { echo "usage: install-mac-sync.sh [--dry-run | --print | --uninstall]" >&2; exit 2; }
for arg in "$@"; do
  case "$arg" in
    --dry-run) MODE="dry-run" ;;
    --print) MODE="print" ;;
    --uninstall) MODE="uninstall" ;;
    --install) MODE="install" ;;
    -h|--help) sed -n '2,28p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) usage ;;
  esac
done

say() { printf 'install-mac-sync: %s\n' "$*"; }
die() { printf 'install-mac-sync: %s\n' "$*" >&2; exit 1; }
plan() { printf '[dry-run] %s\n' "$*"; }
is_darwin() { [ "$(uname -s)" = "Darwin" ] || [ "${EVOKE_SYNC_ALLOW_NON_DARWIN:-}" = "1" ]; }
file_mode() { if [ "$(uname -s)" = "Darwin" ]; then stat -f '%Lp' "$1"; else stat -c '%a' "$1"; fi; }

case "$INTERVAL" in ''|*[!0-9]*) die "EVOKE_SYNC_INTERVAL must be a whole number of seconds" ;; esac
[ "$INTERVAL" -ge 5 ] || die "EVOKE_SYNC_INTERVAL must be at least 5"

SCRIPT_DIR=""
case "${BASH_SOURCE[0]:-}" in
  */*) SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd || true)" ;;
esac
CHECKOUT_BIN=""
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/../bin/evoke.mjs" ]; then
  CHECKOUT_BIN="$(cd "$SCRIPT_DIR/.." && pwd)/bin/evoke.mjs"
fi

# ------------------------------------------------------------------ node
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
check_node() {
  [ -n "$NODE_BIN" ] || die "node >= 22 not found on PATH (brew install node, or set NODE_BIN)"
  local major
  major="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  [ "$major" -ge 22 ] 2>/dev/null || die "node >= 22 required (found ${major:-none} at $NODE_BIN)"
  say "node v$("$NODE_BIN" -p 'process.versions.node') at $NODE_BIN"
}

# ----------------------------------------------------------------- evoke
EVOKE_BIN="${EVOKE_BIN:-}"
resolve_evoke() {
  if [ -z "$EVOKE_BIN" ]; then
    if command -v evoke >/dev/null 2>&1; then EVOKE_BIN="$(command -v evoke)"
    elif [ -e "$LOCAL_BIN/evoke" ]; then EVOKE_BIN="$LOCAL_BIN/evoke"
    fi
  fi
  if [ -n "$EVOKE_BIN" ]; then
    [ -e "$EVOKE_BIN" ] || die "EVOKE_BIN=$EVOKE_BIN does not exist"
    say "evoke at $EVOKE_BIN"
    return
  fi
  if [ -n "$CHECKOUT_BIN" ]; then
    if [ "$MODE" = "dry-run" ]; then plan "link $LOCAL_BIN/evoke -> $CHECKOUT_BIN"
    else
      mkdir -p "$LOCAL_BIN"
      ln -sfn "$CHECKOUT_BIN" "$LOCAL_BIN/evoke"
      chmod 755 "$CHECKOUT_BIN" 2>/dev/null || true
      say "linked $LOCAL_BIN/evoke -> $CHECKOUT_BIN"
    fi
  else
    command -v npm >/dev/null 2>&1 || die "evoke not found and npm is unavailable to install it"
    if [ "$MODE" = "dry-run" ]; then plan "npm install -g --prefix $HOME/.local $NPM_SPEC"
    else
      say "installing evoke into $HOME/.local (npm install -g --prefix)"
      npm install -g --prefix "$HOME/.local" "$NPM_SPEC" >/dev/null
      [ -e "$LOCAL_BIN/evoke" ] || die "npm install did not create $LOCAL_BIN/evoke"
    fi
  fi
  EVOKE_BIN="$LOCAL_BIN/evoke"
}

# -------------------------------------------------------------- evoke.env
ensure_env_file() {
  if [ -f "$ENV_FILE" ]; then
    if [ "$(file_mode "$ENV_FILE")" != "600" ]; then
      if [ "$MODE" = "dry-run" ]; then plan "chmod 600 $ENV_FILE"
      else chmod 600 "$ENV_FILE"; say "tightened $ENV_FILE to 0600"
      fi
    fi
    if grep -Eq '^[[:space:]]*(export[[:space:]]+)?EVOKE_API_TOKEN[[:space:]]*=[[:space:]]*[^[:space:]]' "$ENV_FILE"; then
      say "using existing $ENV_FILE (EVOKE_API_TOKEN set)"
    else
      say "warning: $ENV_FILE has no EVOKE_API_TOKEN; uploads will fail until you add one" >&2
    fi
    return
  fi
  local token="${EVOKE_API_TOKEN:-}"
  local url="${EVOKE_URL:-https://overmind.mistystep.io/evoke}"
  if [ -z "$token" ] && [ "$MODE" != "dry-run" ] && [ "${EVOKE_SYNC_NO_PROMPT:-}" != "1" ] && { : </dev/tty; } 2>/dev/null; then
    printf 'EVOKE_API_TOKEN (input hidden): ' >/dev/tty
    IFS= read -rs token </dev/tty || token=""
    printf '\n' >/dev/tty
  fi
  case "$token" in *$'\n'*|*$'\r'*) die "EVOKE_API_TOKEN must be a single line" ;; esac
  case "$url" in *$'\n'*|*$'\r'*) die "EVOKE_URL must be a single line" ;; esac
  if [ "$MODE" = "dry-run" ]; then
    if [ -n "$token" ]; then plan "write $ENV_FILE (mode 0600) with EVOKE_URL=$url and EVOKE_API_TOKEN=<hidden>"
    else plan "write $ENV_FILE (mode 0600) with EVOKE_URL=$url; EVOKE_API_TOKEN would be prompted for"
    fi
    return
  fi
  if [ -z "$token" ]; then
    say "warning: no EVOKE_API_TOKEN given; add one to $ENV_FILE (chmod 600) before uploads succeed" >&2
  fi
  mkdir -p "$CONFIG_DIR"
  chmod 700 "$CONFIG_DIR"
  local tmp
  tmp="$(mktemp "$CONFIG_DIR/.evoke.env.XXXXXX")"
  chmod 600 "$tmp"
  {
    printf '# evoke CLI config (chmod 600). Written by install-mac-sync.sh.\n'
    printf 'EVOKE_URL=%s\n' "$url"
    [ -z "$token" ] || printf 'EVOKE_API_TOKEN=%s\n' "$token"
  } >"$tmp"
  mv "$tmp" "$ENV_FILE"
  token=""
  say "wrote $ENV_FILE (mode 0600)"
}

# ------------------------------------------------------------------ plist
xml_escape() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g'; }

plist() {
  local node evoke log path home
  node="$(printf '%s' "${NODE_BIN:-/usr/local/bin/node}" | xml_escape)"
  evoke="$(printf '%s' "${EVOKE_BIN:-$LOCAL_BIN/evoke}" | xml_escape)"
  log="$(printf '%s' "$LOG" | xml_escape)"
  home="$(printf '%s' "$HOME" | xml_escape)"
  path="$(printf '%s' "$(dirname "${NODE_BIN:-/usr/local/bin/node}"):$LOCAL_BIN:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" | xml_escape)"
  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$node</string>
    <string>$evoke</string>
    <string>sync</string>
    <string>desktop</string>
    <string>--interval</string>
    <string>$INTERVAL</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>$home</string>
    <key>PATH</key>
    <string>$path</string>
  </dict>
  <key>KeepAlive</key>
  <true/>
  <key>RunAtLoad</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>LowPriorityIO</key>
  <true/>
  <key>Nice</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>$log</string>
  <key>StandardErrorPath</key>
  <string>$log</string>
</dict>
</plist>
PLIST
}

unload() {
  local uid
  uid="$(id -u)"
  "$LAUNCHCTL" bootout "gui/$uid/$1" >/dev/null 2>&1 || true
}

# ------------------------------------------------------------------- main
case "$MODE" in
  print)
    plist
    ;;
  uninstall)
    is_darwin || die "LaunchAgents are macOS only"
    unload "$LABEL"
    rm -f "$PLIST"
    say "removed $LABEL (kept $ENV_FILE and $LOG)"
    ;;
  dry-run)
    plan "no changes will be made"
    check_node
    resolve_evoke
    ensure_env_file
    [ ! -f "$LEGACY_PLIST" ] || plan "$LAUNCHCTL bootout gui/$(id -u)/$LEGACY_LABEL && rm $LEGACY_PLIST (replaced by $LABEL)"
    plan "mkdir -p $(dirname "$PLIST") $(dirname "$LOG")"
    plan "write $PLIST (mode 0644):"
    plist
    plan "$LAUNCHCTL bootout gui/$(id -u)/$LABEL"
    plan "$LAUNCHCTL bootstrap gui/$(id -u) $PLIST"
    plan "logs: tail -f $LOG"
    ;;
  install)
    is_darwin || die "LaunchAgents are macOS only (use --dry-run or --print to inspect)"
    check_node
    resolve_evoke
    ensure_env_file
    if [ -f "$LEGACY_PLIST" ]; then
      unload "$LEGACY_LABEL"
      rm -f "$LEGACY_PLIST"
      say "removed legacy $LEGACY_LABEL agent (replaced by $LABEL)"
    fi
    mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"
    tmp="$(mktemp "$(dirname "$PLIST")/.$LABEL.XXXXXX")"
    plist >"$tmp"
    if command -v "$PLUTIL" >/dev/null 2>&1; then
      "$PLUTIL" -lint "$tmp" >/dev/null || { rm -f "$tmp"; die "generated plist failed plutil -lint"; }
    fi
    chmod 644 "$tmp"
    mv "$tmp" "$PLIST"
    unload "$LABEL"
    "$LAUNCHCTL" bootstrap "gui/$(id -u)" "$PLIST" || die "launchctl bootstrap failed; see $LOG"
    say "installed $LABEL: evoke sync desktop --interval $INTERVAL (KeepAlive, log: $LOG)"
    ;;
esac
