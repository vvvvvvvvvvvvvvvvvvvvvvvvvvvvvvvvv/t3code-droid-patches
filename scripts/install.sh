#!/bin/sh
# One-time migration from a stock T3 Code Linux server installation to the
# Factory Droid patch distribution. Preserves $T3CODE_HOME data and service
# settings; rolls back if the patched runtime cannot take over the service.
set -eu

REPO_DEFAULT="vvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvv/t3code-droid-patches"
BASE_URL_DEFAULT="https://github.com/${REPO_DEFAULT}/releases/download"
API_BASE_URL="${T3CODE_DROID_PATCH_API_BASE:-https://api.github.com}"
REPO="${T3CODE_DROID_PATCH_REPO:-$REPO_DEFAULT}"
BASE_URL="${T3CODE_RELEASE_BASE_URL:-$BASE_URL_DEFAULT}"
T3CODE_HOME="${T3CODE_HOME:-$HOME/.t3}"
VERSION="${T3CODE_VERSION:-}"
DRY_RUN=0
ASSUME_YES=0

usage() {
  cat <<EOF
Usage: install.sh [options]

Migrates an existing T3 Code installation on Linux to the Factory Droid patch
distribution using T3's native pinned runtime, boot service and self-updater.

Options:
  --home <path>        T3 home (default: \$T3CODE_HOME or ~/.t3)
  --version <version>  Patched release version to install (default: current
                       version when available, else latest stable patched release)
  --base-url <url>     Release mirror base URL (default: $BASE_URL_DEFAULT)
  --dry-run            Validate download, manifest and database preflight only
  --yes                Accepted for non-interactive installs
  --help               Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --home)
      [ "$#" -ge 2 ] || { echo "--home requires a path" >&2; exit 2; }
      T3CODE_HOME="$2"; shift 2 ;;
    --version)
      [ "$#" -ge 2 ] || { echo "--version requires a value" >&2; exit 2; }
      VERSION="$2"; shift 2 ;;
    --base-url)
      [ "$#" -ge 2 ] || { echo "--base-url requires a value" >&2; exit 2; }
      BASE_URL="$2"; shift 2 ;;
    --dry-run)
      DRY_RUN=1; shift ;;
    --yes|-y)
      ASSUME_YES=1; shift ;;
    --help|-h)
      usage; exit 0 ;;
    *)
      echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

fail() {
  echo "t3-droid install: $*" >&2
  exit 1
}

need() {
  command -v "$1" >/dev/null 2>&1 || fail "$1 is required"
}

need sed
need grep
need awk
need tar
need mktemp
need mv
need ln
need readlink
if command -v curl >/dev/null 2>&1; then
  downloader=curl
elif command -v wget >/dev/null 2>&1; then
  downloader=wget
else
  fail "curl or wget is required"
fi
if command -v sha256sum >/dev/null 2>&1; then
  checksum_file() { sha256sum < "$1" | awk '{print $1}'; }
elif command -v shasum >/dev/null 2>&1; then
  checksum_file() { shasum -a 256 < "$1" | awk '{print $1}'; }
else
  fail "sha256sum or shasum is required"
fi
if ! command -v systemctl >/dev/null 2>&1; then
  fail "systemd --user (systemctl) is required for the native boot-service migration"
fi

