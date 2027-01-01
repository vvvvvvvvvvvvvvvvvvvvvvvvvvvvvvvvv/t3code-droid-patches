<img src="assets/icon.svg" width="64" height="64" alt="">

# t3code-droid-patches

A small, self-maintaining distribution of server-side patches for T3 Code that
make official Linux server builds work better with stock **Factory Droid**, while
remaining compatible with official T3 desktop, web, iOS, and Android clients.

It is not a fork. Upstream T3 Code is fetched by tag, independent Git patches are
applied with `git apply --3way`, behavioral regression tests run before and after
each patch, and the upstream Linux x64 CLI archive pipeline is reused unchanged.
GitHub Actions tracks new stable and nightly upstream releases, skips patches
that upstream has already fixed, tests, packages, smoke-tests, and publishes the
result to this repository's releases.

## What is included

| Patch | Upstream issue | Behavior |
| --- | --- | --- |
| `0001-droid-background-continuation` | `#33186`, `#33194` | Continues a Droid turn when a background `Task` or `Execute` command finishes after `end_turn`, including post-settle replies, Task cards, and context-meter updates. |
| `0002-droid-reasoning-effort-discovery` | `#55694` | Reads Droid's per-model `_meta.factory.supportedReasoningEfforts` and `defaultReasoningEffort` from model metadata and selector choices. |
| `0003-droid-skill-classification` | `#27108` | Exposes Droid's unprefixed advertised skills in the `$` picker and rewrites a leading `$skill` mention to Droid's native `/skill` command, with normalized runtime command catalogs. |
| `0004-droid-inline-html-artifacts` | `#38551` | Projects Droid `html_render` calls inline, including `{text: <json>}` result envelopes, `_meta.factory` MCP identity, and unnamed calls tied to thread-published pages. |
| `0005-droid-usage-telemetry` | `#48268`, `#32083` | Reads Droid local session history (`$FACTORY_HOME/sessions`, default `~/.factory`) for tokens, per-model usage, reasoning tokens, and Factory credits (`reportedCredits`), with context usage verified from ACP `usage_update`. |
| `0006-droid-update-safety` | distribution | Keeps patched servers on this patch mirror, discovers releases through the mirror's channel feed, verifies the packaged marker and release manifest, replaces cached stock runtimes, orders same-upstream-version `+droid.<n>` revisions, and refuses a stock T3 release URL. |
| `0007-presence-aware-notifications` | notifications | Centralizes server-side notification delay policy from common web/desktop presence signals, preserves immediate Live Activities, cancels acknowledged/resolved/superseded alerts, deduplicates and batches due alerts, suppresses parent-managed subagent noise unless human action is needed, persists schedules across restarts, and forces delivery only through relays that advertise alert-scheduling support (falling back safely on older relays). |

