#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { parseArgs, readJson, sha256File, writeJson } from "./lib/catalog.mjs";
import { startLocalReleaseServer } from "./lib/localReleaseServer.mjs";
import { writeFakeSystemdBin } from "./lib/fakeSystemctl.mjs";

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

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : undefined;
      server.close(() => (port === undefined ? reject(new Error("no free port")) : resolve(port)));
    });
  });
}

function runCommand(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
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
    const timeout = options.timeout ?? 180_000;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`timed out running ${command} ${args.join(" ")}`));
    }, timeout);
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

async function waitForHttp(port, timeoutMs = 45_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        signal: AbortSignal.timeout(2000),
      });
      if (response.status === 200) return true;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

async function waitForServiceVersion(port, t3Home, expectedVersion, timeoutMs = 45_000) {
  const runtimePath = NodePath.join(t3Home, "userdata", "server-runtime.json");
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      if (NodeFS.existsSync(runtimePath)) {
        const runtime = readJson(runtimePath);
        if (runtime.serverVersion === expectedVersion) {
          const response = await fetch(`http://127.0.0.1:${runtime.port}/`, {
            signal: AbortSignal.timeout(2000),
          });
          if (response.status === 200) return runtime;
        }
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return undefined;
}

async function initializeFixtureHome({ executable, t3Home, home, port, binDir }) {
  const env = {
    PATH: `${binDir}:/usr/local/bin:/usr/bin:/bin`,
    HOME: home,
    T3CODE_HOME: t3Home,
    T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_HOST: "127.0.0.1",
    T3CODE_LAN: "false",
    T3CODE_PORT: String(port),
    XDG_CONFIG_HOME: NodePath.join(home, ".config"),
    XDG_DATA_HOME: NodePath.join(home, ".local/share"),
    TMPDIR: NodePath.join(home, "tmp"),
  };
  NodeFS.mkdirSync(env.XDG_CONFIG_HOME, { recursive: true });
  NodeFS.mkdirSync(env.XDG_DATA_HOME, { recursive: true });
  NodeFS.mkdirSync(env.TMPDIR, { recursive: true });
  const server = NodeChildProcess.spawn(
    executable,
    ["serve", "--host", "127.0.0.1", "--port", String(port), "--no-browser"],
    { cwd: NodePath.dirname(executable), env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  server.stdout.on("data", (chunk) => {
    output += chunk.toString();
  });
  server.stderr.on("data", (chunk) => {
    output += chunk.toString();
  });
  const ready = await waitForHttp(port);
  server.kill("SIGTERM");
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        server.kill("SIGKILL");
      } catch {}
      resolve();
    }, 10_000);
    server.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  if (!ready) throw new Error(`fixture server did not start during initialization:\n${output}`);
  const dbPath = NodePath.join(t3Home, "userdata", "statev2.sqlite");
  if (!NodeFS.existsSync(dbPath)) throw new Error("fixture server did not create statev2.sqlite");
}

