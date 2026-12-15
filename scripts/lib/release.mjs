export const STABLE_TAG_PATTERN = /^v\d+\.\d+\.\d+$/;
export const NIGHTLY_TAG_PATTERN = /^v\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$/;
export const STABLE_VERSION_PATTERN = /^\d+\.\d+\.\d+(\+droid\.[1-9]\d*)?$/;
export const NIGHTLY_VERSION_PATTERN =
  /^\d+\.\d+\.\d+-nightly\.\d{8}\.\d+(\+droid\.[1-9]\d*)?$/;

export function channelOfReleaseVersion(version) {
  if (STABLE_VERSION_PATTERN.test(version)) return "stable";
  if (NIGHTLY_VERSION_PATTERN.test(version)) return "nightly";
  return undefined;
}

export function validateUpstreamTag(tag, requestedChannel) {
  if (typeof tag !== "string" || !tag.startsWith("v")) {
    throw new Error(`Unsupported upstream tag '${tag}'; expected vX.Y.Z or vX.Y.Z-nightly.YYYYMMDD.N.`);
  }
  const channel = STABLE_TAG_PATTERN.test(tag)
    ? "stable"
    : NIGHTLY_TAG_PATTERN.test(tag)
      ? "nightly"
      : undefined;
  if (channel === undefined) {
    throw new Error(
      `Unsupported upstream tag '${tag}'; only stable vX.Y.Z and nightly vX.Y.Z-nightly.YYYYMMDD.N tags are distributed.`,
    );
  }
  if (requestedChannel !== undefined && requestedChannel !== channel) {
    throw new Error(`Upstream tag ${tag} is ${channel}, not requested channel ${requestedChannel}.`);
  }
  return { channel, upstreamVersion: tag.slice(1) };
}

export function validateReleaseVersion(version, channel) {
  if (channel !== "stable" && channel !== "nightly") {
    throw new Error(`Unsupported release channel '${channel}'; expected stable or nightly.`);
  }
  const actualChannel = channelOfReleaseVersion(version);
  if (actualChannel !== channel) {
    throw new Error(
      `Release version ${version} does not match ${channel} channel${actualChannel === undefined ? "" : ` (it is ${actualChannel})`}.`,
    );
  }
  return version;
}

export function parseReleaseVersion(version) {
  const [withoutBuild = version, ...buildParts] = version.split("+");
  const separator = withoutBuild.indexOf("-");
  const coreText = separator === -1 ? withoutBuild : withoutBuild.slice(0, separator);
  const prereleaseText = separator === -1 ? undefined : withoutBuild.slice(separator + 1);
  const core = coreText.split(".").map((part) => BigInt(part));
  const build = buildParts.join("+");
  const droidRevision = /^droid\.(\d+)$/.exec(build)?.[1];
  return {
    core: [core[0] ?? 0n, core[1] ?? 0n, core[2] ?? 0n],
    prerelease: prereleaseText?.split(".") ?? [],
    build,
    droidRevision: droidRevision === undefined ? undefined : BigInt(droidRevision),
  };
}

function comparePrerelease(left, right) {
  if (left.length === 0 || right.length === 0) {
    return left.length === right.length ? 0 : left.length === 0 ? 1 : -1;
  }
  const count = Math.max(left.length, right.length);
  for (let index = 0; index < count; index += 1) {
    const x = left[index];
    const y = right[index];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return BigInt(x) < BigInt(y) ? -1 : 1;
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export function compareReleaseVersions(left, right) {
  const a = parseReleaseVersion(left);
  const b = parseReleaseVersion(right);
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) return a.core[index] < b.core[index] ? -1 : 1;
  }
  const prerelease = comparePrerelease(a.prerelease, b.prerelease);
  if (prerelease !== 0) return prerelease;
  if (a.droidRevision === undefined && b.droidRevision === undefined) return 0;
  if (a.droidRevision === undefined) return -1;
  if (b.droidRevision === undefined) return 1;
  if (a.droidRevision === b.droidRevision) return 0;
  return a.droidRevision < b.droidRevision ? -1 : 1;
}