# Keep absolute; symlinked homes must remain stable in the unit.
case "$T3CODE_HOME" in
  /*) ;;
  *) T3CODE_HOME="$(cd "$T3CODE_HOME" 2>/dev/null && pwd -P)" || fail "T3 home does not exist: $T3CODE_HOME" ;;
esac
BASE_URL="${BASE_URL%/}"
API_BASE_URL="${API_BASE_URL%/}"

fetch() {
  _fetch_url="$1"; _fetch_output="$2"; _fetch_accept="${3:-application/octet-stream}"
  if [ "$downloader" = curl ]; then
    curl -fsSL --retry 3 --retry-delay 1 \
      -H "Accept: ${_fetch_accept}" \
      -H "User-Agent: t3code-droid-patches" \
      -o "$_fetch_output" "$_fetch_url"
  else
    if [ "$_fetch_accept" = "application/octet-stream" ]; then
      wget -q --header="User-Agent: t3code-droid-patches" -O "$_fetch_output" "$_fetch_url"
    else
      wget -q --header="Accept: ${_fetch_accept}" --header="User-Agent: t3code-droid-patches" -O "$_fetch_output" "$_fetch_url"
    fi
  fi
}

fetch_api() {
  fetch "$1" "$2" "application/vnd.github+json"
}

validate_version() {
  case "${1:-}" in
    ''|*[!0-9A-Za-z.+-]*) fail "invalid version '${1:-}'" ;;
  esac
  printf '%s\n' "$1" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-nightly\.[0-9]{8}\.[0-9]+)?(\+droid\.[1-9][0-9]*)?$' ||
    fail "invalid version '$1'"
}

fetch_release_tags() {
  _tags_output="$1"
  : > "$_tags_output"
  _tags_page=1
  while [ "$_tags_page" -le 10 ]; do
    _tags_tmp="$(mktemp)"
    if ! fetch_api "${API_BASE_URL}/repos/${REPO}/releases?per_page=100&page=${_tags_page}" "$_tags_tmp"; then
      rm -f "$_tags_tmp"
      return 1
    fi
    _tags_count="$(grep -o '"tag_name"' "$_tags_tmp" | wc -l | tr -d ' ')"
    [ "$_tags_count" -gt 0 ] || { rm -f "$_tags_tmp"; break; }
    grep -o '"tag_name"[[:space:]]*:[[:space:]]*"[^"]*"' "$_tags_tmp" |
      sed -n 's/.*"v\([^"]*\)"/\1/p' >> "$_tags_output"
    rm -f "$_tags_tmp"
    [ "$_tags_count" -ge 100 ] || break
    _tags_page=$((_tags_page + 1))
  done
  [ -s "$_tags_output" ]
}

json_string() {
  field="$1"; file="$2"
  sed -n 's/.*"'"$field"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$file" | head -n 1
}

json_number() {
  field="$1"; file="$2"
  sed -n 's/.*"'"$field"'"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$file" | head -n 1
}

current_version() {
  if [ -f "$T3CODE_HOME/runtime/service-state.json" ]; then
    json_string activeVersion "$T3CODE_HOME/runtime/service-state.json"
    return
  fi
  if [ -f "$T3CODE_HOME/userdata/server-runtime.json" ]; then
    json_string serverVersion "$T3CODE_HOME/userdata/server-runtime.json"
    return
  fi
  if [ -f "$UNIT_PATH" ]; then
    sed -n 's|^ExecStart=.*/runtime/versions/\([^/]*\)/t3 .*|\1|p' "$UNIT_PATH" | head -n 1
  fi
}

latest_patched_version_for() {
  base="$1"
  tmp_feed="$(mktemp)"
  if fetch "${BASE_URL}/droid-patch-feed/stable.json" "$tmp_feed"; then
    feed_upstream="$(json_string upstreamVersion "$tmp_feed")"
    feed_version="$(json_string version "$tmp_feed")"
    rm -f "$tmp_feed"
    if [ "$feed_upstream" = "$base" ] && [ -n "$feed_version" ]; then
      printf '%s\n' "$feed_version"
      return 0
    fi
  else
    rm -f "$tmp_feed"
  fi
  tmp_tags="$(mktemp)"
  if ! fetch_release_tags "$tmp_tags"; then
    rm -f "$tmp_tags"
    return 1
  fi
  awk -v base="$base" '
    BEGIN { best = -1; besttag = "" }
    $0 == base {
      if (0 > best) { best = 0; besttag = $0 }
      next
    }
    index($0, base "+droid.") == 1 {
      rev = substr($0, length(base) + 8) + 0
      if (rev > best) { best = rev; besttag = $0 }
    }
    END { if (besttag != "") print besttag }
  ' "$tmp_tags"
  rm -f "$tmp_tags"
}

