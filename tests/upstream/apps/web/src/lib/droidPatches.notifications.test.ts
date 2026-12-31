import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  observeBackgroundActivitySubscription,
  retainedBackgroundScopes,
} from "./backgroundActivityReporter.ts";

describe("background activity thread presence", () => {
  it.effect("retains a thread scope for as long as its subscription is observed", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("environment-thread-presence-test");
      const threadId = ThreadId.make("thread-presence-test");
      const first = yield* observeBackgroundActivitySubscription({
        environmentId,
        method: ORCHESTRATION_V2_WS_METHODS.subscribeThread,
        input: { threadId },
      });
      const second = yield* observeBackgroundActivitySubscription({
        environmentId,
        method: ORCHESTRATION_V2_WS_METHODS.subscribeThread,
        input: { threadId },
      });
      expect(retainedBackgroundScopes(environmentId)).toEqual([{ type: "thread", threadId }]);

      yield* first;
      expect(retainedBackgroundScopes(environmentId)).toEqual([{ type: "thread", threadId }]);
      yield* second;
      expect(retainedBackgroundScopes(environmentId)).toEqual([]);

      const malformed = yield* observeBackgroundActivitySubscription({
        environmentId,
        method: ORCHESTRATION_V2_WS_METHODS.subscribeThread,
        input: {},
      });
      expect(retainedBackgroundScopes(environmentId)).toEqual([]);
      yield* malformed;
    }),
  );
});
