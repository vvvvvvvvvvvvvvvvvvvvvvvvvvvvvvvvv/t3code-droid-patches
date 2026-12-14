import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { AcpRegistryDriver } from "./driver.ts";
import { AcpRegistrySettings } from "../settings.ts";

const settings = Schema.decodeSync(AcpRegistrySettings);

type UsageReader = {
  readonly kind: string;
  readonly provider?: string;
  readonly scan?: (input: {
    readonly instances: ReadonlyArray<{
      readonly instanceId: ReturnType<typeof ProviderInstanceId.make>;
      readonly config: ReturnType<typeof settings> | undefined;
      readonly environment: Record<string, string | undefined>;
      readonly configured: boolean;
    }>;
    readonly settings: typeof DEFAULT_SERVER_SETTINGS;
    readonly windowStartMs: number;
    readonly retentionCutoffMs: number;
    readonly awaitRefresh: boolean;
  }) => Effect.Effect<ReadonlyArray<Record<string, unknown>>, unknown, never>;
};

const driverUsageReader = () => {
  const reader = (AcpRegistryDriver as unknown as { readonly usage?: UsageReader }).usage;
  if (reader === undefined) {
    throw new Error("Factory Droid usage reader is missing from the ACP Registry driver.");
  }
  return reader;
};

const writeJson = Effect.fn(function* (filePath: string, body: unknown) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fs.writeFileString(filePath, `${JSON.stringify(body, null, 2)}\n`);
});