latest_patched_version() {
  tmp_feed="$(mktemp)"
  if fetch "${BASE_URL}/droid-patch-feed/stable.json" "$tmp_feed"; then
    version="$(json_string version "$tmp_feed")"
    rm -f "$tmp_feed"
    if [ -n "$version" ]; then
      printf '%s\n' "$version"
      return 0
    fi
  else
    rm -f "$tmp_feed"
  fi
  tmp_tags="$(mktemp)"
  if ! fetch_release_tags "$tmp_tags"; then
    rm -f "$tmp_tags"
    return 1
  fi
  awk '
    function droid_rev(tag) {
      if (index(tag, "+droid.") == 0) return 0
      return substr(tag, index(tag, "+droid.") + 7) + 0
    }
    /^[0-9]+\.[0-9]+\.[0-9]+(\+droid\.[0-9]+)?$/ {
      base = $0
      sub(/\+droid\.[0-9]+$/, "", base)
      n = split(base, parts, ".")
      major = parts[1] + 0; minor = parts[2] + 0; patch = parts[3] + 0
      rev = droid_rev($0)
      if (major > bmaj || (major == bmaj && (minor > bmin || (minor == bmin && (patch > bpat || (patch == bpat && rev > brev)))))) {
        bmaj = major; bmin = minor; bpat = patch; brev = rev; best = $0
      }
    }
    BEGIN { bmaj = -1; bmin = -1; bpat = -1; brev = -1; best = "" }
    END { if (best != "") print best }
  ' "$tmp_tags"
  rm -f "$tmp_tags"
}

upsert_service_env() {
  file="$1"; key="$2"; value="$3"
  dir="$(dirname "$file")"
  mkdir -p "$dir"
  tmp="$(mktemp "${file}.tmp.XXXXXX")"
  if [ -f "$file" ]; then
    grep -v -E "^[[:space:]]*(export[[:space:]]+)?${key}=" "$file" > "$tmp" || true
    if [ -s "$tmp" ] && [ "$(tail -c 1 "$tmp" | wc -l)" -eq 0 ]; then
      printf '\n' >> "$tmp"
    fi
  fi
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  chmod 600 "$tmp" 2>/dev/null || true
  mv "$tmp" "$file"
}

shell_single_quote() {
  printf '%s' "$1" | sed "s/'/'\\\\''/g"
}

repoint_standard_launcher() {
  launcher="${T3CODE_INSTALL_BIN_DIR:-$HOME/.local/bin}/t3"
  target="$VERSIONS_DIR/$VERSION/t3"
  [ -e "$launcher" ] || [ -L "$launcher" ] || return 0
  if [ -L "$launcher" ]; then
    link_target="$(readlink "$launcher" 2>/dev/null || true)"
    case "$link_target" in
      *"/runtime/versions/"*"/t3")
        tmp_link="${launcher}.new.$$"
        ln -s "$target" "$tmp_link" && mv -f "$tmp_link" "$launcher" ;;
    esac
    return 0
  fi
  [ -f "$launcher" ] || return 0
  if grep -Eq "(^|[[:space:]'\"])exec '.*runtime/versions/.*/t3'" "$launcher" 2>/dev/null; then
    tmp_launcher="${launcher}.new.$$"
    target_quoted="$(shell_single_quote "$target")"
    printf "#!/bin/sh\nexec '%s' \"\$@\"\n" "$target_quoted" > "$tmp_launcher"
    chmod 755 "$tmp_launcher"
    mv -f "$tmp_launcher" "$launcher"
  fi
}

# Resolve paths before any changes.
UNIT_PATH=""
if command -v systemctl >/dev/null 2>&1; then
  UNIT_PATH="$(systemctl --user show -p FragmentPath --value t3code.service 2>/dev/null || true)"
fi
if [ -z "$UNIT_PATH" ] || [ ! -f "$UNIT_PATH" ]; then
  UNIT_PATH="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/t3code.service"
