import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import { normalizeAcpRegistryCommands } from "./probe.ts";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Option from "effect/Option";

describe("Factory Droid skill classification", () => {
  it("routes Droid's unprefixed advertised skills to the provider skill menu", () => {
    expect(
      normalizeAcpRegistryCommands(
        [
          { name: "council", description: "Run the council" },
          { name: "code-review", description: "Review the code" },
          { name: "skill:namespaced", description: "Keeps its prefix" },
        ],
        "factory-droid",
      ),
    ).toEqual({
      slashCommands: [],
      skills: [
        {
          name: "council",
          description: "Run the council",
          path: "acp://skill/council",
          scope: "agent",
          enabled: true,
        },
        {
          name: "code-review",
          description: "Review the code",
          path: "acp://skill/code-review",
          scope: "agent",
          enabled: true,
        },
        {
          name: "skill:namespaced",
          description: "Keeps its prefix",
          path: "acp://skill/skill%3Anamespaced",
          scope: "agent",
          enabled: true,
        },
      ],
    });
  });

  it("keeps unprefixed slash commands for other agents and preserves dollar skills", () => {
    expect(
      normalizeAcpRegistryCommands(
        [
          { name: "compact", description: "Compact the session" },
          { name: "$review", description: "Review" },
        ],
        "opencode",
      ),
    ).toEqual({
      slashCommands: [{ name: "compact", description: "Compact the session" }],
      skills: [
        {
          name: "review",
          description: "Review",
          path: "acp://skill/review",
          scope: "agent",
          enabled: true,
        },
      ],
    });
  });

  it.effect("keeps advertised command catalogs isolated per native ACP session", () =>
    Effect.gen(function* () {
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const instanceId = ProviderInstanceId.make("acpRegistry_factory_droid");
      const first = {
        slashCommands: [],
        skills: [{ name: "first-skill", path: "acp://skill/first-skill", enabled: true }],
      };
      const second = {
        slashCommands: [],
        skills: [{ name: "second-skill", path: "acp://skill/second-skill", enabled: true }],
      };

      yield* coordinator.publishAvailableCommands(instanceId, first, "session-a");
      yield* coordinator.publishAvailableCommands(instanceId, second, "session-b");

      expect(yield* coordinator.getAvailableCommands(instanceId, "session-a")).toEqual(
        Option.some(first),
      );
      expect(yield* coordinator.getAvailableCommands(instanceId, "session-b")).toEqual(
        Option.some(second),
      );
      expect(yield* coordinator.getAvailableCommands(instanceId)).toEqual(Option.some(second));
      yield* coordinator.clearAvailableCommands(instanceId);
      expect(Option.isNone(yield* coordinator.getAvailableCommands(instanceId, "session-a"))).toBe(
        true,
      );
      expect(Option.isNone(yield* coordinator.getAvailableCommands(instanceId, "session-b"))).toBe(
        true,
      );
    }).pipe(Effect.provide(AcpRegistryRuntimeCoordinator.layer), Effect.scoped),
  );
});
