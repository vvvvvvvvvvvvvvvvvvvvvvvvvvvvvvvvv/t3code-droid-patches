#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  REPO_ROOT,
  loadCatalog,
  parseArgs,
  readJson,
  writeJson,
} from "./lib/catalog.mjs";
import { fetchManifestForRelease, fetchReleaseList } from "./lib/github.mjs";
import {
  buildFeedEntry,
  channelOfReleaseVersion,
  compareReleaseVersions,
  validateReleaseVersion,
} from "./lib/release.mjs";

class InvalidFeedError extends Error {}

async function currentFeed(releaseBaseUrl, channel) {
  const url = `${releaseBaseUrl.replace(/\/+$/, "")}/droid-patch-feed/${channel}.json`;
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { Accept: "application/json", "User-Agent": "t3code-droid-patches" },
      });
      if (response.status === 404) {
        await response.body?.cancel();
        return undefined;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`GET ${url} returned HTTP ${response.status}`);
      }
      let feed;
      try {
        feed = await response.json();
      } catch {
        throw new InvalidFeedError(`Feed at ${url} is not valid JSON.`);
      }
      if (
        typeof feed !== "object" ||
        feed === null ||
        feed.channel !== channel ||
        typeof feed.version !== "string"
      ) {
        throw new InvalidFeedError(`Feed at ${url} has an unexpected shape.`);
      }
      try {
        validateReleaseVersion(feed.version, channel);
      } catch (error) {
        throw new InvalidFeedError(error instanceof Error ? error.message : String(error));
      }
      return feed;
    } catch (error) {
      if (error instanceof InvalidFeedError) throw error;
      lastError = error;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** (attempt - 1)));
    }
  }
  throw lastError;
}

export async function publishedReleasesForFeeds(repository, fixture) {
  const raw = await fetchReleaseList(repository, fixture);
  const releases = [];
  for (const release of raw) {
    if (release.draft === true || typeof release.tag_name !== "string") continue;
    const tag = release.tag_name;
    if (!tag.startsWith("v")) continue;
    const version = tag.slice(1);
    const channel = channelOfReleaseVersion(version);
    if (channel === undefined) continue;
    const assets = new Set((release.assets ?? []).map((asset) => asset.name));
    if (
      !(
        (assets.has("droid-patch-manifest.json") || assets.has("manifest.json")) &&
        assets.has("SHA256SUMS") &&
        assets.has(`t3-${version}-linux-x64.tar.gz`)
      )
    ) {
      continue;
    }
    const manifest =
      release.manifest !== undefined ? release.manifest : await fetchManifestForRelease(release);
    if (
      manifest === null ||
      manifest.version !== version ||
      manifest.channel !== channel
    ) {
      throw new Error(`Release ${tag} has missing or mismatched manifest metadata.`);
    }
    releases.push({ tag, version, channel, manifest });
  }
  return releases;
}

export async function reconcileFeeds(input) {
  const releases = await publishedReleasesForFeeds(input.repository, input.releasesFixture);
  const updates = [];
  const results = [];
  for (const channel of ["stable", "nightly"]) {
    const candidates = releases
      .filter((release) => release.channel === channel)
      .toSorted((left, right) => compareReleaseVersions(right.version, left.version));
    const latest = candidates[0];
    if (latest === undefined) {
      results.push({ channel, update: false, reason: "no complete published release" });
      continue;
    }
    let existing = input.currentFeeds?.[channel];
    if (existing === undefined) {
      try {
        existing = await currentFeed(input.releaseBaseUrl, channel);
      } catch (error) {
        if (!(error instanceof InvalidFeedError)) throw error;
        console.warn(`[feed] repairing malformed ${channel} feed: ${error.message}`);
      }
    }
    if (existing !== undefined && compareReleaseVersions(existing.version, latest.version) >= 0) {
      results.push({
        channel,
        update: false,
        latestVersion: latest.version,
        feedVersion: existing.version,
        reason: "feed already current",
      });
      continue;
    }
    const entry = buildFeedEntry(latest.manifest);
    const file = NodePath.join(input.outputDir, `${channel}.json`);
    writeJson(file, entry);
    updates.push({ channel, version: entry.version, file, entry });
    results.push({
      channel,
      update: true,
      latestVersion: latest.version,
      feedVersion: existing?.version ?? null,
      file,
      reason: "feed repaired",
    });
  }
  return { results, updates };
}

function publishFeeds(updates) {
  if (updates.length === 0) return;
  const env = {
    ...process.env,
    GH_TOKEN: process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "",
  };
  const hasFeed = NodeChildProcess.spawnSync("gh", ["release", "view", "droid-patch-feed"], {
    env,
    stdio: "ignore",
  });
  if (hasFeed.status !== 0) {
    const target = process.env.GITHUB_SHA || "main";
    const created = NodeChildProcess.spawnSync(
      "gh",
      [
        "release",
        "create",
        "droid-patch-feed",
        "--prerelease",
        "--latest=false",
        "--title",
        "Factory Droid patch feed",
        "--notes",
        "Latest published Factory Droid patched T3 Code release per channel. Used by `t3 update` on patched servers. Do not delete.",
        "--target",
        target,
      ],
      { env, stdio: "inherit" },
    );
    if (created.status !== 0) throw new Error("Could not create the droid-patch-feed release.");
  }
  for (const update of updates) {
    const uploaded = NodeChildProcess.spawnSync(
      "gh",
      ["release", "upload", "droid-patch-feed", update.file, "--clobber"],
      { env, stdio: "inherit" },
    );
    if (uploaded.status !== 0) {
      throw new Error(`Could not upload feed ${update.channel}.json.`);
    }
  }
}

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const args = parseArgs();
    const repository = args.repository ?? process.env.GITHUB_REPOSITORY;
    if (args.help || !repository || !args["output-dir"]) {
      console.error(
        "usage: node scripts/reconcile-feed.mjs --repository <owner/repo> --output-dir <dir> [--release-base-url <url>] [--result <json>] [--publish]",
      );
      process.exit(args.help ? 0 : 2);
    }
    const catalog = loadCatalog(args["repo-root"] ?? REPO_ROOT);
    const outputDir = NodePath.resolve(args["output-dir"]);
    NodeFS.mkdirSync(outputDir, { recursive: true });
    const result = await reconcileFeeds({
      repository,
      outputDir,
      releaseBaseUrl: args["release-base-url"] ?? catalog.releaseBaseUrl,
      releasesFixture: args["releases-json"],
    });
    if (args.result) writeJson(args.result, result);
    if (args.publish) publishFeeds(result.updates);
    console.log(JSON.stringify({ results: result.results, updates: result.updates.map((u) => ({ channel: u.channel, version: u.version })) }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