fi
STATE_PATH="$T3CODE_HOME/runtime/service-state.json"
ENV_PATH="$T3CODE_HOME/service.env"
VERSIONS_DIR="$T3CODE_HOME/runtime/versions"
DB_PATH="$T3CODE_HOME/userdata/statev2.sqlite"
SETTINGS_PATH="$T3CODE_HOME/userdata/settings.json"

CURRENT_VERSION="$(current_version || true)"
if [ -z "$VERSION" ]; then
  if [ -n "$CURRENT_VERSION" ]; then
    CURRENT_BASE="${CURRENT_VERSION%%+*}"
    validate_version "$CURRENT_BASE"
    VERSION="$(latest_patched_version_for "$CURRENT_BASE" || true)"
    [ -n "$VERSION" ] || VERSION="$CURRENT_BASE"
  else
    VERSION="$(latest_patched_version || true)"
    [ -n "$VERSION" ] || fail "could not determine an installed version; pass --version"
  fi
fi
validate_version "$VERSION"

STAGING=""
MUTATED=0
HAD_UNIT=0
HAD_STATE=0
HAD_ENV=0
OLD_RUNTIME_BACKUP=""
OLD_RUNTIME_MOVED=0
NEW_RUNTIME_INSTALLED=0
SERVICE_INSTALL_ATTEMPTED=0
BACKUP_DIR=""
SERVICE_WAS_ACTIVE=0
CHANGED_LAUNCHER=0
LAUNCHER_PATH="${T3CODE_INSTALL_BIN_DIR:-$HOME/.local/bin}/t3"
LAUNCHER_BACKUP=""
LAUNCHER_WAS_SYMLINK=0

cleanup() {
  if [ -n "$STAGING" ] && [ -d "$STAGING" ]; then
    rm -rf "$STAGING"
  fi
}

rollback() {
  trap - EXIT
  set +e
  echo "t3-droid install: rolling back to the previous installation..." >&2
  systemctl --user stop t3code.service >/dev/null 2>&1 || true
  if [ "$NEW_RUNTIME_INSTALLED" = 1 ] && [ -n "$VERSIONS_DIR" ] && [ -d "$VERSIONS_DIR/$VERSION" ]; then
    rm -rf "$VERSIONS_DIR/$VERSION"
  fi
  if [ "$OLD_RUNTIME_MOVED" = 1 ] && [ -n "$OLD_RUNTIME_BACKUP" ] && [ -e "$OLD_RUNTIME_BACKUP" ]; then
    mkdir -p "$VERSIONS_DIR"
    rm -rf "$VERSIONS_DIR/$VERSION"
    mv "$OLD_RUNTIME_BACKUP" "$VERSIONS_DIR/$VERSION"
  fi
  if [ "$HAD_UNIT" = 1 ] && [ -f "$BACKUP_DIR/t3code.service" ]; then
    mkdir -p "$(dirname "$UNIT_PATH")"
    cp -p "$BACKUP_DIR/t3code.service" "$UNIT_PATH"
  elif [ "$HAD_UNIT" = 0 ] && [ "$SERVICE_INSTALL_ATTEMPTED" = 1 ]; then
    rm -f "$UNIT_PATH"
  fi
  if [ "$HAD_STATE" = 1 ] && [ -f "$BACKUP_DIR/service-state.json" ]; then
    mkdir -p "$(dirname "$STATE_PATH")"
    cp -p "$BACKUP_DIR/service-state.json" "$STATE_PATH"
  elif [ "$HAD_STATE" = 0 ] && [ "$SERVICE_INSTALL_ATTEMPTED" = 1 ]; then
    rm -f "$STATE_PATH"
  fi
  if [ "$HAD_ENV" = 1 ] && [ -f "$BACKUP_DIR/service.env" ]; then
    cp -p "$BACKUP_DIR/service.env" "$ENV_PATH"
  elif [ "$HAD_ENV" = 0 ] && [ -f "$ENV_PATH" ]; then
    rm -f "$ENV_PATH"
  fi
  if [ "$CHANGED_LAUNCHER" = 1 ] && [ -n "$LAUNCHER_BACKUP" ] && [ -e "$LAUNCHER_BACKUP" ]; then
    if [ "$LAUNCHER_WAS_SYMLINK" = 1 ]; then
      rm -f "$LAUNCHER_PATH"
      ln -s "$(cat "$LAUNCHER_BACKUP")" "$LAUNCHER_PATH"
    else
      cp -p "$LAUNCHER_BACKUP" "$LAUNCHER_PATH"
    fi
  fi
  systemctl --user daemon-reload >/dev/null 2>&1 || true
  if [ "$SERVICE_WAS_ACTIVE" = 1 ]; then
    systemctl --user reset-failed t3code.service >/dev/null 2>&1 || true
    systemctl --user restart t3code.service >/dev/null 2>&1 || systemctl --user start t3code.service >/dev/null 2>&1 || true
  fi
  cleanup
  exit 1
}

