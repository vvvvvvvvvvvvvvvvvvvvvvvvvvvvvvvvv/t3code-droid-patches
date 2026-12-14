import assert from "node:assert/strict";
import test from "node:test";

import {
  buildFeedEntry,
  compareReleaseVersions,
  decideReleasePlan,
  selectUpstreamTargets,
  shouldUpdateFeed,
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
