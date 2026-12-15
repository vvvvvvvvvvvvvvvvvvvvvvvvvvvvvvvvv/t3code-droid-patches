#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { parseArgs, readJson, sha256File, writeJson } from "./lib/catalog.mjs";
import { startLocalReleaseServer } from "./lib/localReleaseServer.mjs";
import { compareReleaseVersions } from "./lib/release.mjs";

function extractArchive(archive, destination) {
  NodeFS.mkdirSync(destination, { recursive: true });
  const result = NodeChildProcess.spawnSync("tar", ["-xf", archive, "-C", destination], {
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(`tar failed to extract ${archive}: ${result.stdout}${result.stderr}`);
  }
  const roots = NodeFS.readdirSync(destination, { withFileTypes: true }).filter((entry) =>
    entry.isDirectory(),
  );
  if (roots.length !== 1) throw new Error(`expected one archive root in ${archive}`);
  return NodePath.join(destination, roots[0].name);
}

const markerFields = [
  "version",
  "upstreamVersion",
  "upstreamTag",
  "upstreamCommit",
  "patchRevision",
  "patchHash",
  "releaseBaseUrl",
  "appliedPatches",
  "skippedPatches",
];

function assertInstalledMarker(runtimeDir, manifest) {
  const markerPath = NodePath.join(runtimeDir, "client/.t3code-droid-patch.json");
  if (!NodeFS.existsSync(markerPath)) {
    throw new Error(`installed runtime is missing ${markerPath}`);
  }
  const marker = readJson(markerPath);
  for (const field of markerFields) {
    if (JSON.stringify(marker[field]) !== JSON.stringify(manifest[field])) {
      throw new Error(
        `installed marker ${field} was ${JSON.stringify(marker[field])}, expected ${JSON.stringify(manifest[field])}`,
      );
    }
  }
  const sentinel = NodeFS.readFileSync(NodePath.join(runtimeDir, ".install-complete"), "utf8");
  if (sentinel.trim() !== manifest.version) {
    throw new Error(`installed sentinel was ${JSON.stringify(sentinel)}, expected ${manifest.version}`);
  }
}

function makeFakeSystemctlBin(scratch) {
  const binDir = NodePath.join(scratch, "fake-bin");
  NodeFS.mkdirSync(binDir, { recursive: true });
  const systemctl = NodePath.join(binDir, "systemctl");
  NodeFS.writeFileSync(systemctl, "#!/bin/sh\nexit 1\n");
  NodeFS.chmodSync(systemctl, 0o755);
  // Prevent any real user manager from observing the isolated validation home.
  const busctl = NodePath.join(binDir, "busctl");
  NodeFS.writeFileSync(busctl, "#!/bin/sh\nexit 1\n");
  NodeFS.chmodSync(busctl, 0o755);
  return binDir;
}

function runCli(executable, cwd, args, env) {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(executable, args, {
      cwd,
      env: {
        PATH: `${env.fakeBin}:/usr/local/bin:/usr/bin:/bin`,
        HOME: env.home,
        TMPDIR: env.tmp,
        TEMP: env.tmp,
        T3CODE_HOME: env.t3Home,
        T3CODE_TELEMETRY_ENABLED: "false",
        XDG_CONFIG_HOME: env.xdgConfig,
        XDG_RUNTIME_DIR: env.xdgRuntime,
        ...env.extra,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`timed out running ${executable} ${args.join(" ")}`));
    }, 180_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ status: code ?? 1, signal, stdout, stderr });
    });
  });
}

