#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST="${XDG_DATA_HOME:-$HOME/.local/share}/factory-droid-quota"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

mkdir -p "$DEST" "$UNIT_DIR"
install -m 0755 "$ROOT/factory-quota-bridge.mjs" "$DEST/factory-quota-bridge.mjs"
install -m 0644 "$ROOT/systemd/factory-droid-quota.service" "$UNIT_DIR/factory-droid-quota.service"

systemctl --user daemon-reload
systemctl --user enable factory-droid-quota.service
systemctl --user restart factory-droid-quota.service
systemctl --user --no-pager status factory-droid-quota.service

cat <<EOF

Bridge installed at $DEST/factory-quota-bridge.mjs.

Add this source in T3 Code if it is not configured yet:
  Settings -> Providers -> Usage providers -> Add HTTP source
  URL:   http://127.0.0.1:18767/usage
  Label: 🤖 Factory Droid

Or run: node "$ROOT/configure-t3.mjs" install
EOF
