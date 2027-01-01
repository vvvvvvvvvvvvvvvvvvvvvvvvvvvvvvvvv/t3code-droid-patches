import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  EnvironmentId,
  RpcClientId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { BackgroundPolicySnapshot, ClientActivityLease } from "@t3tools/contracts/background";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as NotificationPolicy from "./NotificationPolicy.ts";
import * as NotificationScheduleStore from "./NotificationScheduleStore.ts";
import * as NotificationScheduler from "./NotificationScheduler.ts";
import {
  BUILD_MIGRATION_HEAD,
  migrationManifest,
  runMigrations,
} from "../persistence/Migrations.ts";

const THREAD_ID = ThreadId.make("thread-1");
const SECOND_THREAD_ID = ThreadId.make("thread-2");
const ENVIRONMENT_ID = EnvironmentId.make("env");
const NOW = "1970-01-01T00:00:00.000Z";

function makeState(overrides: Partial<RelayAgentActivityState> = {}): RelayAgentActivityState {
  return {
    environmentId: ENVIRONMENT_ID,
    threadId: THREAD_ID,
    projectTitle: "Project",
    threadTitle: "Thread",
    phase: "completed",
    headline: "Agent finished",
    modelTitle: "model",
    updatedAt: NOW,
    deepLink: "/threads/env/thread-1",
    ...overrides,
  };
}

function makeLease(overrides: Partial<ClientActivityLease> = {}): ClientActivityLease {
  return {
    sessionId: AuthSessionId.make("session-1"),
    rpcClientId: RpcClientId.make(1),
    clientId: "client-1",
    clientKind: "web",
    visible: true,
    focused: true,
    recentlyInteracted: false,
    appState: "active",
    scopes: [{ type: "thread", threadId: THREAD_ID }],
    updatedAt: DateTime.makeUnsafe(0),
    expiresAt: DateTime.makeUnsafe(2_000_000),
    ...overrides,
  };
}

function makeBackgroundSnapshot(
  leases: ReadonlyArray<ClientActivityLease>,
): BackgroundPolicySnapshot {
  return {
    hostPower: {
      source: "unknown",
      idle: "unknown",
      idleSeconds: null,
      locked: "unknown",
      suspended: false,
      onBattery: "unknown",
      lowPowerMode: "unknown",
      thermalState: "unknown",
      stale: true,
      updatedAt: DateTime.makeUnsafe(0),
    },
    leases: [...leases],
    activeForegroundLeaseCount: 0,
    activeScopeKeys: [],
    shouldRunOpportunisticWork: false,
    updatedAt: DateTime.makeUnsafe(0),
  } as BackgroundPolicySnapshot;
}

function makeThreadSnapshot(
  overrides: Partial<NotificationScheduler.NotificationThreadSnapshot> = {},
): NotificationScheduler.NotificationThreadSnapshot {
  return {
    state: makeState(),
    eventKey: "event-1",
    lastVisitedAtMs: null,
    latestRunCompletedAtMs: null,
    archived: false,
    deleted: false,
    settled: false,
    snoozed: false,
    ...overrides,
  };
}

function makeRecord(
  overrides: Partial<NotificationScheduleStore.NotificationScheduleRecord> = {},
): NotificationScheduleStore.NotificationScheduleRecord {
  return {
    threadId: THREAD_ID,
    environmentId: ENVIRONMENT_ID,
    eventKey: "event-1",
    phase: "completed",
    state: makeState(),
    eventAtMs: 0,
    deadlineAtMs: 15_000,
    attempts: 0,
    published: true,
    createdAtMs: 0,
    updatedAtMs: 0,
    ...overrides,
  };
}

