// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync or sign.
import * as NodeCrypto from "node:crypto";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  RelayAgentActivityAlertProofPayload,
  RelayAgentActivityPublishProofPayload,
  RelayAgentActivityPublishRequest,
  RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import { RELAY_ACTIVITY_ALERT_TYP, RELAY_ACTIVITY_PUBLISH_TYP } from "@t3tools/shared/relayJwt";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as AgentActivityRows from "./AgentActivityRows.ts";
import * as AgentActivityPublisher from "./AgentActivityPublisher.ts";
import * as ApnsDeliveries from "./ApnsDeliveries.ts";
import * as FcmDeliveries from "./FcmDeliveries.ts";
import * as LiveActivities from "./LiveActivities.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as EnvironmentPublishSignatures from "../environments/EnvironmentPublishSignatures.ts";
import * as DpopProofs from "../auth/DpopProofs.ts";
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
  detail: "Review the completed task.",
  updatedAt: "2026-05-25T00:00:00.000Z",
  deepLink: "/threads/env/thread",
};
const deliveryUser: EnvironmentLinks.AgentAwarenessDeliveryUserRecord = {
  userId: "dev:julius",
  notificationsEnabled: true,
  liveActivitiesEnabled: true,
};

function target(
  deviceId: string,
  overrides: Partial<LiveActivities.TargetRow> = {},
): LiveActivities.TargetRow {
  return {
    user_id: deliveryUser.userId,
    device_id: deviceId,
    platform: "ios",
    ios_major_version: 18,
    app_version: "1.0.0",
    bundle_id: null,
    aps_environment: null,
    push_token: null,
    push_to_start_token: "start-token",
    preferences_json: JSON.stringify({
      liveActivitiesEnabled: true,
      notificationsEnabled: true,
      notifyOnApproval: true,
      notifyOnInput: true,
      notifyOnCompletion: true,
      notifyOnFailure: true,
    }),
    activity_push_token: null,
    remote_start_queued_at: null,
    remote_started_at: null,
    ended_at: null,
    last_aggregate_json: null,
    last_live_activity_delivery_at: null,
    ...overrides,
  };
}

function makeLiveActivities(
  overrides: Partial<LiveActivities.LiveActivities["Service"]> = {},
): LiveActivities.LiveActivities["Service"] {
  const listTargets: LiveActivities.LiveActivities["Service"]["listTargets"] =
    overrides.listTargets ?? (() => Effect.succeed([]));
  return {
    register: () => Effect.void,
    listTargets,
    listDeliveryTargetsForEnvironment: () =>
      listTargets({ userId: deliveryUser.userId }).pipe(
        Effect.orDie,
        Effect.map((targets) => (targets.length === 0 ? [] : [{ deliveryUser, targets }])),
      ),
    listIdleArmedTargets: () => Effect.succeed([]),
    markDelivery: () => Effect.void,
    invalidateDeliveryToken: () => Effect.void,
    clearExpiredAggregates: Effect.void,
    ...overrides,
  };
}

function makeRows(
  current: (input: {
    userId: string;
    environmentId: string;
    threadId: string;
  }) => RelayAgentActivityState | null,
): AgentActivityRows.AgentActivityRows["Service"] {
  return {
    upsert: () => Effect.void,
    remove: () => Effect.void,
    prune: Effect.void,
    listForUser: () => Effect.succeed([state]),
    getForUserThread: (input) => Effect.succeed(current(input)),
  };
}

function makeApns(
  calls: Array<Parameters<ApnsDeliveries.ApnsDeliveries["Service"]["sendForTarget"]>[0]>,
): ApnsDeliveries.ApnsDeliveries["Service"] {
  return {
    processBatch: () => Effect.void,
    sendForTarget: (input) =>
      Effect.sync(() => {
        calls.push(input);
        return null;
      }),
    sendLiveActivity: () => Effect.die("unused"),
    sendPushNotification: () => Effect.die("unused"),
    processSignedJob: () => Effect.die("unused"),
  };
}

function makeFcm(
  calls: Array<Parameters<FcmDeliveries.FcmDeliveries["Service"]["enqueue"]>[0]>,
): FcmDeliveries.FcmDeliveries["Service"] {
  return {
    enqueue: (input) =>
      Effect.sync(() => {
        calls.push(input);
        return null;
      }),
    process: () => Effect.void,
  };
}

function layerPublisher(input: {
  readonly android: LiveActivities.TargetRow;
  readonly ios: LiveActivities.TargetRow;
  readonly fcmCalls: Array<Parameters<FcmDeliveries.FcmDeliveries["Service"]["enqueue"]>[0]>;
  readonly apnsCalls: Array<
    Parameters<ApnsDeliveries.ApnsDeliveries["Service"]["sendForTarget"]>[0]
  >;
  readonly rows?: AgentActivityRows.AgentActivityRows["Service"];
}) {
  return AgentActivityPublisher.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          AgentActivityRows.AgentActivityRows,
          input.rows ??
            makeRows(({ environmentId: env, threadId: thread }) =>
              env === environmentId && thread === threadId ? state : null,
            ),
        ),
        Layer.succeed(
          LiveActivities.LiveActivities,
          makeLiveActivities({
            listTargets: () => Effect.succeed([input.android, input.ios]),
          }),
        ),
        Layer.succeed(ApnsDeliveries.ApnsDeliveries, makeApns(input.apnsCalls)),
        Layer.succeed(FcmDeliveries.FcmDeliveries, makeFcm(input.fcmCalls)),
      ),
    ),
  );
}