export async function validatePackagedUpdate(input) {
  const archive = NodePath.resolve(input.archive);
  const manifest = readJson(NodePath.resolve(input.manifest));
  if (manifest.version === undefined || manifest.channel === undefined) {
    throw new Error("Target manifest is missing version or channel.");
  }
  const archiveName = `t3-${manifest.version}-linux-x64.tar.gz`;
  if (NodePath.basename(archive) !== archiveName) {
    throw new Error(`archive ${NodePath.basename(archive)} does not match manifest version ${manifest.version}`);
  }
  const archiveSha = sha256File(archive);
  if (manifest.archive?.sha256 !== undefined && manifest.archive.sha256 !== archiveSha) {
    throw new Error("archive SHA-256 does not match the release manifest");
  }
  const localServer = await startLocalReleaseServer({ archive, manifest });
  const requests = localServer.requests;
  const baseUrl = localServer.baseUrl;

  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-droid-update-"));
  const fakeBin = makeFakeSystemctlBin(scratch);
  let currentRuntime;
  let currentManifest;
  if (input.currentArchive !== undefined) {
    currentRuntime = extractArchive(NodePath.resolve(input.currentArchive), NodePath.join(scratch, "current"));
    const currentMarkerPath = NodePath.join(currentRuntime, "client/.t3code-droid-patch.json");
    if (!NodeFS.existsSync(currentMarkerPath)) {
      throw new Error("current archive is missing the Factory Droid patch marker");
    }
    currentManifest = readJson(currentMarkerPath);
  } else {
    currentRuntime = extractArchive(archive, NodePath.join(scratch, "current"));
    const currentMarkerPath = NodePath.join(currentRuntime, "client/.t3code-droid-patch.json");
    if (!NodeFS.existsSync(currentMarkerPath)) {
      throw new Error("target archive is missing the Factory Droid patch marker");
    }
    currentManifest = readJson(currentMarkerPath);
  }

  const updatesFromCurrent = currentManifest.version !== manifest.version;
  if (input.requireUpdate === true && !updatesFromCurrent) {
    throw new Error(
      `Full update validation requires --current-archive with a version different from ${manifest.version}; got ${currentManifest.version}.`,
    );
  }
  const downgradeArgs =
    compareReleaseVersions(manifest.version, currentManifest.version) < 0
      ? ["--allow-downgrade"]
      : [];
  const results = {
    targetVersion: manifest.version,
    channel: manifest.channel,
    currentVersion: currentManifest.version,
    fullUpdateValidation: updatesFromCurrent,
    scenarios: {},
  };
  const executable = NodePath.join(currentRuntime, "t3");
  const makeEnv = (name, extra = {}) => {
    const root = NodePath.join(scratch, name);
    const home = NodePath.join(root, "home");
    const t3Home = NodePath.join(root, "t3home");
    const tmp = NodePath.join(root, "tmp");
    const xdgConfig = NodePath.join(root, "config");
    const xdgRuntime = NodePath.join(root, "run");
    for (const directory of [home, t3Home, tmp, xdgConfig, xdgRuntime]) {
      NodeFS.mkdirSync(directory, { recursive: true });
    }
    return {
      root,
      home,
      t3Home,
      tmp,
      xdgConfig,
      xdgRuntime,
      fakeBin,
      extra: { T3CODE_RELEASE_BASE_URL: baseUrl, ...extra },
    };
  };
  const assertNoStockRequests = () => {
    if (requests.some((url) => url.includes("pingdotgg") || url.includes("api.github.com"))) {
      throw new Error(`update contacted stock GitHub endpoints: ${JSON.stringify(requests)}`);
    }
  };

  try {
    if (updatesFromCurrent) {
      // 1. Update discovery + installation from the mirror's channel feed.
      const env = makeEnv("discovery");
      requests.length = 0;
      const installed = await runCli(
        executable,
        currentRuntime,
        [
          "update",
          "--channel",
          manifest.channel,
          "--base-dir",
          env.t3Home,
          "--yes",
          ...downgradeArgs,
        ],
        env,
      );
      if (installed.status !== 0) {
        throw new Error(`discovery update failed (${installed.status}):\n${installed.stdout}${installed.stderr}`);
      }
      assertInstalledMarker(
        NodePath.join(env.t3Home, "runtime", "versions", manifest.version),
        manifest,
      );
      if (!requests.includes(`/droid-patch-feed/${manifest.channel}.json`)) {
        throw new Error(`discovery update did not read the channel feed: ${JSON.stringify(requests)}`);
      }
      if (!requests.some((url) => url.startsWith(`/v${encodeURIComponent(manifest.version)}/`))) {
        throw new Error(`discovery update did not download the patched release: ${JSON.stringify(requests)}`);
      }
      assertNoStockRequests();
      results.scenarios.discovery = { ok: true, requests: [...requests] };

      // 2. A cached official runtime with the same version is replaced, never reused.
      const cachedEnv = makeEnv("cached-stock");
      const cachedDir = NodePath.join(cachedEnv.t3Home, "runtime", "versions", manifest.version);
      NodeFS.mkdirSync(cachedDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(cachedDir, "t3"), "#!/bin/sh\necho stock\n");
      NodeFS.chmodSync(NodePath.join(cachedDir, "t3"), 0o755);
      NodeFS.writeFileSync(NodePath.join(cachedDir, ".install-complete"), `${manifest.version}\n`);
      requests.length = 0;
      const cached = await runCli(
        executable,
        currentRuntime,
        [
          "update",
          "--channel",
          manifest.channel,
          "--base-dir",
          cachedEnv.t3Home,
          "--yes",
          ...downgradeArgs,
        ],
        cachedEnv,
      );
      if (cached.status !== 0) {
        throw new Error(`cached stock rejection update failed (${cached.status}):\n${cached.stdout}${cached.stderr}`);
      }
      assertInstalledMarker(cachedDir, manifest);
      if (!requests.some((url) => url.endsWith(encodeURIComponent(archiveName)))) {
        throw new Error("cached stock runtime was not re-downloaded from the patched mirror");
      }
      assertNoStockRequests();
      results.scenarios.cachedStockRuntime = { ok: true };

      if (currentManifest.upstreamVersion === manifest.upstreamVersion) {
        results.scenarios.sameVersionPatchRevision = {
          ok: true,
          from: currentManifest.version,
          to: manifest.version,
        };
      } else {
        results.scenarios.sameVersionPatchRevision = {
          skipped: true,
          reason: `previous release is ${currentManifest.upstreamVersion}, target is ${manifest.upstreamVersion}`,
        };
      }

      if (!manifest.version.includes("+")) {
        // Official clients request the plain release version as targetVersion.
        const officialEnv = makeEnv("official-client");
        requests.length = 0;
        const official = await runCli(
          executable,
          currentRuntime,
          [
            "update",
            manifest.version,
            "--base-dir",
            officialEnv.t3Home,
            "--yes",
            ...downgradeArgs,
          ],
          officialEnv,
        );
        if (official.status !== 0) {
          throw new Error(`official-version update failed (${official.status}):\n${official.stdout}${official.stderr}`);
        }
        assertInstalledMarker(
          NodePath.join(officialEnv.t3Home, "runtime", "versions", manifest.version),
          manifest,
        );
        if (
          !requests.some((url) =>
            url.startsWith(`/v${encodeURIComponent(manifest.version)}/`),
          )
        ) {
          throw new Error(`official-version update did not use the canonical tag: ${JSON.stringify(requests)}`);
        }
        assertNoStockRequests();
        results.scenarios.officialClientVersion = { ok: true };
      } else {
        results.scenarios.officialClientVersion = {
          skipped: true,
          reason: "target is a droid revision; official clients compare the plain base version",
        };
      }
    } else {
      results.scenarios.discovery = { skipped: true, reason: "no previous archive" };
      results.scenarios.cachedStockRuntime = { skipped: true, reason: "no previous archive" };
      results.scenarios.sameVersionPatchRevision = { skipped: true, reason: "no previous archive" };
      results.scenarios.officialClientVersion = { skipped: true, reason: "no previous archive" };
    }

    // 3. Missing release fails cleanly and never falls back to stock GitHub.
    const missingEnv = makeEnv("missing");
    requests.length = 0;
    const missing = await runCli(
      executable,
      currentRuntime,
      ["update", "99.0.0", "--base-dir", missingEnv.t3Home, "--yes"],
      missingEnv,
    );
    if (missing.status === 0) throw new Error("missing release update unexpectedly succeeded");
    if (!/No release archive was found|finding droid-patch-manifest\.json/.test(`${missing.stdout}${missing.stderr}`)) {
      throw new Error(`missing release error was unclear:\n${missing.stdout}${missing.stderr}`);
    }
    if (NodeFS.existsSync(NodePath.join(missingEnv.t3Home, "runtime", "versions", "99.0.0"))) {
      throw new Error("missing release left a partial runtime");
    }
    assertNoStockRequests();
    results.scenarios.missingRelease = { ok: true };

    // 4. A stock release URL is refused before any request for a patched server.
    const stockEnv = makeEnv("stock-url", {
      T3CODE_RELEASE_BASE_URL: "https://github.com/pingdotgg/t3code/releases/download",
    });
    const stock = await runCli(
      executable,
      currentRuntime,
      ["update", manifest.version, "--base-dir", stockEnv.t3Home, "--yes"],
      stockEnv,
    );
    if (stock.status === 0) throw new Error("stock release URL update unexpectedly succeeded");
    if (!/Refusing to replace this Factory Droid patched server with a stock T3 Code server/.test(`${stock.stdout}${stock.stderr}`)) {
      throw new Error(`stock server refusal was missing:\n${stock.stdout}${stock.stderr}`);
    }
    results.scenarios.stockServerPrevention = { ok: true };

    console.log(
      `[update] validated ${updatesFromCurrent ? "full" : "negative-only"} packaged update scenarios for ${manifest.version} from ${currentManifest.version}`,
    );
    return results;
  } finally {
    await localServer.close();
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
}

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const args = parseArgs();
    if (args.help || !args.archive || !args.manifest) {
      console.error(
        "usage: node scripts/validate-packaged-update.mjs --archive <tar.gz> --manifest <manifest.json> [--current-archive <tar.gz>] [--require-update] [--result <json>]",
      );
      process.exit(args.help ? 0 : 2);
    }
    const result = await validatePackagedUpdate({
      archive: args.archive,
      manifest: args.manifest,
      currentArchive: args["current-archive"],
      requireUpdate: args["require-update"] === true,
    });
    if (args.result) writeJson(args.result, result);
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
