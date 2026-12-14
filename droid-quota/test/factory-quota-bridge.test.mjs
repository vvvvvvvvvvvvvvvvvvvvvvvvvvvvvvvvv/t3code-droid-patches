import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createQuotaService,
  decryptFactoryLogin,
  parseFactoryLimits,
} from "../factory-quota-bridge.mjs";

const ACCOUNT = {
  id: "factory:test:org:user",
  label: "\u200B",
  providerInstanceId: "acpRegistry_factory_droid",
};
const WINDOW_SPECS = [
  ["fiveHour", "session", "5h"],
  ["weekly", "weekly", "Week"],
  ["monthly", "monthly", "Month"],
];

function t3Windows(pool, poolLabel, used) {
  return WINDOW_SPECS.map(([name, kind, shortLabel], index) => ({
    id: `${pool}:${name}`,
    kind,
    label: `${poolLabel} · ${shortLabel}`,
    usedPercent: used[index] ?? 0,
  }));
}

function reading({ standard = [0, 0, 0], core = [0, 0, 0], checkedAt = Date.now() } = {}) {
  return {
    account: ACCOUNT,
    standard: t3Windows("standard", "Standard", standard),
    core: t3Windows("core", "Core", core),
    coreHasConsumption: core.some((value) => value > 0),
    credential: { accountId: ACCOUNT.id },
    checkedAt,
  };
}

function serviceWith(fetcher, options = {}) {
  return createQuotaService({
    fetchQuota: fetcher,
    statePath: null,
    readCredential: async () => ({ accountId: ACCOUNT.id }),
    ...options,
  });
}

const windowIds = (body) => body.accounts[0].windows.map((window) => window.id);

test("decrypts Droid's auth.v2.file format", () => {
  const key = randomBytes(32);
  const iv = randomBytes(16);
  const plaintext = JSON.stringify({ access_token: "token", refresh_token: "refresh" });
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const ciphertext = [iv, tag, data].map((part) => part.toString("base64")).join(":");
  assert.equal(decryptFactoryLogin(ciphertext, key.toString("base64")), plaintext);
});

test("maps compact Standard and Core labels in stable order", () => {
  const now = Date.parse("2026-12-13T00:00:00Z");
  const parsed = parseFactoryLimits(
    {
      limits: {
        standard: {
          fiveHour: { usedPercent: 17, windowEnd: "2026-12-13T03:47:06.130Z" },
          weekly: { usedPercent: 10, windowEnd: "2026-12-18T09:31:48.640Z" },
          monthly: { usedPercent: 3, windowEnd: "2027-01-10T09:31:48.640Z" },
        },
        core: {
          fiveHour: { usedPercent: 0, windowEnd: null },
          weekly: { usedPercent: 0, windowEnd: null },
          monthly: { usedPercent: 0, windowEnd: null },
        },
      },
    },
    { now },
  );
  assert.equal(parsed.coreHasConsumption, false);
  assert.deepEqual(
    parsed.standard.map(({ id, kind, label }) => ({ id, kind, label })),
    [
      { id: "standard:fiveHour", kind: "session", label: "Standard · 5h" },
      { id: "standard:weekly", kind: "weekly", label: "Standard · Week" },
      { id: "standard:monthly", kind: "monthly", label: "Standard · Month" },
    ],
  );
  assert.deepEqual(
    parsed.core.map(({ id, kind, label }) => ({ id, kind, label })),
    [
      { id: "core:fiveHour", kind: "session", label: "Core · 5h" },
      { id: "core:weekly", kind: "weekly", label: "Core · Week" },
      { id: "core:monthly", kind: "monthly", label: "Core · Month" },
    ],
  );
  assert.equal(parsed.standard[0].resetsAt, "2026-12-13T03:47:06.130Z");
  assert.equal(parsed.core[0].resetsAt, undefined);
});

test("treats an expired window as reset when Factory has not zeroed it", () => {
  const now = Date.parse("2026-12-13T00:00:00Z");
  const parsed = parseFactoryLimits(
    {
      limits: {
        standard: {
          fiveHour: { usedPercent: 42, windowEnd: "2026-12-12T23:00:00Z" },
          weekly: { usedPercent: 0, windowEnd: null },
          monthly: { usedPercent: 0, windowEnd: null },
        },
        core: {
          fiveHour: { usedPercent: 0, windowEnd: null },
          weekly: { usedPercent: 0, windowEnd: null },
          monthly: { usedPercent: 0, windowEnd: null },
        },
      },
    },
    { now },
  );
  assert.equal(parsed.standard[0].usedPercent, 0);
  assert.equal(parsed.standard[0].resetsAt, undefined);
});

