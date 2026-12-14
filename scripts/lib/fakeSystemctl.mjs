import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * Writes a tiny isolated stand-in for `systemctl --user`, `loginctl` and `busctl`.
 * It manages one unit from its unit file so migration checks can exercise T3's
 * real boot-service code without touching the host's user manager.
 */
export function writeFakeSystemdBin(input) {
  const binDir = NodePath.resolve(input.binDir);
  NodeFS.mkdirSync(binDir, { recursive: true });
  NodeFS.mkdirSync(NodePath.dirname(input.pidFile), { recursive: true });
  NodeFS.mkdirSync(NodePath.dirname(input.logFile), { recursive: true });
  const q = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
  const script = `#!/bin/bash
set -u
UNIT_PATH=${q(input.unitPath)}
PID_FILE=${q(input.pidFile)}
ENABLED_FILE=${q(input.enabledFile)}
LOG_FILE=${q(input.logFile)}
HOME_DIR=${q(input.homeDir)}
FAIL_START_FILE=${q(input.failStartFile ?? "")}
stop_service() {
  if [ -f "$PID_FILE" ]; then
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [ -n "$pid" ] && [ "$pid" -gt 1 ] 2>/dev/null && kill -0 "$pid" 2>/dev/null; then
      kill -TERM "$pid" 2>/dev/null || true
      i=0
      while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 150 ]; do
        sleep 0.1
        i=$((i + 1))
      done
      if kill -0 "$pid" 2>/dev/null; then
        kill -KILL -- "-$pid" 2>/dev/null || true
        kill -KILL "$pid" 2>/dev/null || true
      fi
    fi
    rm -f "$PID_FILE"
  fi
}
start_service() {
  [ -f "$UNIT_PATH" ] || exit 1
  if [ -n "$FAIL_START_FILE" ] && [ -f "$FAIL_START_FILE" ]; then
    rm -f "$FAIL_START_FILE"
    exit 1
  fi
  exec_line="$(sed -n 's/^ExecStart=//p' "$UNIT_PATH" | head -n 1)"
  [ -n "$exec_line" ] || exit 1
  read -r -a cmd_parts <<< "$exec_line"
  env_args=()
  while IFS= read -r line; do
    case "$line" in
      Environment=*)
        kv="\${line#Environment=}"
        case "$kv" in
          \\"*\\") kv="\${kv:1:\${#kv}-2}" ;;
        esac
        env_args+=("$kv")
        ;;
    esac
  done < "$UNIT_PATH"
  cd "$HOME_DIR" || exit 1
  rm -f "$PID_FILE"
  # A fake systemctl must leave the service running after the command exits.
  # setsid detaches it from the process group the service CLI waits on.
  setsid env HOME="$HOME_DIR" PATH="/usr/local/bin:/usr/bin:/bin" "\${env_args[@]}" \\
    bash -c 'pidfile="$1"; shift; echo "$$" > "$pidfile"; exec "$@"' _ "$PID_FILE" "\${cmd_parts[@]}" \\
    >> "$LOG_FILE" 2>&1 < /dev/null &
  i=0
  while [ ! -s "$PID_FILE" ] && [ "$i" -lt 50 ]; do
    sleep 0.05
    i=$((i + 1))
  done
}
args=("$@")
if [ "\${args[0]:-}" = "--user" ]; then
  args=("\${args[@]:1}")
fi
cmd="\${args[0]:-}"
case "$cmd" in
  show-environment)
    echo "PATH=/usr/local/bin:/usr/bin:/bin"
    exit 0
    ;;
  show)
    if [[ " \${args[*]} " == *" FragmentPath "* ]]; then
      echo "$UNIT_PATH"
    fi
    exit 0
    ;;
  is-enabled)
    if [ -f "$UNIT_PATH" ] && [ -f "$ENABLED_FILE" ]; then
      echo enabled
      exit 0
    fi
    exit 1
    ;;
  is-active)
    active_pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [ -f "$PID_FILE" ] && [ -n "$active_pid" ] && [ "$active_pid" -gt 1 ] 2>/dev/null && kill -0 "$active_pid" 2>/dev/null; then
      if [[ " \${args[*]} " != *" --quiet "* ]]; then echo active; fi
      exit 0
    fi
    if [[ " \${args[*]} " != *" --quiet "* ]]; then echo inactive; fi
    exit 3
    ;;
  stop)
    stop_service
    exit 0
    ;;
  start|restart)
    stop_service
    start_service
    exit $?
    ;;
  enable)
    [ -f "$UNIT_PATH" ] || exit 1
    touch "$ENABLED_FILE"
    exit 0
    ;;
  disable)
    rm -f "$ENABLED_FILE"
    if [[ " \${args[*]} " == *" --now "* ]]; then stop_service; fi
    exit 0
    ;;
  daemon-reload|reset-failed)
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
`;
  const systemctl = NodePath.join(binDir, "systemctl");
  NodeFS.writeFileSync(systemctl, script);
  NodeFS.chmodSync(systemctl, 0o755);
  const loginctl = NodePath.join(binDir, "loginctl");
  NodeFS.writeFileSync(
    loginctl,
    `#!/bin/sh
case "$*" in
  *show-user*) echo yes ;;
  *) exit 0 ;;
esac
`,
  );
  NodeFS.chmodSync(loginctl, 0o755);
  const busctl = NodePath.join(binDir, "busctl");
  NodeFS.writeFileSync(busctl, "#!/bin/sh\nexit 1\n");
  NodeFS.chmodSync(busctl, 0o755);
  return binDir;
}