function makeHarness(
  options: {
    readonly initialSnapshot?: Partial<NotificationScheduler.NotificationThreadSnapshot>;
    readonly initialSnapshots?: ReadonlyArray<
      readonly [ThreadId, NotificationScheduler.NotificationThreadSnapshot]
    >;
    readonly initialRecord?: NotificationScheduleStore.NotificationScheduleRecord;
    readonly leases?: ReadonlyArray<ClientActivityLease>;
    readonly ensureOutcomes?: Array<NotificationScheduler.NotificationPublishOutcome>;
  } = {},
) {
  return Effect.gen(function* () {
    const store = NotificationScheduleStore.makeMemoryStore(
      options.initialRecord === undefined ? [] : [options.initialRecord],
    );
    const initial = new Map<ThreadId, NotificationScheduler.NotificationThreadSnapshot | null>([
      [THREAD_ID, makeThreadSnapshot(options.initialSnapshot)],
    ]);
    for (const [threadId, snapshot] of options.initialSnapshots ?? []) {
      initial.set(threadId, snapshot);
    }
    const snapshotsRef = yield* Ref.make(initial);
    const leasesRef = yield* Ref.make<ReadonlyArray<ClientActivityLease>>(options.leases ?? []);
    const presenceChanges = yield* Queue.unbounded<void>();
    const delivered: Array<{
      readonly threadId: ThreadId;
      readonly alertId: string;
      readonly phase: NotificationPolicy.NotificationSchedulePhase;
    }> = [];
    const outcomes: Array<NotificationScheduler.NotificationDeliveryOutcome> = [];
    const ensureOutcomes: Array<NotificationScheduler.NotificationPublishOutcome> = [
      ...(options.ensureOutcomes ?? []),
    ];
    const scheduler = yield* NotificationScheduler.make({
      store,
      readThreadState: (threadId) =>
        Ref.get(snapshotsRef).pipe(Effect.map((snapshots) => snapshots.get(threadId) ?? null)),
      presence: {
        snapshot: Ref.get(leasesRef).pipe(Effect.map((leases) => makeBackgroundSnapshot(leases))),
        changes: Stream.fromQueue(presenceChanges),
      },
      domainEvents: Stream.empty,
      ensureSuppressedPublished: () =>
        Effect.suspend(() =>
          Effect.succeed(ensureOutcomes.shift() ?? ({ _tag: "supported" } as const)),
        ),
      deliverAlert: (input) =>
        Effect.suspend(() => {
          delivered.push({
            threadId: input.record.threadId,
            alertId: input.alertId,
            phase: input.record.phase,
          });
          return Effect.succeed(outcomes.shift() ?? ({ _tag: "delivered" } as const));
        }),
    });
    const updateSnapshot = (
      threadId: ThreadId,
      update: (
        current: NotificationScheduler.NotificationThreadSnapshot,
      ) => NotificationScheduler.NotificationThreadSnapshot,
    ) =>
      Ref.update(snapshotsRef, (snapshots) => {
        const current = snapshots.get(threadId);
        if (current === null || current === undefined) return snapshots;
        return new Map(snapshots).set(threadId, update(current));
      });
    const prepare = (
      input: {
        readonly phase?: NotificationPolicy.NotificationSchedulePhase;
        readonly eventKey?: string;
        readonly threadId?: ThreadId;
        readonly state?: RelayAgentActivityState;
        readonly eventAtMs?: number | null;
        readonly relaySupportsAlertScheduling?: boolean | undefined;
        readonly environmentId?: string;
      } = {},
    ) =>
      scheduler.preparePublish({
        environmentId: input.environmentId ?? ENVIRONMENT_ID,
        threadId: input.threadId ?? THREAD_ID,
        state:
          input.state ??
          makeState({
            phase: input.phase ?? "completed",
            ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
          }),
        eventKey: input.eventKey ?? "event-1",
        eventAtMs: input.eventAtMs === undefined ? 0 : input.eventAtMs,
        relaySupportsAlertScheduling: input.relaySupportsAlertScheduling,
      });
    const complete = (
      input: {
        readonly threadId?: ThreadId;
        readonly eventKey?: string;
        readonly suppressAlert?: boolean;
        readonly relaySupportsAlertScheduling?: boolean;
      } = {},
    ) =>
      scheduler.completePublish({
        threadId: input.threadId ?? THREAD_ID,
        eventKey: input.eventKey ?? "event-1",
        suppressAlert: input.suppressAlert ?? true,
        relaySupportsAlertScheduling: input.relaySupportsAlertScheduling ?? true,
      });
    return {
      scheduler,
      store,
      snapshotsRef,
      leasesRef,
      presenceChanges,
      delivered,
      outcomes,
      ensureOutcomes,
      updateSnapshot,
      prepare,
      complete,
    };
  });
}

