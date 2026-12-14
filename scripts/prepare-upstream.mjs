#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { loadCatalog, parseArgs, writeJson } from "./lib/catalog.mjs";

function git(args, cwd, options = {}) {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: options.inherit ? "inherit" : "pipe",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}:\n${result.stdout ?? ""}${result.stderr ?? ""}`);
  }
  return result.stdout?.trim() ?? "";
}

function isCommit(cwd, sha) {
  return (
    NodeChildProcess.spawnSync("git", ["cat-file", "-e", `${sha}^{commit}`], {
      cwd,
      stdio: "ignore",
    }).status === 0
  );
}

function ensureBaseCommits(directory, catalog) {
  const bases = [...new Set(catalog.patches.map((patch) => patch.baseCommit))].filter(Boolean);
  for (const base of bases) {
    if (isCommit(directory, base)) continue;
    git(["fetch", "--no-tags", "--depth=1", "origin", base], directory);
    if (!isCommit(directory, base)) {
      throw new Error(`Upstream base commit ${base} was not fetched; three-way patch application cannot run.`);
    }
  }
}

export function prepareUpstream({ directory, tag, commit, repoRoot }) {
  const catalog = loadCatalog(repoRoot);
  const target = NodePath.resolve(directory);
  NodeFS.mkdirSync(target, { recursive: true });
  if (!NodeFS.existsSync(NodePath.join(target, ".git"))) {
    git(["init", "-q"], target);
    git(["remote", "add", "origin", catalog.upstream.repository], target);
  } else {
    const remotes = git(["remote"], target);
    if (!remotes.split(/\r?\n/).includes("origin")) {
      git(["remote", "add", "origin", catalog.upstream.repository], target);
    } else {
      const current = git(["remote", "get-url", "origin"], target);
      if (current !== catalog.upstream.repository) {
        git(["remote", "set-url", "origin", catalog.upstream.repository], target);
      }
    }
  }

  if (tag !== undefined) {
    git(["fetch", "--no-tags", "--depth=1", "origin", `refs/tags/${tag}`], target);
    git(["checkout", "-q", "--force", "--detach", "FETCH_HEAD"], target);
  } else if (commit !== undefined) {
    git(["fetch", "--no-tags", "--depth=1", "origin", commit], target);
    git(["checkout", "-q", "--force", "--detach", "FETCH_HEAD"], target);
  } else {
    throw new Error("Provide --tag <tag> or --commit <sha>.");
  }
  git(["clean", "-fd"], target);
  ensureBaseCommits(target, catalog);
  const checkedOutCommit = git(["rev-parse", "HEAD"], target);
  return {
    directory: target,
    tag: tag ?? commit,
    commit: checkedOutCommit,
    upstreamRepository: catalog.upstream.repository,
  };
}

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const args = parseArgs();
    if (args.help || (!args.tag && !args.commit) || !args.directory) {
      console.error(
        "usage: node scripts/prepare-upstream.mjs --directory <dir> (--tag <upstream-tag> | --commit <sha>) [--output <json>]",
      );
      process.exit(args.help ? 0 : 2);
    }
    const result = prepareUpstream({
      directory: args.directory,
      tag: args.tag,
      commit: args.commit,
      repoRoot: args["repo-root"],
    });
    if (args.output) writeJson(args.output, result);
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
