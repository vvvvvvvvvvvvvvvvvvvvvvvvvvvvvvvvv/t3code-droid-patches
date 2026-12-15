import assert from "node:assert/strict";
import test from "node:test";

import {
  buildFeedEntry,
  compareReleaseVersions,
  decideReleasePlan,
  selectUpstreamTargets,
  shouldUpdateFeed,
  validateReleaseVersion,
  validateUpstreamTag,
} from "../lib/release.mjs";

const manifest = (overrides = {}) => ({
  schemaVersion: 1,
  name: "t3code-droid-patches",
  version: "0.1.16",
  upstreamVersion: "0.1.16",
  upstreamTag: "v0.1.16",
  upstreamCommit: "commit-a",
  channel: "stable",
  patchRevision: 1,
  patchHash: "hash-1",
  releaseBaseUrl: "https://github.com/example/t3code-droid-patches/releases/download",
  appliedPatches: ["0006-droid-update-safety"],
  skippedPatches: [],
  ...overrides,
});

const release = (tag, entry = manifest(), assetNames) => ({
  tag,
  assets:
    assetNames ??
    [
      "droid-patch-manifest.json",
      "manifest.json",
      "SHA256SUMS",
      `t3-${entry?.version ?? tag.slice(1)}-linux-x64.tar.gz`,
    ],
  manifest: entry,
});

test("selects newest stable and nightly upstream releases", () => {
  const releases = [
    { tag_name: "v0.1.17-nightly.20261214.6214", draft: false },
    { tag_name: "v0.1.16-preview.20261201.1", draft: false },
    { tag_name: "v0.1.16", draft: false },
    { tag_name: "v0.1.15", draft: false },
  ];
  assert.deepEqual(selectUpstreamTargets(releases, ["stable", "nightly"]), [
    { channel: "stable", upstreamTag: "v0.1.16" },
    { channel: "nightly", upstreamTag: "v0.1.17-nightly.20261214.6214" },
  ]);
  assert.deepEqual(selectUpstreamTargets([{ tag_name: "v0.1.16", draft: true }], ["stable"]), []);
});

test("orders droid patch revisions above the canonical release", () => {
  assert.equal(compareReleaseVersions("0.1.16+droid.2", "0.1.16"), 1);
  assert.equal(compareReleaseVersions("0.1.16+droid.2", "0.1.16+droid.10"), -1);
  assert.equal(compareReleaseVersions("0.1.16", "0.1.15+droid.99"), 1);
  assert.equal(compareReleaseVersions("0.1.17-nightly.20261214.6214", "0.1.17-nightly.20261213.1"), 1);
  assert.equal(shouldUpdateFeed(undefined, "0.1.16"), true);
  assert.equal(shouldUpdateFeed("0.1.16", "0.1.16+droid.2"), true);
  assert.equal(shouldUpdateFeed("0.1.16+droid.2", "0.1.16"), false);
  assert.equal(shouldUpdateFeed("0.1.16+droid.2", "0.1.16+droid.2"), false);
});

test("first release for an upstream version uses the canonical tag", () => {
  const plan = decideReleasePlan({
    upstreamVersion: "0.1.16",
    upstreamCommit: "commit-a",
    patchRevision: 1,
    patchHash: "hash-1",
    releases: [],
  });
  assert.deepEqual(
    { action: plan.action, version: plan.version, releaseTag: plan.releaseTag },
    { action: "build", version: "0.1.16", releaseTag: "v0.1.16" },
  );
});

test("deduplicates a published upstream commit and patch state", () => {
  const existing = release("v0.1.16", manifest());
  const plan = decideReleasePlan({
    upstreamVersion: "0.1.16",
    upstreamCommit: "commit-a",
    patchRevision: 1,
    patchHash: "hash-1",
    releases: [existing],
  });
  assert.equal(plan.action, "skip");
  assert.equal(plan.version, "0.1.16");

  const changed = decideReleasePlan({
    upstreamVersion: "0.1.16",
    upstreamCommit: "commit-a",
    patchRevision: 2,
    patchHash: "hash-2",
    releases: [existing],
  });
  assert.equal(changed.action, "build");
  assert.equal(changed.version, "0.1.16+droid.2");
  assert.equal(changed.releaseTag, "v0.1.16+droid.2");
});

test("publishes same-upstream-version patch revisions as +droid.N", () => {
  const first = release("v0.1.16", manifest());
  const second = release(
    "v0.1.16+droid.2",
    manifest({ version: "0.1.16+droid.2", patchRevision: 2, patchHash: "hash-2" }),
  );
  const skip = decideReleasePlan({
    upstreamVersion: "0.1.16",
    upstreamCommit: "commit-a",
    patchRevision: 2,
    patchHash: "hash-2",
    releases: [second, first],
  });
  assert.equal(skip.action, "skip");
  assert.equal(skip.version, "0.1.16+droid.2");

  const next = decideReleasePlan({
    upstreamVersion: "0.1.16",
    upstreamCommit: "commit-a",
    patchRevision: 3,
    patchHash: "hash-3",
    releases: [first, second],
  });
  assert.equal(next.action, "build");
  assert.equal(next.version, "0.1.16+droid.3");
});