describe("relay notification scheduling protocol", () => {
  it.effect(
    "suppresses alerts during publish while still updating Live Activities and Android cards",
    () => {
      const android = target("android", { platform: "android", ios_major_version: null });
      const ios = target("ios", { activity_push_token: "activity-token" });
      const fcmCalls: Array<Parameters<FcmDeliveries.FcmDeliveries["Service"]["enqueue"]>[0]> = [];
      const apnsCalls: Array<
        Parameters<ApnsDeliveries.ApnsDeliveries["Service"]["sendForTarget"]>[0]
      > = [];
      return Effect.gen(function* () {
        const publisher = yield* AgentActivityPublisher.AgentActivityPublisher;
        const response = yield* publisher.publish({
          environmentId,
          environmentPublicKey: "key",
          threadId,
          state,
          alertMode: "suppress",
        });
        expect(response.capabilities).toEqual({ alertScheduling: true });
        expect(fcmCalls).toMatchObject([{ target: android, state, alertMode: "suppress" }]);
        expect(apnsCalls).toMatchObject([
          {
            target: ios,
            state,
            alertMode: "suppress",
          },
        ]);
        expect(apnsCalls[0]?.aggregate?.activities[0]?.phase).toBe("completed");
      }).pipe(Effect.provide(layerPublisher({ android, ios, fcmCalls, apnsCalls })));
    },
  );

  it.effect("publishes a forced alert only while the relay row identity is current", () => {
    const android = target("android", { platform: "android", ios_major_version: null });
    const ios = target("ios", { activity_push_token: "activity-token" });
    const fcmCalls: Array<Parameters<FcmDeliveries.FcmDeliveries["Service"]["enqueue"]>[0]> = [];
    const apnsCalls: Array<
      Parameters<ApnsDeliveries.ApnsDeliveries["Service"]["sendForTarget"]>[0]
    > = [];
    return Effect.gen(function* () {
      const publisher = yield* AgentActivityPublisher.AgentActivityPublisher;
      const response = yield* publisher.publishAlert({
        environmentId,
        environmentPublicKey: "key",
        threadId,
        state,
        alertId: "event-1",
      });
      expect(response.capabilities).toEqual({ alertScheduling: true });
      expect(fcmCalls).toMatchObject([
        { target: android, state, alertMode: "force", alertId: "event-1" },
      ]);
      expect(apnsCalls).toMatchObject([
        {
          target: ios,
          state,
          alertMode: "force",
          alertId: "event-1",
        },
      ]);
      expect(apnsCalls[0]?.aggregate?.activities[0]?.phase).toBe("completed");
    }).pipe(Effect.provide(layerPublisher({ android, ios, fcmCalls, apnsCalls })));
  });

  it.effect("drops a forced alert when the stored activity row was superseded", () => {
    const android = target("android", { platform: "android", ios_major_version: null });
    const ios = target("ios", { activity_push_token: "activity-token" });
    const fcmCalls: Array<Parameters<FcmDeliveries.FcmDeliveries["Service"]["enqueue"]>[0]> = [];
    const apnsCalls: Array<
      Parameters<ApnsDeliveries.ApnsDeliveries["Service"]["sendForTarget"]>[0]
    > = [];
    const rows = makeRows(() => ({
      ...state,
      phase: "running",
      updatedAt: "2026-05-25T00:01:00.000Z",
    }));
    return Effect.gen(function* () {
      const publisher = yield* AgentActivityPublisher.AgentActivityPublisher;
      const response = yield* publisher.publishAlert({
        environmentId,
        environmentPublicKey: "key",
        threadId,
        state,
        alertId: "event-1",
      });
      expect(response.deliveries).toEqual([]);
      expect(fcmCalls).toEqual([]);
      expect(apnsCalls).toEqual([]);
    }).pipe(Effect.provide(layerPublisher({ android, ios, fcmCalls, apnsCalls, rows })));
  });
});

const keyPair = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const config = RelayConfiguration.RelayConfiguration.of({
  relayIssuer: "https://relay.example.test",
  apns: {
    environment: "sandbox",
    teamId: "team-id",
    keyId: "key-id",
    privateKey: Redacted.make("private-key"),
    bundleId: "com.t3tools.t3code.dev",
  },
  apnsDeliveryJobSigningSecret: Redacted.make("job-secret"),
  clerkSecretKey: Redacted.make("clerk-secret"),
  clerkPublishableKey: "pk_test_test",
  clerkJwtAudience: "t3-code-relay",
  cloudMintPrivateKey: Redacted.make(keyPair.privateKey),
  cloudMintPublicKey: keyPair.publicKey,
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
});