export function selectUpstreamTargets(releases, channels) {
  const targets = [];
  for (const channel of channels) {
    const pattern = channel === "nightly" ? NIGHTLY_TAG_PATTERN : STABLE_TAG_PATTERN;
    const match = releases.find(
      (release) =>
        release.draft !== true &&
        typeof release.tag_name === "string" &&
        pattern.test(release.tag_name),
    );
    if (match !== undefined) targets.push({ channel, upstreamTag: match.tag_name });
  }
  return targets;
}

export function releasesForUpstreamVersion(releases, upstreamVersion) {
  const tag = `v${upstreamVersion}`;
  return releases.filter(
    (release) => release.tag === tag || release.tag.startsWith(`${tag}+droid.`),
  );
}

export function releaseHasCompleteAssets(release, manifest) {
  const version = manifest.version;
  const assets = new Set(release.assets ?? []);
  return (
    assets.has("droid-patch-manifest.json") &&
    assets.has("SHA256SUMS") &&
    assets.has(`t3-${version}-linux-x64.tar.gz`)
  );
}

export function decideReleasePlan(input) {
  const { upstreamVersion, upstreamCommit, patchRevision, patchHash } = input;
  const matching = releasesForUpstreamVersion(input.releases, upstreamVersion);
  const samePatchState = (manifest) =>
    manifest !== null &&
    manifest !== undefined &&
    manifest.version !== undefined &&
    manifest.upstreamVersion === upstreamVersion &&
    manifest.upstreamCommit === upstreamCommit &&
    manifest.patchRevision === patchRevision &&
    manifest.patchHash === patchHash;
  const currentReleases = matching.filter((release) => samePatchState(release.manifest));
  const published = currentReleases
    .filter((release) => releaseHasCompleteAssets(release, release.manifest))
    .toSorted((left, right) =>
      compareReleaseVersions(right.manifest.version, left.manifest.version),
    )[0];
  if (published !== undefined) {
    return {
      action: "skip",
      version: published.manifest.version,
      releaseTag: published.tag,
      existingRelease: true,
      reason: "already published the same upstream commit and patch state",
    };
  }
  if (currentReleases.length > 0) {
    const repair = currentReleases.toSorted((left, right) =>
      compareReleaseVersions(right.manifest.version, left.manifest.version),
    )[0];
    return {
      action: "build",
      version: repair.manifest.version,
      releaseTag: repair.tag,
      existingRelease: true,
      reason: "repairing a release whose published assets are incomplete",
    };
  }

  const canonicalTag = `v${upstreamVersion}`;
  const canonical = input.releases.find((release) => release.tag === canonicalTag);
  const version =
    canonical === undefined || canonical.manifest === null
      ? upstreamVersion
      : `${upstreamVersion}+droid.${patchRevision}`;
  const releaseTag = `v${version}`;
  const existing = input.releases.find((release) => release.tag === releaseTag);
  if (existing !== undefined && existing.manifest !== null && existing.manifest !== undefined) {
    const manifest = existing.manifest;
    if (
      manifest.version !== version ||
      manifest.upstreamVersion !== upstreamVersion ||
      manifest.upstreamCommit !== upstreamCommit ||
      manifest.patchRevision !== patchRevision ||
      manifest.patchHash !== patchHash
    ) {
      return {
        action: "error",
        version,
        releaseTag,
        existingRelease: true,
        reason: `Release ${releaseTag} already carries different patch content (revision ${manifest.patchRevision}); commit a patch change so the revision advances instead of overwriting it.`,
      };
    }
  }
  return {
    action: "build",
    version,
    releaseTag,
    existingRelease: existing !== undefined,
    reason:
      canonical !== undefined && canonical.manifest !== null
        ? "same-upstream-version patch revision"
        : existing !== undefined
          ? "republishing an incomplete release"
          : "first release for upstream version",
  };
}

export function buildFeedEntry(manifest) {
  return {
    schemaVersion: 1,
    channel: manifest.channel,
    version: manifest.version,
    upstreamVersion: manifest.upstreamVersion,
    upstreamTag: manifest.upstreamTag,
    upstreamCommit: manifest.upstreamCommit,
    patchRevision: manifest.patchRevision,
    patchHash: manifest.patchHash,
  };
}

export function shouldUpdateFeed(currentVersion, newVersion) {
  if (currentVersion === null || currentVersion === undefined) return true;
  return compareReleaseVersions(newVersion, currentVersion) > 0;
}
