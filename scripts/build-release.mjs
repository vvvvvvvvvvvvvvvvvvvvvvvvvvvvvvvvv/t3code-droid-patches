#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  MANIFEST_ASSET_NAMES,
  REPO_ROOT,
  loadCatalog,
  manifestFor,
  parseArgs,
  sha256File,
  writeJson,
} from "./lib/catalog.mjs";
import { validateReleaseVersion } from "./lib/release.mjs";

function commandEnv(upstreamDir, extra = {}) {
  const pathEntries = [
    NodePath.join(upstreamDir, "node_modules", ".bin"),
    "/usr/local/cargo/bin",
    NodePath.join(process.env.HOME ?? "", ".cargo/bin"),
    process.env.PATH ?? "",
  ].filter(Boolean);
  const combined = { ...process.env, ...extra };
  combined.PATH = pathEntries.join(":");
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) combined[key] = undefined;
  }
  return combined;
}

function run(command, args, options = {}) {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd: options.cwd,
    encoding: "utf8",
    stdio: options.capture ? "pipe" : "inherit",
    env: numberEnv(commandEnv(options.upstreamDir, options.env)),
  });
  if (result.status !== 0) {
    const detail = options.capture
      ? `\n${result.stdout ?? ""}${result.stderr ?? ""}`
      : "";
    throw new Error(`Command failed (${result.status}): ${command} ${args.join(" ")}${detail}`);
  }
  return result.stdout ?? "";
}

function numberEnv(env) {
  return Object.fromEntries(
    Object.entries(env).flatMap(([key, value]) =>
      value === undefined ? [] : [[key, String(value)]],
    ),
  );
}

