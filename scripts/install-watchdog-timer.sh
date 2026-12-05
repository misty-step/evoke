#!/usr/bin/env bash
# Install as the dedicated Persephone watchdog user.
set -euo pipefail

case "${1:-}" in
  --dry-run) dry_run=1 ;;
  '') dry_run=0 ;;
  *) echo "usage: $0 [--dry-run]" >&2; exit 2 ;;
esac
evoke_bin="$(command -v evoke)" || { echo "Install evoke and put it on PATH first." >&2; exit 1; }
[[ "$evoke_bin" = /* && "$evoke_bin" != *[$'\r\n"\\%$']* ]] || { echo "evoke must resolve to an absolute path without systemd special characters." >&2; exit 1; }

config_home="${XDG_CONFIG_HOME:-$HOME/.config}"
unit_dir="$config_home/systemd/user"

service() {
  cat <<UNIT
[Unit]
Description=Evoke production synthetic watchdog

[Service]
Type=oneshot
EnvironmentFile=-%h/.config/evoke/watchdog.env
ExecStart="$evoke_bin" watchdog run --surfaces all --record --json
TimeoutStartSec=5min
SuccessExitStatus=2 3
UMask=0077
UNIT
}

timer() {
  cat <<'UNIT'
[Unit]
Description=Run the Evoke watchdog every 15 minutes

[Timer]
OnCalendar=*-*-* *:00/15:00
Persistent=true

[Install]
WantedBy=timers.target
UNIT
}

if ((dry_run)); then
  service
  timer
else
  install -d "$unit_dir"
  service > "$unit_dir/evoke-watchdog.service"
  timer > "$unit_dir/evoke-watchdog.timer"
  systemctl --user daemon-reload
  systemctl --user enable --now evoke-watchdog.timer
fi
