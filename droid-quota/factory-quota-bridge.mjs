#!/usr/bin/env node
/**
 * Factory Droid quota bridge for T3 Code.
 *
 * T3 Code 0.1.15 supports custom HTTP quota sources:
 *   GET /usage -> { version: 1, accounts: [{ id, label, providerInstanceId, windows }] }
 *
 * This bridge reads the login Droid already stored under ~/.factory, asks
 * Factory's billing-limits API for the account's rolling quotas, and returns
 * them in T3's contract. It never writes credentials itself. If the access
 * token has expired it invokes Droid's own lightweight `exec --list-tools`
 * path, which uses Droid's WorkOS refresh lock, rotates the token, and writes
 * the refreshed login back to ~/.factory.
 *
 * Authentication reading/decryption is derived from ai-ecoverse/bb-droid
 * (MIT), and the quota semantics from steipete/CodexBar (MIT). See README.md.
 */
import { execFile } from "node:child_process";
import { createDecipheriv } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const VERSION = 1;
const API_BASE = process.env.FACTORY_API_BASE?.replace(/\/+$/, "") || "https://api.factory.ai";
const FACTORY_DIR = process.env.FACTORY_DIR || join(homedir(), ".factory");
const DROID_BIN = process.env.FACTORY_BIN || "droid";
const PROVIDER_INSTANCE_ID =
  process.env.FACTORY_DROID_PROVIDER_INSTANCE_ID || "acpRegistry_factory_droid";
// T3 requires a non-empty, non-whitespace account label and always renders it.
// Use a zero-width space to suppress the account line while keeping the Droid
// icon in the source label managed by configure-t3.mjs. An explicit override is
// available for multi-account setups.
const DEFAULT_ACCOUNT_LABEL = "\u200B";
const ACCOUNT_LABEL = (
  process.env.FACTORY_QUOTA_ACCOUNT_LABEL ??
  process.env.FACTORY_QUOTA_LABEL ??
  ""
).trim();
const HOST = process.env.FACTORY_QUOTA_HOST || "127.0.0.1";
const PORT = Number(process.env.FACTORY_QUOTA_PORT || 18767);
const TTL_MS = Math.max(15, Number(process.env.FACTORY_QUOTA_TTL_SECS || 60)) * 1000;
const MAX_STALE_MS =
  Math.max(TTL_MS / 1000, Number(process.env.FACTORY_QUOTA_MAX_STALE_SECS || 1800)) * 1000;
const FETCH_TIMEOUT_MS = Math.min(
  9000,
  Math.max(2000, Number(process.env.FACTORY_QUOTA_FETCH_TIMEOUT_MS || 8000)),
);
const REFRESH_TIMEOUT_MS = Math.max(
  5000,
  Number(process.env.FACTORY_QUOTA_REFRESH_TIMEOUT_MS || 60000),
);
const CACHE_DIR = process.env.FACTORY_QUOTA_CACHE_DIR || join(homedir(), ".cache");
const REFRESH_LOCK = join(CACHE_DIR, "factory-droid-quota-refresh.lock");
const STATE_PATH =
  process.env.FACTORY_QUOTA_STATE_PATH || join(CACHE_DIR, "factory-droid-quota-state.json");
const DEBUG = process.env.FACTORY_QUOTA_DEBUG === "1";

function log(message, extra) {
  const suffix = extra === undefined ? "" : ` ${JSON.stringify(extra)}`;
  console.log(`${new Date().toISOString()} ${message}${suffix}`);
}

function debug(message, extra) {
  if (DEBUG) log(message, extra);
}

/** The login file Droid selected, decrypted. Never log or return `token`. */
export class FactoryAuthError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "FactoryAuthError";
    this.status = status; // unauthenticated | expired | error
  }
}

