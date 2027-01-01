import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { Project } from "@t3tools/contracts/project";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as EnvironmentKeys from "../cloud/environmentKeys.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as NotificationScheduleStore from "../notifications/NotificationScheduleStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as AgentAwarenessRelay from "./AgentAwarenessRelay.ts";

const THREAD_ID = ThreadId.make("relay-thread");
const CHILD_THREAD_ID = ThreadId.make("relay-child-thread");
const PROJECT_ID = ProjectId.make("relay-project");
const ENVIRONMENT_ID = EnvironmentId.make("relay-environment");
const NOW = "1970-01-01T00:00:00.000Z";

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "running",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: DateTime.makeUnsafe(NOW),
    updatedAt: DateTime.makeUnsafe(NOW),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

function waitingChild(
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return shell({
    id: CHILD_THREAD_ID,
    title: "Child",
    lineage: {
      rootThreadId: THREAD_ID,
      parentThreadId: THREAD_ID,
      relationshipToParent: "subagent",
    },
    createdBy: "agent",
    creationSource: "mcp",
    activityRunStatus: "running",
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("child-request"),
      kind: "command",
      createdAt: DateTime.makeUnsafe(NOW),
    },
    ...overrides,
  });
}

const unused = () => Effect.die("Unexpected test dependency call");

interface RecordedRequest {
  readonly url: string;
  readonly body: {
    readonly state?: RelayAgentActivityState | null;
    readonly alertMode?: string;
    readonly alertId?: string;
    readonly proof?: string;
  };
}