describe("notification policy", () => {
  it("centralizes the delay table for every phase category and presence class", () => {
    const expectations: ReadonlyArray<
      readonly [
        NotificationPolicy.NotificationSchedulePhase,
        NotificationPolicy.NotificationPresence,
        number,
      ]
    > = [
      ["completed", "affected-thread", 5 * 60_000],
      ["waiting_for_input", "affected-thread", 2 * 60_000],
      ["waiting_for_approval", "affected-thread", 2 * 60_000],
      ["failed", "affected-thread", 30_000],
      ["completed", "other-thread", 3 * 60_000],
      ["waiting_for_input", "other-thread", 60_000],
      ["waiting_for_approval", "other-thread", 60_000],
      ["failed", "other-thread", 30_000],
      ["completed", "background", 60_000],
      ["waiting_for_input", "background", 30_000],
      ["waiting_for_approval", "background", 30_000],
      ["failed", "background", 15_000],
      ["completed", "disconnected", 15_000],
      ["waiting_for_input", "disconnected", 15_000],
      ["waiting_for_approval", "disconnected", 15_000],
      ["failed", "disconnected", 15_000],
    ];
    for (const [phase, presence, because] of expectations) {
      assert.equal(NotificationPolicy.notificationDelayMs(phase, presence), because);
    }
  });

  it("classifies shared web and desktop leases by priority, ignoring mobile and stale reports", () => {
    const now = DateTime.makeUnsafe(10_000);
    const active = { expiresAt: DateTime.makeUnsafe(20_000) };
    const expired = { expiresAt: DateTime.makeUnsafe(5_000) };
    assert.equal(
      NotificationPolicy.classifyNotificationPresence({
        leases: [makeLease({ ...active, clientKind: "mobile" })],
        threadId: THREAD_ID,
        now,
      }),
      "disconnected",
    );
    assert.equal(
      NotificationPolicy.classifyNotificationPresence({
        leases: [makeLease({ ...expired })],
        threadId: THREAD_ID,
        now,
      }),
      "disconnected",
    );
    assert.equal(
      NotificationPolicy.classifyNotificationPresence({
        leases: [makeLease({ ...active, visible: false, appState: "background" })],
        threadId: THREAD_ID,
        now,
      }),
      "background",
    );
    assert.equal(
      NotificationPolicy.classifyNotificationPresence({
        leases: [
          makeLease({
            ...active,
            scopes: [{ type: "provider-status" }],
          }),
        ],
        threadId: THREAD_ID,
        now,
      }),
      "other-thread",
    );
    assert.equal(
      NotificationPolicy.classifyNotificationPresence({
        leases: [
          makeLease({
            ...active,
            visible: false,
            scopes: [{ type: "thread", threadId: THREAD_ID }],
          }),
          makeLease({
            ...active,
            sessionId: AuthSessionId.make("session-2"),
            rpcClientId: RpcClientId.make(2),
            clientId: "client-2",
            clientKind: "desktop-renderer",
            scopes: [{ type: "provider-status" }],
          }),
        ],
        threadId: THREAD_ID,
        now,
      }),
      "other-thread",
    );
    assert.equal(
      NotificationPolicy.classifyNotificationPresence({
        leases: [
          makeLease({ ...active, scopes: [{ type: "provider-status" }] }),
          makeLease({
            ...active,
            rpcClientId: RpcClientId.make(2),
            clientId: "client-2",
            scopes: [{ type: "thread", threadId: THREAD_ID }],
          }),
        ],
        threadId: THREAD_ID,
        now,
      }),
      "affected-thread",
    );
  });

  it("accelerates deadlines when presence becomes less attentive and never extends them", () => {
    const accelerated = NotificationPolicy.accelerateNotificationDeadline({
      currentDeadlineAtMs: 300_000,
      eventAtMs: 0,
      phase: "completed",
      presence: "disconnected",
    });
    assert.isTrue(accelerated.accelerated);
    assert.equal(accelerated.deadlineAtMs, 15_000);
    const notExtended = NotificationPolicy.accelerateNotificationDeadline({
      currentDeadlineAtMs: 15_000,
      eventAtMs: 0,
      phase: "completed",
      presence: "affected-thread",
    });
    assert.isFalse(notExtended.accelerated);
    assert.equal(notExtended.deadlineAtMs, 15_000);
  });
});