All behavior changes are server-side or in the bundled web client; stock Droid
and official T3 clients keep speaking the same protocols. Patch `0007` adds an
additive relay capability/alert endpoint; until the relay deployment advertises
`capabilities.alertScheduling`, patched servers keep the existing immediate
notification behavior. The optional Factory
quota HTTP bridge for **Usage → Limits** is maintained separately at
[`t3-droid-quota`](https://github.com/vvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvv/t3-droid-quota).
It is independent and optional; the migration script preserves an existing
quota source/service configuration.

## One-time migration

Requirements: Linux x64, `systemd --user`, `curl` or `wget`, `tar`, and
`sha256sum` or `shasum`. Node.js is not required on the server: the archive
contains the single executable `t3`, the bundled web client, runtime node
modules, resource monitor, and `libatomic`.

Migrate an existing stock T3 Code installation in one step (restarting the
service interrupts running threads, so run this when convenient):

```bash
git clone https://github.com/vvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvv/t3code-droid-patches
cd t3code-droid-patches
./install.sh --home "$HOME/.t3"
```

Or run the standalone migration script directly:

```bash
curl -fsSL https://raw.githubusercontent.com/vvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvv/t3code-droid-patches/main/scripts/install.sh \
  | sh -s -- --home "$HOME/.t3"
```

Options:

- `--dry-run` downloads the release, verifies checksums/marker and runs the
  database preflight, without stopping or changing the service.
- `--version <version>` installs a specific patched release (defaults to the
  latest patched release for the installed upstream version, falling back to the
  stable channel feed).
- `--base-url <url>` uses a different release mirror. The mirror is written to
  `$T3CODE_HOME/service.env` as `T3CODE_RELEASE_BASE_URL`.

The migration uses T3 Code's own pinned runtime layout, boot service, preflight,
and self-updater. It:

1. Downloads `v<version>/droid-patch-manifest.json`, `SHA256SUMS`, and
   `t3-<version>-linux-x64.tar.gz`; verifies checksum, archive marker, and
   database preflight.
2. Backs up the previous `t3code.service` unit, `service-state.json`,
   `service.env`, launcher, and any same-version runtime under
   `$T3CODE_HOME/runtime/migration-backups/`.
3. Stops the service, installs the runtime under
   `$T3CODE_HOME/runtime/versions/<version>`, adds the mirror URL to
   `service.env`, points the service at the new runtime, and verifies
   `server-runtime.json`, service state, unit, and HTTP health.
4. Leaves `userdata/statev2.sqlite`, sessions, attachments, settings (including
   `usageLimitSources`), secrets, pairing/auth state, and the quota bridge unit
   untouched. On failure it restores the previous files and restarts the old
   service.

A migrated installation continues to use the native T3 self-updater/`t3 update`
against the patch mirror. Tested scenarios include migration from a stock-style
home, failed-release preservation, a subsequent native service update, and
same-upstream-version patch revision updates.

## Releases, versions, and updates

Each release has:

- Tag `v<version>` (for example `v0.1.16`). The first release for an upstream
  version uses the plain upstream version; a later patch revision for the same
  upstream version is published as `v<upstreamVersion>+droid.<revision>` so the
  native service version ordering can update it safely.
- Assets at
  `https://github.com/vvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvv/t3code-droid-patches/releases/download/v<version>/`:
  - `t3-<version>-linux-x64.tar.gz`
  - `SHA256SUMS`
  - `droid-patch-manifest.json` (also duplicated as `manifest.json`)
- A manifest recording upstream tag/commit, channel, patch revision and hash,
  release base URL, applied/skipped patch IDs, per-patch SHA-256/base commit, and
  archive name/size/SHA-256.
- A channel feed entry under the rolling `droid-patch-feed` release:
  `droid-patch-feed/stable.json` or `droid-patch-feed/nightly.json`.

Update behavior:

- `t3 update` on a patched server discovers the latest release from the mirror's
  channel feed. Missing releases fail without falling back to upstream GitHub.
- A cached runtime is reused only when its marker matches the published manifest;
  an unmarked/stock cached runtime or a stale marker is replaced.
- A stock `https://github.com/pingdotgg/t3code/releases/download` base URL is
  refused with a clear error.
- Official T3 clients compare version cores and ignore `+droid.<n>` build
  metadata, so a `0.1.16+droid.2` server is still compatible with a `0.1.16`
  client. An official client's server-update request names a plain version such
  as `0.1.16`; the patched server downloads the canonical `v0.1.16` release from
  this mirror (or fails safely if that patched release does not exist yet). It
  never installs a stock server on a patched installation.
- Nightly versions retain `-nightly.YYYYMMDD.N` and may also carry
  `+droid.<n>`; channel detection ignores build metadata.

## Quota bridge and Factory telemetry

- Tokens, per-model usage, and context telemetry are provided by patch `0005`
  in T3's Usage pages and history. Factory credits are retained on usage records
  and aggregated buckets as `reportedCredits` for API/telemetry consumers.
- Factory Standard/Core 5-hour, weekly, and monthly limits are served by the
  optional standalone [`t3-droid-quota`](https://github.com/vvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvv/t3-droid-quota)
  HTTP bridge. See that repository's README for installation and configuration.
  The bridge reads the existing Droid login read-only and delegates refresh to
  stock `droid`; it is independent of T3 upgrades and existing settings survive
  migration untouched.

## Repository layout

- `patches/index.json` — patch catalog: file, base tag/commit, issues, summary,
  behavioral test files, `alwaysApply` for the distribution patch, and optional
  `fallbackFiles` variants selected by three-way applicability when upstream
  layouts differ across tracks.
- `patches/*.patch` — independent Git patches against upstream `v0.1.18`
  (`54edf6af83e72fefa86c2977afdd762b9075101c`), with optional `*.nightly.patch`
  variants for the nightly layout.
- `tests/upstream/` — behavioral regression tests copied into the upstream tree;
  `tests/upstream-focused.json` — upstream suites run after patching.
- `scripts/prepare-upstream.mjs` — fetches the target tag and all patch base
  commits needed by three-way apply.
- `scripts/apply-and-test.mjs` — runs behavioral tests on stock upstream first
  (skipping patches upstream already fixed), applies patches with `git apply
  --3way` (choosing applicable `fallbackFiles` variants when needed), runs
  post-apply tests and focused upstream suites, and writes the patch result
  manifest fragment. `--apply-only --expect-manifest` reapplies the prepared
  patch plan without repeating the stock behavioral checks.
- `scripts/build-release.mjs` — aligns package versions, reads public T3 Connect
  configuration from `.env.example`, builds web/server, resource monitor, CLI
  SEA executable, injects the release marker, invokes upstream
  `scripts/build-cli-archive.ts`, and writes the manifest and checksums.
- `scripts/smoke-packaged-runtime.mjs` — extracts the published archive, checks
  layout/marker/Connect identifiers, runs `--version` and `__service-launcher`,
  starts the packaged server with an empty environment, and verifies HTTP.
- `scripts/validate-packaged-update.mjs` — exercises packaged update discovery,
  stock cached runtime replacement, same-version `+droid` revisions, official
  plain-version requests, missing releases, and stock URL refusal.
- `scripts/validate-migration.mjs` — validates migration with an isolated fake
  user systemd unit, preserving settings/attachments/secrets/sessions/port,
  failed-update preservation, a subsequent native service update, and rollback
  after a service-start failure.
- `scripts/plan-releases.mjs`, `scripts/build-feed.mjs`, `scripts/reconcile-feed.mjs`,
  `scripts/lib/release.mjs`, `scripts/lib/github.mjs` — release selection,
  dedupe/version planning, manifest fetch failure handling, collision detection,
  monotonic channel feed updates, and feed repair.
- `scripts/install.sh` — standalone one-time migration script.
- `.github/workflows/validate.yml` — patch-repository script tests and an
  isolated upstream apply/test run.
- `.github/workflows/full-validation.yml` — reusable full upstream validation:
  prepares the patched tree once, then runs upstream quality checks, package
  tests, 2 web shards, and 8 server shards. Also manually dispatchable.
- `.github/workflows/release.yml` — stable + nightly upstream tracking, full
  upstream validation gating, build, smoke, update/migration validation,
  staged publication, public verification, and feed update. Failed jobs cancel
  the rest of the workflow run, and scheduled runs pause after a failed release
  run on the same commit until a fix lands or a manual dispatch retries.

## Build and validate locally

```bash
# Fetch v0.1.16 and its patch base commits
node scripts/prepare-upstream.mjs --directory /tmp/t3-upstream --tag v0.1.16

# Install upstream dependencies with Vite+ (Node 26.15.1 as required by upstream)
cd /tmp/t3-upstream
vp install --filter=t3... --filter=@t3tools/web... --filter=@t3tools/scripts...
cd -

# Stock behavioral skip checks, three-way apply, behavioral + focused suites
node scripts/apply-and-test.mjs --upstream /tmp/t3-upstream --tag v0.1.16 \
  --output /tmp/manifest-partial.json

# Build the Linux x64 archive, manifest, SHA256SUMS
node scripts/build-release.mjs --upstream /tmp/t3-upstream \
  --version 0.1.16 --upstream-version 0.1.16 --upstream-tag v0.1.16 \
  --manifest /tmp/manifest-partial.json --output-dir /tmp/release

# Packaged runtime smoke
node scripts/smoke-packaged-runtime.mjs \
  --archive /tmp/release/t3-0.1.16-linux-x64.tar.gz \
  --expect-version 0.1.16 --manifest /tmp/release/droid-patch-manifest.json \
  --connect-env /tmp/t3-upstream/.env.example

# Packaged native update safety (optionally with --current-archive for a full update)
node scripts/validate-packaged-update.mjs \
  --archive /tmp/release/t3-0.1.16-linux-x64.tar.gz \
  --manifest /tmp/release/droid-patch-manifest.json

# Isolated one-time migration (optionally --next-archive/--next-manifest)
node scripts/validate-migration.mjs \
  --archive /tmp/release/t3-0.1.16-linux-x64.tar.gz \
  --manifest /tmp/release/droid-patch-manifest.json
```

Script tests run without upstream build tools:

```bash
node --test scripts/test/*.test.mjs
sh -n scripts/install.sh
```

## GitHub Actions

- **Validate** (`.github/workflows/validate.yml`): on push/PR/manual runs script
  tests, shell syntax, and the full apply/test suite against the latest stable
  and nightly upstream tags.
- **Release** (`.github/workflows/release.yml`): runs every 30 minutes and on
  manual dispatch. For each requested channel it resolves the newest upstream
  stable/nightly tag, resolves its commit, computes the patch hash/revision from
  the repository (`PATCH_REVISION` env or commits touching `patches/`,
  `tests/upstream/`, `scripts/`), and checks this repository's releases.
  - Already-published upstream commit + patch state is skipped without a build.
  - A changed patch state for the same upstream version becomes `+droid.<rev>`.
  - A conflicting existing tag with different patch content fails the job.
  - When a build is needed, a reusable full-validation workflow prepares the
    patched tree once and gates release on upstream quality checks, package
    tests, 2 web shards, and 8 server shards.
  - Build runs on Ubuntu 22.04 against the prepared patch manifest: archive
    build, upstream and patched smoke tests, update safety validation, and
    migration validation. Only after all validation and build jobs pass does the
    publish job upload the release as a draft, verify uploaded assets and
    metadata, make it public, verify public metadata, and advance the channel
    feed monotonically as its final step.
  - A separate feed-reconciliation job repairs a missing, stale, or malformed
    channel feed on skipped builds without rebuilding.
  - Failed validation or build jobs cancel the rest of the run, and scheduled
    release runs pause when a run on the same commit failed or was cancelled;
    push a fix or dispatch manually to retry.

Manual dispatches:

```bash
gh workflow run release.yml -f upstream_tag=v0.1.16
gh workflow run release.yml -f channel=nightly
gh workflow run release.yml -f upstream_tag=v0.1.16 -f channel=stable
# Full validation only (no build or publish)
gh workflow run full-validation.yml -f upstream_tag=v0.1.17-nightly.20261215.6275
```

## Exceptional patch maintenance

Normal upstream updates require no patch edits:

- If upstream fixed a behavior, its behavioral regression test passes on stock
  upstream and the patch is skipped; the manifest records it under
  `skippedPatches`. After verifying the fix on released upstream builds, delete
  the patch and its test from the catalog.
- If an upstream change breaks a patch context or a test, the release workflow
  fails before publishing. To repair:

  1. Prepare the target upstream checkout with
     `node scripts/prepare-upstream.mjs --directory /tmp/t3-fix --tag <tag>`.
  2. Apply all earlier patches (`git apply --3way patches/0001...` etc.) and
     commit them temporarily in the scratch checkout.
  3. Apply the failing patch, edit source/tests, run the behavioral and focused
     suites, and export only that patch with `git diff HEAD -- <patch files>
     > patches/<id>.patch`. Update `patches/index.json` if test paths change.
  4. Run `node scripts/apply-and-test.mjs` against the current stable tag and the
     next nightly; commit the patch/test change to `main`.
  5. Let the scheduled workflow publish the same upstream version under a new
     `+droid.<revision>` tag, or dispatch it manually.

Because the release workflow applies patches with `--3way` using commits fetched
from upstream and never rewrites a previous patch's published release, history
on `main` remains the single source of truth for the patch set.

## Safety notes

- The distribution is for Linux x64 only; it reuses upstream's Linux archive and
  bundled `libatomic`. macOS/iOS/Windows official clients continue to connect to
  it as before.
- Never point a patched installation at a stock T3 release feed/URL. The patched
  server refuses it; a stock server has no marker and keeps upstream behavior.
- Do not delete the `droid-patch-feed` release; patched servers read its channel
  JSON files for `t3 update` discovery.
- Failed builds, conflicts, regressions, and failed validation never publish
  assets or advance the channel feed; failed migrations roll back and existing
  installations remain operational.