function loadPublicConnectEnv(upstreamDir) {
  const examplePath = NodePath.join(upstreamDir, ".env.example");
  const parsed = {};
  if (NodeFS.existsSync(examplePath)) {
    for (const line of NodeFS.readFileSync(examplePath, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
      const index = trimmed.indexOf("=");
      if (index === -1) continue;
      const key = trimmed.slice(0, index).trim();
      if (!/^[A-Z0-9_]+$/.test(key) || !key.startsWith("T3CODE_")) continue;
      let value = trimmed.slice(index + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      } else {
        value = value.replace(/\s+#.*$/, "").trim();
      }
      if (value.length > 0) parsed[key] = value;
    }
  }
  // Public T3 Connect configuration baked into official releases; environment overrides win.
  const env = {};
  for (const key of [
    "T3CODE_CLERK_PUBLISHABLE_KEY",
    "T3CODE_CLERK_JWT_TEMPLATE",
    "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
    "T3CODE_RELAY_URL",
  ]) {
    env[key] = process.env[key]?.trim() || parsed[key] || "";
  }
  env.T3CODE_TELEMETRY_CHANNEL = process.env.T3CODE_TELEMETRY_CHANNEL?.trim() || "dev";
  return env;
}

function copyFile(source, destination) {
  NodeFS.mkdirSync(NodePath.dirname(destination), { recursive: true });
  NodeFS.copyFileSync(source, destination);
}

export function buildRelease(input) {
  const repoRoot = input.repoRoot ?? REPO_ROOT;
  const catalog = loadCatalog(repoRoot);
  const upstreamDir = NodePath.resolve(input.upstream);
  const version = input.version;
  const upstreamVersion = input.upstreamVersion;
  const upstreamTag = input.upstreamTag ?? `v${upstreamVersion}`;
  const upstreamCommit =
    input.upstreamCommit ??
    run("git", ["rev-parse", "HEAD"], { cwd: upstreamDir, upstreamDir, capture: true }).trim();
  const outputDir = NodePath.resolve(input.outputDir ?? NodePath.join(repoRoot, "release-assets"));
  const partialManifest = input.manifest ? JSON.parse(NodeFS.readFileSync(input.manifest, "utf8")) : {};
  const appliedPatches = partialManifest.appliedPatches ?? [];
  const skippedPatches = partialManifest.skippedPatches ?? [];
  const patchRevision = input.patchRevision ?? partialManifest.patchRevision;
  const patchHash = input.patchHash ?? partialManifest.patchHash;
  if (!Number.isInteger(patchRevision) || !patchHash) {
    throw new Error("Missing patchRevision/patchHash; run apply-and-test.mjs first.");
  }
  const channel = input.channel ?? "stable";
  validateReleaseVersion(version, channel);
  const builtAt = new Date().toISOString();
  const manifest = manifestFor({
    version,
    upstreamVersion,
    upstreamTag,
    upstreamCommit,
    channel,
    patchRevision,
    patchHash,
    releaseBaseUrl: catalog.releaseBaseUrl,
    appliedPatches,
    skippedPatches,
    appliedPatchDetails: partialManifest.appliedPatchDetails ?? [],
    skippedPatchDetails: partialManifest.skippedPatchDetails ?? [],
    builtAt,
  });

  console.log(`[build] ${upstreamTag} -> ${version} (patch revision ${patchRevision})`);
  const buildEnv = {
    ...loadPublicConnectEnv(upstreamDir),
    T3CODE_RELEASE_BASE_URL: catalog.releaseBaseUrl,
    T3CODE_DROID_PATCH_BUILD: "1",
    T3CODE_DROID_PATCH_MARKER: undefined,
  };
  const node = process.execPath;

  // Align package manifests exactly as upstream's release pipeline does.
  run(node, ["scripts/update-release-package-versions.ts", version], {
    cwd: upstreamDir,
    upstreamDir,
    env: buildEnv,
  });

  console.log("[build] building web client and server bundle");
  run("vp", ["run", "--filter", "@t3tools/web", "build"], {
    cwd: upstreamDir,
    upstreamDir,
    env: buildEnv,
  });
  run(node, ["apps/server/scripts/cli.ts", "build"], {
    cwd: upstreamDir,
    upstreamDir,
    env: buildEnv,
  });

  const clientDir = NodePath.join(upstreamDir, "apps/server/dist/client");
  if (!NodeFS.existsSync(NodePath.join(clientDir, "index.html"))) {
    throw new Error(`Server web client was not staged at ${clientDir}.`);
  }
  // The marker beside the executable identifies this as a patched runtime and lets the
  // updater reject stock cached runtimes and stock release URLs.
  const markerPath = NodePath.join(clientDir, ".t3code-droid-patch.json");
  writeJson(markerPath, manifest);

  console.log("[build] building Linux resource monitor");
  run("cargo", [
    "build",
    "--locked",
    "--release",
    "--manifest-path",
    "native/resource-monitor/Cargo.toml",
  ], { cwd: upstreamDir, upstreamDir, env: buildEnv });
  const monitorStage = NodePath.join(outputDir, "resource-monitor");
  NodeFS.rmSync(monitorStage, { recursive: true, force: true });
  copyFile(
    NodePath.join(upstreamDir, "native/resource-monitor/target/release/t3-resource-monitor"),
    NodePath.join(monitorStage, "linux-x64/t3-resource-monitor"),
  );

  console.log("[build] building single-executable CLI");
  run(node, ["apps/server/scripts/cli.ts", "build-exe"], {
    cwd: upstreamDir,
    upstreamDir,
    env: buildEnv,
  });

  NodeFS.mkdirSync(outputDir, { recursive: true });
  console.log("[build] packaging Linux x64 CLI archive");
  run(
    node,
    [
      "scripts/build-cli-archive.ts",
      "--platform",
      "linux",
      "--arch",
      "x64",
      "--version",
      version,
      "--resource-monitor-dir",
      monitorStage,
      "--output-dir",
      outputDir,
    ],
    { cwd: upstreamDir, upstreamDir, env: buildEnv },
  );

  const archiveName = `t3-${version}-linux-x64.tar.gz`;
  const archivePath = NodePath.join(outputDir, archiveName);
  if (!NodeFS.existsSync(archivePath)) {
    throw new Error(`CLI archive was not produced at ${archivePath}.`);
  }
  const archiveSha256 = sha256File(archivePath);
  const archiveSize = NodeFS.statSync(archivePath).size;

  const finalManifest = {
    ...manifest,
    archive: {
      name: archiveName,
      sha256: archiveSha256,
      size: archiveSize,
    },
  };
  const manifestText = `${JSON.stringify(finalManifest, null, 2)}\n`;
  for (const assetName of MANIFEST_ASSET_NAMES) {
    NodeFS.writeFileSync(NodePath.join(outputDir, assetName), manifestText);
  }
  NodeFS.writeFileSync(
    NodePath.join(outputDir, "SHA256SUMS"),
    `${archiveSha256}  ${archiveName}\n`,
  );

  const result = {
    version,
    upstreamVersion,
    upstreamTag,
    upstreamCommit,
    channel,
    patchRevision,
    patchHash,
    archiveName,
    archivePath,
    archiveSha256,
    archiveSize,
    manifestPath: NodePath.join(outputDir, "droid-patch-manifest.json"),
  };
  if (input.result) writeJson(input.result, result);
  console.log(`[build] wrote ${archivePath} (${archiveSize} bytes, sha256 ${archiveSha256})`);
  return result;
}

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const args = parseArgs();
    if (
      args.help ||
      !args.upstream ||
      !args.version ||
      !args["upstream-version"] ||
      !args.manifest
    ) {
      console.error(
        "usage: node scripts/build-release.mjs --upstream <dir> --version <release-version> --upstream-version <upstream-version> [--upstream-tag <tag>] --manifest <partial.json> --output-dir <dir> [--channel stable|nightly] [--result <json>]",
      );
      process.exit(args.help ? 0 : 2);
    }
    const result = buildRelease({
      upstream: args.upstream,
      version: args.version,
      upstreamVersion: args["upstream-version"],
      upstreamTag: args["upstream-tag"],
      upstreamCommit: args["upstream-commit"],
      manifest: args.manifest,
      outputDir: args["output-dir"],
      channel: args.channel,
      result: args.result,
      patchRevision: args["patch-revision"] ? Number(args["patch-revision"]) : undefined,
      patchHash: args["patch-hash"],
    });
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exit(1);
  }
}
