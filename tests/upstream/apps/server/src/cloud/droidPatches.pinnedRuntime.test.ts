import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  DROID_PATCH_MARKER_ENV,
  DROID_PATCH_MARKER_RELATIVE_PATH,
  type DroidPatchManifest,
} from "../cloud/droidDistribution.ts";
import {
  ensurePinnedRuntimeInstalled,
  pinnedRuntimePaths,
} from "../cloud/pinnedRuntime.ts";
import * as ProcessRunner from "../processRunner.ts";

const releaseBaseUrl = "https://github.com/example/t3code-droid-patches/releases/download";
const archiveName = (version: string) => `t3-${version}-linux-x64.tar.gz`;
const markerFor = (version: string, patchRevision: number, patchHash: string): DroidPatchManifest => ({
  schemaVersion: 1,
  version,
  upstreamVersion: "0.1.16",
  upstreamTag: "v0.1.16",
  upstreamCommit: "64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff",
  patchRevision,
  patchHash,
  releaseBaseUrl,
  appliedPatches: ["0006-droid-update-safety"],
  skippedPatches: [],
});

const hexOf = (bytes: Uint8Array) =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", bytes)).pipe(
    Effect.map((digest) =>
      Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
    ),
  );

const archiveBytes = new TextEncoder().encode("factory droid patch runtime archive");

const responseReleaseClient = (input: {
  readonly version: string;
  readonly manifest: DroidPatchManifest;
  readonly checksums: string;
  readonly requests: string[];
  readonly missing?: boolean;
}) =>
  HttpClient.make((request) => {
    input.requests.push(request.url);
    if (input.missing === true) {
      return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 404 })));
    }
    if (request.url.endsWith("/droid-patch-manifest.json")) {
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(input.manifest)));
    }
    if (request.url.endsWith("/SHA256SUMS")) {
      return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(input.checksums)));
    }
    return Effect.succeed(
      HttpClientResponse.fromWeb(request, new Response(archiveBytes as BodyInit)),
    );
  });

const extractingRunner = (
  fs: { makeDirectory: (path: string, options: { recursive: boolean }) => Effect.Effect<void, unknown>; writeFileString: (path: string, text: string) => Effect.Effect<void, unknown> },
  path: { dirname: (value: string) => string; join: (...parts: string[]) => string },
  marker: DroidPatchManifest | undefined,
  commands: string[],
) =>
  ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.gen(function* () {
        commands.push(input.command);
        const targetIndex = input.args.indexOf("-C");
        const stagingDir = input.args[targetIndex + 1];
        if (input.command !== "tar" || stagingDir === undefined) {
          return yield* Effect.die(`unexpected command ${input.command}`);
        }
        yield* fs.writeFileString(path.join(stagingDir, "t3"), "#!/bin/sh\n") as Effect.Effect<void>;
        if (marker !== undefined) {
          const markerPath = path.join(stagingDir, DROID_PATCH_MARKER_RELATIVE_PATH);
          yield* fs.makeDirectory(path.dirname(markerPath), { recursive: true }) as Effect.Effect<void>;
          yield* fs.writeFileString(markerPath, JSON.stringify(marker)) as Effect.Effect<void>;
        }
        return {
          stdout: "",
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }).pipe(Effect.orDie),
  });

const withActiveMarker = <A, E, R>(
  baseDir: string,
  activeMarker: DroidPatchManifest,
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const markerPath = path.join(baseDir, "active-marker.json");
    yield* fs.writeFileString(markerPath, JSON.stringify(activeMarker));
    return yield* effect.pipe(
      Effect.provideService(HostProcess.Environment, {
        [DROID_PATCH_MARKER_ENV]: markerPath,
      }),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Architecture, "x64"),
    );
  });

const install = (input: {
  readonly baseDir: string;
  readonly version: string;
  readonly httpClient: HttpClient.HttpClient;
  readonly runner: ProcessRunner.ProcessRunner["Service"];
  readonly releaseBaseUrl?: string | undefined;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* ensurePinnedRuntimeInstalled({
      baseDir: input.baseDir,
      version: input.version,
      fs,
      path,
      platform: "linux",
      arch: "x64",
      httpClient: input.httpClient,
      runner: input.runner,
      ...(input.releaseBaseUrl === undefined ? {} : { releaseBaseUrl: input.releaseBaseUrl }),
      validate: () => Effect.void,
    });
  });

