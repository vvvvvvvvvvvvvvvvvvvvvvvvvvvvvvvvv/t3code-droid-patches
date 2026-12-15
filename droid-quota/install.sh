#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST="${XDG_DATA_HOME:-$HOME/.local/share}/factory-droid-quota"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
NODE_BIN="${FACTORY_QUOTA_NODE_BIN:-$(command -v node || true)}"
if [[ -z "$NODE_BIN" ]]; then
  echo "node is required to run the Factory Droid quota bridge" >&2
  exit 1
fi
NODE_BIN="$(cd "$(dirname "$NODE_BIN")" && pwd)/$(basename "$NODE_BIN")"
mkdir -p "$DEST" "$UNIT_DIR"
install -m 0755 "$ROOT/factory-quota-bridge.mjs" "$DEST/factory-quota-bridge.mjs"

# Render the unit with the actual Node binary and install destination so custom
# XDG_DATA_HOME or non-system Node installations start correctly.
escaped_node="$(printf '%s' "$NODE_BIN" | sed 's/[&|\\]/\\&/g')"
escaped_dest="$(printf '%s' "$(cd "$DEST" && pwd)" | sed 's/[&|\\]/\\&/g')"
sed \
  -e "s|^ExecStart=.*|ExecStart=${escaped_node} ${escaped_dest}/factory-quota-bridge.mjs|" \
  -e "s|^WorkingDirectory=.*|WorkingDirectory=%h|" \
  "$ROOT/systemd/factory-droid-quota.service" > "$UNIT_DIR/factory-droid-quota.service"
chmod 0644 "$UNIT_DIR/factory-droid-quota.service"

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
