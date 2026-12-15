#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { MANIFEST_ASSET_NAMES, parseArgs, readJson } from "./lib/catalog.mjs";

function fail(message) {
  throw new Error(message);
}

function extractArchive(archive, destination) {
  const result = NodeChildProcess.spawnSync("tar", ["-xf", archive, "-C", destination], {
    encoding: "utf8",
  });
  if (result.status !== 0) {
    fail(`tar failed to extract ${archive}:\n${result.stdout}${result.stderr}`);
  }
  const roots = NodeFS.readdirSync(destination, { withFileTypes: true }).filter((entry) =>
    entry.isDirectory(),
  );
  if (roots.length !== 1) fail(`expected one top-level archive directory, got ${roots.length}`);
  return NodePath.join(destination, roots[0].name);
}

function runBinary(binary, args, cwd, env = {}) {
  return NodeChildProcess.spawnSync(binary, args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: "",
      HOME: cwd,
      USERPROFILE: cwd,
      TMPDIR: cwd,
      TEMP: cwd,
      ...env,
    },
    extendEnv: false,
  });
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : undefined;
      server.close(() => (port === undefined ? reject(new Error("no port")) : resolve(port)));
    });
  });
}

function filesContain(directory, needle) {
  for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
    const absolute = NodePath.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (filesContain(absolute, needle)) return true;
    } else if (entry.isFile()) {
      const bytes = NodeFS.readFileSync(absolute);
      if (bytes.includes(needle)) return true;
    }
  }
  return false;
}

const CONNECT_KEYS = [
  "T3CODE_CLERK_PUBLISHABLE_KEY",
  "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
  "T3CODE_RELAY_URL",
];
const DEFAULT_CONNECT_VALUES = {
  T3CODE_CLERK_PUBLISHABLE_KEY: "pk_live_Y2xlcmsudDMuY29kZXMk",
  T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "hzxSgY2cH10sDU2r",
  T3CODE_RELAY_URL: "https://relay.t3.codes",
};