const makeTestRelay = Effect.fnUntraced(function* (
  options: {
    readonly legacyRelay?: boolean;
    readonly readShell?: (threadId: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell | null>;
  } = {},
) {
  const values = new Map<string, Uint8Array>([
    [PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true")],
    [RELAY_URL_SECRET, new TextEncoder().encode("https://relay.example.test")],
    [RELAY_ISSUER_SECRET, new TextEncoder().encode("https://relay.example.test")],
    [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, new TextEncoder().encode("credential-1")],
  ]);
  const secrets = ServerSecretStore.ServerSecretStore.of({
    get: (name) => Effect.succeed(Option.fromUndefinedOr(values.get(name))),
    create: (name, value) => Effect.sync(() => void values.set(name, value)),
    set: (name, value) => Effect.sync(() => void values.set(name, value)),
    remove: (name) => Effect.sync(() => void values.delete(name)),
    getOrCreateRandom: unused,
  });
  const currentShell = yield* Ref.make<OrchestrationV2ThreadShell | null>(
    shell({
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("parent-request"),
        kind: "command",
        createdAt: DateTime.makeUnsafe(NOW),
      },
    }),
  );
  const threads = ThreadManagementService.ThreadManagementService.of({
    getThreadShell: unused,
    getShellSnapshot: unused,
    getAgentAwarenessSnapshot: (threadId) =>
      threadId === undefined
        ? Effect.succeed({ threads: [] })
        : (options.readShell?.(threadId) ?? Ref.get(currentShell)).pipe(
            Effect.map((thread) => ({ threads: thread === null ? [] : [thread] })),
          ),
    listActiveSubagentThreadIds: unused,
    listAppOwnedChildThreadIds: unused,
    findAppOwnedTaskThreadId: unused,
    countThreads: unused,
    listActiveShellIndex: () => Effect.succeed([]),
    listOlderSettledThreads: unused,
    readShellSnapshot: unused,
    getThreadTitles: unused,
    getThreadLinkMetadata: unused,
    ensureLegacyTranscript: unused,
    dispatch: unused,
    searchThread: () => Effect.die("unused"),
    searchThreadStream: () => Stream.empty,
    getThreadHistoryPage: () => Effect.die("unused"),
    getTimelinePage: () => Effect.die("Unused timeline read"),
    getMessageCount: () => Effect.die("unused message count"),
    getRunCount: () => Effect.die("unused run count"),
    getMessagesById: () => Effect.die("unused messages by id"),
    getTurnItem: () => Effect.die("unused turn item read"),
    getThreadRecords: () => Effect.die("unused record read"),
    getWorkspaceMoveBlocker: unused,
    hasUnsettledCheckpointCapture: unused,
    awaitActiveSteerDelivery: unused,
    getThreadProjection: unused,
    getCheckpointContext: unused,
    getThreadSnapshot: unused,
    getThreadTranscript: unused,
    getThreadSnapshotWindow: unused,
    getProjectThreadRecords: () => Effect.die("unused project record read"),
    listProjectThreads: unused,
    sendToThread: unused,
    submitRunOutput: unused,
    assertProviderInstanceEnabled: unused,
    isProviderInstanceEnabledForProject: unused,
    hasReceipt: unused,
    waitForThread: unused,
    settleAfterRun: unused,
    settleThread: unused,
    interruptThread: unused,
    stopWorkflow: () => Effect.die("unused stopWorkflow"),
    forceStopThread: () => Effect.die("unused forceStopThread"),
    awaitBackgroundTasks: unused,
    stopDelegatedTasks: unused,
    getThreadEventSequence: unused,
    recoverDelegatedTask: unused,
    cancelDelegatedTask: unused,
    delegatedTaskResultPending: unused,
    streamStoredEvents: Stream.empty,
    streamStoredEventsFrom: () => Stream.empty,
    streamDomainEvents: Stream.empty,
    streamDomainEventsFrom: () => Stream.empty,
    streamReactorEvents: () => Stream.empty,
  } as unknown as ThreadManagementService.ThreadManagementService["Service"]);
  const requests: RecordedRequest[] = [];
  const fetch: typeof globalThis.fetch = Object.assign(
    (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ) => {
      const body = init?.body;
      if (typeof body !== "string" && !(body instanceof Uint8Array)) {
        return Promise.reject(new Error("Expected a serialized request payload"));
      }
      const text = typeof body === "string" ? body : new TextDecoder().decode(body);
      const url = String(input);
      let parsed: RecordedRequest["body"];
      try {
        parsed = JSON.parse(text) as RecordedRequest["body"];
      } catch (error) {
        return Promise.reject(error);
      }
      requests.push({ url, body: parsed });
      if (url.endsWith("/agent-activity/alert")) {
        return Promise.resolve(Response.json({ ok: true, deliveries: [] }));
      }
      return Promise.resolve(
        Response.json(
          options.legacyRelay === true
            ? { ok: true, deliveries: [] }
            : { ok: true, deliveries: [], capabilities: { alertScheduling: true } },
        ),
      );
    },
    { preconnect: () => {} },
  );
  const currentProject = yield* Ref.make<Project>({
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace",
    defaultModelSelection: null,
    scripts: [],
    createdAt: NOW,
    updatedAt: NOW,
    deletedAt: null,
  });
  const store = NotificationScheduleStore.makeMemoryStore();
  const projects = ProjectService.ProjectService.of({
    create: unused,
    bootstrap: unused,
    update: unused,
    finishClone: unused,
    delete: unused,
    getByWorkspaceRoot: unused,
    workspaceScanDirectory: unused,
    snapshot: Ref.get(currentProject).pipe(
      Effect.map((project) => ({ projects: [project], updatedAt: NOW })),
    ),
    listPage: unused,
    getShell: unused,
    listShells: unused,
    topologyRevision: Effect.succeed(0),
    getById: () => Ref.get(currentProject).pipe(Effect.asSome),
  });
  const relay = yield* AgentAwarenessRelay.makeWithSource({
    threads,
    projects,
    clientLeases: Effect.succeed([]),
    holdPhoneAlerts: Effect.succeed(false),
  } as unknown as AgentAwarenessRelay.AgentAwarenessSource).pipe(
    Effect.provide(EnvironmentKeys.layer),
    Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
    Effect.provideService(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(ENVIRONMENT_ID),
      getDescriptor: unused(),
    }),
    Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(ENVIRONMENT_ID),
    }),
    Effect.provideService(ProjectService.ProjectService, projects),
    Effect.provideService(NotificationScheduleStore.NotificationScheduleStore, store),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provide(NodeCrypto.layer),
  );
  return { relay, requests, store, currentShell };
});

