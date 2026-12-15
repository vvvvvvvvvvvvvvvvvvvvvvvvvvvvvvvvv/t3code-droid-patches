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
  GITHUB_API,
  fetchJson,
  fetchReleaseList,
  normalizeOurRelease,
} from "./lib/github.mjs";
import {
  decideReleasePlan,
  selectUpstreamTargets,
  validateUpstreamTag,
} from "./lib/release.mjs";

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

async function normalizeOurReleases(repository, fixture, upstreamVersion) {
  const raw = await fetchReleaseList(repository, fixture);
  const neededPattern = new RegExp(
    `^v${upstreamVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\+droid\\.\\d+)?$`,
  );
  const releases = [];
  for (const release of raw) {
    if (release.draft === true || typeof release.tag_name !== "string") continue;
    const tag = release.tag_name;
    const needsManifest = neededPattern.test(tag);
    const normalized = await normalizeOurRelease(release, { fetchManifest: needsManifest });
    if (normalized === null) continue;
    if (normalized.manifest !== null) {
      const expectedVersion = tag.replace(/^v/, "");
      if (
        typeof normalized.manifest !== "object" ||
        normalized.manifest.version !== expectedVersion ||
        !needsManifest
      ) {
        throw new Error(
          `Release ${tag} carries a manifest for ${String(normalized.manifest?.version)}; refusing to plan against inconsistent metadata.`,
        );
      }
    }
    releases.push(normalized);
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
    const validated = validateUpstreamTag(tag, options.channel);
    targets = [{ channel: validated.channel, upstreamTag: tag }];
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
    const validatedTarget = validateUpstreamTag(target.upstreamTag, target.channel);
    const upstreamVersion = validatedTarget.upstreamVersion;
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
