import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { cliReleaseChannelOf, crossesReleaseTrack } from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import {
  DROID_PATCH_MARKER_ENV,
  DROID_PATCH_MARKER_RELATIVE_PATH,
  droidPatchFeedUrl,
  droidPatchManifestsMatch,
  readCurrentDroidPatchMarkerState,
  readDroidPatchMarkerAt,
  readDroidPatchMarkerStateAt,
  resolveDroidPatchFeedVersion,
  resolveDroidReleaseBaseUrl,
  type DroidPatchManifest,
} from "./droidDistribution.ts";
import { compareExactServiceVersions } from "./serviceProtocol.ts";

const marker: DroidPatchManifest = {
  schemaVersion: 1,
  version: "0.1.16",
  upstreamVersion: "0.1.16",
  upstreamTag: "v0.1.16",
  upstreamCommit: "64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff",
  patchRevision: 3,
  patchHash: "abc123",
  releaseBaseUrl: "https://github.com/example/t3code-droid-patches/releases/download",
  appliedPatches: ["0001-droid-background-continuation"],
  skippedPatches: [],
};

describe("Factory Droid patch distribution update safety", () => {
  it.effect("reads the marker packaged beside the runtime executable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const runtimeDir = yield* fs.makeTempDirectoryScoped({ prefix: "droid-marker-" });
      const markerPath = path.join(runtimeDir, DROID_PATCH_MARKER_RELATIVE_PATH);
      yield* fs.makeDirectory(path.dirname(markerPath), { recursive: true });
      yield* fs.writeFileString(markerPath, JSON.stringify(marker));

      expect(yield* readDroidPatchMarkerAt(fs, path, runtimeDir)).toEqual(marker);
      expect(yield* readDroidPatchMarkerStateAt(fs, path, runtimeDir)).toEqual({
        _tag: "valid",
        marker,
      });
      yield* fs.writeFileString(markerPath, JSON.stringify({ ...marker, patchRevision: "bad" }));
      expect(yield* readDroidPatchMarkerAt(fs, path, runtimeDir)).toBeUndefined();
      expect((yield* readDroidPatchMarkerStateAt(fs, path, runtimeDir))._tag).toBe("invalid");
      const missingOverride = yield* readCurrentDroidPatchMarkerState(fs, path).pipe(
        Effect.provideService(HostProcess.Environment, {
          [DROID_PATCH_MARKER_ENV]: path.join(runtimeDir, "missing-marker.json"),
        }),
      );
      expect(missingOverride._tag).toBe("invalid");
      yield* fs.writeFileString(markerPath, JSON.stringify(marker));
      const validOverride = yield* readCurrentDroidPatchMarkerState(fs, path).pipe(
        Effect.provideService(HostProcess.Environment, { [DROID_PATCH_MARKER_ENV]: markerPath }),
      );
      expect(validOverride).toEqual({ _tag: "valid", marker });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("falls back to the marker's mirror and refuses stock release URLs", () => {
    expect(resolveDroidReleaseBaseUrl(undefined, undefined)).toEqual({ baseUrl: undefined });
    expect(resolveDroidReleaseBaseUrl(undefined, marker)).toEqual({
      baseUrl: marker.releaseBaseUrl,
    });
    expect(
      resolveDroidReleaseBaseUrl("https://mirror.example.com/download", marker),
    ).toEqual({ baseUrl: "https://mirror.example.com/download" });
    for (const stockUrl of [
      "https://github.com/pingdotgg/t3code/releases/download",
      "https://github.com/PingDotGG/T3Code/releases/download/",
      "https://github.com/pingdotgg/t3code/releases/download?x=1",
    ]) {
      const stock = resolveDroidReleaseBaseUrl(stockUrl, marker);
      expect(stock.refusal).toContain("Refusing to replace");
    }
    const stockMarker = resolveDroidReleaseBaseUrl(undefined, {
      ...marker,
      releaseBaseUrl: "https://github.com/pingdotgg/t3code/releases/download",
    });
    expect(stockMarker.refusal).toContain("Refusing to replace");
    // Stock binaries keep upstream behavior because they have no marker.
    expect(
      resolveDroidReleaseBaseUrl("https://github.com/pingdotgg/t3code/releases/download", undefined),
    ).toEqual({ baseUrl: "https://github.com/pingdotgg/t3code/releases/download" });
  });

  it("keeps official client version comparison equal across droid revisions", () => {
    expect(compareSemverVersions("0.1.16+droid.2", "0.1.16")).toBe(0);
    expect(compareSemverVersions("0.1.17-nightly.20261214.6214+droid.2", "0.1.17-nightly.20261214.6214")).toBe(0);
  });

  it("orders same-upstream-version droid patch revisions without changing upstream semantics", () => {
    expect(compareExactServiceVersions("0.1.16+droid.1", "0.1.16")).toBe(1);
    expect(compareExactServiceVersions("0.1.16", "0.1.16+droid.1")).toBe(-1);
    expect(compareExactServiceVersions("0.1.16+droid.2", "0.1.16+droid.10")).toBe(-1);
    expect(compareExactServiceVersions("0.1.16+droid.10", "0.1.16+droid.2")).toBe(1);
    expect(compareExactServiceVersions("0.1.17", "0.1.16+droid.10")).toBe(1);
    expect(compareExactServiceVersions("2.0.0+one", "2.0.0+two")).toBe(0);
  });

  it("matches cached runtimes against the published patch revision", () => {
    expect(droidPatchManifestsMatch(marker, marker)).toBe(true);
    expect(droidPatchManifestsMatch(marker, { ...marker, patchRevision: 4 })).toBe(false);
    expect(droidPatchManifestsMatch(marker, { ...marker, patchHash: "other" })).toBe(false);
    expect(droidPatchManifestsMatch(marker, { ...marker, upstreamCommit: "other" })).toBe(false);
    expect(droidPatchManifestsMatch(marker, { ...marker, version: "0.1.16+droid.3" })).toBe(false);
  });

  it.effect("discovers the latest patched release from the mirror channel feed", () =>
    Effect.gen(function* () {
      const requested: string[] = [];
      const entry = {
        schemaVersion: 1 as const,
        channel: "stable" as const,
        version: "0.1.16+droid.2",
        upstreamVersion: "0.1.16",
        upstreamTag: "v0.1.16",
        upstreamCommit: "64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff",
        patchRevision: 2,
        patchHash: "patch-hash-2",
      };
      const httpClient = HttpClient.make((request) => {
        requested.push(request.url);
        if (request.url.startsWith("https://mirror.example.com/")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
          );
        }
        if (request.url.endsWith("/stable.json")) {
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(entry)));
        }
        if (request.url.endsWith("/nightly.json")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                ...entry,
                channel: "nightly",
                version: "0.1.17-nightly.20261214.6214+droid.2",
              }),
            ),
          );
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
        );
      });
      const input = {
        releaseBaseUrl: "https://github.com/example/t3code-droid-patches/releases/download",
      };
      const stable = yield* resolveDroidPatchFeedVersion({ ...input, channel: "stable" }).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
      expect(stable.version).toBe("0.1.16+droid.2");
      const nightly = yield* resolveDroidPatchFeedVersion({ ...input, channel: "nightly" }).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
      expect(nightly.version).toBe("0.1.17-nightly.20261214.6214+droid.2");
      expect(requested).toEqual([
        "https://github.com/example/t3code-droid-patches/releases/download/droid-patch-feed/stable.json",
        "https://github.com/example/t3code-droid-patches/releases/download/droid-patch-feed/nightly.json",
      ]);
      expect(droidPatchFeedUrl(input.releaseBaseUrl, "stable")).toBe(requested[0]);

      const missing = yield* resolveDroidPatchFeedVersion({
        releaseBaseUrl: "https://mirror.example.com/patches",
        channel: "stable",
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.flip,
      );
      expect(missing.reason).toBe(
        "No published stable patched release was found in the Factory Droid patch mirror.",
      );

      const wrongChannel = yield* resolveDroidPatchFeedVersion({
        ...input,
        channel: "stable",
      }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  ...entry,
                  channel: "nightly",
                  version: "0.1.17-nightly.20261214.6214",
                }),
              ),
            ),
          ),
        ),
        Effect.flip,
      );
      expect(wrongChannel.reason).toContain("unexpected shape");
    }),
  );

  it("recognizes nightlies with Factory Droid patch build metadata", () => {
    expect(cliReleaseChannelOf("0.1.17-nightly.20261214.6214")).toBe("nightly");
    expect(cliReleaseChannelOf("0.1.17-nightly.20261214.6214+droid.2")).toBe("nightly");
    expect(cliReleaseChannelOf("0.1.17+droid.2")).toBe("stable");
    expect(
      crossesReleaseTrack("0.1.16+droid.2", "0.1.17-nightly.20261214.6214+droid.2"),
    ).toBe(true);
    expect(crossesReleaseTrack("0.1.16", "0.1.16+droid.2")).toBe(false);
  });
});
