#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST="${XDG_DATA_HOME:-$HOME/.local/share}/factory-droid-quota"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

systemctl --user disable --now factory-droid-quota.service 2>/dev/null || true
rm -f "$UNIT_DIR/factory-droid-quota.service"
systemctl --user daemon-reload

node "$ROOT/configure-t3.mjs" remove || true

rm -rf "$DEST"
rm -f "$HOME/.cache/factory-droid-quota-refresh.lock"
rm -f "$HOME/.cache/factory-droid-quota-state.json"

echo "Factory Droid quota bridge removed. T3 Code settings were updated to drop the source."