function writeFixtureState({ t3Home, home, manifest, unitPath, port }) {
  const oldVersion = manifest.upstreamVersion;
  const oldRuntimeDir = NodePath.join(t3Home, "runtime", "versions", oldVersion);
  NodeFS.mkdirSync(oldRuntimeDir, { recursive: true });
  const oldEntry = NodePath.join(oldRuntimeDir, "t3");
  NodeFS.writeFileSync(oldEntry, "#!/bin/sh\necho old-stock-runtime\n");
  NodeFS.chmodSync(oldEntry, 0o755);
  NodeFS.writeFileSync(NodePath.join(oldRuntimeDir, ".install-complete"), `${oldVersion}\n`);
  NodeFS.writeFileSync(
    NodePath.join(t3Home, "runtime", "service-state.json"),
    `${JSON.stringify({ protocol: 3, activeVersion: oldVersion }, null, 2)}\n`,
  );
  NodeFS.mkdirSync(NodePath.dirname(unitPath), { recursive: true });
  NodeFS.writeFileSync(
    unitPath,
    [
      "[Unit]",
      "Description=T3 Code server",
      "",
      "[Service]",
      "Type=simple",
      "WorkingDirectory=%h",
      `Environment=T3CODE_HOME=${t3Home}`,
      "Environment=T3_BOOT_SERVICE_UNIT=t3code.service",
      `ExecStart=${oldEntry} __service-launcher`,
      "Restart=always",
      "RestartSec=5",
      "",
      "[Install]",
      "WantedBy=default.target",
      "",
    ].join("\n"),
  );

  const settingsPath = NodePath.join(t3Home, "userdata", "settings.json");
  const existingSettings = NodeFS.existsSync(settingsPath) ? readJson(settingsPath) : {};
  const settings = {
    ...existingSettings,
    favorites: [{ provider: "opencode", model: "fixture/favorite" }],
    defaultAutoPull: true,
    usageLimitSources: {
      ...(existingSettings.usageLimitSources ?? {}),
      "factory-droid": {
        kind: "http",
        label: "🤖 Factory Droid",
        url: "http://127.0.0.1:18767/usage",
        managementKey: "",
        enabled: true,
      },
    },
  };
  NodeFS.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  const preserved = {
    settings: sha256File(settingsPath),
    attachment: "fixture attachment bytes\n",
    secret: "fixture secret bytes\n",
    session: "fixture session marker\n",
  };
  const attachmentsDir = NodePath.join(t3Home, "userdata", "attachments");
  const secretsDir = NodePath.join(t3Home, "userdata", "secrets");
  const sessionsDir = NodePath.join(t3Home, "sessions");
  for (const directory of [attachmentsDir, secretsDir, sessionsDir]) {
    NodeFS.mkdirSync(directory, { recursive: true });
  }
  NodeFS.writeFileSync(NodePath.join(attachmentsDir, "keep.txt"), preserved.attachment);
  const secretPath = NodePath.join(secretsDir, "keep.bin");
  NodeFS.writeFileSync(secretPath, preserved.secret, { mode: 0o600 });
  NodeFS.chmodSync(secretPath, 0o600);
  NodeFS.writeFileSync(NodePath.join(sessionsDir, "keep.json"), preserved.session);

  const serviceEnvLines = [
    "# fixture service environment",
    "T3CODE_HOST=127.0.0.1",
    "T3CODE_LAN=false",
    `T3CODE_PORT=${port}`,
    "T3CODE_TELEMETRY_ENABLED=false",
  ];
  NodeFS.writeFileSync(NodePath.join(t3Home, "service.env"), `${serviceEnvLines.join("\n")}\n`);

  const oldLauncher = NodePath.join(home, ".local", "bin", "t3");
  NodeFS.mkdirSync(NodePath.dirname(oldLauncher), { recursive: true });
  NodeFS.writeFileSync(oldLauncher, `#!/bin/sh\nexec '${oldEntry}' "$@"\n`);
  NodeFS.chmodSync(oldLauncher, 0o755);
  // A foreground runtime state from before migration must not send the installer looking at a dead pid.
  NodeFS.rmSync(NodePath.join(t3Home, "userdata", "server-runtime.json"), { force: true });
  return { preserved, serviceEnvLines, oldLauncher, settingsPath, secretPath, attachmentsDir, sessionsDir };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function markerMatches(runtimeDir, manifest) {
  const markerPath = NodePath.join(runtimeDir, "client/.t3code-droid-patch.json");
  assert(NodeFS.existsSync(markerPath), `missing marker at ${markerPath}`);
  const marker = readJson(markerPath);
  for (const field of [
    "version",
    "upstreamVersion",
    "upstreamCommit",
    "patchRevision",
    "patchHash",
    "appliedPatches",
    "skippedPatches",
  ]) {
    assert(
      JSON.stringify(marker[field]) === JSON.stringify(manifest[field]),
      `marker ${field} mismatch: ${JSON.stringify(marker[field])} != ${JSON.stringify(manifest[field])}`,
    );
  }
}

export async function validateMigration(input) {
  const archive = NodePath.resolve(input.archive);
  const manifest = readJson(NodePath.resolve(input.manifest));
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-droid-migration-"));
  const home = NodePath.join(scratch, "home");
  const t3Home = NodePath.join(scratch, "t3home");
  const tmp = NodePath.join(scratch, "tmp");
  const xdgConfig = NodePath.join(home, ".config");
  const xdgRuntime = NodePath.join(scratch, "run");
  const dataHome = NodePath.join(home, ".local", "share");
  for (const directory of [home, t3Home, tmp, xdgConfig, xdgRuntime, dataHome]) {
    NodeFS.mkdirSync(directory, { recursive: true });
  }
  NodeFS.chmodSync(xdgRuntime, 0o700);
  const extractedTarget = extractArchive(archive, NodePath.join(scratch, "target-extract"));
  const unitPath = NodePath.join(xdgConfig, "systemd", "user", "t3code.service");
  const pidFile = NodePath.join(scratch, "systemd", "t3code.pid");
  const enabledFile = NodePath.join(scratch, "systemd", "t3code.enabled");
  const failStartFile = NodePath.join(scratch, "systemd", "fail-start");
  const logFile = NodePath.join(t3Home, "userdata", "logs", "boot-service.log");
  const fakeBin = writeFakeSystemdBin({
    binDir: NodePath.join(scratch, "fake-bin"),
    unitPath,
    pidFile,
    enabledFile,
    logFile,
    homeDir: home,
    failStartFile,
  });
  const port = await findFreePort();
  await initializeFixtureHome({
    executable: NodePath.join(extractedTarget, "t3"),
    t3Home,
    home,
    port,
    binDir: fakeBin,
  });

  const fixture = writeFixtureState({ t3Home, home, manifest, unitPath, port });
  const localServer = await startLocalReleaseServer({ archive, manifest });
  let nextServer;
  const env = {
    PATH: `${fakeBin}:/usr/local/bin:/usr/bin:/bin`,
    HOME: home,
    T3CODE_HOME: t3Home,
    T3CODE_TELEMETRY_ENABLED: "false",
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: dataHome,
    XDG_RUNTIME_DIR: xdgRuntime,
    TMPDIR: tmp,
    T3CODE_INSTALL_BIN_DIR: NodePath.join(home, ".local", "bin"),
  };
  const stopFakeService = () =>
    runCommand("systemctl", ["--user", "stop", "t3code.service"], { env, timeout: 30_000 });
  const serviceActive = async () => {
    const result = await runCommand("systemctl", ["--user", "is-active", "--quiet", "t3code.service"], {
      env,
      timeout: 10_000,
    });
    return result.status === 0;
  };
  try {
    const migrated = await runCommand(
      "sh",
      [
        input.installScript,
        "--home",
        t3Home,
        "--version",
        manifest.version,
        "--base-url",
        localServer.baseUrl,
        "--yes",
      ],
      { cwd: input.repoRoot, env, timeout: 180_000 },
    );
    if (migrated.status !== 0) {
      const bootLog = NodeFS.existsSync(logFile)
        ? NodeFS.readFileSync(logFile, "utf8").split(/\r?\n/).slice(-120).join("\n")
        : "(no boot-service log)";
      throw new Error(`migration failed (${migrated.status}):\n${migrated.stdout}${migrated.stderr}\n--- boot log ---\n${bootLog}`);
    }
    assert(await serviceActive(), "migrated fake systemd service is not active");
    const unit = NodeFS.readFileSync(unitPath, "utf8");
    assert(
      unit.includes(NodePath.join(t3Home, "runtime", "versions", manifest.version, "t3")),
      "boot service unit does not point at the migrated runtime",
    );
    assert(
      NodeFS.readFileSync(NodePath.join(t3Home, "runtime", "service-state.json"), "utf8").includes(
        `"activeVersion": "${manifest.version}"`,
      ),
      "service state does not record the migrated version",
    );
    const runtimeDir = NodePath.join(t3Home, "runtime", "versions", manifest.version);
    markerMatches(runtimeDir, manifest);
    assert(
      NodeFS.existsSync(NodePath.join(t3Home, "runtime", "migration-backups")) &&
        NodeFS.readdirSync(NodePath.join(t3Home, "runtime", "migration-backups")).length > 0,
      "migration backup was not written",
    );
    const settingsAfter = sha256File(fixture.settingsPath);
    assert(settingsAfter === fixture.preserved.settings, "settings.json changed during migration");
    assert(
      NodeFS.readFileSync(NodePath.join(fixture.attachmentsDir, "keep.txt"), "utf8") ===
        fixture.preserved.attachment,
      "attachment fixture changed during migration",
    );
    assert(
      NodeFS.readFileSync(fixture.secretPath, "utf8") === fixture.preserved.secret,
      "secret fixture changed during migration",
    );
    assert(
      NodeFS.readFileSync(NodePath.join(fixture.sessionsDir, "keep.json"), "utf8") ===
        fixture.preserved.session,
      "session fixture changed during migration",
    );
    const serviceEnv = NodeFS.readFileSync(NodePath.join(t3Home, "service.env"), "utf8");
    for (const line of fixture.serviceEnvLines) {
      assert(serviceEnv.includes(line), `service.env lost line: ${line}`);
    }
    assert(
      serviceEnv.includes(`T3CODE_RELEASE_BASE_URL=${localServer.baseUrl}`),
      "service.env does not pin the patch release mirror",
    );
    const launcher = NodeFS.readFileSync(fixture.oldLauncher, "utf8");
    assert(
      launcher.includes(NodePath.join("runtime", "versions", manifest.version, "t3")),
      "t3 launcher was not repointed to the migrated runtime",
    );
    assert(
      (await waitForServiceVersion(port, t3Home, manifest.version)) !== undefined,
      "migrated service did not answer HTTP with its migrated version on the preserved port",
    );
    assert(
      !localServer.requests.some((url) => url.includes("pingdotgg")),
      "migration contacted stock GitHub endpoints",
    );
    console.log(`[migration] migrated isolated home to ${manifest.version} with config and data preserved`);

    // A failed subsequent migration/update must leave the running installation operational.
    const failed = await runCommand(
      "sh",
      [
        input.installScript,
        "--home",
        t3Home,
        "--version",
        "0.1.99",
        "--base-url",
        localServer.baseUrl,
        "--yes",
      ],
      { cwd: input.repoRoot, env, timeout: 60_000 },
    );
    assert(failed.status !== 0, "migration to a missing release unexpectedly succeeded");
    assert(
      /t3-droid install:/.test(`${failed.stdout}${failed.stderr}`),
      "missing release migration error was unclear",
    );
    const stateAfterFailure = JSON.parse(
      NodeFS.readFileSync(NodePath.join(t3Home, "runtime", "service-state.json"), "utf8"),
    );
    assert(
      stateAfterFailure.activeVersion === manifest.version,
      "failed migration changed the active service version",
    );
    markerMatches(runtimeDir, manifest);
    assert(settingsAfter === sha256File(fixture.settingsPath), "failed migration changed settings");
    assert(await serviceActive(), "failed migration stopped the existing service");
    assert(
      (await waitForServiceVersion(port, t3Home, manifest.version)) !== undefined,
      "failed migration left the existing service unhealthy",
    );

    if (input.nextArchive !== undefined && input.nextManifest !== undefined) {
      const nextArchive = NodePath.resolve(input.nextArchive);
      const nextManifest = readJson(NodePath.resolve(input.nextManifest));
      nextServer = await startLocalReleaseServer({ archive: nextArchive, manifest: nextManifest });
      const updateEnv = { ...env, T3CODE_RELEASE_BASE_URL: nextServer.baseUrl };
      const updated = await runCommand(
        NodePath.join(runtimeDir, "t3"),
        [
          "update",
          "--channel",
          nextManifest.channel,
          "--base-dir",
          t3Home,
          "--yes",
          "--allow-downgrade",
        ],
        { cwd: home, env: updateEnv, timeout: 180_000 },
      );
      if (updated.status !== 0) {
        throw new Error(`native update after migration failed:\n${updated.stdout}${updated.stderr}`);
      }
      const nextRuntime = NodePath.join(t3Home, "runtime", "versions", nextManifest.version);
      markerMatches(nextRuntime, nextManifest);
      const nextState = JSON.parse(
        NodeFS.readFileSync(NodePath.join(t3Home, "runtime", "service-state.json"), "utf8"),
      );
      assert(
        nextState.activeVersion === nextManifest.version,
        `native update service state is ${nextState.activeVersion}, expected ${nextManifest.version}`,
      );
      const nextUnit = NodeFS.readFileSync(unitPath, "utf8");
      assert(
        nextUnit.includes(NodePath.join("runtime", "versions", nextManifest.version, "t3")),
        "native update did not repoint the boot service unit",
      );
      const runtimeJson = await waitForServiceVersion(port, t3Home, nextManifest.version);
      assert(
        runtimeJson !== undefined,
        `native-updated service did not become healthy on ${nextManifest.version}`,
      );
      assert(settingsAfter === sha256File(fixture.settingsPath), "native update changed settings");
      assert(
        !nextServer.requests.some((url) => url.includes("pingdotgg")),
        "native update contacted stock GitHub endpoints",
      );
      console.log(`[migration] subsequent native service update reached ${nextManifest.version}`);
    }
    // Inject a service-start failure after runtime/state/unit mutation and verify full rollback.
    const rollbackHome = NodePath.join(scratch, "rollback-home");
    const rollbackT3Home = NodePath.join(scratch, "rollback-t3home");
    const rollbackTmp = NodePath.join(scratch, "rollback-tmp");
    const rollbackConfig = NodePath.join(rollbackHome, ".config");
    const rollbackRuntime = NodePath.join(scratch, "rollback-run");
    const rollbackData = NodePath.join(rollbackHome, ".local", "share");
    for (const directory of [rollbackHome, rollbackT3Home, rollbackTmp, rollbackConfig, rollbackRuntime, rollbackData]) {
      NodeFS.mkdirSync(directory, { recursive: true });
    }
    NodeFS.chmodSync(rollbackRuntime, 0o700);
    const rollbackUnitPath = NodePath.join(rollbackConfig, "systemd", "user", "t3code.service");
    const rollbackPidFile = NodePath.join(scratch, "rollback-systemd", "t3code.pid");
    const rollbackEnabledFile = NodePath.join(scratch, "rollback-systemd", "t3code.enabled");
    const rollbackFailStart = NodePath.join(scratch, "rollback-systemd", "fail-start");
    const rollbackLogFile = NodePath.join(rollbackT3Home, "userdata", "logs", "boot-service.log");
    const rollbackFakeBin = writeFakeSystemdBin({
      binDir: NodePath.join(scratch, "rollback-bin"),
      unitPath: rollbackUnitPath,
      pidFile: rollbackPidFile,
      enabledFile: rollbackEnabledFile,
      logFile: rollbackLogFile,
      homeDir: rollbackHome,
      failStartFile: rollbackFailStart,
    });
    const rollbackPort = await findFreePort();
    await initializeFixtureHome({
      executable: NodePath.join(extractedTarget, "t3"),
      t3Home: rollbackT3Home,
      home: rollbackHome,
      port: rollbackPort,
      binDir: rollbackFakeBin,
    });
    const rollbackFixture = writeFixtureState({
      t3Home: rollbackT3Home,
      home: rollbackHome,
      manifest,
      unitPath: rollbackUnitPath,
      port: rollbackPort,
    });
    NodeFS.writeFileSync(rollbackFailStart, "fail\n");
    const rollbackEnv = {
      PATH: `${rollbackFakeBin}:/usr/local/bin:/usr/bin:/bin`,
      HOME: rollbackHome,
      T3CODE_HOME: rollbackT3Home,
      T3CODE_TELEMETRY_ENABLED: "false",
      XDG_CONFIG_HOME: rollbackConfig,
      XDG_DATA_HOME: rollbackData,
      XDG_RUNTIME_DIR: rollbackRuntime,
      TMPDIR: rollbackTmp,
      T3CODE_INSTALL_BIN_DIR: NodePath.join(rollbackHome, ".local", "bin"),
    };
    const failedStart = await runCommand(
      "sh",
      [
        input.installScript,
        "--home",
        rollbackT3Home,
        "--version",
        manifest.version,
        "--base-url",
        localServer.baseUrl,
        "--yes",
      ],
      { cwd: input.repoRoot, env: rollbackEnv, timeout: 120_000 },
    );
    assert(failedStart.status !== 0, "service-start failure migration unexpectedly succeeded");
    assert(
      /rolling back/.test(`${failedStart.stdout}${failedStart.stderr}`),
      `service-start failure did not trigger rollback:\n${failedStart.stdout}${failedStart.stderr}`,
    );
    const rollbackState = readJson(NodePath.join(rollbackT3Home, "runtime", "service-state.json"));
    assert(
      rollbackState.activeVersion === manifest.upstreamVersion,
      `rollback state is ${rollbackState.activeVersion}, expected ${manifest.upstreamVersion}`,
    );
    const rollbackUnit = NodeFS.readFileSync(rollbackUnitPath, "utf8");
    assert(
      rollbackUnit.includes(
        NodePath.join(rollbackT3Home, "runtime", "versions", manifest.upstreamVersion, "t3"),
      ),
      "rollback did not restore the previous boot service unit",
    );
    const rollbackOldRuntime = NodePath.join(
      rollbackT3Home,
      "runtime",
      "versions",
      manifest.upstreamVersion,
      "t3",
    );
    assert(
      NodeFS.readFileSync(rollbackOldRuntime, "utf8").includes("old-stock-runtime"),
      "rollback did not restore the previous runtime",
    );
    assert(
      NodeFS.readFileSync(NodePath.join(rollbackT3Home, "service.env"), "utf8") ===
        `${rollbackFixture.serviceEnvLines.join("\n")}\n`,
      "rollback did not restore service.env",
    );
    assert(
      NodeFS.readFileSync(rollbackFixture.oldLauncher, "utf8") ===
        `#!/bin/sh\nexec '${NodePath.join(rollbackT3Home, "runtime", "versions", manifest.upstreamVersion, "t3")}' "$@"\n`,
      "rollback did not restore the launcher",
    );
    assert(
      sha256File(rollbackFixture.settingsPath) === rollbackFixture.preserved.settings,
      "rollback changed settings.json",
    );
    if (manifest.version !== manifest.upstreamVersion) {
      assert(
        !NodeFS.existsSync(NodePath.join(rollbackT3Home, "runtime", "versions", manifest.version)),
        "rollback left the failed new runtime behind",
      );
    }
    await runCommand("systemctl", ["--user", "stop", "t3code.service"], {
      env: rollbackEnv,
      timeout: 30_000,
    }).catch(() => undefined);
    console.log("[migration] verified rollback after a service-start failure");

    return {
      ok: true,
      version: manifest.version,
      migratedRuntime: runtimeDir,
      port,
      failedUpdatePreservedService: true,
      rollbackVerified: true,
      nextVersion: input.nextManifest ? readJson(NodePath.resolve(input.nextManifest)).version : null,
    };
  } finally {
    await stopFakeService().catch(() => undefined);
    await localServer.close();
    if (nextServer !== undefined) await nextServer.close();
    if (process.env.KEEP_SCRATCH === "1") {
      console.error(`[migration] kept scratch directory at ${scratch}`);
    } else {
      NodeFS.rmSync(scratch, { recursive: true, force: true });
    }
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
        "usage: node scripts/validate-migration.mjs --archive <tar.gz> --manifest <manifest.json> [--next-archive <tar.gz> --next-manifest <manifest.json>] [--result <json>]",
      );
      process.exit(args.help ? 0 : 2);
    }
    const repoRoot = NodePath.resolve(NodeURL.fileURLToPath(new URL("..", import.meta.url)));
    const result = await validateMigration({
      repoRoot,
      installScript: NodePath.join(repoRoot, "scripts/install.sh"),
      archive: args.archive,
      manifest: args.manifest,
      nextArchive: args["next-archive"],
      nextManifest: args["next-manifest"],
    });
    if (args.result) writeJson(args.result, result);
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exit(1);
  }
}
