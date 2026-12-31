#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  REPO_ROOT,
  computePatchState,
  loadCatalog,
  parseArgs,
  readJson,
  sha256File,
  writeJson,
} from "./lib/catalog.mjs";

function run(command, args, options = {}) {
  const result = NodeChildProcess.spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", ...options.env },
    ...options,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function copyTree(source, destination) {
  if (!NodeFS.existsSync(source)) return;
  for (const entry of NodeFS.readdirSync(source, { withFileTypes: true })) {
    const from = NodePath.join(source, entry.name);
    const to = NodePath.join(destination, entry.name);
    if (entry.isDirectory()) {
      NodeFS.mkdirSync(to, { recursive: true });
      copyTree(from, to);
    } else if (entry.isFile()) {
      NodeFS.mkdirSync(NodePath.dirname(to), { recursive: true });
      NodeFS.copyFileSync(from, to);
    }
  }
}

function installBehavioralTests(catalog, upstreamDir) {
  copyTree(NodePath.join(catalog.repoRoot, "tests/upstream"), upstreamDir);
}

function runTests(upstreamDir, testFiles, label) {
  const missing = testFiles.filter((file) => !NodeFS.existsSync(NodePath.join(upstreamDir, file)));
  if (missing.length > 0) {
    return {
      status: 1,
      stdout: "",
      stderr: `Missing behavioral test file(s): ${missing.join(", ")}`,
    };
  }
  const vp = NodePath.join(upstreamDir, "node_modules", ".bin", "vp");
  if (!NodeFS.existsSync(vp)) {
    throw new Error(`Upstream dependencies are not installed (missing ${vp}). Run vp install first.`);
  }
  const result = run(vp, ["test", "run", ...testFiles, "--reporter=dot"], {
    cwd: upstreamDir,
  });
  if (result.status !== 0 && process.env.DEBUG_TESTS === "1") {
    process.stderr.write(`--- ${label} failed ---\n${result.stdout}\n${result.stderr}\n`);
  }
  return result;
}

function outputTail(result) {
  const text = `${result.stdout}\n${result.stderr}`
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .slice(-80)
    .join("\n");
  return text;
}

export function applyAndTest({
  repoRoot = REPO_ROOT,
  upstreamDir,
  tag,
  output,
  applyOnly = false,
  expectManifest,
}) {
  const catalog = loadCatalog(repoRoot);
  if (!NodeFS.existsSync(NodePath.join(upstreamDir, ".git"))) {
    throw new Error(`${upstreamDir} is not a Git checkout of upstream T3 Code.`);
  }
  const dirtyTrackedBefore = run("git", ["diff", "--quiet", "--ignore-submodules"], {
    cwd: upstreamDir,
  });
  if (dirtyTrackedBefore.status !== 0) {
    throw new Error(`Upstream checkout ${upstreamDir} has uncommitted tracked changes.`);
  }
  const upstreamCommit = run("git", ["rev-parse", "HEAD"], { cwd: upstreamDir }).stdout.trim();
  const patchState = computePatchState(catalog);

  let expectedAppliedPatchIds;
  if (applyOnly) {
    if (!expectManifest) {
      throw new Error("--apply-only requires --expect-manifest <manifest-partial.json>.");
    }
    const manifest = readJson(expectManifest);
    if (manifest.patchHash !== patchState.patchHash) {
      throw new Error(
        `Prepared manifest patchHash ${manifest.patchHash} does not match current patch hash ${patchState.patchHash}.`,
      );
    }
    if (!Array.isArray(manifest.appliedPatches)) {
      throw new Error("Prepared manifest is missing appliedPatches.");
    }
    const catalogIds = new Set(catalog.patches.map((patch) => patch.id));
    for (const id of manifest.appliedPatches) {
      if (!catalogIds.has(id)) {
        throw new Error(`Prepared manifest names unknown patch ${id}.`);
      }
    }
    expectedAppliedPatchIds = new Set(manifest.appliedPatches);
    for (const patch of catalog.patches) {
      if (patch.alwaysApply === true && !expectedAppliedPatchIds.has(patch.id)) {
        throw new Error(`Prepared manifest skipped alwaysApply patch ${patch.id}.`);
      }
    }
  } else {
    installBehavioralTests(catalog, upstreamDir);
  }

  const appliedPatches = [];
  const skippedPatches = [];
  const appliedPatchDetails = [];
  const skippedPatchDetails = [];

  for (const patch of catalog.patches) {
    const tests = patch.tests ?? [];
    if (applyOnly) {
      if (!expectedAppliedPatchIds.has(patch.id)) {
        console.log(`[patch] skip ${patch.id}: skipped by prepared manifest`);
        skippedPatches.push(patch.id);
        skippedPatchDetails.push({
          id: patch.id,
          reason: "skipped by prepared manifest",
        });
        continue;
      }
      console.log(`[patch] ${patch.id}: applying from prepared patch plan`);
    } else if (patch.alwaysApply !== true) {
      const stockCheck = runTests(upstreamDir, tests, `stock check ${patch.id}`);
      if (stockCheck.status === 0) {
        console.log(`[patch] skip ${patch.id}: behavioral tests already pass on upstream`);
        skippedPatches.push(patch.id);
        skippedPatchDetails.push({
          id: patch.id,
          reason: "behavioral tests pass on upstream without this patch",
        });
        continue;
      }
      console.log(`[patch] ${patch.id}: upstream lacks the behavior; applying`);
    } else {
      console.log(`[patch] ${patch.id}: distribution patch; applying`);
    }

    const candidates = patch.absoluteFiles ?? [patch.absoluteFile];
    let appliedFile;
    let lastFailure;
    for (const candidate of candidates) {
      // Attempt the patch against the index so a conflicting variant cannot leave the next
      // candidate's worktree or index dirty. A failed candidate restores the snapshot and the
      // loop tries the next variant; a successful one materializes the index into the worktree.
      run("git", ["add", "-A"], { cwd: upstreamDir });
      const snapshot = run("git", ["write-tree"], { cwd: upstreamDir });
      if (snapshot.status !== 0) {
        throw new Error(`Failed to snapshot ${upstreamDir}:\n${outputTail(snapshot)}`);
      }
      const applyResult = run(
        "git",
        ["apply", "--3way", "--cached", "--whitespace=nowarn", candidate],
        { cwd: upstreamDir },
      );
      if (applyResult.status !== 0) {
        lastFailure = applyResult;
        const restoreResult = run("git", ["read-tree", snapshot.stdout.trim()], {
          cwd: upstreamDir,
        });
        if (restoreResult.status !== 0) {
          throw new Error(
            `Failed to restore ${upstreamDir} after ${patch.id}:\n${outputTail(restoreResult)}`,
          );
        }
        continue;
      }
      const checkoutResult = run("git", ["checkout-index", "-a", "-f"], { cwd: upstreamDir });
      if (checkoutResult.status !== 0) {
        throw new Error(
          `Failed to write ${patch.id} into ${upstreamDir}:\n${outputTail(checkoutResult)}`,
        );
      }
      appliedFile = candidate;
      break;
    }
    if (appliedFile === undefined) {
      throw new Error(
        `Failed to apply ${patch.id} with git apply --3way:\n${outputTail(lastFailure ?? { stdout: "", stderr: "" })}`,
      );
    }
    if (appliedFile !== patch.absoluteFile) {
      console.log(`[patch] ${patch.id}: using fallback ${NodePath.basename(appliedFile)}`);
    }
    if (!applyOnly && tests.length > 0) {
      const afterApply = runTests(upstreamDir, tests, `post-apply check ${patch.id}`);
      if (afterApply.status !== 0) {
        throw new Error(
          `Behavioral tests for ${patch.id} failed after applying the patch:\n${outputTail(afterApply)}`,
        );
      }
    }
    appliedPatches.push(patch.id);
    appliedPatchDetails.push({
      id: patch.id,
      sha256: sha256File(appliedFile),
      baseCommit: patch.baseCommit,
      issues: patch.issues,
    });
    console.log(
      applyOnly
        ? `[patch] ${patch.id}: applied`
        : `[patch] ${patch.id}: applied and behavioral tests passed`,
    );
  }

  let finalFiles = [];
  if (!applyOnly) {
    const focusedPath = NodePath.join(repoRoot, "tests/upstream-focused.json");
    const focusedConfigured = NodeFS.existsSync(focusedPath) ? readJson(focusedPath) : [];
    const focused = focusedConfigured.map((file) => {
      if (NodeFS.existsSync(NodePath.join(upstreamDir, file))) return file;
      // Upstream renamed V2 ACP adapter test files to versionless names. Keep the
      // configured suites running by resolving the renamed counterpart instead of
      // silently dropping coverage when an upstream rename lands.
      const versionless = file.replace(/(^|\/)([^/]+?)V2(\.test\.ts)$/, "$1$2$3");
      if (versionless !== file && NodeFS.existsSync(NodePath.join(upstreamDir, versionless))) {
        console.log(`[test] using renamed upstream test ${versionless} for ${file}`);
        return versionless;
      }
      throw new Error(
        `Focused upstream test ${file} is missing and no renamed counterpart was found. Update tests/upstream-focused.json for the current upstream layout.`,
      );
    });
    const regressionFiles = catalog.patches.flatMap((patch) => patch.tests ?? []);
    finalFiles = [...new Set([...regressionFiles, ...focused])];
    if (finalFiles.length > 0) {
      console.log(`[test] running ${finalFiles.length} regression and focused upstream test files`);
      const finalCheck = runTests(upstreamDir, finalFiles, "final regression suite");
      if (finalCheck.status !== 0) {
        throw new Error(`Final regression suite failed:\n${outputTail(finalCheck)}`);
      }
    }
  }

  const result = {
    upstreamTag: tag,
    upstreamCommit,
    patchRevision: patchState.patchRevision,
    patchHash: patchState.patchHash,
    appliedPatches,
    skippedPatches,
    appliedPatchDetails,
    skippedPatchDetails,
    tests: {
      stockSupersededPatches: skippedPatches,
      finalTestFiles: finalFiles,
    },
  };
  if (output) writeJson(output, result);
  return result;
}

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const args = parseArgs();
    if (args.help || !args.upstream || !args.tag) {
      console.error(
        "usage: node scripts/apply-and-test.mjs --upstream <dir> --tag <upstream-tag> [--output <json>] [--apply-only --expect-manifest <manifest-partial.json>]",
      );
      process.exit(args.help ? 0 : 2);
    }
    const applyOnly = args["apply-only"] === true;
    const expectManifest = args["expect-manifest"]
      ? NodePath.resolve(args["expect-manifest"])
      : undefined;
    if (args["expect-manifest"] && !applyOnly) {
      throw new Error("--expect-manifest is only valid with --apply-only.");
    }
    const result = applyAndTest({
      upstreamDir: NodePath.resolve(args.upstream),
      tag: args.tag,
      output: args.output ? NodePath.resolve(args.output) : undefined,
      applyOnly,
      expectManifest,
    });
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
