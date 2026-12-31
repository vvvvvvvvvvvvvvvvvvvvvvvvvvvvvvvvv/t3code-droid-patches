import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { FetchHttpClient } from "effect/http";

import * as AgentActivityRows from "./AgentActivityRows.ts";
import * as ApnsClient from "./ApnsClient.ts";
import * as ApnsDeliveries from "./ApnsDeliveries.ts";
import * as ApnsDeliveryQueue from "./ApnsDeliveryQueue.ts";
import * as ApnsProviderTokens from "./ApnsProviderTokens.ts";
import type { SignedApnsDeliveryJob } from "./apnsDeliveryJobs.ts";
import * as DeliveryAttempts from "./DeliveryAttempts.ts";
import * as LiveActivities from "./LiveActivities.ts";
import * as RelayConfiguration from "../Config.ts";

const environmentId = EnvironmentId.make("env");
const threadId = ThreadId.make("thread");
const state: RelayAgentActivityState = {
  environmentId,
  threadId,
  projectTitle: "Project",
  threadTitle: "Thread",
  modelTitle: "gpt-5.4",
  phase: "completed",
  headline: "Agent finished",
  updatedAt: "1970-01-01T00:00:00.000Z",
  deepLink: "/",
};
const aggregate: RelayAgentActivityAggregateState = {
  title: "T3 Code",
  subtitle: "Agent work completed",
  activeCount: 0,
  updatedAt: state.updatedAt,
  activities: [
    {
      environmentId,
      threadId,
      projectTitle: "Project",
      threadTitle: "Thread",
      modelTitle: "gpt-5.4",
      phase: "completed",
      status: "Done",
      updatedAt: state.updatedAt,
      deepLink: "/",
    },
  ],
};
const preferences = JSON.stringify({
  liveActivitiesEnabled: true,
  notificationsEnabled: true,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
});
const config = RelayConfiguration.RelayConfiguration.of({
  relayIssuer: "https://relay.example.test",
  apns: {
    environment: "sandbox",
    teamId: "team-id",
    keyId: "key-id",
    privateKey: Redacted.make("not-a-private-key"),
    bundleId: "com.t3tools.t3code.dev",
  },
  apnsDeliveryJobSigningSecret: Redacted.make("job-signing-secret"),
  clerkSecretKey: Redacted.make("clerk-secret"),
  clerkPublishableKey: "pk_test_test",
  clerkJwtAudience: "t3-code-relay",
  cloudMintPrivateKey: Redacted.make("cloud-private-key"),
  cloudMintPublicKey: "cloud-public-key",
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
});
type TargetRow = LiveActivities.TargetRow;

function target(overrides: Partial<TargetRow> = {}): TargetRow {
  return {
    user_id: "dev:julius",
    device_id: "device-1",
    platform: "ios",
    ios_major_version: 18,
    app_version: "1.0.0",
    bundle_id: null,
    aps_environment: null,
    push_token: "apns-device-token",
    push_to_start_token: null,
    preferences_json: preferences,
    activity_push_token: "activity-token",
    remote_start_queued_at: null,
    remote_started_at: "1970-01-01T00:00:00.000Z",
    ended_at: null,
    last_aggregate_json: null,
    last_live_activity_delivery_at: null,
    ...overrides,
  };
}

function layerFor(queuedJobs: Array<SignedApnsDeliveryJob>) {
  return ApnsDeliveries.layer.pipe(
    Layer.provideMerge(NodeCryptoLayer.layerMac),
    Layer.provide(ApnsClient.layer),
    Layer.provide(ApnsProviderTokens.layer),
    Layer.provide(ApnsDeliveryQueue.layer.pipe(Layer.provide(NodeCryptoLayer.layer))),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(
      Layer.mergeAll(
        RelayConfiguration.layer(config),
        Layer.succeed(ApnsDeliveryQueue.ApnsDeliveryQueueSender, {
          send: (body) =>
            Effect.sync(() => {
              queuedJobs.push(body);
            }),
        }),
        Layer.succeed(DeliveryAttempts.DeliveryAttempts, {
          pruneExpired: Effect.succeed(0),
          claimSourceJob: () => Effect.succeed("claimed" as const),
          completeSourceJob: () => Effect.void,
        }),
        Layer.succeed(AgentActivityRows.AgentActivityRows, {
          upsert: () => Effect.void,
          remove: () => Effect.void,
          prune: Effect.void,
          listForUser: () => Effect.succeed([state]),
          getForUserThread: () => Effect.succeed(state),
        } satisfies AgentActivityRows.AgentActivityRows["Service"]),
        Layer.succeed(LiveActivities.LiveActivities, {
          register: () => Effect.void,
          listTargets: () => Effect.succeed([target()]),
          listDeliveryTargetsForEnvironment: () => Effect.succeed([]),
          listIdleArmedTargets: () => Effect.succeed([]),
          markDelivery: () => Effect.void,
          invalidateDeliveryToken: () => Effect.void,
          clearExpiredAggregates: Effect.void,
        } satisfies LiveActivities.LiveActivities["Service"]),
      ),
    ),
  );
}

