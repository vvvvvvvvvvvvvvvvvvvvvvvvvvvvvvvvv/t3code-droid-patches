import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const installScript = path.join(repoRoot, "scripts/install.sh");

function makeRelease(root, version, { executableContent } = {}) {
  const stem = `t3-${version}-linux-x64`;
  const releaseDir = path.join(root, "release");
  const archiveName = `${stem}.tar.gz`;
  const archivePath = path.join(releaseDir, archiveName);
  const extraction = path.join(root, "archive-src");
  const contentDir = path.join(extraction, stem);
  fs.mkdirSync(path.join(contentDir, "client"), { recursive: true });
  fs.mkdirSync(releaseDir, { recursive: true });
  const executable = path.join(contentDir, "t3");
  fs.writeFileSync(executable, executableContent ?? `#!/bin/sh\necho "t3 v${version}"\n`);
  fs.chmodSync(executable, 0o755);
  const manifest = {
    schemaVersion: 1,
    name: "t3code-droid-patches",
    version,
    upstreamVersion: "0.1.16",
    upstreamTag: "v0.1.16",
    upstreamCommit: "64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff",
    channel: "stable",
    patchRevision: 2,
    patchHash: "test-patch-hash",
    releaseBaseUrl: "https://example.test/releases/download",
    appliedPatches: ["0006-droid-update-safety"],
    skippedPatches: [],
  };
  fs.writeFileSync(
    path.join(contentDir, "client", ".t3code-droid-patch.json"),
    JSON.stringify(manifest, null, 2),
  );
  const tar = spawnSync("tar", ["-czf", archivePath, "-C", extraction, stem], {
    encoding: "utf8",
  });
  assert.equal(tar.status, 0, tar.stderr);
  const digest = crypto.createHash("sha256").update(fs.readFileSync(archivePath)).digest("hex");
  return {
    manifest,
    archiveName,
    archivePath,
    checksums: `${digest}  ${archiveName}\n`,
  };
}

async function withServer(release, handler, fn) {
  const requests = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    requests.push({ path: url.pathname, accept: request.headers.accept });
    void handler(request, response, url, release);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    return await fn(baseUrl, requests);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function releaseHandler({ feed = false } = {}) {
  return (request, response, url, release) => {
    if (url.pathname.startsWith("/repos/test/repo/releases")) {
      if (!String(request.headers.accept ?? "").includes("application/vnd.github+json")) {
        response.writeHead(415).end("unsupported media type");
        return;
      }
      const page = Number(url.searchParams.get("page") ?? "1");
      if (page > 1) {
        response.writeHead(200, { "content-type": "application/json" }).end("[]");
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify([
          { tag_name: "v0.1.17-nightly.20261214.7000" },
          { tag_name: `v${release.manifest.version}` },
          { tag_name: "v0.1.16" },
        ]),
      );
      return;
    }
    if (url.pathname === "/") {
      response.writeHead(200, { "content-type": "text/plain" }).end("ok");
      return;
    }
    if (url.pathname === "/droid-patch-feed/stable.json") {
      if (!feed) {
        response.writeHead(404).end("not found");
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        schemaVersion: 1,
        channel: "stable",
        version: release.manifest.version,
        upstreamVersion: release.manifest.upstreamVersion,
        upstreamTag: release.manifest.upstreamTag,
        upstreamCommit: release.manifest.upstreamCommit,
        patchRevision: release.manifest.patchRevision,
        patchHash: release.manifest.patchHash,
      }));
      return;
    }
    let segments;
    try {
      segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    } catch {
      response.writeHead(400).end();
      return;
    }
    if (segments.length === 2 && segments[0] === `v${release.manifest.version}`) {
      if (segments[1] === "droid-patch-manifest.json") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(release.manifest));
        return;
      }
      if (segments[1] === "SHA256SUMS") {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end(release.checksums);
        return;
      }
      if (segments[1] === release.archiveName) {
        response.writeHead(200, { "content-type": "application/octet-stream" });
        fs.createReadStream(release.archivePath).pipe(response);
        return;
      }
    }
    response.writeHead(404).end("not found");
  };
}

function runInstall(env, args) {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", [installScript, ...args], {
      cwd: repoRoot,
      env,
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
    child.once("error", reject);
    child.once("exit", (code) => resolve({ status: code ?? 1, stdout, stderr }));
  });
}