describe("Factory Droid pinned runtime installation", () => {
  it.effect("replaces a cached stock runtime and verifies the patched marker", () =>
    Effect.sync(() => undefined).pipe(
      Effect.provide(NodeServices.layer),
      Effect.andThen(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "droid-stock-cache-" });
          const version = "0.1.16+droid.2";
          const expected = markerFor(version, 2, "patch-hash-2");
          const checksum = yield* hexOf(archiveBytes);
          const paths = pinnedRuntimePaths(path, baseDir, version, "linux");
          yield* fs.makeDirectory(paths.versionDir, { recursive: true });
          yield* fs.writeFileString(paths.entryPath, "#!/bin/sh\necho stock\n");
          yield* fs.writeFileString(paths.sentinelPath, `${version}\n`);

          const requests: string[] = [];
          const commands: string[] = [];
          const runner = extractingRunner(fs, path, expected, commands);
          const installed = yield* withActiveMarker(
            baseDir,
            expected,
            install({
              baseDir,
              version,
              httpClient: responseReleaseClient({
                version,
                manifest: expected,
                checksums: `${checksum}  ${archiveName(version)}\n`,
                requests,
              }),
              runner,
            }),
          );

          expect(installed.entryPath).toBe(paths.entryPath);
          expect(requests).toEqual([
            `${releaseBaseUrl}/v${encodeURIComponent(version)}/droid-patch-manifest.json`,
            `${releaseBaseUrl}/v${encodeURIComponent(version)}/SHA256SUMS`,
            `${releaseBaseUrl}/v${encodeURIComponent(version)}/${encodeURIComponent(archiveName(version))}`,
          ]);
          expect(commands).toEqual(["tar"]);
          const marker = JSON.parse(
            yield* fs.readFileString(path.join(paths.versionDir, DROID_PATCH_MARKER_RELATIVE_PATH)),
          ) as DroidPatchManifest;
          expect(marker).toEqual(expected);
          expect(yield* fs.readFileString(paths.sentinelPath)).toBe(`${version}\n`);
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
    ),
  );

  it.effect("installs a plain upstream version from the mirror for official clients", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "droid-plain-version-" });
      const version = "0.1.16";
      const expected = markerFor(version, 1, "patch-hash-1");
      const checksum = yield* hexOf(archiveBytes);
      const requests: string[] = [];
      const runner = extractingRunner(fs, path, expected, []);
      yield* withActiveMarker(
        baseDir,
        expected,
        install({
          baseDir,
          version,
          httpClient: responseReleaseClient({
            version,
            manifest: expected,
            checksums: `${checksum}  ${archiveName(version)}\n`,
            requests,
          }),
          runner,
        }),
      );
      const paths = pinnedRuntimePaths(path, baseDir, version, "linux");
      expect(
        yield* fs.exists(path.join(paths.versionDir, DROID_PATCH_MARKER_RELATIVE_PATH)),
      ).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a missing patched release without falling back to stock GitHub", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "droid-missing-release-" });
      const version = "0.1.17";
      const active = markerFor("0.1.16+droid.2", 2, "patch-hash-2");
      const requests: string[] = [];
      const error = yield* withActiveMarker(
        baseDir,
        active,
        install({
          baseDir,
          version,
          httpClient: responseReleaseClient({
            version,
            manifest: active,
            checksums: "",
            requests,
            missing: true,
          }),
          runner: extractingRunner(fs, path, undefined, []),
        }).pipe(Effect.flip),
      );
      expect(error.step).toBe("finding droid-patch-manifest.json in the t3 release");
      expect(requests).toEqual([
        `${releaseBaseUrl}/v${encodeURIComponent(version)}/droid-patch-manifest.json`,
      ]);
      expect(requests.some((url) => url.includes("pingdotgg/t3code"))).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("re-downloads a cached runtime when the published patch manifest changed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "droid-stale-cache-" });
      const version = "0.1.16+droid.2";
      const stale = markerFor(version, 1, "patch-hash-1");
      const expected = markerFor(version, 2, "patch-hash-2");
      const checksum = yield* hexOf(archiveBytes);
      const paths = pinnedRuntimePaths(path, baseDir, version, "linux");
      yield* fs.makeDirectory(path.join(paths.versionDir, "client"), { recursive: true });
      yield* fs.writeFileString(paths.entryPath, "#!/bin/sh\n");
      yield* fs.writeFileString(paths.sentinelPath, `${version}\n`);
      yield* fs.writeFileString(
        path.join(paths.versionDir, DROID_PATCH_MARKER_RELATIVE_PATH),
        JSON.stringify(stale),
      );
      const requests: string[] = [];
      yield* withActiveMarker(
        baseDir,
        expected,
        install({
          baseDir,
          version,
          httpClient: responseReleaseClient({
            version,
            manifest: expected,
            checksums: `${checksum}  ${archiveName(version)}\n`,
            requests,
          }),
          runner: extractingRunner(fs, path, expected, []),
        }),
      );
      const marker = JSON.parse(
        yield* fs.readFileString(path.join(paths.versionDir, DROID_PATCH_MARKER_RELATIVE_PATH)),
      ) as DroidPatchManifest;
      expect(marker).toEqual(expected);
      expect(requests).toContain(
        `${releaseBaseUrl}/v${encodeURIComponent(version)}/${encodeURIComponent(archiveName(version))}`,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects an archive whose packaged marker disagrees with the manifest", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "droid-bad-marker-" });
      const version = "0.1.16+droid.3";
      const expected = markerFor(version, 3, "patch-hash-3");
      const checksum = yield* hexOf(archiveBytes);
      const requests: string[] = [];
      const error = yield* withActiveMarker(
        baseDir,
        expected,
        install({
          baseDir,
          version,
          httpClient: responseReleaseClient({
            version,
            manifest: expected,
            checksums: `${checksum}  ${archiveName(version)}\n`,
            requests,
          }),
          runner: extractingRunner(fs, path, markerFor(version, 3, "tampered"), []),
        }).pipe(Effect.flip),
      );
      expect(error.step).toBe("verifying the Factory Droid patch manifest");
      const paths = pinnedRuntimePaths(path, baseDir, version, "linux");
      expect(yield* fs.exists(paths.entryPath)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves a cached runtime when the replacement manifest fetch fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "droid-preserve-cache-" });
      const version = "0.1.16+droid.4";
      const stale = markerFor(version, 1, "patch-hash-1");
      const expected = markerFor(version, 4, "patch-hash-4");
      const paths = pinnedRuntimePaths(path, baseDir, version, "linux");
      yield* fs.makeDirectory(path.join(paths.versionDir, "client"), { recursive: true });
      yield* fs.writeFileString(paths.entryPath, "#!/bin/sh\necho old\n");
      yield* fs.writeFileString(paths.sentinelPath, `${version}\n`);
      const markerPath = path.join(paths.versionDir, DROID_PATCH_MARKER_RELATIVE_PATH);
      yield* fs.writeFileString(markerPath, JSON.stringify(stale));
      const requests: string[] = [];
      const error = yield* withActiveMarker(
        baseDir,
        expected,
        install({
          baseDir,
          version,
          httpClient: responseReleaseClient({
            version,
            manifest: expected,
            checksums: "",
            requests,
            missing: true,
          }),
          runner: extractingRunner(fs, path, expected, []),
        }).pipe(Effect.flip),
      );
      expect(error.step).toBe("finding droid-patch-manifest.json in the t3 release");
      expect(yield* fs.readFileString(paths.entryPath)).toBe("#!/bin/sh\necho old\n");
      expect(yield* fs.readFileString(paths.sentinelPath)).toBe(`${version}\n`);
      expect(JSON.parse(yield* fs.readFileString(markerPath))).toEqual(stale);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves an unmarked stock cache until a verified replacement is available", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "droid-preserve-stock-" });
      const version = "0.1.16+droid.4";
      const active = markerFor("0.1.16+droid.3", 3, "patch-hash-3");
      const paths = pinnedRuntimePaths(path, baseDir, version, "linux");
      yield* fs.makeDirectory(paths.versionDir, { recursive: true });
      yield* fs.writeFileString(paths.entryPath, "#!/bin/sh\necho stock\n");
      yield* fs.writeFileString(paths.sentinelPath, `${version}\n`);
      const requests: string[] = [];
      const error = yield* withActiveMarker(
        baseDir,
        active,
        install({
          baseDir,
          version,
          httpClient: responseReleaseClient({
            version,
            manifest: active,
            checksums: "",
            requests,
            missing: true,
          }),
          runner: extractingRunner(fs, path, undefined, []),
        }).pipe(Effect.flip),
      );
      expect(error.step).toBe("finding droid-patch-manifest.json in the t3 release");
      expect(yield* fs.readFileString(paths.entryPath)).toBe("#!/bin/sh\necho stock\n");
      expect(yield* fs.readFileString(paths.sentinelPath)).toBe(`${version}\n`);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("fails closed when the active patch marker is invalid", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "droid-invalid-marker-" });
      const markerPath = path.join(baseDir, "invalid-marker.json");
      yield* fs.writeFileString(markerPath, "{\"schemaVersion\":1,\"version\":\"broken\"}\n");
      const requests: string[] = [];
      const error = yield* install({
        baseDir,
        version: "0.1.16",
        httpClient: responseReleaseClient({
          version: "0.1.16",
          manifest: markerFor("0.1.16", 1, "patch-hash-1"),
          checksums: "",
          requests,
          missing: true,
        }),
        runner: extractingRunner(fs, path, undefined, []),
      }).pipe(
        Effect.provideService(HostProcess.Environment, {
          [DROID_PATCH_MARKER_ENV]: markerPath,
        }),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Architecture, "x64"),
        Effect.flip,
      );
      expect(error.step).toContain("validating the Factory Droid patch marker");
      expect(requests).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a configured stock T3 release URL for a patched runtime", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "droid-stock-url-" });
      const version = "0.1.17";
      const active = markerFor("0.1.16+droid.2", 2, "patch-hash-2");
      const requests: string[] = [];
      const error = yield* withActiveMarker(
        baseDir,
        active,
        install({
          baseDir,
          version,
          releaseBaseUrl: "https://github.com/pingdotgg/t3code/releases/download",
          httpClient: responseReleaseClient({
            version,
            manifest: active,
            checksums: "",
            requests,
          }),
          runner: extractingRunner(fs, path, undefined, []),
        }).pipe(Effect.flip),
      );
      expect(error.step).toContain("Refusing to replace this Factory Droid patched server");
      expect(requests).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
