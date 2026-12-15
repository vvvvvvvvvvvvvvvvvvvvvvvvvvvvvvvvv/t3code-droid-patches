import { describe, expect, it } from "@effect/vitest";

import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import { UsageAggregator } from "./usageAggregation.ts";
import type { RateTable } from "./usagePricing.ts";

const record: UsageRecord = {
  provider: "factory",
  timestampMs: Date.parse("2026-12-04T02:40:33.351Z"),
  model: "glm-5.3",
  sessionId: "ses-1",
  totals: {
    uncachedInputTokens: 100,
    cachedInputTokens: 50,
    cacheCreationTokens: 0,
    outputTokens: 20,
    reasoningTokens: 5,
  },
  reportedCostUsd: null,
  reportedCredits: 1234,
  speed: "standard",
  dedupeKey: "factory:ses-1:glm-5.3",
};

describe("Factory Droid usage aggregation", () => {
  it("sums reported credits into the Factory bucket", () => {
    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-12-01",
      untilDay: "2026-12-31",
      rates: new Map() as RateTable,
    });
    aggregator.add(record);
    aggregator.add({
      ...record,
      model: "deepseek-v4.1-flash",
      dedupeKey: "factory:ses-1:deepseek",
      reportedCredits: 66.5,
      totals: { ...record.totals, uncachedInputTokens: 10 },
    });
    const { buckets } = aggregator.finish();
    expect(
      buckets.map((bucket) => [bucket.provider, bucket.model, bucket.reportedCredits]),
    ).toEqual([
      ["factory", "deepseek-v4.1-flash", 66.5],
      ["factory", "glm-5.3", 1234],
    ]);
  });
});
