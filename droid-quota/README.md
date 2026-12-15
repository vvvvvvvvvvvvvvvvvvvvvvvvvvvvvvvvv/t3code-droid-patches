<img src="assets/icon.svg" width="64" height="64" alt="">

# Factory Droid quota for T3 Code

Shows Factory **Standard** and **Droid Core** 5-hour, weekly, and monthly quota
windows inside T3 Code's native **Usage → Limits** page, using the Droid login
T3 Code already uses.

No T3 Code source patches and no client rebuilds. The integration is a small
local HTTP service implementing T3 Code's
[HTTP quota source contract](https://t3.codes/docs/usage#connect-an-http-quota-source).

Verified against:

- T3 Code **0.1.16** (HTTP quota sources present; also validated on `0.1.15`)
- Factory Droid CLI **1.33.0**
- Node **24**
- Linux, Droid's `auth.v2.file` + `auth.v2.key` credential backend
- T3 Code iOS **2.5.0** (source visible in mobile Usage → Limits)

## What it shows

For the signed-in Factory account:

| Window | Kind | Label |
| --- | --- | --- |
| Standard 5-hour | `session` | `Standard · 5h` |
| Standard weekly | `weekly` | `Standard · Week` |
| Standard monthly | `monthly` | `Standard · Month` |
| Core 5-hour | `session` | `Core · 5h` |
| Core weekly | `weekly` | `Core · Week` |
| Core monthly | `monthly` | `Core · Month` |

Each window uses Factory's reported `usedPercent` and `windowEnd`. T3 renders
the remaining percentage and reset time. Unstarted Core windows intentionally
have no reset time, matching Factory.

The three Standard windows are always returned. The Core group is omitted only
when all three Core windows report 0% used. As soon as any Core window has
consumption, all three Core rows appear; they stay together through individual
window resets until every Core window is unused again.

The account is bound to the existing Droid provider instance
`acpRegistry_factory_droid`, so T3 can also use it on an associated thread's
details card where the installed client supports that. T3 0.1.16 and 0.1.15
reject empty and whitespace-only account labels but always render the account
line. The bridge supplies a zero-width account label so that line stays
visually empty, while the Droid marker lives in the source heading
(`🤖 Factory Droid`, configured by `configure-t3.mjs`). The stable account id
still preserves account identity and pooling. T3's HTTP quota schema has no
icon URL field, so the actual Factory Droid SVG cannot be shown without a T3
client change.

## How it works

```text
Droid ACP / CLI ──▶ ~/.factory/auth.v2.file (encrypted)
                              │
                     read-only decrypt
                              ▼
T3 Code ── GET /usage ──▶ factory-quota-bridge ──▶ api.factory.ai/api/billing/limits
   ▲                            │
   └──── version: 1 JSON ───────┘
```

- **Authentication is read, not duplicated.** The bridge decrypts the same
  `auth.v2.file` (`AES-256-GCM` with `auth.v2.key`) that Droid uses. It also
  understands Droid's Linux/macOS keyring backends and the optional
  `FACTORY_API_KEY` fallback.
- **Token renewal is delegated to Droid.** When the access token is expired,
  or Factory returns `401`, the bridge runs:
  `droid exec --list-tools --no-telemetry --no-cloud-sync`.
  That initializes Droid's normal WorkOS refresh path, which takes Droid's own
  refresh lock and atomically writes the rotated login back to `~/.factory`.
  It does not start a model turn or spend quota, and it does not touch active
  ACP sessions.
- **Caching and recovery.** Successful readings are cached for 60 seconds.
  Concurrent requests are coalesced. The last good reading is also written to
  `~/.cache/factory-droid-quota-state.json`, so a bridge restart during an API
  outage can still serve known values. On failure, the last good reading is
  served for up to 30 minutes with `X-Factory-Quota-Stale: 1`; after that T3
  shows the source error.
- **Unavailable is not unused.** A reading missing any Standard or Core window
  is rejected rather than zero-filled. The bridge keeps the previous snapshot
  (and its Core visibility) on transient failures; a cold failure returns 503
  so T3 shows the source error instead of fake 0% quotas.
- **No credential writes.** The bridge never writes or rotates Droid's
  credentials itself. The only writer is Droid's own refresh command.
- **Loopback only.** Binds `127.0.0.1:18767` by default. No token is exposed
  to T3 (the source uses an empty management key).

### Reused work

- [`ai-ecoverse/bb-droid`](https://github.com/ai-ecoverse/bb-droid) (MIT):
  credential candidate order, AES-256-GCM decryption, hosted-account checks,
  `/api/billing/limits` collection, Standard/Core normalization.
- [`steipete/CodexBar`](https://github.com/steipete/CodexBar) (MIT): Factory
  quota window semantics and stale-window handling.
- [`Blade096/t3-antigravity-quota`](https://github.com/Blade096/t3-antigravity-quota)
  (MIT): the small local-bridge pattern for T3 HTTP quota sources.

## Install

```bash
./install.sh
node configure-t3.mjs install
```

`install.sh` copies the bridge to
`${XDG_DATA_HOME:-~/.local/share}/factory-droid-quota/factory-quota-bridge.mjs`,
renders the service unit with the resolved `node` executable and destination,
and enables it. Set `FACTORY_QUOTA_NODE_BIN` to select a specific Node binary.
The unit and settings live under `${XDG_CONFIG_HOME:-~/.config}` and
`${T3CODE_HOME:-~/.t3}` respectively.

The T3 source is:

- URL: `http://127.0.0.1:18767/usage`
- Label: `🤖 Factory Droid`
- Bearer token: empty

You can also add it in **Settings → Providers → Usage providers → Add HTTP
source**. `configure-t3.mjs` writes the same settings entry and leaves a
one-time backup at `~/.t3/userdata/settings.json.bak-factory-droid-quota`.

Open **Usage → Limits** (`mod+u`, then `L`) or reload T3 Code. T3 also refreshes
the source on its provider health interval.

## Verify

```bash
curl -s http://127.0.0.1:18767/usage | python3 -m json.tool
curl -s http://127.0.0.1:18767/health | python3 -m json.tool
systemctl --user status factory-droid-quota.service --no-pager
journalctl --user -u factory-droid-quota.service -n 50 --no-pager
```

Compare `/usage` against Factory's API directly:

```bash
# Uses the same decrypted Droid login, prints only quota fields.
node -e "import('./factory-quota-bridge.mjs').then(async m => { const r = await m.collectQuota(); console.log(JSON.stringify({ standard: r.standard, core: r.core, coreUsed: r.coreHasConsumption }, null, 2)) })"
```

Run the offline tests:

```bash
node --test test/*.test.mjs
```

## Configuration

Set variables in `~/.config/factory-droid-quota.env`, then
`systemctl --user restart factory-droid-quota.service`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `FACTORY_QUOTA_PORT` | `18767` | Bridge port |
| `FACTORY_QUOTA_HOST` | `127.0.0.1` | Bind address |
| `FACTORY_QUOTA_TTL_SECS` | `60` | Fresh cache lifetime |
| `FACTORY_QUOTA_MAX_STALE_SECS` | `1800` | Serve stale after failed refreshes |
| `FACTORY_DROID_PROVIDER_INSTANCE_ID` | `acpRegistry_factory_droid` | T3 provider instance to bind to |
| `FACTORY_QUOTA_ACCOUNT_LABEL` | zero-width space | Account line; set to a visible label for multi-account use |
| `FACTORY_QUOTA_LABEL` | unset | Legacy fallback for `FACTORY_QUOTA_ACCOUNT_LABEL` |
| `FACTORY_QUOTA_SOURCE_LABEL` | `🤖 Factory Droid` | T3 source heading; used by `configure-t3.mjs` |
| `FACTORY_QUOTA_STATE_PATH` | `~/.cache/factory-droid-quota-state.json` | Persisted last-good snapshot |
| `FACTORY_DIR` | `~/.factory` | Droid credential directory |
| `FACTORY_BIN` | `droid` | Droid executable used only for login refresh |
| `FACTORY_API_KEY` | unset | Optional fallback when no Droid login exists |
| `FACTORY_QUOTA_DISABLE_DROID_REFRESH` | `0` | Set to `1` to never spawn Droid |
| `FACTORY_QUOTA_DEBUG` | `0` | Verbose refresh logging (never logs tokens) |

## Maintenance

- **Droid login:** normal Droid use keeps it fresh. If the bridge logs
  `Factory login expired and Droid could not refresh it`, open `droid` once and
  sign in again; no bridge change is needed.
- **T3 update:** re-run `./install.sh` after moving the checkout, and re-check
  that `usageLimitSources` still exists in the installed T3 version.
- **Logs:** `journalctl --user -u factory-droid-quota.service`.
- **Last good data:** `~/.cache/factory-droid-quota-state.json` is safe to
  delete while the service is stopped; it will be recreated.
- **Port conflict:** change `FACTORY_QUOTA_PORT` and the T3 source URL.

## Remove

```bash
./uninstall.sh
```

This stops and removes the service, removes the installed bridge, and deletes
the `factory-droid` entry from T3's `usageLimitSources` settings. You can also
remove the source manually in **Settings → Providers → Usage providers** and
stop the service with:

```bash
systemctl --user disable --now factory-droid-quota.service
```

## Limitations

- Factory-hosted accounts only. Customer-hosted/on-prem deployments and legacy
  billing formats are not supported. All three Standard and all three Core
  windows must be present; partial billing formats are treated as unavailable.
- Core is hidden while all three Core windows are unused. A 0% Core row is
  never shown alone; the group appears together when any Core window is used.
- T3's HTTP source schema has no icon URL or hidden-label field. The `🤖`
  source heading provides the Droid marker, and the zero-width account label
  keeps the account line visually empty; the exact Factory Droid SVG would
  require a T3 client change.
- Shows the account pools Factory exposes (`standard`, `core`), not per-model
  or per-thread context usage.
- Prepaid/extra usage balances are not expressed as percentages because Factory
  does not publish an allowance for them.
- Token renewal requires the `droid` binary on the T3 host. The bridge does not
  implement WorkOS refresh itself, by design.
- T3's own polling interval controls how often values update; the bridge's
  60-second cache is a floor, not a background poller.
- T3's iOS/Android **Subscription usage** home-screen widget is documented for
  Codex and Claude only. Custom HTTP sources appear in the mobile Usage →
  Limits view on clients that support the HTTP source contract; the widget is
  a client limitation, not a bridge issue.
