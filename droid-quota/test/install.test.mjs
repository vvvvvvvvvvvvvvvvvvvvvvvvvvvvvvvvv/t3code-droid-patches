import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const quotaRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("install.sh renders the resolved Node binary and custom XDG paths into the unit", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "factory-quota-install-"));
  try {
    const home = path.join(scratch, "home");
    const dataHome = path.join(scratch, "custom-data");
    const configHome = path.join(scratch, "custom-config");
    const fakeBin = path.join(scratch, "fake-bin");
    const customNodeBin = path.join(scratch, "node-bin");
    const customNode = path.join(customNodeBin, "node");
    for (const directory of [home, dataHome, configHome, fakeBin, customNodeBin]) {
      fs.mkdirSync(directory, { recursive: true });
    }
    fs.symlinkSync(process.execPath, customNode);
    const systemctlLog = path.join(scratch, "systemctl.log");
    const systemctl = path.join(fakeBin, "systemctl");
    fs.writeFileSync(
      systemctl,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${systemctlLog}'\nexit 0\n`,
    );
    fs.chmodSync(systemctl, 0o755);

    const installed = spawnSync("bash", [path.join(quotaRoot, "install.sh")], {
      env: {
        ...process.env,
        HOME: home,
        XDG_DATA_HOME: dataHome,
        XDG_CONFIG_HOME: configHome,
        PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        FACTORY_QUOTA_NODE_BIN: customNode,
      },
      encoding: "utf8",
    });
    assert.equal(installed.status, 0, `${installed.stdout}${installed.stderr}`);

    const bridgePath = path.join(dataHome, "factory-droid-quota", "factory-quota-bridge.mjs");
    assert.equal(fs.existsSync(bridgePath), true);
    const unitPath = path.join(configHome, "systemd", "user", "factory-droid-quota.service");
    const unit = fs.readFileSync(unitPath, "utf8");
    assert.match(
      unit,
      new RegExp(`^ExecStart=${customNode.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")} ${bridgePath.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}$`, "m"),
    );
    assert.match(unit, /^WorkingDirectory=%h$/m);
    const log = fs.readFileSync(systemctlLog, "utf8");
    assert.match(log, /--user daemon-reload/);
    assert.match(log, /--user enable factory-droid-quota.service/);
    assert.match(log, /--user restart factory-droid-quota.service/);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
