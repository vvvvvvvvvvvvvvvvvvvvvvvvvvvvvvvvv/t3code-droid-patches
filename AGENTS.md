# AGENTS.md

## Hard rule: CI-only validation

- Never run typechecks (`tsc`, `tsgo`, `effect-tsgo`, `vp check`, etc.), tests, builds, smokes, or other heavy validation on the user's machine unless the user explicitly asks for it in that request. Typechecking in particular has exhausted RAM here; do not run it locally.
- Dependency installs (e.g. `pnpm install`) are fine when actually needed for lightweight work.
- GitHub Actions is the validation environment. Commit and push changes, then let CI run validation, tests, builds, and release checks.
- On the user's machine, limit work to lightweight file inspection, editing, dependency installation, and Git operations. If a command may use significant CPU/RAM or take minutes, do not run it locally; hand it to CI instead.
- Validate workflow commands (`node --test scripts/test/*.test.mjs`, `sh -n scripts/install.sh`, `node scripts/apply-and-test.mjs ...`) and README local-build steps are for CI or explicit user requests only.

## Repository model

- This is not a T3 Code fork. It overlays server-side Factory Droid patches onto upstream `pingdotgg/t3code` Linux x64 releases and publishes them from `vvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvv/t3code-droid-patches`.
- `patches/index.json` is the patch catalog and defines apply order, test files, `alwaysApply`, and base metadata. All patch files target upstream base `v0.1.16` (`64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff`); `scripts/prepare-upstream.mjs` fetches the target tag plus those base commits so `git apply --3way` works.
- `scripts/apply-and-test.mjs` copies `tests/upstream/` into the upstream checkout, runs each patch's behavioral tests on stock upstream, skips ordinary patches whose tests already pass there, applies patches with `git apply --3way`, then runs the behavioral and focused suites (`tests/upstream-focused.json`).
- Patch `0006-droid-update-safety` is the distribution patch (`alwaysApply: true`). It keeps patched installs on the patch mirror/feed, verifies the packaged marker and release manifest, refuses stock T3 release URLs, and orders `+droid.<n>` revisions.
- The root has no `package.json`; release/planning tooling in `scripts/` is dependency-free Node ESM. Upstream uses Vite+ and Node 26 in CI, not locally.

## Patch and release gotchas

- When an upstream change breaks a patch, follow README "Exceptional patch maintenance": create a scratch upstream checkout at the target tag, apply and temporarily commit earlier patches, resolve the failing patch, export only that patch's files with `git diff HEAD -- <files> > patches/<id>.patch`, update `patches/index.json` if test paths change, then commit and push.
- `.github/workflows/release.yml` polls upstream stable and nightly releases every 30 minutes (`17,47 * * * *`). For manual runs use `gh workflow run release.yml -f channel=nightly` (or `-f upstream_tag=vX.Y.Z`), then inspect the run with `gh run list/view`.
- Any edit under `patches/`, `tests/upstream/`, or `scripts/` changes the computed patch hash/revision, so the release planner may publish the same upstream version as `+droid.<revision>`; never rewrite or delete an already-published release.
- Never delete the rolling `droid-patch-feed` release; patched servers read its `stable.json`/`nightly.json` assets for update discovery. Never point a patched installation at a stock T3 release URL/feed; stock servers have no marker and must keep stock behavior.
- Release publication is staged: draft, upload assets, verify manifest/checksums/asset sizes, then make public and advance the channel feed. Failed validation must not publish assets or advance the feed.
