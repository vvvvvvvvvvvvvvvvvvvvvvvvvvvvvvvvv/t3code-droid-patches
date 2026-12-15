import { readJson } from "./catalog.mjs";

export const GITHUB_API = (process.env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, "");

export function authHeaders() {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  return {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "t3code-droid-patches",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

export async function fetchJson(url, headers = authHeaders(), { allow404 = true } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, { headers, redirect: "follow" });
      if (response.status === 404 && allow404) {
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

export async function fetchReleaseList(repository, fixture) {
  if (fixture !== undefined) return Array.isArray(fixture) ? fixture : readJson(fixture);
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

/** A release manifest asset failure is an error, not the same thing as a missing asset. */
export async function fetchManifestForRelease(release) {
  const assets = release.assets ?? [];
  const manifestAsset = assets.find(
    (asset) => asset.name === "droid-patch-manifest.json" || asset.name === "manifest.json",
  );
  if (manifestAsset === undefined) return null;
  if (manifestAsset.browser_download_url === undefined) {
    throw new Error(`Release ${release.tag_name} lists a manifest asset without a download URL.`);
  }
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(manifestAsset.browser_download_url, {
        headers: { Accept: "application/octet-stream", "User-Agent": "t3code-droid-patches" },
        redirect: "follow",
      });
      if (response.status === 404) {
        await response.body?.cancel();
        throw new Error(`Manifest asset for release ${release.tag_name} returned HTTP 404.`);
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(
          `GET manifest for release ${release.tag_name} returned HTTP ${response.status}.`,
        );
      }
      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** (attempt - 1)));
    }
  }
  throw lastError;
}

export async function normalizeOurRelease(release, { fetchManifest = true } = {}) {
  if (release.draft === true || typeof release.tag_name !== "string") return null;
  const tag = release.tag_name;
  const assets = (release.assets ?? []).map((asset) => asset.name);
  let manifest = null;
  if (fetchManifest) {
    manifest = release.manifest !== undefined ? release.manifest : await fetchManifestForRelease(release);
  }
  return { tag, assets, manifest };
}