on_exit() {
  status="$?"
  trap - EXIT
  if [ "$status" -ne 0 ] && [ "$MUTATED" = 1 ]; then
    rollback
  fi
  cleanup
  exit "$status"
}
trap on_exit EXIT

mkdir -p "$T3CODE_HOME/runtime"
STAGING="$(mktemp -d "$T3CODE_HOME/runtime/.migrate.XXXXXX")"
mkdir -p "$STAGING/extract"
archive_name="t3-${VERSION}-linux-x64.tar.gz"

echo "[1/6] Downloading patched release v${VERSION} from ${BASE_URL}"
fetch "${BASE_URL}/v${VERSION}/droid-patch-manifest.json" "$STAGING/manifest.json" || \
  fail "patched release v${VERSION} has no manifest at ${BASE_URL}"
fetch "${BASE_URL}/v${VERSION}/SHA256SUMS" "$STAGING/SHA256SUMS" || \
  fail "patched release v${VERSION} has no SHA256SUMS"
fetch "${BASE_URL}/v${VERSION}/${archive_name}" "$STAGING/${archive_name}" || \
  fail "patched release v${VERSION} has no ${archive_name}"

expected=""
while read -r hash file; do
  file="${file#\*}"
  if [ "$file" = "$archive_name" ]; then
    expected="$hash"
    break
  fi
done < "$STAGING/SHA256SUMS"
[ -n "$expected" ] || fail "${archive_name} is not listed in SHA256SUMS"
actual="$(checksum_file "$STAGING/${archive_name}")"
[ "$actual" = "$expected" ] || fail "checksum mismatch for ${archive_name}: expected ${expected}, got ${actual}"

manifest_version="$(json_string version "$STAGING/manifest.json")"
manifest_upstream_version="$(json_string upstreamVersion "$STAGING/manifest.json")"
manifest_commit="$(json_string upstreamCommit "$STAGING/manifest.json")"
manifest_patch_revision="$(json_number patchRevision "$STAGING/manifest.json")"
manifest_patch_hash="$(json_string patchHash "$STAGING/manifest.json")"
manifest_release_base_url="$(json_string releaseBaseUrl "$STAGING/manifest.json")"
[ "$manifest_version" = "$VERSION" ] || fail "manifest version '$manifest_version' does not match '$VERSION'"
[ -n "$manifest_commit" ] || fail "manifest is missing upstreamCommit"
[ -n "$manifest_patch_revision" ] || fail "manifest is missing patchRevision"
[ -n "$manifest_patch_hash" ] || fail "manifest is missing patchHash"

echo "[2/6] Extracting and validating the patched runtime"
tar -xzf "$STAGING/${archive_name}" -C "$STAGING/extract"
root="$(find "$STAGING/extract" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
[ -n "$root" ] || fail "archive did not contain a top-level directory"
mv "$root" "$STAGING/payload"
PAYLOAD="$STAGING/payload"
[ -x "$PAYLOAD/t3" ] || fail "archive is missing an executable t3"
marker="$PAYLOAD/client/.t3code-droid-patch.json"
[ -f "$marker" ] || fail "archive is missing the Factory Droid patch marker"
for field in version upstreamVersion upstreamCommit patchHash releaseBaseUrl; do
  m="$(json_string "$field" "$marker")"
  case "$field" in
    version) expected_value="$manifest_version" ;;
    upstreamVersion) expected_value="$manifest_upstream_version" ;;
    upstreamCommit) expected_value="$manifest_commit" ;;
    patchHash) expected_value="$manifest_patch_hash" ;;
    releaseBaseUrl) expected_value="$manifest_release_base_url" ;;
  esac
  [ "$m" = "$expected_value" ] || fail "runtime marker ${field} does not match the release manifest"