describe("APNs scheduled alert delivery", () => {
  it.effect("updates a Live Activity without an alert when suppression is requested", () => {
    const queuedJobs: Array<SignedApnsDeliveryJob> = [];
    return Effect.gen(function* () {
      const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
      const result = yield* deliveries.sendForTarget({
        target: target(),
        aggregate,
        state,
        nowMs: 5_000,
        alertMode: "suppress",
      });
      expect(result?.kind).toBe("live_activity_update");
      expect(queuedJobs).toHaveLength(1);
      expect(queuedJobs[0]?.payload).toMatchObject({
        kind: "live_activity_update",
        aggregate,
      });
      expect(queuedJobs[0]?.payload.alert ?? null).toBeNull();
      expect(queuedJobs[0]?.payload.notification).toBeNull();
    }).pipe(Effect.provide(layerFor(queuedJobs)));
  });

  it.effect("forces a Live Activity alert even when the aggregate is unchanged and old", () => {
    const queuedJobs: Array<SignedApnsDeliveryJob> = [];
    const device = target({ last_aggregate_json: JSON.stringify(aggregate) });
    return Effect.gen(function* () {
      const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
      yield* deliveries.sendForTarget({
        target: device,
        aggregate,
        state,
        nowMs: 10_000_000,
        alertMode: "force",
        alertId: "event-1",
      });
      yield* deliveries.sendForTarget({
        target: device,
        aggregate,
        state,
        nowMs: 10_000_000,
        alertMode: "force",
        alertId: "event-1",
      });
      expect(queuedJobs).toHaveLength(2);
      expect(queuedJobs[0]?.payload).toMatchObject({
        kind: "live_activity_update",
        forceAlert: true,
        forceAlertPhase: "completed",
        alert: { title: "Thread", body: "Done: Project" },
      });
      expect(queuedJobs[0]?.payload.jobId).toBe(queuedJobs[1]?.payload.jobId);
      expect(queuedJobs[0]?.payload.jobId).toContain("event-1");
    }).pipe(Effect.provide(layerFor(queuedJobs)));
  });

  it.effect(
    "forces a push notification past the terminal freshness window for push-only devices",
    () => {
      const queuedJobs: Array<SignedApnsDeliveryJob> = [];
      const device = target({
        activity_push_token: null,
        preferences_json: JSON.stringify({
          liveActivitiesEnabled: false,
          notificationsEnabled: true,
          notifyOnApproval: true,
          notifyOnInput: true,
          notifyOnCompletion: true,
          notifyOnFailure: true,
        }),
      });
      return Effect.gen(function* () {
        const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
        const result = yield* deliveries.sendForTarget({
          target: device,
          aggregate: null,
          state,
          nowMs: 10_000_000,
          alertMode: "force",
          alertId: "event-1",
        });
        expect(result?.kind).toBe("push_notification");
        expect(queuedJobs).toHaveLength(1);
        expect(queuedJobs[0]?.payload).toMatchObject({
          kind: "push_notification",
          forceAlert: true,
          notification: {
            title: "Thread",
            body: "Done: Project",
            phase: "completed",
            updatedAt: state.updatedAt,
          },
        });
        expect(queuedJobs[0]?.payload.jobId).toContain("event-1");
      }).pipe(Effect.provide(layerFor(queuedJobs)));
    },
  );
});