describe("notification scheduler", () => {
  it.effect("persists before suppressing, then delivers once at the policy deadline", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.scheduler.start();
      yield* h.scheduler.drain;

      const intent = yield* h.prepare();
      assert.deepStrictEqual(intent, { suppressAlert: true, eventKey: "event-1" });
      const pending = yield* h.store.get(THREAD_ID);
      assert.equal(pending?.published, false);
      assert.equal(pending?.deadlineAtMs, 15_000);
      yield* h.complete();
      assert.equal((yield* h.store.get(THREAD_ID))?.published, true);

      yield* TestClock.adjust("14 seconds");
      yield* h.scheduler.drain;
      assert.lengthOf(h.delivered, 0);

      yield* TestClock.adjust("1 second");
      yield* h.scheduler.drain;
      assert.deepStrictEqual(h.delivered, [
        { threadId: THREAD_ID, alertId: "event-1", phase: "completed" },
      ]);
      assert.isNull(yield* h.store.get(THREAD_ID));

      // A retried publish for the same event must not schedule a second alert.
      const duplicate = yield* h.prepare();
      assert.isTrue(duplicate.suppressAlert);
      yield* h.scheduler.drain;
      assert.isNull(yield* h.store.get(THREAD_ID));
      assert.lengthOf(h.delivered, 1);
    }),
  );

  it.effect("cancels a pending schedule when an old relay lacks alert scheduling capability", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.scheduler.start();
      yield* h.scheduler.drain;
      const intent = yield* h.prepare();
      assert.isTrue(intent.suppressAlert);
      assert.isNotNull(yield* h.store.get(THREAD_ID));
      yield* h.complete({ relaySupportsAlertScheduling: false });
      assert.isNull(yield* h.store.get(THREAD_ID));
      yield* TestClock.adjust("30 seconds");
      yield* h.scheduler.drain;
      assert.lengthOf(h.delivered, 0);
    }),
  );

  it.effect("accelerates on presence loss and never extends an existing deadline", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ leases: [makeLease()] });
      yield* h.scheduler.start();
      yield* h.scheduler.drain;
      yield* h.prepare();
      yield* h.complete();
      assert.equal((yield* h.store.get(THREAD_ID))?.deadlineAtMs, 300_000);

      yield* TestClock.adjust("10 seconds");
      yield* Ref.set(h.leasesRef, []);
      yield* h.scheduler.onPresenceChanged();
      yield* h.scheduler.drain;
      const accelerated = yield* h.store.get(THREAD_ID);
      assert.equal(accelerated?.deadlineAtMs, 15_000);

      yield* Ref.set(h.leasesRef, [makeLease()]);
      yield* h.scheduler.onPresenceChanged();
      yield* h.scheduler.drain;
      assert.equal((yield* h.store.get(THREAD_ID))?.deadlineAtMs, 15_000);

      yield* TestClock.adjust("5 seconds");
      yield* h.scheduler.drain;
      assert.lengthOf(h.delivered, 1);
    }),
  );

  it.effect("cancels a completed alert when the result is read", () =>
    Effect.gen(function* () {
      const visitEvent = {
        type: "thread.visit-recorded",
        threadId: THREAD_ID,
      } as unknown as OrchestrationV2DomainEvent;
      const completed = yield* makeHarness();
      yield* completed.scheduler.start();
      yield* completed.scheduler.drain;
      yield* completed.prepare();
      yield* completed.complete();
      yield* completed.updateSnapshot(THREAD_ID, (snapshot) => ({
        ...snapshot,
        lastVisitedAtMs: 1_000,
        latestRunCompletedAtMs: 0,
      }));
      yield* completed.scheduler.onDomainEvent(visitEvent);
      yield* completed.scheduler.drain;
      assert.isNull(yield* completed.store.get(THREAD_ID));
      yield* TestClock.adjust("30 seconds");
      yield* completed.scheduler.drain;
      assert.lengthOf(completed.delivered, 0);
    }),
  );

  it.effect("keeps an actionable wait through reading and cancels it when resolved", () =>
    Effect.gen(function* () {
      const visitEvent = {
        type: "thread.visit-recorded",
        threadId: THREAD_ID,
      } as unknown as OrchestrationV2DomainEvent;
      const waitState = makeState({
        phase: "waiting_for_input",
        headline: "Waiting for input",
      });
      const waiting = yield* makeHarness({
        initialSnapshot: {
          state: waitState,
          eventKey: "wait-1",
          latestRunCompletedAtMs: null,
        },
      });
      yield* waiting.scheduler.start();
      yield* waiting.scheduler.drain;
      yield* waiting.prepare({ state: waitState, eventKey: "wait-1" });
      yield* waiting.complete({ eventKey: "wait-1" });
      yield* waiting.updateSnapshot(THREAD_ID, (snapshot) => ({
        ...snapshot,
        lastVisitedAtMs: 10_000,
      }));
      yield* waiting.scheduler.onDomainEvent(visitEvent);
      yield* waiting.scheduler.drain;
      assert.equal((yield* waiting.store.get(THREAD_ID))?.eventKey, "wait-1");

      yield* waiting.updateSnapshot(THREAD_ID, (snapshot) => ({
        ...snapshot,
        state: makeState({ phase: "running", headline: "Agent is working" }),
        eventKey: null,
      }));
      yield* waiting.scheduler.onDomainEvent(visitEvent);
      yield* waiting.scheduler.drain;
      assert.isNull(yield* waiting.store.get(THREAD_ID));
      yield* TestClock.adjust("30 seconds");
      yield* waiting.scheduler.drain;
      assert.lengthOf(waiting.delivered, 0);
    }),
  );

  it.effect("revalidates immediately before delivery and drops superseded events", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.scheduler.start();
      yield* h.scheduler.drain;
      yield* h.prepare();
      yield* h.complete();
      yield* h.updateSnapshot(THREAD_ID, (snapshot) => ({
        ...snapshot,
        state: makeState({ phase: "running", headline: "Agent is working" }),
        eventKey: null,
      }));
      yield* TestClock.adjust("15 seconds");
      yield* h.scheduler.drain;
      assert.lengthOf(h.delivered, 0);
      assert.isNull(yield* h.store.get(THREAD_ID));
    }),
  );

  it.effect("retries delivery failures with backoff and removes the schedule after success", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      h.outcomes.push({ _tag: "retry", reason: "network" });
      yield* h.scheduler.start();
      yield* h.scheduler.drain;
      yield* h.prepare();
      yield* h.complete();

      yield* TestClock.adjust("15 seconds");
      yield* h.scheduler.drain;
      assert.lengthOf(h.delivered, 1);
      const retried = yield* h.store.get(THREAD_ID);
      assert.equal(retried?.attempts, 1);
      assert.equal(retried?.deadlineAtMs, 20_000);

      yield* TestClock.adjust("4 seconds");
      yield* h.scheduler.drain;
      assert.lengthOf(h.delivered, 1);
      yield* TestClock.adjust("1 second");
      yield* h.scheduler.drain;
      assert.lengthOf(h.delivered, 2);
      assert.isNull(yield* h.store.get(THREAD_ID));
    }),
  );

  it.effect("retries an unpublished restored schedule before delivering it after restart", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        initialRecord: makeRecord({ published: false }),
      });
      yield* h.scheduler.start();
      yield* h.scheduler.drain;
      assert.lengthOf(h.delivered, 0);
      yield* TestClock.adjust("15 seconds");
      yield* h.scheduler.drain;
      assert.lengthOf(h.delivered, 1);
      assert.isNull(yield* h.store.get(THREAD_ID));
    }),
  );

  it.effect("restores pending schedules after restart and cancels stale ones", () =>
    Effect.gen(function* () {
      const restored = yield* makeHarness({
        initialRecord: makeRecord(),
      });
      yield* restored.scheduler.start();
      yield* restored.scheduler.drain;
      assert.isNotNull(yield* restored.store.get(THREAD_ID));
      yield* TestClock.adjust("15 seconds");
      yield* restored.scheduler.drain;
      assert.lengthOf(restored.delivered, 1);

      const stale = yield* makeHarness({
        initialRecord: makeRecord({ eventKey: "old-event" }),
        initialSnapshot: { eventKey: "event-1" },
      });
      yield* stale.scheduler.start();
      yield* stale.scheduler.drain;
      assert.isNull(yield* stale.store.get(THREAD_ID));
      yield* TestClock.adjust("30 seconds");
      yield* stale.scheduler.drain;
      assert.lengthOf(stale.delivered, 0);
    }),
  );

  it.effect("groups notifications due together into one delivery batch", () =>
    Effect.gen(function* () {
      const secondState = makeState({
        threadId: SECOND_THREAD_ID,
        deepLink: "/threads/env/thread-2",
      });
      const h = yield* makeHarness({
        initialSnapshots: [
          [
            SECOND_THREAD_ID,
            makeThreadSnapshot({
              state: secondState,
              eventKey: "event-2",
            }),
          ],
        ],
      });
      yield* h.scheduler.start();
      yield* h.scheduler.drain;
      yield* h.prepare();
      yield* h.complete();
      const secondIntent = yield* h.scheduler.preparePublish({
        environmentId: ENVIRONMENT_ID,
        threadId: SECOND_THREAD_ID,
        state: secondState,
        eventKey: "event-2",
        eventAtMs: 0,
        relaySupportsAlertScheduling: undefined,
      });
      assert.isTrue(secondIntent.suppressAlert);
      yield* h.scheduler.completePublish({
        threadId: SECOND_THREAD_ID,
        eventKey: "event-2",
        suppressAlert: true,
        relaySupportsAlertScheduling: true,
      });

      yield* TestClock.adjust("15 seconds");
      yield* h.scheduler.drain;
      assert.deepStrictEqual(
        h.delivered.map((delivery) => delivery.threadId),
        [THREAD_ID, SECOND_THREAD_ID],
      );
      assert.deepStrictEqual(yield* h.store.list(), []);
    }),
  );

  it.effect("persists schedules through the SQLite store and registers its migration", () =>
    Effect.gen(function* () {
      assert.isTrue(
        migrationManifest.some(
          ([id, name]) => id === BUILD_MIGRATION_HEAD && name === "NotificationSchedules",
        ),
      );
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const store = yield* Effect.gen(function* () {
        return yield* NotificationScheduleStore.NotificationScheduleStore;
      }).pipe(
        Effect.provide(
          NotificationScheduleStore.layer.pipe(
            Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
          ),
        ),
      );
      const record = makeRecord({ published: false, deadlineAtMs: 42_000 });
      yield* store.upsert(record);
      const loaded = yield* store.get(THREAD_ID);
      assert.isNotNull(loaded);
      assert.equal(loaded?.threadId, record.threadId);
      assert.equal(loaded?.environmentId, record.environmentId);
      assert.equal(loaded?.eventKey, record.eventKey);
      assert.equal(loaded?.phase, record.phase);
      assert.equal(loaded?.eventAtMs, record.eventAtMs);
      assert.equal(loaded?.deadlineAtMs, record.deadlineAtMs);
      assert.equal(loaded?.attempts, record.attempts);
      assert.equal(loaded?.published, record.published);
      assert.equal(loaded?.state.phase, record.state.phase);
      assert.equal(loaded?.state.updatedAt, record.state.updatedAt);
      assert.equal(loaded?.state.threadTitle, record.state.threadTitle);
      const listed = yield* store.list();
      assert.lengthOf(listed, 1);
      assert.equal(listed[0]?.threadId, record.threadId);
      yield* store.delete({ threadId: THREAD_ID, eventKey: "other-event" });
      assert.isNotNull(yield* store.get(THREAD_ID));
      yield* store.delete({ threadId: THREAD_ID, eventKey: "event-1" });
      assert.isNull(yield* store.get(THREAD_ID));
      assert.deepStrictEqual(yield* store.list(), []);
    }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