function signTestJwt(typ: string, payload: object, privateKey: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ })).toString("base64url");
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signingInput = `${header}.${encodedPayload}`;
  return `${signingInput}.${NodeCrypto.sign(null, Buffer.from(signingInput), privateKey).toString("base64url")}`;
}

function signatureLayer(consume: () => boolean = () => true) {
  return EnvironmentPublishSignatures.layer.pipe(
    Layer.provide(
      Layer.merge(
        RelayConfiguration.layer(config),
        Layer.succeed(DpopProofs.DpopProofReplay, {
          verifyAndConsume: () => Effect.die("unexpected DPoP proof verification"),
          consume: () => Effect.succeed(consume()),
          pruneExpired: Effect.void,
        }),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer)),
  );
}

const isSignatureInvalid = Schema.is(
  EnvironmentPublishSignatures.EnvironmentPublishSignatureInvalid,
);

describe("scheduled relay signatures", () => {
  it.effect("binds suppression mode and forced alert identity to signed proofs", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const claims = {
        iss: "t3-env:env",
        aud: "https://relay.example.test",
        sub: "env",
        jti: "publish-jti",
        iat: Math.floor(now.epochMilliseconds / 1_000),
        exp: Math.floor(DateTime.add(now, { minutes: 5 }).epochMilliseconds / 1_000),
        environmentId,
        threadId,
        state,
        alertMode: "suppress" as const,
      } satisfies RelayAgentActivityPublishProofPayload;
      const request: RelayAgentActivityPublishRequest = {
        state,
        proof: signTestJwt(RELAY_ACTIVITY_PUBLISH_TYP, claims, keyPair.privateKey),
        alertMode: "suppress",
      };
      const signatures = yield* EnvironmentPublishSignatures.EnvironmentPublishSignatures;
      yield* signatures.verify({
        environmentId,
        environmentPublicKey: keyPair.publicKey,
        threadId,
        request,
      });

      const tampered = yield* Effect.result(
        signatures.verify({
          environmentId,
          environmentPublicKey: keyPair.publicKey,
          threadId,
          request: { state, proof: request.proof },
        }),
      );
      expect(Result.isFailure(tampered)).toBe(true);
      if (Result.isFailure(tampered)) {
        expect(isSignatureInvalid(tampered.failure)).toBe(true);
      }

      const alertClaims = {
        iss: "t3-env:env",
        aud: "https://relay.example.test",
        sub: "env",
        jti: "alert-jti",
        iat: Math.floor(now.epochMilliseconds / 1_000),
        exp: Math.floor(DateTime.add(now, { minutes: 5 }).epochMilliseconds / 1_000),
        environmentId,
        threadId,
        state,
        alertId: "event-1",
      } satisfies RelayAgentActivityAlertProofPayload;
      const alertRequest = {
        state,
        alertId: "event-1",
        proof: signTestJwt(RELAY_ACTIVITY_ALERT_TYP, alertClaims, keyPair.privateKey),
      };
      yield* signatures.verifyAlert({
        environmentId,
        environmentPublicKey: keyPair.publicKey,
        threadId,
        request: alertRequest,
      });
      const badAlert = yield* Effect.result(
        signatures.verifyAlert({
          environmentId,
          environmentPublicKey: keyPair.publicKey,
          threadId,
          request: { ...alertRequest, alertId: "event-2" },
        }),
      );
      expect(Result.isFailure(badAlert)).toBe(true);
      if (Result.isFailure(badAlert)) {
        expect(isSignatureInvalid(badAlert.failure)).toBe(true);
      }
    }).pipe(Effect.provide(signatureLayer())),
  );

  it.effect("rejects replayed forced alert proofs", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const alertClaims = {
        iss: "t3-env:env",
        aud: "https://relay.example.test",
        sub: "env",
        jti: "alert-jti",
        iat: Math.floor(now.epochMilliseconds / 1_000),
        exp: Math.floor(DateTime.add(now, { minutes: 5 }).epochMilliseconds / 1_000),
        environmentId,
        threadId,
        state,
        alertId: "event-1",
      } satisfies RelayAgentActivityAlertProofPayload;
      const signatures = yield* EnvironmentPublishSignatures.EnvironmentPublishSignatures;
      const result = yield* Effect.result(
        signatures.verifyAlert({
          environmentId,
          environmentPublicKey: keyPair.publicKey,
          threadId,
          request: {
            state,
            alertId: "event-1",
            proof: signTestJwt(RELAY_ACTIVITY_ALERT_TYP, alertClaims, keyPair.privateKey),
          },
        }),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(isSignatureInvalid(result.failure)).toBe(true);
        if (isSignatureInvalid(result.failure)) {
          expect(result.failure).toMatchObject({
            reason: "replayed_nonce",
            stage: "consume_nonce",
          });
        }
      }
    }).pipe(Effect.provide(signatureLayer(() => false))),
  );
});
