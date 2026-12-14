import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

import {
  DROID_PATCH_ROOT_SESSION,
  claudeFrames,
  claudeMarker,
  droidPatchReplayLayer,
  openClaudeReplaySession,
} from "./droidPatchReplay.ts";

const promptText = (queue: Queue.Queue<unknown>) =>
  Effect.gen(function* () {
    let found: string | undefined;
    let polled = 0;
    while (polled < 256) {
      const item = yield* Queue.poll(queue);
      if (Option.isNone(item)) break;
      const frame = item.value as {
        method?: string;
        params?: { prompt?: ReadonlyArray<{ type?: string; text?: string }> };
      };
      if (frame.method === "session/prompt") {
        found = frame.params?.prompt?.find((block) => block.type === "text")?.text;
        if (found !== undefined) break;
      }
      polled += 1;
    }
    return found;
  });

describe("Factory Droid skill prompt rewriting", () => {
  it.effect("rewrites a leading advertised $skill to Droid's native /command", () =>
    Effect.gen(function* () {
      const session = yield* openClaudeReplaySession(
        [
          ...claudeFrames.open,
          claudeFrames.update(DROID_PATCH_ROOT_SESSION, {
            sessionUpdate: "available_commands_update",
            availableCommands: [{ name: "council", description: "Run the council" }],
          }),
          claudeMarker("commands advertised"),
          ...claudeFrames.prompt(1),
          claudeFrames.idle("end_turn"),
          claudeFrames.closeRequest,
          claudeFrames.closed,
        ],
        undefined,
        true,
        "factory-droid",
      );
      yield* session.runtime.startTurn(session.turnInput(1, { messageText: "  $council ship it" }));
      yield* session.until((event) => event.type === "turn.terminal");
      assert.equal(yield* promptText(session.outgoing), "/council ship it");
      assert.lengthOf(session.offers, 0);
    }).pipe(Effect.provide(droidPatchReplayLayer), Effect.scoped),
  );
});
