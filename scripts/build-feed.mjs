#!/usr/bin/env node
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
import { fetchReleaseList } from "./lib/github.mjs";
import {
  buildFeedEntry,
  channelOfReleaseVersion,
  compareReleaseVersions,
  shouldUpdateFeed,
  validateReleaseVersion,
} from "./lib/release.mjs";

class InvalidFeedError extends Error {}

async function currentFeedVersion(releaseBaseUrl, channel) {
  if (!releaseBaseUrl) return undefined;
  const url = `${releaseBaseUrl.replace(/\/+$/, "")}/droid-patch-feed/${channel}.json`;
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, { headers: { Accept: "application/json" } });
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
      if (typeof feed?.version !== "string" || feed.channel !== channel) {
        throw new InvalidFeedError(`Feed at ${url} has an unexpected shape.`);
      }
      try {
        validateReleaseVersion(feed.version, channel);
      } catch (error) {
        throw new InvalidFeedError(error instanceof Error ? error.message : String(error));
      }
      return feed.version;
    } catch (error) {
      if (error instanceof InvalidFeedError) return undefined;
      lastError = error;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** (attempt - 1)));
    }
  }
  throw lastError;
}

async function newerPublishedRelease(repository, channel, targetVersion, releasesFixture) {
  if (!repository && releasesFixture === undefined) return undefined;
  const releases = await fetchReleaseList(repository, releasesFixture);
  let newest;
  for (const release of releases) {
    if (release.draft === true || typeof release.tag_name !== "string") continue;
    if (!release.tag_name.startsWith("v")) continue;
    const version = release.tag_name.slice(1);
    if (channelOfReleaseVersion(version) !== channel) continue;
    if (version === targetVersion) continue;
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
    if (newest === undefined || compareReleaseVersions(version, newest) > 0) newest = version;
  }
  return newest;
}

export async function prepareFeed(input) {
  const manifest = readJson(input.manifest);
  if (manifest.channel !== "stable" && manifest.channel !== "nightly") {
    throw new Error(`Manifest channel must be stable or nightly, got '${manifest.channel}'.`);
  }
  validateReleaseVersion(manifest.version, manifest.channel);
  const entry = buildFeedEntry(manifest);
  let existingVersion;
  if (input.currentFeed !== undefined) {
    if (NodeFS.existsSync(input.currentFeed)) {
      const existing = readJson(input.currentFeed);
      existingVersion = typeof existing.version === "string" ? existing.version : undefined;
    }
  } else if (input.releaseBaseUrl !== undefined) {
    existingVersion = await currentFeedVersion(input.releaseBaseUrl, manifest.channel);
  }
  let update = shouldUpdateFeed(existingVersion, entry.version);
  let reason = update
    ? existingVersion === undefined
      ? "no existing feed"
      : `${entry.version} is newer than ${existingVersion}`
    : `${entry.version} is not newer than feed ${existingVersion}`;
  if (update && existingVersion === undefined) {
    // A read 404 can be transient; never establish/downgrade a feed behind another published release.
    const newestOther = await newerPublishedRelease(
      input.repository,
      manifest.channel,
      entry.version,
      input.releasesFixture,
    );
    if (newestOther !== undefined && compareReleaseVersions(entry.version, newestOther) <= 0) {
      update = false;
      reason = `${entry.version} is not newer than published release ${newestOther}`;
    }
  }
  const outputPath = NodePath.join(input.outputDir, `${manifest.channel}.json`);
  if (update) writeJson(outputPath, entry);
  return {
    update,
    channel: manifest.channel,
    version: entry.version,
    existingVersion: existingVersion ?? null,
    file: update ? outputPath : null,
    reason,
  };
}

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const args = parseArgs();
    if (args.help || !args.manifest || !args["output-dir"]) {
      console.error(
        "usage: node scripts/build-feed.mjs --manifest <manifest.json> --output-dir <dir> [--repository <owner/repo>] [--release-base-url <url>] [--current-feed-file <json>] [--releases-json <fixture>] [--result <json>] [--github-output]",
      );
      process.exit(args.help ? 0 : 2);
    }
    const catalog = loadCatalog(args["repo-root"] ?? REPO_ROOT);
    const result = await prepareFeed({
      manifest: NodePath.resolve(args.manifest),
      outputDir: NodePath.resolve(args["output-dir"]),
      releaseBaseUrl: args["release-base-url"] ?? catalog.releaseBaseUrl,
      currentFeed: args["current-feed-file"] ? NodePath.resolve(args["current-feed-file"]) : undefined,
      repository: args.repository ?? process.env.GITHUB_REPOSITORY,
      releasesFixture: args["releases-json"],
    });
    if (args.result) writeJson(args.result, result);
    if (args["github-output"]) {
      const outputPath = process.env.GITHUB_OUTPUT;
      if (!outputPath) throw new Error("--github-output requires GITHUB_OUTPUT.");
      NodeFS.appendFileSync(
        outputPath,
        [
          `update=${result.update ? "true" : "false"}`,
          `channel=${result.channel}`,
          `version=${result.version}`,
          `file=${result.file ?? ""}`,
          "",
        ].join("\n"),
      );
    }
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