test("repairs incomplete assets and rejects overwriting conflicting content", () => {
  const incomplete = release("v0.1.16", manifest(), ["droid-patch-manifest.json"]);
  const repair = decideReleasePlan({
    upstreamVersion: "0.1.16",
    upstreamCommit: "commit-a",
    patchRevision: 1,
    patchHash: "hash-1",
    releases: [incomplete],
  });
  assert.equal(repair.action, "build");
  assert.equal(repair.version, "0.1.16");
  assert.equal(repair.existingRelease, true);

  const conflict = release("v0.1.16+droid.2", manifest({ version: "0.1.16+droid.2", patchRevision: 2, patchHash: "old" }));
  const error = decideReleasePlan({
    upstreamVersion: "0.1.16",
    upstreamCommit: "commit-a",
    patchRevision: 2,
    patchHash: "new",
    releases: [release("v0.1.16", manifest({ patchHash: "first" })), conflict],
  });
  assert.equal(error.action, "error");
  assert.match(error.reason, /already carries different patch content/);
});

test("builds the mirror channel feed entry", () => {
  const entry = buildFeedEntry(manifest({ version: "0.1.16+droid.2", patchRevision: 2, patchHash: "hash-2" }));
  assert.deepEqual(entry, {
    schemaVersion: 1,
    channel: "stable",
    version: "0.1.16+droid.2",
    upstreamVersion: "0.1.16",
    upstreamTag: "v0.1.16",
    upstreamCommit: "commit-a",
    patchRevision: 2,
    patchHash: "hash-2",
  });
});

test("validates upstream tags and release versions against the requested channel", () => {
  assert.deepEqual(validateUpstreamTag("v0.1.16"), { channel: "stable", upstreamVersion: "0.1.16" });
  assert.deepEqual(validateUpstreamTag("v0.1.17-nightly.20261214.7000"), {
    channel: "nightly",
    upstreamVersion: "0.1.17-nightly.20261214.7000",
  });
  assert.throws(() => validateUpstreamTag("v0.1.16", "nightly"), /is stable, not requested channel nightly/);
  assert.throws(() => validateUpstreamTag("v0.1.17-nightly.20261214.7000", "stable"), /is nightly/);
  assert.throws(() => validateUpstreamTag("v0.1.17-preview.20261214.7000"), /Unsupported upstream tag/);
  assert.equal(validateReleaseVersion("0.1.16+droid.2", "stable"), "0.1.16+droid.2");
  assert.equal(
    validateReleaseVersion("0.1.17-nightly.20261214.7000+droid.3", "nightly"),
    "0.1.17-nightly.20261214.7000+droid.3",
  );
  assert.throws(() => validateReleaseVersion("0.1.17-nightly.20261214.7000", "stable"), /does not match stable/);
  assert.throws(() => validateReleaseVersion("0.1.16", "preview"), /Unsupported release channel/);
});

