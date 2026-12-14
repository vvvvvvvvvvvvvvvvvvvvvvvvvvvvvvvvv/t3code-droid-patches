#!/usr/bin/env node
/**
 * Add or remove the Factory Droid HTTP quota source in T3 Code's settings.
 * Run with `install` or `remove`. T3 Code notices the settings file change;
 * open Usage -> Limits (or reload the app) to see it.
 */
import { constants } from "node:fs";
import { chmod, copyFile, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const action = process.argv[2];
if (action !== "install" && action !== "remove") {
  console.error("usage: node configure-t3.mjs install|remove");
  process.exit(2);
}

const t3Home = process.env.T3CODE_HOME || join(homedir(), ".t3");
const settingsPath = join(t3Home, "userdata", "settings.json");
const sourceId = process.env.FACTORY_QUOTA_SOURCE_ID || "factory-droid";
const port = process.env.FACTORY_QUOTA_PORT || "18767";
const sourceLabel = process.env.FACTORY_QUOTA_SOURCE_LABEL || "🤖 Factory Droid";

const raw = await readFile(settingsPath, "utf8");
const settings = JSON.parse(raw);
const mode = (await stat(settingsPath)).mode & 0o777;

if (action === "install") {
  await copyFile(
    settingsPath,
    `${settingsPath}.bak-factory-droid-quota`,
    constants.COPYFILE_EXCL,
  ).catch((error) => {
    if (error?.code !== "EEXIST") throw error;
  });
  settings.usageLimitSources = {
    ...(settings.usageLimitSources || {}),
    [sourceId]: {
      kind: "http",
      label: sourceLabel,
      url: `http://127.0.0.1:${port}/usage`,
      managementKey: "",
      enabled: true,
    },
  };
} else {
  if (settings.usageLimitSources) {
    delete settings.usageLimitSources[sourceId];
    if (Object.keys(settings.usageLimitSources).length === 0) {
      delete settings.usageLimitSources;
    }
  }
}

const temporaryPath = `${settingsPath}.tmp-${process.pid}`;
await writeFile(temporaryPath, `${JSON.stringify(settings, null, 2)}\n`, { mode });
await chmod(temporaryPath, mode);
await rename(temporaryPath, settingsPath);
console.log(
  action === "install"
    ? `Configured T3 Code source ${sourceId} -> http://127.0.0.1:${port}/usage`
    : `Removed T3 Code source ${sourceId}`,
);
