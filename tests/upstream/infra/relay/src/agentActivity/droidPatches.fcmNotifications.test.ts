// oxlint-disable-next-line effecttsgo/node-builtin-import -- test hashes the alert identity independently.
import * as NodeCrypto from "node:crypto";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as AgentActivityRows from "./AgentActivityRows.ts";
import { makeAggregateState } from "./agentActivityAggregate.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as FcmClient from "./FcmClient.ts";
import * as FcmDeliveries from "./FcmDeliveries.ts";
import * as FcmDeliveryQueueSender from "./FcmDeliveryQueueSender.ts";
import * as LiveActivities from "./LiveActivities.ts";
import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const state: RelayAgentActivityState = {
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  projectTitle: "Project",
  threadTitle: "Fix notifications",
  phase: "completed",
  headline: "Agent finished",
  modelTitle: "Codex",
  updatedAt: "1970-01-01T00:00:00.000Z",
  deepLink: "/threads/env/thread",
};
const preferences = {
  notificationsEnabled: true,
  liveActivitiesEnabled: true,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
};
const config: RelayConfiguration.RelayConfiguration["Service"] = {
  relayIssuer: "https://relay.test",
  fcmServiceAccount: Redacted.make("configured"),
  apns: {
    environment: "sandbox",
    teamId: "unused",
    keyId: "unused",
    bundleId: "unused",
    privateKey: Redacted.make("unused"),
  },
  clerkSecretKey: Redacted.make("unused"),
  clerkPublishableKey: "unused",
  clerkJwtAudience: "unused",
  apnsDeliveryJobSigningSecret: Redacted.make("unused"),
  cloudMintPrivateKey: Redacted.make("unused"),
  cloudMintPublicKey: "unused",
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
};

function makeTarget(overrides: Partial<LiveActivities.TargetRow> = {}): LiveActivities.TargetRow {
  return {
    user_id: "user",
    device_id: "phone",
    platform: "android",
    ios_major_version: null,
    app_version: null,
    bundle_id: "com.t3tools.t3code.dev",
    aps_environment: null,
    push_token: "fcm-token",
    push_to_start_token: null,
    preferences_json: encodeJson(preferences),
    activity_push_token: null,
    remote_start_queued_at: null,
    remote_started_at: null,
    ended_at: null,
    last_aggregate_json: null,
    last_live_activity_delivery_at: null,
    ...overrides,
  };
}

function makeHarness(
  initialState: RelayAgentActivityState,
  targetOverrides: Partial<LiveActivities.TargetRow> = {},
) {
  const sent: Array<Parameters<FcmClient.FcmClient["Service"]["send"]>[0]> = [];
  const marked: Array<Parameters<LiveActivities.LiveActivities["Service"]["markDelivery"]>[0]> = [];
  const target = makeTarget(targetOverrides);
  const job: FcmDeliveries.FcmDeliveryJob = {
    userId: "user",
    deviceId: "phone",
    token: "fcm-token",
    state: initialState,
    queuedAt: 0,
  };
  const layer = FcmDeliveries.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeCryptoLayer.layer,
        Layer.succeed(RelayConfiguration.RelayConfiguration, config),
        Layer.succeed(FcmDeliveryQueueSender.FcmDeliveryQueueSender, {
          send: () => Effect.void,
        }),
        Layer.succeed(FcmClient.FcmClient, {
          send: (input) =>
            Effect.sync(() => {
              sent.push(input);
              return { unregistered: false };
            }),
        }),
        Layer.succeed(LiveActivities.LiveActivities, {
          register: () => Effect.void,
          listTargets: () => Effect.succeed([target]),
          listDeliveryTargetsForEnvironment: () =>
            Effect.die("unused listDeliveryTargetsForEnvironment"),
          listIdleArmedTargets: () => Effect.succeed([]),
          markDelivery: (input) =>
            Effect.sync(() => {
              marked.push(input);
            }),
          invalidateDeliveryToken: () => Effect.void,
          clearExpiredAggregates: Effect.void,
        } satisfies LiveActivities.LiveActivities["Service"]),
        Layer.succeed(AgentActivityRows.AgentActivityRows, {
          upsert: () => Effect.void,
          remove: () => Effect.void,
          prune: Effect.void,
          listForUser: () => Effect.succeed([initialState]),
          getForUserThread: () => Effect.succeed(initialState),
        } satisfies AgentActivityRows.AgentActivityRows["Service"]),
        Layer.succeed(EnvironmentLinks.EnvironmentLinks, {
          upsert: () => Effect.void,
          listDeliveryUsersForEnvironment: () =>
            Effect.succeed([
              {
                userId: "user",
                notificationsEnabled: true,
                liveActivitiesEnabled: true,
              },
            ]),
          listForUser: () => Effect.succeed([]),
          getForUser: () =>
            Effect.succeed({
              environmentId: state.environmentId,
              label: "Desktop",
              environmentPublicKey: "key",
              linkedAt: state.updatedAt,
              endpoint: {
                httpBaseUrl: "https://env.test",
                wsBaseUrl: "wss://env.test",
                providerKind: "manual",
              },
            }),
          findActiveManagedForEnvironment: () => Effect.succeed([]),
          updateLiveActivityPreference: () => Effect.die("unexpected preference update"),
          setHoldWebhooksWhileOffline: () => Effect.void,
          revokeForUser: () => Effect.succeed(false),
          pruneRevoked: Effect.succeed(0),
        } satisfies EnvironmentLinks.EnvironmentLinks["Service"]),
        Layer.succeed(RelayDb.RelayDb, {} as RelayDb.RelayDb["Service"]),
      ),
    ),
  );
  return { layer, sent, marked, job };
}