test("planning fails closed when an existing release manifest cannot be downloaded", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { planReleases } = await import("../plan-releases.mjs");
  const dir = mkdtempSync(join(tmpdir(), "plan-fail-closed-"));
  try {
    const fixture = join(dir, "releases.json");
    writeFileSync(
      fixture,
      JSON.stringify([
        {
          tag_name: "v0.1.16",
          draft: false,
          assets: [
            {
              name: "droid-patch-manifest.json",
              browser_download_url: "http://127.0.0.1:9/unreachable-manifest.json",
            },
          ],
        },
      ]),
    );
    await assert.rejects(
      planReleases({
        repository: "example/repo",
        upstreamTag: "v0.1.16",
        upstreamCommit: "64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff",
        releasesFixture: fixture,
      }),
      /fetch failed|HTTP 404|returned HTTP|ECONNREFUSED/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preparing a feed refuses wrong channel/version and older feeds", async () => {
  const { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { prepareFeed } = await import("../build-feed.mjs");
  const dir = mkdtempSync(join(tmpdir(), "prepare-feed-"));
  try {
    const manifestPath = join(dir, "manifest.json");
    const outputDir = join(dir, "out");
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(manifestPath, JSON.stringify(manifest({ version: "0.1.16+droid.2", patchRevision: 2 })));
    const older = join(dir, "older.json");
    writeFileSync(older, JSON.stringify(buildFeedEntry(manifest({ version: "0.1.16", patchRevision: 1 }))));
    const updated = await prepareFeed({
      manifest: manifestPath,
      outputDir,
      currentFeed: older,
    });
    assert.equal(updated.update, true);
    assert.equal(
      JSON.parse(readFileSync(updated.file, "utf8")).version,
      "0.1.16+droid.2",
    );
    const newer = join(dir, "newer.json");
    writeFileSync(newer, JSON.stringify(buildFeedEntry(manifest({ version: "0.1.16+droid.5", patchRevision: 5 }))));
    const skipped = await prepareFeed({
      manifest: manifestPath,
      outputDir,
      currentFeed: newer,
    });
    assert.equal(skipped.update, false);
    assert.match(skipped.reason, /not newer/);
    const bad = join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify(manifest({ version: "0.1.17-nightly.20261214.7000", channel: "stable" })));
    await assert.rejects(
      prepareFeed({ manifest: bad, outputDir, currentFeed: older }),
      /does not match stable channel/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconcileFeeds repairs a stale feed and ignores superseded releases", async () => {
  const { mkdtempSync, readFileSync, rmSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { reconcileFeeds } = await import("../reconcile-feed.mjs");
  const dir = mkdtempSync(join(tmpdir(), "reconcile-feed-"));
  try {
    const outputDir = join(dir, "out");
    mkdirSync(outputDir, { recursive: true });
    const olderManifest = manifest({ version: "0.1.16", patchRevision: 1 });
    const newerManifest = manifest({
      version: "0.1.16+droid.2",
      patchRevision: 2,
      patchHash: "hash-2",
    });
    const releases = [
      {
        tag_name: "v0.1.16",
        draft: false,
        assets: [
          { name: "droid-patch-manifest.json" },
          { name: "SHA256SUMS" },
          { name: "t3-0.1.16-linux-x64.tar.gz" },
        ],
        manifest: olderManifest,
      },
      {
        tag_name: "v0.1.16+droid.2",
        draft: false,
        assets: [
          { name: "droid-patch-manifest.json" },
          { name: "SHA256SUMS" },
          { name: "t3-0.1.16+droid.2-linux-x64.tar.gz" },
        ],
        manifest: newerManifest,
      },
    ];
    const repaired = await reconcileFeeds({
      repository: "example/repo",
      releaseBaseUrl: "https://example.test/download",
      outputDir,
      releasesFixture: releases,
      currentFeeds: {
        stable: buildFeedEntry(olderManifest),
      },
    });
    assert.equal(repaired.updates.length, 1);
    assert.equal(repaired.updates[0].version, "0.1.16+droid.2");
    assert.equal(
      JSON.parse(readFileSync(repaired.updates[0].file, "utf8")).version,
      "0.1.16+droid.2",
    );
    const current = await reconcileFeeds({
      repository: "example/repo",
      releaseBaseUrl: "https://example.test/download",
      outputDir,
      releasesFixture: releases,
      currentFeeds: {
        stable: buildFeedEntry(newerManifest),
      },
    });
    assert.equal(current.updates.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preparing a feed ignores a missing feed behind a newer complete published release", async () => {
  const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { prepareFeed } = await import("../build-feed.mjs");
  const dir = mkdtempSync(join(tmpdir(), "prepare-feed-guard-"));
  try {
    const manifestPath = join(dir, "manifest.json");
    const outputDir = join(dir, "out");
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(
      manifestPath,
      JSON.stringify(manifest({ version: "0.1.16+droid.2", patchRevision: 2, patchHash: "hash-2" })),
    );
    const fixture = join(dir, "releases.json");
    writeFileSync(
      fixture,
      JSON.stringify([
        {
          tag_name: "v0.1.16+droid.5",
          draft: false,
          assets: [
            { name: "droid-patch-manifest.json" },
            { name: "SHA256SUMS" },
            { name: "t3-0.1.16+droid.5-linux-x64.tar.gz" },
          ],
        },
      ]),
    );
    const result = await prepareFeed({
      manifest: manifestPath,
      outputDir,
      repository: "example/repo",
      releasesFixture: fixture,
    });
    assert.equal(result.update, false);
    assert.match(result.reason, /not newer than published release 0\.1\.16\+droid\.5/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconcileFeeds repairs a malformed existing feed", async () => {
  const { mkdtempSync, readFileSync, rmSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createServer } = await import("node:http");
  const { reconcileFeeds } = await import("../reconcile-feed.mjs");
  const dir = mkdtempSync(join(tmpdir(), "reconcile-malformed-feed-"));
  const server = createServer((request, response) => {
    if (request.url === "/droid-patch-feed/stable.json") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{not-json");
      return;
    }
    response.writeHead(404).end("not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    const outputDir = join(dir, "out");
    mkdirSync(outputDir, { recursive: true });
    const stableManifest = manifest({ version: "0.1.16+droid.2", patchRevision: 2, patchHash: "hash-2" });
    const repaired = await reconcileFeeds({
      repository: "example/repo",
      releaseBaseUrl: `http://127.0.0.1:${address.port}`,
      outputDir,
      releasesFixture: [
        {
          tag_name: "v0.1.16+droid.2",
          draft: false,
          assets: [
            { name: "droid-patch-manifest.json" },
            { name: "SHA256SUMS" },
            { name: "t3-0.1.16+droid.2-linux-x64.tar.gz" },
          ],
          manifest: stableManifest,
        },
      ],
    });
    assert.equal(repaired.updates.length, 1);
    assert.equal(
      JSON.parse(readFileSync(repaired.updates[0].file, "utf8")).version,
      "0.1.16+droid.2",
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
