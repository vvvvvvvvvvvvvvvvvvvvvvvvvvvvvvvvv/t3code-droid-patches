import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export const REPO_ROOT = NodePath.resolve(NodeURL.fileURLToPath(new URL("../..", import.meta.url)));
export const MANIFEST_ASSET_NAMES = ["droid-patch-manifest.json", "manifest.json"];

export function readJson(filePath) {
  return JSON.parse(NodeFS.readFileSync(filePath, "utf8"));
}

export function writeJson(filePath, value) {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  NodeFS.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export function loadCatalog(repoRoot = REPO_ROOT) {
  const catalogPath = NodePath.join(repoRoot, "patches/index.json");
  const catalog = readJson(catalogPath);
  return {
    ...catalog,
    repoRoot,
    patches: catalog.patches.map((patch) => {
      const files = [patch.file, ...(patch.fallbackFiles ?? [])];
      return {
        ...patch,
        absoluteFile: NodePath.join(repoRoot, files[0]),
        absoluteFiles: files.map((file) => NodePath.join(repoRoot, file)),
      };
    }),
  };
}

export function sha256File(filePath) {
  return NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(filePath)).digest("hex");
}

function listFiles(directory, relativeRoot = directory) {
  if (!NodeFS.existsSync(directory)) return [];
  const entries = [];
  for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
    const absolute = NodePath.join(directory, entry.name);
    if (entry.isDirectory()) entries.push(...listFiles(absolute, relativeRoot));
    else if (entry.isFile()) entries.push(NodePath.relative(relativeRoot, absolute));
  }
  return entries.toSorted();
}

export function computePatchState(catalog, env = process.env) {
  const hash = NodeCrypto.createHash("sha256");
  const patchHashes = {};
  for (const patch of catalog.patches) {
    const fileHash = sha256File(patch.absoluteFile);
    patchHashes[patch.id] = fileHash;
    hash.update(`${patch.id}\0${fileHash}\0`);
    for (const fallbackFile of patch.absoluteFiles.slice(1)) {
      const fallbackHash = sha256File(fallbackFile);
      const relativePath = NodePath.relative(catalog.repoRoot, fallbackFile);
      patchHashes[`${patch.id}:${relativePath}`] = fallbackHash;
      hash.update(`fallback:${patch.id}:${relativePath}\0${fallbackHash}\0`);
    }
  }
  for (const relativePath of listFiles(NodePath.join(catalog.repoRoot, "tests/upstream"))) {
    const filePath = NodePath.join(catalog.repoRoot, "tests/upstream", relativePath);
    hash.update(`test:${relativePath}\0${sha256File(filePath)}\0`);
  }
  const patchHash = hash.digest("hex");

  let patchRevision;
  if (env.PATCH_REVISION !== undefined && env.PATCH_REVISION !== "") {
    patchRevision = Number(env.PATCH_REVISION);
    if (!Number.isInteger(patchRevision) || patchRevision < 1) {
      throw new Error(`PATCH_REVISION must be a positive integer, got '${env.PATCH_REVISION}'.`);
    }
  } else {
    let commits = 0;
    const result = NodeChildProcess.spawnSync(
      "git",
      ["rev-list", "--count", "HEAD", "--", "patches", "tests/upstream", "scripts"],
      { cwd: catalog.repoRoot, encoding: "utf8" },
    );
    if (result.status === 0) commits = Number.parseInt(result.stdout.trim(), 10) || 0;
    patchRevision = Math.max(1, commits || 1);
  }
  return { patchRevision, patchHash, patchHashes };
}

export function manifestFor(input) {
  return {
    schemaVersion: 1,
    name: "t3code-droid-patches",
    version: input.version,
    upstreamVersion: input.upstreamVersion,
    upstreamTag: input.upstreamTag,
    upstreamCommit: input.upstreamCommit,
    channel: input.channel,
    patchRevision: input.patchRevision,
    patchHash: input.patchHash,
    releaseBaseUrl: input.releaseBaseUrl,
    appliedPatches: input.appliedPatches,
    skippedPatches: input.skippedPatches,
    appliedPatchDetails: input.appliedPatchDetails,
    skippedPatchDetails: input.skippedPatchDetails,
    ...(input.archive === undefined ? {} : { archive: input.archive }),
    ...(input.builtAt === undefined ? {} : { builtAt: input.builtAt }),
  };
}

export function parseArgs(argv = process.argv.slice(2)) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith("--")) continue;
    const key = argument.slice(2);
    if (key === "help") {
      args.help = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      args[key] = true;
      continue;
    }
    args[key] = value;
    index += 1;
  }
  return args;
}