describe("AgentAwarenessRelay scheduled notifications", () => {
  it.effect(
    "suppresses the immediate alert and delivers one forced alert after the policy delay",
    () =>
      Effect.gen(function* () {
        const { relay, requests, store } = yield* makeTestRelay();
        yield* relay.start();
        yield* relay.publishThread(THREAD_ID);
        yield* relay.drain;
        assert.equal(requests.length, 1);
        assert.isTrue(requests[0]?.url.endsWith(`/threads/${THREAD_ID}/agent-activity`) ?? false);
        assert.equal(requests[0]?.body.alertMode, "suppress");
        assert.equal(requests[0]?.body.state?.phase, "waiting_for_approval");
        assert.equal((yield* store.get(THREAD_ID))?.published, true);

        yield* TestClock.adjust("14 seconds");
        yield* relay.drain;
        assert.equal(requests.length, 1);
        yield* TestClock.adjust("1 second");
        yield* relay.drain;
        assert.equal(requests.length, 2);
        assert.isTrue(
          requests[1]?.url.endsWith(`/threads/${THREAD_ID}/agent-activity/alert`) ?? false,
        );
        assert.equal(requests[1]?.body.state?.phase, "waiting_for_approval");
        assert.isString(requests[1]?.body.alertId);
        assert.isString(requests[1]?.body.proof);
        assert.isNull(yield* store.get(THREAD_ID));
      }),
  );

  it.effect("falls back without scheduling when the relay omits scheduling capability", () =>
    Effect.gen(function* () {
      const { relay, requests, store } = yield* makeTestRelay({ legacyRelay: true });
      yield* relay.start();
      yield* relay.publishThread(THREAD_ID);
      yield* relay.drain;
      assert.equal(requests.length, 1);
      assert.equal(requests[0]?.body.alertMode, "suppress");
      assert.isNull(yield* store.get(THREAD_ID));
      yield* TestClock.adjust("30 seconds");
      yield* relay.drain;
      assert.equal(requests.length, 1);
    }),
  );

  it.effect(
    "suppresses direct subagent alerts while scheduling genuine parent wait notifications",
    () =>
      Effect.gen(function* () {
        const parent = shell({
          status: "completed",
          pendingBackgroundTasks: [
            { taskId: "child", kind: "subagent", childThreadId: CHILD_THREAD_ID },
          ],
        });
        const child = waitingChild();
        const { relay, requests, store } = yield* makeTestRelay({
          readShell: (threadId) => Effect.succeed(threadId === CHILD_THREAD_ID ? child : parent),
        });
        yield* relay.start();
        yield* relay.publishThread(CHILD_THREAD_ID);
        yield* relay.drain;
        assert.equal(requests.length, 1);
        assert.isTrue(requests[0]?.url.includes(`/threads/${THREAD_ID}/`) ?? false);
        assert.equal(requests[0]?.body.state?.phase, "waiting_for_approval");
        assert.equal(requests[0]?.body.alertMode, "suppress");
        assert.isNotNull(yield* store.get(THREAD_ID));
        assert.isNull(yield* store.get(CHILD_THREAD_ID));

        yield* TestClock.adjust("15 seconds");
        yield* relay.drain;
        assert.equal(requests.length, 2);
        assert.isTrue(
          requests[1]?.url.includes(`/threads/${THREAD_ID}/agent-activity/alert`) ?? false,
        );
      }),
  );
});