export function decryptFactoryLogin(ciphertext, encodedKey) {
  const parts = ciphertext.trim().split(":");
  const key = Buffer.from(encodedKey.trim(), "base64");
  if (parts.length !== 3 || key.length !== 32) {
    throw new Error("Invalid Factory credential format.");
  }
  const [iv, tag, data] = parts.map((part) => Buffer.from(part, "base64"));
  if (iv.length !== 16 || tag.length !== 16) {
    throw new Error("Invalid Factory credential format.");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

async function optionalFile(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function readSecureKey(account) {
  const platform = process.platform;
  try {
    if (platform === "darwin") {
      const { stdout } = await execFileAsync(
        "/usr/bin/security",
        ["find-generic-password", "-s", "Factory CLI", "-a", account, "-w"],
        { timeout: 10_000, maxBuffer: 4096 },
      );
      return stdout.trim();
    }
    if (platform === "linux") {
      const { stdout } = await execFileAsync(
        "/usr/bin/secret-tool",
        ["lookup", "service", "Factory CLI", "account", account],
        { timeout: 10_000, maxBuffer: 4096 },
      );
      return stdout.trim();
    }
  } catch {
    // Never propagate child output or raw credential-store errors.
  }
  throw new FactoryAuthError(
    "error",
    "Factory's credential store is unavailable. Unlock it, or sign in with Droid again.",
  );
}

function parseClaims(accessToken) {
  if (!accessToken || !accessToken.includes(".")) return null;
  try {
    const payload = JSON.parse(
      Buffer.from(accessToken.split(".")[1], "base64url").toString("utf8"),
    );
    return {
      exp: typeof payload.exp === "number" ? payload.exp : null,
      email: typeof payload.email === "string" ? payload.email : null,
      subject: typeof payload.sub === "string" ? payload.sub : null,
      org:
        typeof payload.external_org_id === "string"
          ? payload.external_org_id
          : typeof payload.org_id === "string"
            ? payload.org_id
            : null,
    };
  } catch {
    return null;
  }
}

/**
 * Read Droid's current login. Mirrors Droid's own backend preference: the
 * first existing login file is authoritative; a broken selected login must
 * not silently fall back to an older account.
 */
export async function readFactoryCredential({ apiKey = process.env.FACTORY_API_KEY } = {}) {
  const deployment = await optionalFile(join(FACTORY_DIR, "auth-deployment.json"));
  if (deployment !== null) {
    try {
      const parsed = JSON.parse(deployment);
      if (parsed?.deployment?.kind !== "factory") throw new Error();
    } catch {
      throw new FactoryAuthError(
        "error",
        "Usage collection supports Factory-hosted accounts only.",
      );
    }
  }

  const key = apiKey?.trim();
  if (key) {
    return {
      token: key,
      refreshToken: null,
      email: null,
      organizationId: null,
      accountId: "factory:api-key",
      source: "api-key",
      expiresAt: null,
    };
  }

  const candidates =
    process.platform === "darwin"
      ? [
          ["auth.v2.loginkeychain", "auth-encryption-key-security-cli"],
          ["auth.v2.keyring", "auth-encryption-key"],
          ["auth.v2.file", ""],
        ]
      : [
          ["auth.v2.keyring", "auth-encryption-key"],
          ["auth.v2.file", ""],
        ];

  for (const [file, account] of candidates) {
    const ciphertext = await optionalFile(join(FACTORY_DIR, file));
    if (ciphertext === null) continue;
    try {
      const encodedKey = account
        ? await readSecureKey(account)
        : await optionalFile(join(FACTORY_DIR, "auth.v2.key"));
      if (encodedKey === null) throw new Error("missing key");
      const parsed = JSON.parse(decryptFactoryLogin(ciphertext, encodedKey));
      if (typeof parsed?.access_token !== "string" || parsed.access_token.length === 0) {
        throw new Error("missing access token");
      }
      if (parsed?.whoami?.isOnPrem === true) {
        throw new FactoryAuthError(
          "error",
          "Usage collection supports Factory-hosted accounts only.",
        );
      }
      const claims = parseClaims(parsed.access_token);
      if (claims?.exp && claims.exp * 1000 <= Date.now() + 5_000) {
        throw new FactoryAuthError("expired", "Factory login expired.");
      }
      const accountId = claims?.subject
        ? `factory:${claims.org ?? parsed.active_organization_id ?? "default"}:${claims.subject}`
        : `factory:${claims?.email ?? parsed.active_organization_id ?? "account"}`;
      return {
        token: parsed.access_token,
        refreshToken: typeof parsed.refresh_token === "string" ? parsed.refresh_token : null,
        email: claims?.email ?? null,
        organizationId: parsed.active_organization_id ?? null,
        accountId,
        source: file,
        expiresAt: claims?.exp ? claims.exp * 1000 : null,
      };
    } catch (error) {
      if (error instanceof FactoryAuthError) throw error;
      throw new FactoryAuthError(
        "error",
        "Factory login could not be decrypted. Open Droid to repair the login.",
      );
    }
  }

  throw new FactoryAuthError(
    "unauthenticated",
    "Sign in with Droid or configure a Factory API key.",
  );
}

async function acquireRefreshLock() {
  await mkdir(CACHE_DIR, { recursive: true });
  try {
    const handle = await open(REFRESH_LOCK, "wx", 0o600);
    await handle.writeFile(`${process.pid}\n`);
    await handle.close();
    return true;
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    let stale = false;
    try {
      const info = await stat(REFRESH_LOCK);
      stale = Date.now() - info.mtimeMs > REFRESH_TIMEOUT_MS + 30_000;
    } catch {
      return false;
    }
    if (stale) {
      await unlink(REFRESH_LOCK).catch(() => {});
      return acquireRefreshLock();
    }
    return false;
  }
}

async function releaseRefreshLock() {
  await unlink(REFRESH_LOCK).catch(() => {});
}

/**
 * Ask Droid to refresh its own WorkOS login. `exec --list-tools` initializes
 * authentication and exits without starting a model turn, so it does not
 * consume quota or disturb a running ACP session. Droid's own refresh lock
 * coordinates with any active Droid process.
 */
export async function refreshDroidLogin({ timeoutMs = REFRESH_TIMEOUT_MS } = {}) {
  if (process.env.FACTORY_QUOTA_DISABLE_DROID_REFRESH === "1") {
    throw new FactoryAuthError("expired", "Factory login expired and automatic refresh is disabled.");
  }
  if (!(await acquireRefreshLock())) {
    throw new FactoryAuthError("expired", "Another Factory login refresh is already running.");
  }
  try {
    debug("refreshing Droid login through droid exec --list-tools");
    const { stdout, stderr } = await execFileAsync(
      DROID_BIN,
      ["exec", "--list-tools", "--no-telemetry", "--no-cloud-sync"],
      {
        cwd: CACHE_DIR,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: {
          ...process.env,
          PATH: `${join(process.env.HOME || homedir(), ".local/bin")}:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ""}`,
        },
      },
    );
    debug("Droid login refresh command completed", {
      stdoutBytes: stdout.length,
      stderrBytes: stderr.length,
    });
  } catch (error) {
    log("Droid login refresh failed", { code: error?.code ?? null });
    throw new FactoryAuthError(
      "expired",
      "Factory login expired and Droid could not refresh it. Open Droid to sign in again.",
    );
  } finally {
    await releaseRefreshLock();
  }
}

async function readCredentialAfterRefresh() {
  // Droid may refresh in a process that held its own lock; give a concurrent
  // refresh a moment to land before failing the quota request.
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await readFactoryCredential();
    } catch (error) {
      lastError = error;
      if (!(error instanceof FactoryAuthError) || error.status !== "expired") throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw lastError;
}

async function loadFreshCredential({ forceRefresh = false } = {}) {
  if (forceRefresh) {
    await refreshDroidLogin();
    return readCredentialAfterRefresh();
  }
  try {
    return await readFactoryCredential();
  } catch (error) {
    if (!(error instanceof FactoryAuthError) || error.status !== "expired") throw error;
    await refreshDroidLogin();
    return readCredentialAfterRefresh();
  }
}

function normalizeWindow(pool, name, now) {
  const raw = pool?.[name];
  if (!raw || typeof raw.usedPercent !== "number" || !Number.isFinite(raw.usedPercent)) {
    return null;
  }
  let usedPercent = Math.min(100, Math.max(0, raw.usedPercent));
  let resetsAt = null;
  const secondsRemaining =
    typeof raw.secondsRemaining === "number" && Number.isFinite(raw.secondsRemaining)
      ? raw.secondsRemaining
      : null;
  let windowEnd = null;
  if (typeof raw.windowEnd === "string" && raw.windowEnd.length > 0) {
    const parsed = Date.parse(raw.windowEnd);
    if (Number.isFinite(parsed)) windowEnd = parsed;
  } else if (typeof raw.windowEnd === "number" && Number.isFinite(raw.windowEnd)) {
    windowEnd = raw.windowEnd > 1e12 ? raw.windowEnd : raw.windowEnd * 1000;
  }
  if (windowEnd !== null && windowEnd > now) {
    resetsAt = new Date(windowEnd).toISOString();
  } else if (secondsRemaining !== null && secondsRemaining > 0) {
    resetsAt = new Date(now + secondsRemaining * 1000).toISOString();
  }
  // Mirror CodexBar/Droid web behavior: an expired window that Factory has not
  // zeroed yet is reset, not still spent.
  if (windowEnd !== null && windowEnd <= now && !(secondsRemaining > 0)) {
    usedPercent = 0;
    resetsAt = null;
  }
  return { usedPercent, resetsAt };
}

const WINDOW_SPECS = [
  ["fiveHour", "session", "5h"],
  ["weekly", "weekly", "Week"],
  ["monthly", "monthly", "Month"],
];

export class IncompleteQuotaError extends Error {
  constructor(message) {
    super(message);
    this.name = "IncompleteQuotaError";
  }
}

function readPool(pool, poolId, poolLabel, now) {
  if (!pool || typeof pool !== "object") return null;
  const windows = [];
  for (const [name, kind, shortLabel] of WINDOW_SPECS) {
    const window = normalizeWindow(pool, name, now);
    if (window === null) return null;
    windows.push({
      id: `${poolId}:${name}`,
      kind,
      label: `${poolLabel} · ${shortLabel}`,
      usedPercent: window.usedPercent,
      ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
    });
  }
  return windows;
}

/**
 * Parse Factory's billing payload into the Standard and Core pools. Both pools
 * must report all three windows: a missing window is unavailable data, not an
 * unused 0% window, so we reject the reading and let the service keep the last
 * good snapshot.
 */
export function parseFactoryLimits(value, { now = Date.now() } = {}) {
  const limits = value?.limits;
  if (!limits || typeof limits !== "object") {
    throw new IncompleteQuotaError("Unexpected billing limits response.");
  }
  const standard = readPool(limits.standard, "standard", "Standard", now);
  const core = readPool(limits.core, "core", "Core", now);
  if (standard === null) {
    throw new IncompleteQuotaError("Factory did not report all three Standard quota windows.");
  }
  if (core === null) {
    throw new IncompleteQuotaError("Factory did not report all three Core quota windows.");
  }
  return {
    standard,
    core,
    coreHasConsumption: core.some((window) => window.usedPercent > 0),
  };
}

/** Compatibility helper returning every reported window, ignoring Core visibility. */
export function normalizeFactoryLimits(value, options) {
  const { standard, core } = parseFactoryLimits(value, options);
  return [...standard, ...core];
}

async function factoryRequest(path, credential, { timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const headers = {
    Authorization: `Bearer ${credential.token}`,
    Accept: "application/json",
  };
  if (credential.organizationId) headers["x-factory-org-id"] = credential.organizationId;
  const response = await fetch(`${API_BASE}${path}`, {
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  return response;
}

async function fetchQuotaOnce(credential) {
  const response = await factoryRequest("/api/billing/limits", credential);
  if (response.status === 401) {
    return { kind: "unauthorized" };
  }
  if (response.status === 403) {
    return {
      kind: "error",
      status: 403,
      message: "Factory denied access to billing limits for this account.",
    };
  }
  if (!response.ok) {
    return {
      kind: "error",
      status: response.status,
      message: `Factory billing limits request failed (HTTP ${response.status}).`,
    };
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    return { kind: "error", status: 502, message: "Factory returned an unreadable quota response." };
  }
  try {
    return { kind: "ok", parsed: parseFactoryLimits(payload), credential };
  } catch (error) {
    return {
      kind: "error",
      status: 502,
      message: error instanceof Error ? error.message : "Factory returned an unreadable quota response.",
    };
  }
}

function accountLabelFor() {
  return ACCOUNT_LABEL || DEFAULT_ACCOUNT_LABEL;
}

/** Collect one complete T3 account. Refreshes Droid's login once on 401. */
export async function collectQuota({ forceRefresh = false } = {}) {
  let credential = await loadFreshCredential({ forceRefresh });
  let result = await fetchQuotaOnce(credential);
  if (result.kind === "unauthorized") {
    debug("Factory rejected the access token; asking Droid to refresh");
    await refreshDroidLogin();
    credential = await readFactoryCredential();
    result = await fetchQuotaOnce(credential);
    if (result.kind === "unauthorized") {
      throw new FactoryAuthError(
        "expired",
        "Factory rejected the Droid login even after a refresh. Open Droid to sign in again.",
      );
    }
  }
  if (result.kind === "error") throw new Error(result.message);
  return {
    account: {
      id: credential.accountId,
      label: accountLabelFor(),
      providerInstanceId: PROVIDER_INSTANCE_ID,
    },
    standard: result.parsed.standard,
    core: result.parsed.core,
    coreHasConsumption: result.parsed.coreHasConsumption,
    credential,
    checkedAt: Date.now(),
  };
}

function publicBody(snapshot) {
  return {
    version: VERSION,
    accounts: [snapshot.account],
  };
}

function isT3Window(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.id === "string" &&
    typeof value.kind === "string" &&
    typeof value.label === "string" &&
    typeof value.usedPercent === "number" &&
    Number.isFinite(value.usedPercent) &&
    (value.resetsAt === undefined || typeof value.resetsAt === "string")
  );
}

function isT3Account(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.id === "string" &&
    typeof value.label === "string" &&
    value.label.trim().length > 0 &&
    typeof value.providerInstanceId === "string" &&
    Array.isArray(value.windows) &&
    value.windows.length >= 3 &&
    value.windows.every(isT3Window)
  );
}

function readPersistedState(value) {
  if (
    value === null ||
    typeof value !== "object" ||
    value.version !== 1 ||
    typeof value.accountId !== "string" ||
    !isT3Account(value.lastGood?.account) ||
    typeof value.lastGood?.fetchedAt !== "number" ||
    !Number.isFinite(value.lastGood.fetchedAt)
  ) {
    return null;
  }
  return {
    version: 1,
    accountId: value.accountId,
    lastGood: {
      account: value.lastGood.account,
      fetchedAt: value.lastGood.fetchedAt,
    },
  };
}

async function loadPersistedState(statePath) {
  if (statePath === null) return null;
  try {
    return readPersistedState(JSON.parse(await readFile(statePath, "utf8")));
  } catch (error) {
    if (error?.code !== "ENOENT") {
      log("ignoring unreadable persisted quota state", { message: error?.message ?? "unknown" });
    }
    return null;
  }
}

async function savePersistedState(statePath, state) {
  if (statePath === null) return;
  await mkdir(dirname(statePath), { recursive: true });
  const temporaryPath = `${statePath}.${process.pid}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  await rename(temporaryPath, statePath);
}

function hasCoreWindows(account) {
  return account.windows.some((window) => window.id.startsWith("core:"));
}

export function createQuotaService({
  fetchQuota = collectQuota,
  statePath = STATE_PATH,
  readCredential = readFactoryCredential,
} = {}) {
  let snapshot = null;
  let pending = null;
  let lastError = null;
  let stateLoaded = false;
  let stateLoading = null;

  async function ensureStateLoaded() {
    if (stateLoaded) return;
    if (stateLoading) return stateLoading;
    stateLoading = (async () => {
      const stored = await loadPersistedState(statePath);
      if (stored) {
        snapshot = stored.lastGood;
        // A stale snapshot is only useful for the account it was collected
        // from. If the CLI has since switched accounts, discard it.
        try {
          const credential = await readCredential();
          if (credential.accountId !== stored.accountId) snapshot = null;
        } catch (error) {
          // Expired or temporarily unreadable credentials should not throw
          // away the last good reading. A definite sign-out should.
          if (error instanceof FactoryAuthError && error.status === "unauthenticated") {
            snapshot = null;
          }
        }
      }
      stateLoaded = true;
    })().finally(() => {
      stateLoading = null;
    });
    return stateLoading;
  }

  async function accountMatchesSnapshot(candidate) {
    try {
      const credential = await readCredential();
      return credential.accountId === candidate.account.id;
    } catch (error) {
      return !(error instanceof FactoryAuthError && error.status === "unauthenticated");
    }
  }

  async function refreshInBackground() {
    if (pending) return pending;
    pending = (async () => {
      try {
        const reading = await fetchQuota({ forceRefresh: false });
        if (!Array.isArray(reading.standard) || reading.standard.length !== 3) {
          throw new IncompleteQuotaError("Factory did not report all three Standard quota windows.");
        }
        if (!Array.isArray(reading.core) || reading.core.length !== 3) {
          throw new IncompleteQuotaError("Factory did not report all three Core quota windows.");
        }
        const coreVisible = reading.core.some((window) => window.usedPercent > 0);
        const account = {
          ...reading.account,
          windows: coreVisible
            ? [...reading.standard, ...reading.core]
            : reading.standard,
        };
        snapshot = {
          account,
          fetchedAt: reading.checkedAt,
        };
        lastError = null;
        await savePersistedState(statePath, {
          version: 1,
          accountId: account.id,
          lastGood: snapshot,
        }).catch((error) => {
          log("could not persist last good quota", { message: error?.message ?? "unknown" });
        });
        log("quota refreshed", {
          account: account.id,
          windows: account.windows.length,
          core: coreVisible ? "visible" : "hidden",
        });
        return publicBody(snapshot);
      } catch (error) {
        lastError = {
          at: Date.now(),
          status: error instanceof FactoryAuthError ? error.status : "error",
          message: error instanceof Error ? error.message : "Factory quota could not be read.",
        };
        log("quota refresh failed", { status: lastError.status, message: lastError.message });
        throw error;
      } finally {
        pending = null;
      }
    })();
    return pending;
  }

  return {
    async get({ refresh = false } = {}) {
      await ensureStateLoaded();
      if (!refresh && snapshot && Date.now() - snapshot.fetchedAt < TTL_MS) {
        return { status: 200, body: publicBody(snapshot), stale: false };
      }
      try {
        const body = await refreshInBackground();
        return { status: 200, body, stale: false };
      } catch (error) {
        const age = snapshot ? Date.now() - snapshot.fetchedAt : Infinity;
        if (snapshot && age < MAX_STALE_MS && (await accountMatchesSnapshot(snapshot))) {
          log("serving stale quota snapshot", {
            ageSeconds: Math.round(age / 1000),
            core: hasCoreWindows(snapshot.account) ? "visible" : "hidden",
          });
          return {
            status: 200,
            body: publicBody(snapshot),
            stale: true,
            staleAgeMs: age,
          };
        }
        return {
          status: 503,
          body: {
            error: {
              code: error instanceof FactoryAuthError ? error.status : "unavailable",
              message: error instanceof Error ? error.message : "Factory quota could not be read.",
            },
          },
          stale: false,
        };
      }
    },
    status() {
      return {
        version: VERSION,
        account: snapshot?.account.id ?? null,
        accountLabel: snapshot?.account.label ?? null,
        coreVisible: snapshot ? hasCoreWindows(snapshot.account) : null,
        windows: snapshot?.account.windows.length ?? null,
        cachedAt: snapshot ? new Date(snapshot.fetchedAt).toISOString() : null,
        cacheAgeSeconds: snapshot ? Math.round((Date.now() - snapshot.fetchedAt) / 1000) : null,
        pending: pending !== null,
        lastError,
        providerInstanceId: PROVIDER_INSTANCE_ID,
        ttlSeconds: TTL_MS / 1000,
        maxStaleSeconds: MAX_STALE_MS / 1000,
      };
    },
  };
}

export function createServer(service) {
  return http.createServer(async (request, response) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD" });
      response.end();
      return;
    }
    const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
    if (url.pathname === "/health") {
      const body = JSON.stringify({ ok: true, ...service.status() });
      response.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      response.end(request.method === "HEAD" ? undefined : body);
      return;
    }
    if (url.pathname !== "/usage") {
      response.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: "not found" }));
      return;
    }
    try {
      const result = await service.get({ refresh: url.searchParams.get("refresh") === "1" });
      const body = JSON.stringify(result.body);
      const headers = {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      };
      if (result.body?.accounts?.[0]) {
        headers["X-Factory-Quota-Core"] = hasCoreWindows(result.body.accounts[0])
          ? "visible"
          : "hidden";
      }
      if (result.stale) {
        headers["X-Factory-Quota-Stale"] = "1";
        headers["X-Factory-Quota-Age"] = String(Math.round((result.staleAgeMs ?? 0) / 1000));
      }
      response.writeHead(result.status, headers);
      response.end(request.method === "HEAD" ? undefined : body);
    } catch (error) {
      log("request failed", { message: error instanceof Error ? error.message : String(error) });
      response.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: "internal error" }));
    }
  });
}

async function main() {
  const service = createQuotaService();
  const server = createServer(service);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(PORT, HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
  log("Factory Droid quota bridge listening", {
    url: `http://${HOST}:${PORT}/usage`,
    factoryDir: FACTORY_DIR,
    providerInstanceId: PROVIDER_INSTANCE_ID,
  });
  try {
    await service.get({ refresh: true });
  } catch {
    // The HTTP response already carries the failure; T3 retries on its poll.
  }
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    log("failed to start", { message: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  });
}