done
marker_revision="$(json_number patchRevision "$marker")"
[ "$marker_revision" = "$manifest_patch_revision" ] || fail "runtime marker patchRevision does not match the release manifest"
binary_version="$("$PAYLOAD/t3" --version 2>/dev/null || true)"
case "$binary_version" in
  *"$VERSION"*) ;;
  *) fail "patched executable reported '${binary_version}', expected ${VERSION}" ;;
esac
if [ -f "$DB_PATH" ]; then
  preflight="$("$PAYLOAD/t3" __service-preflight --database-path "$DB_PATH" --launcher-protocol 4 2>/dev/null || true)"
  case "$preflight" in
    *'"status":"ready"'*'"version":"'"$VERSION"'"'*) ;;
    *) fail "patched runtime preflight blocked migration: ${preflight:-no response}" ;;
  esac
  echo "      database preflight ready for t3@${VERSION}"
fi
printf '%s\n' "$VERSION" > "$PAYLOAD/.install-complete"

if [ "$DRY_RUN" = 1 ]; then
  echo "Dry run passed: v${VERSION} manifest, archive checksum, runtime marker and database preflight are valid."
  exit 0
fi

timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_DIR="$T3CODE_HOME/runtime/migration-backups/${timestamp}-${VERSION}"
mkdir -p "$BACKUP_DIR"
[ -f "$UNIT_PATH" ] && { HAD_UNIT=1; cp -p "$UNIT_PATH" "$BACKUP_DIR/t3code.service"; }
[ -f "$STATE_PATH" ] && { HAD_STATE=1; cp -p "$STATE_PATH" "$BACKUP_DIR/service-state.json"; }
[ -f "$ENV_PATH" ] && { HAD_ENV=1; cp -p "$ENV_PATH" "$BACKUP_DIR/service.env"; }
settings_hash_before=""
if [ -f "$SETTINGS_PATH" ]; then
  settings_hash_before="$(checksum_file "$SETTINGS_PATH")"
fi
if [ -e "$LAUNCHER_PATH" ] || [ -L "$LAUNCHER_PATH" ]; then
  if [ -L "$LAUNCHER_PATH" ]; then
    LAUNCHER_WAS_SYMLINK=1
    if readlink "$LAUNCHER_PATH" > "$BACKUP_DIR/t3-launcher-link" 2>/dev/null; then
      LAUNCHER_BACKUP="$BACKUP_DIR/t3-launcher-link"
    fi
  elif cp -p "$LAUNCHER_PATH" "$BACKUP_DIR/t3-launcher" 2>/dev/null; then
    LAUNCHER_BACKUP="$BACKUP_DIR/t3-launcher"
  fi
fi
launcher_state() {
  if [ -L "$LAUNCHER_PATH" ]; then
    printf 'link:%s\n' "$(readlink "$LAUNCHER_PATH" 2>/dev/null || true)"
  elif [ -f "$LAUNCHER_PATH" ]; then
    checksum_file "$LAUNCHER_PATH"
  else
    printf 'absent\n'
  fi
}

MUTATED=1
if systemctl --user is-active --quiet t3code.service 2>/dev/null; then
  SERVICE_WAS_ACTIVE=1
  echo "[3/6] Stopping the existing T3 Code service"
  systemctl --user stop t3code.service
  attempts=0
  while systemctl --user is-active --quiet t3code.service 2>/dev/null; do
    attempts=$((attempts + 1))
    [ "$attempts" -lt 60 ] || fail "the existing T3 Code service did not stop"
    sleep 1
  done