test("idle: shows all Standard windows and hides Core entirely", async () => {
  const service = serviceWith(async () => reading());
  const result = await service.get();
  assert.equal(result.status, 200);
  assert.deepEqual(windowIds(result.body), [
    "standard:fiveHour",
    "standard:weekly",
    "standard:monthly",
  ]);
  assert.equal(result.body.accounts[0].label, "\u200B");
  assert.equal(result.body.accounts[0].providerInstanceId, "acpRegistry_factory_droid");
  assert.equal(service.status().coreVisible, false);
});

test("active/exhausted: any Core consumption reveals all three Core windows", async () => {
  const service = serviceWith(async () => reading({ core: [100, 0, 0], standard: [100, 0, 0] }));
  const result = await service.get();
  assert.equal(result.status, 200);
  assert.deepEqual(windowIds(result.body), [
    "standard:fiveHour",
    "standard:weekly",
    "standard:monthly",
    "core:fiveHour",
    "core:weekly",
    "core:monthly",
  ]);
  assert.equal(result.body.accounts[0].windows[0].usedPercent, 100);
  assert.equal(service.status().coreVisible, true);
});

test("partial reset: Core stays visible until all three windows are unused", async () => {
  const readings = [
    reading({ core: [10, 5, 1] }),
    reading({ core: [0, 5, 1] }),
    reading({ core: [0, 0, 1] }),
    reading({ core: [0, 0, 0] }),
  ];
  const service = serviceWith(async () => readings.shift());
  for (const expectedCount of [6, 6, 6, 3]) {
    const result = await service.get({ refresh: true });
    assert.equal(result.status, 200);
    assert.equal(result.body.accounts[0].windows.length, expectedCount);
  }
  assert.equal(service.status().coreVisible, false);
});

test("API failure preserves a visible Core snapshot", async () => {
  let fail = false;
  const service = serviceWith(async () => {
    if (fail) throw new Error("offline");
    return reading({ core: [5, 0, 0] });
  });
  const first = await service.get();
  assert.equal(first.body.accounts[0].windows.length, 6);
  fail = true;
  const stale = await service.get({ refresh: true });
  assert.equal(stale.status, 200);
  assert.equal(stale.stale, true);
  assert.equal(stale.body.accounts[0].windows.length, 6);
});

test("does not serve another account's last-known-good data", async () => {
  let fail = false;
  const service = serviceWith(
    async () => {
      if (fail) throw new Error("offline");
      return reading({ core: [5, 0, 0] });
    },
    {
      readCredential: async () => ({
        accountId: fail ? "factory:other:org:user" : ACCOUNT.id,
      }),
    },
  );
  const first = await service.get();
  assert.equal(first.status, 200);
  fail = true;
  const result = await service.get({ refresh: true });
  assert.equal(result.status, 503);
});

test("persists last-known-good across service restarts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory-quota-test-"));
  const statePath = join(directory, "state.json");
  try {
    const first = createQuotaService({
      fetchQuota: async () => reading({ core: [7, 0, 0] }),
      statePath,
      readCredential: async () => ({ accountId: ACCOUNT.id }),
    });
    const good = await first.get({ refresh: true });
    assert.equal(good.body.accounts[0].windows.length, 6);

    const second = createQuotaService({
      fetchQuota: async () => {
        throw new Error("offline");
      },
      statePath,
      readCredential: async () => ({ accountId: ACCOUNT.id }),
    });
    const restored = await second.get({ refresh: true });
    assert.equal(restored.status, 200);
    assert.equal(restored.stale, true);
    assert.equal(restored.body.accounts[0].windows.length, 6);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("incomplete data is unavailable, not zero-filled, and keeps last good data", async () => {
  let readingValue = reading({ core: [5, 0, 0] });
  const service = serviceWith(async () => readingValue);
  const good = await service.get();
  assert.equal(good.body.accounts[0].windows.length, 6);

  readingValue = {
    ...reading({ core: [0, 0, 0] }),
    core: t3Windows("core", "Core", [0, 0]).slice(0, 2),
  };
  const stale = await service.get({ refresh: true });
  assert.equal(stale.status, 200);
  assert.equal(stale.stale, true);
  assert.equal(stale.body.accounts[0].windows.length, 6);
  assert.equal(windowIds(stale.body).includes("core:monthly"), true);
});

test("first-ever incomplete data returns 503 instead of fabricated windows", async () => {
  const service = serviceWith(async () => ({
    ...reading(),
    standard: t3Windows("standard", "Standard", [0, 0]).slice(0, 2),
  }));
  const result = await service.get();
  assert.equal(result.status, 503);
  assert.equal(result.body.error.code, "unavailable");
});

test("returns 503 when there is no reading to serve", async () => {
  const service = serviceWith(async () => {
    throw new Error("offline");
  });
  const result = await service.get();
  assert.equal(result.status, 503);
  assert.equal(result.body.error.code, "unavailable");
});
