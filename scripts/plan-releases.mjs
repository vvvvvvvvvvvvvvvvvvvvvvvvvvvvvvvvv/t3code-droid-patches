#!/usr/bin/env node
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  REPO_ROOT,
  computePatchState,
  loadCatalog,
  parseArgs,
  readJson,
  writeJson,
} from "./lib/catalog.mjs";
import {
  NIGHTLY_TAG_PATTERN,
  decideReleasePlan,
  selectUpstreamTargets,
} from "./lib/release.mjs";

const GITHUB_API = (process.env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, "");

function authHeaders() {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  return {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

async function fetchJson(url, headers = authHeaders()) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, { headers });
      if (response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      if (!response.ok) {
        const text = await response.text();
        throw new Error(`GET ${url} returned HTTP ${response.status}: ${text.slice(0, 300)}`);
      }
      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** (attempt - 1)));
    }
  }
  throw lastError;
}

async function fetchReleaseList(repository, fixture) {
  if (fixture !== undefined) return readJson(fixture);
  const releases = [];
  for (let page = 1; page <= 10; page += 1) {
    const pageReleases = await fetchJson(
      `${GITHUB_API}/repos/${repository}/releases?per_page=100&page=${page}`,
    );
    if (pageReleases === null) return releases;
    releases.push(...pageReleases);
    if (pageReleases.length < 100) break;
  }
  return releases;
}

async function resolveUpstreamCommit(repository, tag) {
  const encodedTag = encodeURIComponent(tag);
  const reference = await fetchJson(`${GITHUB_API}/repos/${repository}/git/ref/tags/${encodedTag}`);
  if (reference === null) throw new Error(`Upstream tag ${tag} was not found in ${repository}.`);
  let object = reference.object;
  for (let depth = 0; depth < 4; depth += 1) {
    if (object.type === "commit") return object.sha;
    if (object.type !== "tag") break;
    const tagObject = await fetchJson(`${GITHUB_API}/repos/${repository}/git/tags/${object.sha}`);
    if (tagObject === null) throw new Error(`Could not resolve upstream tag object ${object.sha}.`);
    object = tagObject.object;
  }
  throw new Error(`Could not resolve ${tag} to a commit in ${repository}.`);
}

async function fetchManifestForRelease(release) {
  const assets = release.assets ?? [];
  const manifestAsset = assets.find(
    (asset) => asset.name === "droid-patch-manifest.json" || asset.name === "manifest.json",
  );
  if (manifestAsset === undefined) return null;
  if (manifestAsset.browser_download_url === undefined) return null;
  const response = await fetch(manifestAsset.browser_download_url, {
    headers: { Accept: "application/octet-stream" },
    redirect: "follow",
  });
  if (!response.ok) return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function normalizeOurReleases(repository, fixture, upstreamVersion) {
  const raw = await fetchReleaseList(repository, fixture);
  const neededPattern = new RegExp(`^v${upstreamVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\+droid\\.\\d+)?$`);
  const releases = [];
  for (const release of raw) {
    if (release.draft === true || typeof release.tag_name !== "string") continue;
    const tag = release.tag_name;
    const assets = (release.assets ?? []).map((asset) => asset.name);
    let manifest = null;
    if (neededPattern.test(tag)) {
      manifest = release.manifest ?? (await fetchManifestForRelease(release));
    }
    releases.push({ tag, assets, manifest });
  }
  return releases;
}

export async function planReleases(options) {
  const catalog = loadCatalog(options.repoRoot ?? REPO_ROOT);
  const repository = options.repository ?? process.env.GITHUB_REPOSITORY;
  if (!repository) throw new Error("Provide --repository owner/repo or set GITHUB_REPOSITORY.");
  const upstreamRepository = options.upstreamRepository ?? "pingdotgg/t3code";
  const patchState = computePatchState(catalog, options.env ?? process.env);

  let targets;
  if (options.upstreamTag !== undefined) {
    const tag = options.upstreamTag;
    const channel = options.channel ?? (NIGHTLY_TAG_PATTERN.test(tag) ? "nightly" : "stable");
    targets = [{ channel, upstreamTag: tag }];
  } else {
    const channels = (options.channels ?? "stable,nightly")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    const valid = channels.filter((channel) => channel === "stable" || channel === "nightly");
    if (valid.length === 0) throw new Error(`Unsupported channel selection: ${options.channels}`);
    const upstreamReleases =
      options.upstreamReleasesFixture !== undefined
        ? readJson(options.upstreamReleasesFixture)
        : await fetchReleaseList(upstreamRepository, undefined);
    targets = selectUpstreamTargets(upstreamReleases, valid);
  }

  if (targets.length === 0) return { patchRevision: patchState.patchRevision, patchHash: patchState.patchHash, plans: [], matrix: { include: [] } };

  const plans = [];
  for (const target of targets) {
    const upstreamVersion = target.upstreamTag.replace(/^v/, "");
    const upstreamCommit = options.upstreamCommit ?? (await resolveUpstreamCommit(upstreamRepository, target.upstreamTag));
    const releases = await normalizeOurReleases(repository, options.releasesFixture, upstreamVersion);
    const decision = decideReleasePlan({
      upstreamVersion,
      upstreamCommit,
      patchRevision: patchState.patchRevision,
      patchHash: patchState.patchHash,
      releases,
    });
    const plan = {
      channel: target.channel,
      upstreamTag: target.upstreamTag,
      upstreamVersion,
      upstreamCommit,
      version: decision.version,
      patchRevision: patchState.patchRevision,
      patchHash: patchState.patchHash,
      action: decision.action,
      existingRelease: decision.existingRelease,
      reason: decision.reason,
      releaseTag: decision.releaseTag,
    };
    plans.push(plan);
    if (plan.action === "error") {
      throw new Error(`Release plan conflict for ${target.upstreamTag}: ${plan.reason}`);
    }
    console.log(
      `[plan] ${plan.action} ${plan.releaseTag} (${plan.channel}, upstream ${plan.upstreamCommit.slice(0, 12)}): ${plan.reason}`,
    );
  }
  return {
    patchRevision: patchState.patchRevision,
    patchHash: patchState.patchHash,
    plans,
    matrix: { include: plans.filter((plan) => plan.action === "build") },
  };
}

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const args = parseArgs();
    if (args.help) {
      console.error(
        "usage: node scripts/plan-releases.mjs --repository <owner/repo> [--channels stable,nightly | --upstream-tag vX.Y.Z] [--output <json>] [--github-output]",
      );
      process.exit(0);
    }
    const result = await planReleases({
      repository: args.repository,
      channels: args.channels,
      upstreamTag: args["upstream-tag"],
      channel: args.channel,
      upstreamCommit: args["upstream-commit"],
      releasesFixture: args["releases-json"],
      upstreamReleasesFixture: args["upstream-releases-json"],
      repoRoot: args["repo-root"],
    });
    if (args.output) writeJson(args.output, result);
    if (args["github-output"]) {
      const outputPath = process.env.GITHUB_OUTPUT;
      if (!outputPath) throw new Error("--github-output requires GITHUB_OUTPUT.");
      const include = result.matrix.include;
      NodeFS.appendFileSync(
        outputPath,
        [
          `matrix=${JSON.stringify(result.matrix)}`,
          `has_build=${include.length > 0 ? "true" : "false"}`,
          `plans=${JSON.stringify(result.plans)}`,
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