describe("Factory Droid usage telemetry", () => {
  it.effect("records exclusive session tokens and Factory credits per model", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "factory-usage-test-" });
      const sessions = path.join(home, "factory", "sessions");
      yield* writeJson(path.join(sessions, "project-a", "ses-1.settings.json"), {
        model: "claude-opus-5-5",
        providerLockTimestamp: "2026-12-04T02:40:33.351Z",
        tokenUsage: {
          inputTokens: 1549,
          outputTokens: 48,
          cacheCreationTokens: 8779,
          cacheReadTokens: 16454,
          thinkingTokens: 10,
          factoryCredits: 566,
          byModel: {
            "claude-opus-5-5": {
              inputTokens: 1500,
              outputTokens: 24,
              cacheCreationTokens: 8779,
              cacheReadTokens: 16454,
              thinkingTokens: 10,
              factoryCredits: 537,
            },
            "claude-sonnet-5-5": {
              inputTokens: 49,
              outputTokens: 24,
              cacheReadTokens: 512,
              thinkingTokens: 0,
              factoryCredits: 29,
            },
          },
        },
      });
      // Subagent sessions are included in the parent's inclusive usage and must not double-count.
      yield* writeJson(path.join(sessions, "project-b", "ses-sub.settings.json"), {
        model: "claude-opus-5-5",
        callingSessionId: "ses-1",
        providerLockTimestamp: "2026-12-04T03:00:00.000Z",
        tokenUsage: { inputTokens: 9_999, outputTokens: 9_999 },
      });
      // Session without a model breakdown still records its session model.
      yield* writeJson(path.join(sessions, "project-b", "ses-old.settings.json"), {
        model: "glm-5.3-flash",
        providerLockTimestamp: "2026-12-04T04:00:00.000Z",
        tokenUsage: { inputTokens: 100, outputTokens: 20, thinkingTokens: 3, factoryCredits: 42 },
      });
      // Outside the requested window.
      yield* writeJson(path.join(sessions, "project-b", "ses-before.settings.json"), {
        model: "glm-5.3-flash",
        providerLockTimestamp: "2026-10-01T00:00:00.000Z",
        tokenUsage: { inputTokens: 100, outputTokens: 20 },
      });

      const reader = driverUsageReader();
      if (reader.kind !== "scan" || reader.scan === undefined) {
        throw new Error("Expected a scan reader");
      }
      const sources = yield* reader.scan({
        instances: [
          {
            instanceId: ProviderInstanceId.make("acpRegistry_factory_droid"),
            config: settings({ agentId: "factory-droid" }),
            environment: { FACTORY_HOME: path.join(home, "factory") },
            configured: true,
          },
          {
            instanceId: ProviderInstanceId.make("local-droid"),
            config: settings({ source: "local", commandPath: "/usr/local/bin/droid" }),
            environment: { FACTORY_HOME: path.join(home, "factory") },
            configured: true,
          },
          {
            instanceId: ProviderInstanceId.make("unrelated"),
            config: settings({ source: "local", commandPath: "/bin/other" }),
            environment: { FACTORY_HOME: path.join(home, "factory") },
            configured: true,
          },
        ],
        settings: DEFAULT_SERVER_SETTINGS,
        windowStartMs: Date.parse("2026-12-01T00:00:00.000Z"),
        retentionCutoffMs: 0,
        awaitRefresh: true,
      });

      expect(sources).toHaveLength(1);
      expect(sources[0]?.status).toBe("ok");
      expect(
        (sources[0]?.files as Array<{ records: ReadonlyArray<unknown> }> | null | undefined)?.flatMap(
          (file) => file.records,
        ),
      ).toEqual([
        {
          provider: "factory",
          timestampMs: Date.parse("2026-12-04T02:40:33.351Z"),
          model: "claude-opus-5-5",
          sessionId: "ses-1",
          totals: {
            uncachedInputTokens: 1500,
            cachedInputTokens: 16454,
            cacheCreationTokens: 8779,
            outputTokens: 34,
            reasoningTokens: 10,
          },
          reportedCostUsd: null,
          reportedCredits: 537,
          speed: "standard",
          dedupeKey: "factory:ses-1:claude-opus-5-5",
        },
        {
          provider: "factory",
          timestampMs: Date.parse("2026-12-04T02:40:33.351Z"),
          model: "claude-sonnet-5-5",
          sessionId: "ses-1",
          totals: {
            uncachedInputTokens: 49,
            cachedInputTokens: 512,
            cacheCreationTokens: 0,
            outputTokens: 24,
            reasoningTokens: 0,
          },
          reportedCostUsd: null,
          reportedCredits: 29,
          speed: "standard",
          dedupeKey: "factory:ses-1:claude-sonnet-5-5",
        },
        {
          provider: "factory",
          timestampMs: Date.parse("2026-12-04T04:00:00.000Z"),
          model: "glm-5.3-flash",
          sessionId: "ses-old",
          totals: {
            uncachedInputTokens: 100,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 23,
            reasoningTokens: 3,
          },
          reportedCostUsd: null,
          reportedCredits: 42,
          speed: "standard",
          dedupeKey: "factory:ses-old",
        },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports unreadable session files as a partial scan", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "factory-usage-bad-" });
      const sessions = path.join(home, "factory", "sessions");
      yield* fs.makeDirectory(sessions, { recursive: true });
      yield* fs.writeFileString(path.join(sessions, "ses-bad.settings.json"), "{not-json\n");

      const reader = driverUsageReader();
      if (reader.kind !== "scan" || reader.scan === undefined) {
        throw new Error("Expected a scan reader");
      }
      const sources = yield* reader.scan({
        instances: [
          {
            instanceId: ProviderInstanceId.make("acpRegistry_factory_droid"),
            config: settings({ agentId: "factory-droid" }),
            environment: { FACTORY_HOME: path.join(home, "factory") },
            configured: true,
          },
        ],
        settings: DEFAULT_SERVER_SETTINGS,
        windowStartMs: Date.parse("2026-12-01T00:00:00.000Z"),
        retentionCutoffMs: 0,
        awaitRefresh: true,
      });
      expect(sources).toHaveLength(1);
      expect(sources[0]?.status).toBe("partial");
      expect(
        (sources[0]?.files as Array<{ records: ReadonlyArray<unknown> }> | null | undefined)?.flatMap(
          (file) => file.records,
        ),
      ).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("only scans Factory Droid instances", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "factory-usage-filter-" });
      const reader = driverUsageReader();
      if (reader.kind !== "scan" || reader.scan === undefined) {
        throw new Error("Expected a scan reader");
      }
      const sources = yield* reader.scan({
        instances: [
          {
            instanceId: ProviderInstanceId.make("unrelated"),
            config: settings({ source: "local", commandPath: "/bin/other" }),
            environment: { FACTORY_HOME: path.join(home, "factory") },
            configured: true,
          },
        ],
        settings: DEFAULT_SERVER_SETTINGS,
        windowStartMs: Date.parse("2026-12-01T00:00:00.000Z"),
        retentionCutoffMs: 0,
        awaitRefresh: true,
      });
      expect(sources).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