describe("Android scheduled notification delivery", () => {
  it.effect("keeps updating the ongoing card without alerting when suppression is requested", () =>
    Effect.gen(function* () {
      const waiting = {
        ...state,
        phase: "waiting_for_input" as const,
        headline: "Waiting for input",
      };
      const h = makeHarness(waiting);
      yield* Effect.gen(function* () {
        const delivery = yield* FcmDeliveries.FcmDeliveries;
        yield* delivery.process({ ...h.job, alertMode: "suppress" });
      }).pipe(Effect.provide(h.layer));
      expect(h.sent).toHaveLength(1);
      expect(h.sent[0]?.alert).toBe(false);
      expect(h.sent[0]?.data.alert_title).toBeUndefined();
      expect(h.sent[0]?.data.active).toBe("true");
      expect(h.marked.at(-1)?.aggregate?.activities).toHaveLength(1);
    }),
  );

  it.effect("forces an alert despite an unchanged aggregate and an old completion time", () =>
    Effect.gen(function* () {
      const oldState = {
        ...state,
        updatedAt: "1969-12-31T23:00:00.000Z",
      };
      const aggregate = makeAggregateState({
        activeStates: [oldState],
        terminalState: oldState,
        nowMs: 0,
      })!;
      const h = makeHarness(oldState, {
        last_aggregate_json: encodeJson(aggregate),
        last_live_activity_delivery_at: "1970-01-01T00:00:00.000Z",
      });
      yield* Effect.gen(function* () {
        const delivery = yield* FcmDeliveries.FcmDeliveries;
        yield* delivery.process({
          ...h.job,
          alertMode: "force",
          alertId: "event-1",
        });
      }).pipe(Effect.provide(h.layer));
      expect(h.sent).toHaveLength(1);
      expect(h.sent[0]?.alert).toBe(true);
      expect(h.sent[0]?.data).toMatchObject({
        alert_title: "Fix notifications",
        alert_body: "Done: Project",
        alert_path: "/threads/env/thread",
      });
      expect(h.sent[0]?.data.alert_id).toBe(
        NodeCrypto.createHash("sha256").update("event-1").digest("hex"),
      );
    }),
  );

  it.effect("drops a forced alert whose stored thread state changed", () =>
    Effect.gen(function* () {
      const running = {
        ...state,
        phase: "running" as const,
        headline: "Agent is working",
        updatedAt: "1970-01-01T00:00:01.000Z",
      };
      const h = makeHarness(running);
      yield* Effect.gen(function* () {
        const delivery = yield* FcmDeliveries.FcmDeliveries;
        yield* delivery.process({
          ...h.job,
          state,
          alertMode: "force",
          alertId: "event-1",
        });
      }).pipe(Effect.provide(h.layer));
      expect(h.sent).toEqual([]);
    }),
  );
});