else
  echo "[3/6] Existing T3 Code service is not running; preserving its configuration"
fi

echo "[4/6] Installing the patched pinned runtime"
mkdir -p "$VERSIONS_DIR"
if [ -e "$VERSIONS_DIR/$VERSION" ] || [ -L "$VERSIONS_DIR/$VERSION" ]; then
  OLD_RUNTIME_BACKUP="$BACKUP_DIR/runtime-$VERSION"
  mv "$VERSIONS_DIR/$VERSION" "$OLD_RUNTIME_BACKUP"
  OLD_RUNTIME_MOVED=1
fi
mv "$PAYLOAD" "$VERSIONS_DIR/$VERSION"
NEW_RUNTIME_INSTALLED=1

upsert_service_env "$ENV_PATH" T3CODE_RELEASE_BASE_URL "$BASE_URL"

echo "[5/6] Pointing the native boot service at t3@${VERSION}"
SERVICE_INSTALL_ATTEMPTED=1
T3CODE_HOME="$T3CODE_HOME" T3CODE_RELEASE_BASE_URL="$BASE_URL" \
  "$VERSIONS_DIR/$VERSION/t3" service install --base-dir "$T3CODE_HOME"

# Update only an unedited T3 launcher that points into this home's runtime versions.
if [ -f "$LAUNCHER_PATH" ] || [ -L "$LAUNCHER_PATH" ]; then
  before_launcher="$(launcher_state)"
  repoint_standard_launcher
  after_launcher="$(launcher_state)"
  [ "$before_launcher" = "$after_launcher" ] || CHANGED_LAUNCHER=1
fi

echo "[6/6] Verifying the migrated service"
attempts=0
ready=0
while [ "$attempts" -lt 60 ]; do
  if systemctl --user is-active --quiet t3code.service 2>/dev/null; then
    runtime_json="$T3CODE_HOME/userdata/server-runtime.json"
    if [ -f "$runtime_json" ]; then
      port="$(json_number port "$runtime_json")"
      reported_version="$(json_string serverVersion "$runtime_json")"
      if [ -n "$port" ] && [ "$reported_version" = "$VERSION" ]; then
        if [ "$downloader" = curl ]; then
          if curl -fsS --max-time 3 "http://127.0.0.1:${port}/" >/dev/null 2>&1; then
            ready=1
            break
          fi
        else
          if wget -q -T 3 -O /dev/null "http://127.0.0.1:${port}/" 2>/dev/null; then
            ready=1
            break
          fi
        fi
      fi
    fi
  fi
  attempts=$((attempts + 1))
  sleep 1
done
[ "$ready" = 1 ] || fail "the migrated T3 Code service did not become healthy"
if [ -f "$UNIT_PATH" ]; then
  grep -q "runtime/versions/${VERSION}/t3" "$UNIT_PATH" || fail "boot service unit does not point at t3@${VERSION}"
fi
if [ -f "$STATE_PATH" ]; then
  active="$(json_string activeVersion "$STATE_PATH")"
  [ "$active" = "$VERSION" ] || fail "service state activeVersion is '${active}', expected '${VERSION}'"
fi
if [ -n "$settings_hash_before" ]; then
  settings_hash_after="$(checksum_file "$SETTINGS_PATH")"
  [ "$settings_hash_before" = "$settings_hash_after" ] || fail "settings.json changed during migration"
fi
# Preserve existing attachment, session, auth, pairing and usage bridge state untouched.
if [ -f "$SETTINGS_PATH" ]; then
  grep -q '"usageLimitSources"' "$SETTINGS_PATH" 2>/dev/null || true
fi

MUTATED=0
echo "Migrated T3 Code to the Factory Droid patch release t3@${VERSION}."
echo "  Home: ${T3CODE_HOME}"
echo "  Release mirror: ${BASE_URL}"
echo "  Previous runtime backup: ${BACKUP_DIR}"
echo "  Service: t3code.service (native boot service, config and data preserved)"
