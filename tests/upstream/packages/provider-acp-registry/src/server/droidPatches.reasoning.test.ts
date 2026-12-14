import { describe, expect, it } from "@effect/vitest";

import { normalizeAcpRegistryLiveConfiguration } from "./probe.ts";

const reasoningOption = {
  id: "reasoning_effort",
  name: "Reasoning Effort",
  description:
    "Controls how much thinking the model performs before responding. The available options depend on the selected model.",
  category: "thought_level" as const,
  type: "select" as const,
  currentValue: "low",
  options: [{ value: "low", name: "Low" }],
};

const factory = (
  modelId: string,
  levels: ReadonlyArray<string>,
  defaultLevel: string,
  current = modelId,
) => ({
  modelId,
  name: modelId,
  _meta: {
    factory: {
      supportedReasoningEfforts: levels,
      defaultReasoningEffort: defaultLevel,
    },
  },
  ...(current === modelId ? {} : {}),
});

describe("Factory Droid reasoning effort discovery", () => {
  it("reads per-model reasoning levels from session/new model metadata", () => {
    const live = normalizeAcpRegistryLiveConfiguration(
      [reasoningOption],
      undefined,
      {
        currentModelId: "gemini-4-carbon",
        availableModels: [
          factory("gemini-4-carbon", ["low", "medium", "high"], "medium"),
          factory("auto", ["none"], "none"),
          factory("claude-opus-5-5", ["low", "medium", "high", "xhigh", "max"], "medium"),
        ],
      },
    );

    const byId = new Map(live.models.map((model) => [model.id, model]));
    expect(byId.get("gemini-4-carbon")?.reasoningEffort).toEqual({
      id: "reasoning_effort",
      label: "Reasoning Effort",
      description: "Controls how much thinking the model performs before responding. The available options depend on the selected model.",
      type: "select",
      role: "reasoning",
      currentValue: "medium",
      options: [
        { id: "low", label: "low" },
        { id: "medium", label: "medium" },
        { id: "high", label: "high" },
      ],
    });
    expect(byId.get("auto")?.reasoningEffort?.options).toEqual([{ id: "none", label: "none" }]);
    expect(byId.get("claude-opus-5-5")?.reasoningEffort?.options.map((o) => o.id)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });

  it("reads Factory metadata from the model selector choices when model state is absent", () => {
    const live = normalizeAcpRegistryLiveConfiguration([
      reasoningOption,
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-4-carbon",
        options: [
          {
            value: "gemini-4-carbon",
            name: "Gemini 4 Carbon",
            description: "1.6x Factory token rate",
            _meta: {
              factory: {
                supportedReasoningEfforts: ["low", "medium", "high"],
                defaultReasoningEffort: "medium",
              },
            },
          },
          {
            value: "no-effort",
            name: "No effort",
            _meta: { factory: { supportedReasoningEfforts: [] } },
          },
        ],
      },
    ]);

    const byId = new Map(live.models.map((model) => [model.id, model]));
    expect(byId.get("gemini-4-carbon")?.reasoningEffort?.role).toBe("reasoning");
    expect(byId.get("gemini-4-carbon")?.reasoningEffort?.currentValue).toBe("medium");
    expect(byId.get("gemini-4-carbon")?.reasoningEffort?.options.map((o) => o.id)).toEqual([
      "low",
      "medium",
      "high",
    ]);
    expect(byId.get("no-effort")?.reasoningEffort).toBeNull();
  });

  it("keeps Grok's opt-out and existing reasoning metadata working", () => {
    const live = normalizeAcpRegistryLiveConfiguration([reasoningOption], undefined, {
      currentModelId: "grok",
      availableModels: [
        { modelId: "grok", name: "Grok", _meta: { supportsReasoningEffort: false } },
        {
          modelId: "grok-reasoning",
          name: "Grok reasoning",
          _meta: {
            reasoningEfforts: [{ value: "high", label: "High" }],
            reasoningEffort: "high",
          },
        },
      ],
    });
    const byId = new Map(live.models.map((model) => [model.id, model]));
    expect(byId.get("grok")?.reasoningEffort).toBeNull();
    expect(byId.get("grok-reasoning")?.reasoningEffort?.options).toEqual([
      { id: "high", label: "High" },
    ]);
  });
});