function makeEnv(scratch, baseUrl) {
  const home = path.join(scratch, "home");
  const t3Home = path.join(scratch, "t3home");
  const fakeBin = path.join(scratch, "fake-bin");
  const tmp = path.join(scratch, "tmp");
  for (const directory of [home, t3Home, fakeBin, tmp, path.join(home, ".config")]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  const systemctl = path.join(fakeBin, "systemctl");
  fs.writeFileSync(systemctl, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(systemctl, 0o755);
  return {
    home,
    t3Home,
    env: {
      PATH: `${fakeBin}:/usr/local/bin:/usr/bin:/bin`,
      HOME: home,
      T3CODE_HOME: t3Home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_RUNTIME_DIR: path.join(scratch, "run"),
      TMPDIR: tmp,
      T3CODE_DROID_PATCH_REPO: "test/repo",
      T3CODE_DROID_PATCH_API_BASE: `${baseUrl}/`,
    },
  };
}

test("install.sh uses the GitHub API Accept header and selects the newest +droid tag", async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "t3-install-test-"));
  try {
    const release = makeRelease(scratch, "0.1.16+droid.2");
    await withServer(release, releaseHandler({ feed: false }), async (baseUrl, requests) => {
      const { t3Home, env } = makeEnv(scratch, baseUrl);
      fs.mkdirSync(path.join(t3Home, "runtime"), { recursive: true });
      fs.writeFileSync(
        path.join(t3Home, "runtime", "service-state.json"),
        JSON.stringify({ protocol: 3, activeVersion: "0.1.16" }),
      );
      const result = await runInstall(env, [
        "--home",
        t3Home,
        "--base-url",
        baseUrl,
        "--dry-run",
        "--yes",
      ]);
      assert.equal(result.status, 0, `${result.stdout}${result.stderr}\nrequests=${JSON.stringify(requests)}`);
      assert.match(result.stdout, /Dry run passed: v0\.1\.16\+droid\.2/);
      const apiRequest = requests.find((request) => request.path.startsWith("/repos/test/repo/releases"));
      assert.ok(apiRequest);
      assert.match(apiRequest.accept, applicationVndGithubJsonPattern());
    });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

function applicationVndGithubJsonPattern() {
  return /application\/vnd\.github\+json/;
}

test("install.sh falls back to the API to choose the best +droid release when no feed exists", async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "t3-install-test-"));
  try {
    const release = makeRelease(scratch, "0.1.16+droid.2");
    await withServer(release, releaseHandler({ feed: false }), async (baseUrl) => {
      const { t3Home, env } = makeEnv(scratch, baseUrl);
      const result = await runInstall(env, [
        "--home",
        t3Home,
        "--base-url",
        baseUrl,
        "--dry-run",
        "--yes",
      ]);
      assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
      assert.match(result.stdout, /Dry run passed: v0\.1\.16\+droid\.2/);
    });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test("install.sh rejects path traversal versions before network or filesystem work", async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "t3-install-test-"));
  try {
    const { t3Home, env } = makeEnv(scratch, "http://127.0.0.1:1");
    for (const version of [".", "..", "0.1.16/../../escape", "preview"]) {
      const result = await runInstall(env, [
        "--home",
        t3Home,
        "--version",
        version,
        "--dry-run",
        "--yes",
      ]);
      assert.notEqual(result.status, 0, `version ${version} unexpectedly passed`);
      assert.match(`${result.stdout}${result.stderr}`, /invalid version/);
    }
    assert.equal(fs.existsSync(path.join(t3Home, "runtime")), false);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function fakeRuntimeScript(version) {
  return `#!/bin/sh
set -eu
if [ "\${1:-}" = "--version" ]; then
  echo "t3 v${version}"
  exit 0
fi
if [ "\${1:-}" = "service" ] && [ "\${2:-}" = "install" ]; then
  mkdir -p "$(dirname "$FAKE_RUNTIME_JSON")" "$FAKE_T3_HOME/runtime"
  printf '{"port":%s,"serverVersion":"%s"}\n' "$FAKE_PORT" "$FAKE_VERSION" > "$FAKE_RUNTIME_JSON"
  printf '{"protocol":3,"activeVersion":"%s"}\n' "$FAKE_VERSION" > "$FAKE_T3_HOME/runtime/service-state.json"
  if [ "\${FAKE_WRONG_UNIT:-0}" = "1" ]; then
    target="$FAKE_OLD_RUNTIME"
  else
    target="$FAKE_T3_HOME/runtime/versions/$FAKE_VERSION/t3"
  fi
  printf '[Service]\nExecStart=%s __service-launcher\n' "$target" > "$FAKE_UNIT_PATH"
  touch "$FAKE_ACTIVE_FILE"
  exit 0
fi
exit 0
`;
}

function setupFakeInstallFixture(scratch, baseUrl, version, { wrongUnit = false } = {}) {
  const home = path.join(scratch, "home");
  const t3Home = path.join(scratch, "t3home");
  const xdgConfig = path.join(home, ".config");
  const xdgRuntime = path.join(scratch, "run");
  const tmp = path.join(scratch, "tmp");
  const fakeBin = path.join(scratch, "fake-bin");
  const binDir = path.join(home, ".local", "bin");
  for (const directory of [home, t3Home, xdgConfig, xdgRuntime, tmp, fakeBin, binDir]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  const oldVersion = "0.1.16";
  const oldRuntime = path.join(t3Home, "runtime", "versions", oldVersion, "t3");
  fs.mkdirSync(path.dirname(oldRuntime), { recursive: true });
  fs.writeFileSync(oldRuntime, "#!/bin/sh\necho old-stock-runtime\n");
  fs.chmodSync(oldRuntime, 0o755);
  fs.writeFileSync(
    path.join(t3Home, "runtime", "service-state.json"),
    JSON.stringify({ protocol: 3, activeVersion: oldVersion }),
  );
  const unitPath = path.join(xdgConfig, "systemd", "user", "t3code.service");
  fs.mkdirSync(path.dirname(unitPath), { recursive: true });
  const oldUnit = `[Service]\nExecStart=${oldRuntime} __service-launcher\n`;
  fs.writeFileSync(unitPath, oldUnit);
  const launcher = path.join(binDir, "t3");
  fs.symlinkSync(oldRuntime, launcher);
  const activeFile = path.join(scratch, "service-active");
  const systemctlLog = path.join(scratch, "systemctl.log");
  const systemctl = path.join(fakeBin, "systemctl");
  fs.writeFileSync(
    systemctl,
    `#!/bin/sh
printf '%s\n' "$*" >> ${shellQuote(systemctlLog)}
if [ "\${1:-}" = "--user" ]; then shift; fi
case "\${1:-}" in
  show)
    case "$*" in *FragmentPath*) echo ${shellQuote(unitPath)} ;; esac
    exit 0
    ;;
  is-active)
    [ -f ${shellQuote(activeFile)} ]
    exit $?
    ;;
  stop)
    rm -f ${shellQuote(activeFile)}
    exit 0
    ;;
  *) exit 0 ;;
esac
`,
  );
  fs.chmodSync(systemctl, 0o755);
  const port = new URL(baseUrl).port;
  const env = {
    PATH: `${fakeBin}:/usr/local/bin:/usr/bin:/bin`,
    HOME: home,
    T3CODE_HOME: t3Home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_RUNTIME_DIR: xdgRuntime,
    TMPDIR: tmp,
    T3CODE_INSTALL_BIN_DIR: binDir,
    T3CODE_DROID_PATCH_REPO: "test/repo",
    T3CODE_DROID_PATCH_API_BASE: `${baseUrl}/`,
    FAKE_VERSION: version,
    FAKE_T3_HOME: t3Home,
    FAKE_RUNTIME_JSON: path.join(t3Home, "userdata", "server-runtime.json"),
    FAKE_UNIT_PATH: unitPath,
    FAKE_ACTIVE_FILE: activeFile,
    FAKE_OLD_RUNTIME: oldRuntime,
    FAKE_PORT: port,
    FAKE_WRONG_UNIT: wrongUnit ? "1" : "0",
  };
  return { home, t3Home, env, oldRuntime, oldUnit, launcher, unitPath, activeFile };
}

test("install.sh repoints a runtime launcher symlink to the migrated runtime", async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "t3-install-symlink-"));
  try {
    const version = "0.1.16+droid.2";
    const release = makeRelease(scratch, version, {
      executableContent: fakeRuntimeScript(version),
    });
    await withServer(release, releaseHandler({ feed: false }), async (baseUrl) => {
      const fixture = setupFakeInstallFixture(scratch, baseUrl, version);
      const result = await runInstall(fixture.env, [
        "--home",
        fixture.t3Home,
        "--version",
        version,
        "--base-url",
        baseUrl,
        "--yes",
      ]);
      assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
      const expected = path.join(fixture.t3Home, "runtime", "versions", version, "t3");
      assert.equal(fs.lstatSync(fixture.launcher).isSymbolicLink(), true);
      assert.equal(fs.readlinkSync(fixture.launcher), expected);
      assert.match(
        fs.readFileSync(fixture.unitPath, "utf8"),
        new RegExp(`ExecStart=${expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
      );
    });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test("install.sh restores a symlink launcher and previous state when verification fails", async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "t3-install-rollback-"));
  try {
    const version = "0.1.16+droid.2";
    const release = makeRelease(scratch, version, {
      executableContent: fakeRuntimeScript(version),
    });
    await withServer(release, releaseHandler({ feed: false }), async (baseUrl) => {
      const fixture = setupFakeInstallFixture(scratch, baseUrl, version, { wrongUnit: true });
      const beforeState = fs.readFileSync(
        path.join(fixture.t3Home, "runtime", "service-state.json"),
        "utf8",
      );
      const result = await runInstall(fixture.env, [
        "--home",
        fixture.t3Home,
        "--version",
        version,
        "--base-url",
        baseUrl,
        "--yes",
      ]);
      assert.notEqual(result.status, 0);
      assert.match(`${result.stdout}${result.stderr}`, /rolling back/);
      assert.equal(fs.lstatSync(fixture.launcher).isSymbolicLink(), true);
      assert.equal(fs.readlinkSync(fixture.launcher), fixture.oldRuntime);
      assert.equal(fs.readFileSync(fixture.unitPath, "utf8"), fixture.oldUnit);
      assert.equal(
        fs.readFileSync(path.join(fixture.t3Home, "runtime", "service-state.json"), "utf8"),
        beforeState,
      );
      assert.equal(fs.existsSync(path.join(fixture.t3Home, "service.env")), false);
      assert.equal(
        fs.existsSync(path.join(fixture.t3Home, "runtime", "versions", version)),
        false,
      );
      assert.equal(fs.existsSync(fixture.activeFile), false);
    });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