function readConnectValues(filePath) {
  const values = {};
  for (const line of NodeFS.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const index = trimmed.indexOf("=");
    if (index === -1) continue;
    const key = trimmed.slice(0, index).trim();
    if (!CONNECT_KEYS.includes(key)) continue;
    let value = trimmed.slice(index + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    if (value.length > 0) values[key] = value;
  }
  return values;
}

export async function smokePackagedRuntime({ archive, expectVersion, manifestPath, connectEnvPath }) {
  archive = NodePath.resolve(archive);
  const assetDir = NodePath.dirname(archive);
  if (!manifestPath) {
    for (const name of MANIFEST_ASSET_NAMES) {
      const candidate = NodePath.join(assetDir, name);
      if (NodeFS.existsSync(candidate)) {
        manifestPath = candidate;
        break;
      }
    }
  }
  if (!manifestPath) fail("No patch manifest found beside the archive.");
  const manifest = readJson(manifestPath);
  if (manifest.version !== expectVersion) {
    fail(`manifest version ${manifest.version} does not match expected ${expectVersion}`);
  }
  if (!Array.isArray(manifest.appliedPatches) || !manifest.releaseBaseUrl) {
    fail("manifest is missing appliedPatches or releaseBaseUrl");
  }

  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-droid-smoke-"));
  let serverProcess;
  try {
    const contentDir = extractArchive(archive, scratch);
    const executable = NodePath.join(contentDir, "t3");
    const markerPath = NodePath.join(contentDir, "client/.t3code-droid-patch.json");
    for (const required of [
      executable,
      NodePath.join(contentDir, "client/index.html"),
      NodePath.join(contentDir, "client/.vite/manifest.json"),
      markerPath,
      NodePath.join(contentDir, "lib/libatomic.so.1"),
      NodePath.join(contentDir, "lib/libatomic.so.1.LICENSE"),
      NodePath.join(contentDir, "resource-monitor/linux-x64/t3-resource-monitor"),
    ]) {
      if (!NodeFS.existsSync(required)) {
        fail(`archive is missing ${NodePath.relative(contentDir, required)}`);
      }
    }
    const marker = readJson(markerPath);
    for (const key of [
      "version",
      "upstreamVersion",
      "upstreamCommit",
      "patchRevision",
      "patchHash",
      "releaseBaseUrl",
      "appliedPatches",
      "skippedPatches",
    ]) {
      if (JSON.stringify(marker[key]) !== JSON.stringify(manifest[key])) {
        fail(`archive marker mismatch for ${key}`);
      }
    }

    const version = runBinary(executable, ["--version"], contentDir);
    if (version.status !== 0 || !version.stdout.includes(expectVersion)) {
      fail(`--version failed: exit ${version.status} ${version.stdout}${version.stderr}`);
    }
    const launcher = runBinary(executable, ["__service-launcher"], contentDir);
    if (launcher.status !== 1 || !launcher.stderr.includes("T3CODE_HOME is required")) {
      fail(`__service-launcher guard failed: exit ${launcher.status} ${launcher.stderr}`);
    }

    const clientDir = NodePath.join(contentDir, "client");
    if (!filesContain(clientDir, Buffer.from("Factory Droid"))) {
      fail("packaged web client is missing the Factory Droid usage presentation");
    }
    const binaryBytes = NodeFS.readFileSync(executable);
    for (const expected of [
      "Refusing to replace this Factory Droid patched server",
      "Factory Droid history could not be read.",
      "missing the packaged patch marker",
      "patched release was found in the Factory Droid patch mirror.",
    ]) {
      if (!binaryBytes.includes(Buffer.from(expected))) {
        fail(`packaged server binary is missing patch string: ${expected}`);
      }
    }
    const connectValues =
      connectEnvPath === undefined
        ? DEFAULT_CONNECT_VALUES
        : { ...DEFAULT_CONNECT_VALUES, ...readConnectValues(connectEnvPath) };
    for (const key of CONNECT_KEYS) {
      const expected = connectValues[key];
      if (!binaryBytes.includes(Buffer.from(expected))) {
        fail(`packaged server binary is missing public T3 Connect value ${key}=${expected}`);
      }
    }

    const home = NodePath.join(scratch, "home");
    NodeFS.mkdirSync(home, { recursive: true });
    const port = await findFreePort();
    serverProcess = NodeChildProcess.spawn(
      executable,
      ["serve", "--host", "127.0.0.1", "--port", String(port), "--no-browser"],
      {
        cwd: contentDir,
        env: {
          PATH: "",
          HOME: home,
          USERPROFILE: home,
          TMPDIR: scratch,
          TEMP: scratch,
          T3CODE_HOME: home,
          T3CODE_TELEMETRY_ENABLED: "false",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    serverProcess.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });
    serverProcess.stderr.on("data", (chunk) => {
      output += chunk.toString();
    });
    const started = Date.now();
    let ready = false;
    while (Date.now() - started < 30_000) {
      if (serverProcess.exitCode !== null) break;
      try {
        const response = await fetch(`http://127.0.0.1:${port}/`, {
          signal: AbortSignal.timeout(2000),
        });
        if (response.status === 200) {
          ready = true;
          break;
        }
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!ready) {
      fail(`packaged server did not answer HTTP 200 within 30s:\n${output}`);
    }
    serverProcess.kill("SIGTERM");
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          serverProcess.kill("SIGKILL");
        } catch {}
        resolve();
      }, 10_000);
      serverProcess.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    serverProcess = undefined;
    console.log(
      `[smoke] packaged runtime ${expectVersion} started, served HTTP, and exposes patch revision ${manifest.patchRevision}.`,
    );
    return {
      version: expectVersion,
      patchRevision: manifest.patchRevision,
      archiveSha256: manifest.archive?.sha256 ?? null,
    };
  } finally {
    if (serverProcess !== undefined) {
      try {
        serverProcess.kill("SIGKILL");
      } catch {}
    }
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
}

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const args = parseArgs();
    if (args.help || !args.archive || !args["expect-version"]) {
      console.error(
        "usage: node scripts/smoke-packaged-runtime.mjs --archive <tar.gz> --expect-version <version> [--manifest <json>] [--connect-env <env-file>]",
      );
      process.exit(args.help ? 0 : 2);
    }
    const result = await smokePackagedRuntime({
      archive: args.archive,
      expectVersion: args["expect-version"],
      manifestPath: args.manifest,
      connectEnvPath: args["connect-env"],
    });
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
