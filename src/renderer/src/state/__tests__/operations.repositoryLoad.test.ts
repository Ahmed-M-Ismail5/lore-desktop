// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { resetActiveOperationsForTests } from "@renderer/observability/activeOperations";
import { openOperation } from "@renderer/observability/operation";
import {
  resetOperationRefsForTests,
  toOperationRef,
} from "@renderer/observability/operationRefs";
import { act, render } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { loreFileStage } from "../actions/loreFileStage";
import {
  loreLoadRepository,
  openRepositoryOperation,
  resetLoreLoadRepositoryForTests,
} from "../actions/loreLoadRepository";
import { refreshRepositoryStatusMiddleware } from "../middlewares/refreshRepositoryStatusMiddleware";
import { repositoryFsMiddleware } from "../middlewares/repositoryFsMiddleware";
import { repositoryMetaMiddleware } from "../middlewares/repositoryMetaMiddleware";
import { scanRepositoryMiddleware } from "../middlewares/scanRepositoryMiddleware";
import { lastLoadedRepositorySelector } from "../selectors/lastLoadedRepositorySelector";

import type { AppDispatch, RootState } from "../store";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { MiddlewareAPI } from "@reduxjs/toolkit";
import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";

const invokes = vi.hoisted(() => ({
  calls: [] as AwaitLoreInvokeOptions<unknown>[],
}));

vi.mock("@renderer/utils/awaitLoreInvoke", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  awaitLoreInvoke: (options: AwaitLoreInvokeOptions<unknown>) => {
    invokes.calls.push(options);
    if (options.args.loreLibCall === "repositoryStatus") {
      options.onEvent?.({
        tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
        data: { repository: "repo-id", revisionLocal: "r1" },
      } as unknown as LoreEvent);
    }
    return Promise.resolve({ status: 0 });
  },
}));

const persisted = vi.hoisted(() => ({
  repository: undefined as unknown,
  repositoryPath: undefined as string | undefined,
}));

vi.mock(
  "../selectors/lastLoadedRepositorySelector",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    lastLoadedRepositorySelector: vi.fn(() => persisted.repository),
    lastLoadedRepositoryIdSelector: () => "repo-1",
    lastLoadedRepositoryRepositoryPathSelector: () => persisted.repositoryPath,
    lastLoadedRepositoryBranchNameSelector: () => "main",
  })
);

vi.mock("../selectors/fileTreeSelectedPathSelector", () => ({
  fileTreeSelectedPathSelector: () => "",
}));

// LoginPage only: its dispatches are recorded, not run.
const loginDispatched = vi.hoisted(() => ({ actions: [] as unknown[] }));
vi.mock("@renderer/state/hooks", () => ({
  useAppDispatch: () => (action: unknown) => {
    loginDispatched.actions.push(action);
    return action;
  },
  useAppSelector: (selector: (s: unknown) => unknown) => selector(undefined),
}));
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@renderer/layouts/CenteredContentLayout", () => ({
  CenteredContentLayout: ({ children }: { children?: ReactNode }) =>
    children ?? null,
}));
vi.mock("@epicgames/eds-react", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ProgressIndicator: () => null,
}));
vi.mock("@renderer/utils/runtimeSettings", () => ({
  runtimeSettings: Promise.resolve({ token: "tok" }),
}));

// Imported here, not in the test: the page's import graph is slow to load.
const { LoginPage } = await import("../../pages/LoginPage");

type OpenRequest = {
  kind: string;
  trigger: string;
  cause?: string;
  metaKinds?: string[];
};
type Recorded = { kind: string; operationId?: string; [key: string]: unknown };

let openCalls: OpenRequest[];
// Kept apart from openCalls so their exact-request assertions stay key-free.
let openKeys: string[];
const keyOf = (nth: number): string => openKeys[nth - 1];
let recorded: Recorded[];
let fsCallback:
  | ((event: unknown, change: unknown) => Promise<void>)
  | undefined;
let metaCallback: ((change?: unknown) => Promise<void>) | undefined;

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

function installApi(extra: Record<string, unknown> = {}): void {
  (window as unknown as { api: unknown }).api = {
    openObservabilityOperation: vi.fn(
      async ({ key, ...request }: OpenRequest & { key: string }) => {
        openKeys.push(key);
        openCalls.push(request);
        return true;
      }
    ),
    recordObservability: vi.fn((payload: Recorded) => {
      recorded.push(payload);
    }),
    normalizeRepositoryPath: vi.fn(async (p: string) => p),
    getPathBasename: vi.fn(async (p: string) => p.split("/").pop()),
    loadRepository: vi.fn(async () => true),
    getActiveViewRules: vi.fn(async () => ({
      repositoryPath: "",
      status: "absent",
    })),
    loreCancel: vi.fn(),
    onRepositoryFsChange: (cb: typeof fsCallback) => {
      fsCallback = cb;
    },
    onRepositoryFsOverflow: vi.fn(),
    onRepositoryMetaChange: (cb: typeof metaCallback) => {
      metaCallback = cb;
    },
    ...extra,
  };
}

const baseState = (overrides: { isCommitting?: boolean } = {}) =>
  ({
    repositories: { list: {}, currentUserOrgName: "user" },
    branches: {
      isSwitchingBranch: false,
      isMergingBranch: false,
      selectedBranchId: null,
    },
    revisions: { isCommitting: overrides.isCommitting ?? false },
    submitFlow: {},
    filesTree: { list: {}, files: {} },
  }) as unknown as RootState;

// Runs dispatched thunks for real, so their pending actions carry the args.
function makeStoreApi(state: RootState = baseState()) {
  const actions: { type: string; meta?: { arg?: Record<string, unknown> } }[] =
    [];
  const getState = () => state;
  const dispatch = vi.fn((action: unknown): unknown => {
    if (typeof action === "function") {
      return action(dispatch, getState, undefined);
    }
    actions.push(action as (typeof actions)[number]);
    return action;
  });
  const storeApi = {
    getState,
    dispatch,
  } as unknown as MiddlewareAPI<AppDispatch, RootState>;
  return { storeApi, actions, dispatch, getState };
}

const loadPendingArgs = (actions: ReturnType<typeof makeStoreApi>["actions"]) =>
  actions
    .filter((action) => action.type === loreLoadRepository.pending.type)
    .map((action) => action.meta?.arg ?? {});

beforeEach(() => {
  vi.clearAllMocks();
  resetOperationRefsForTests();
  resetActiveOperationsForTests();
  resetLoreLoadRepositoryForTests();
  invokes.calls = [];
  openCalls = [];
  openKeys = [];
  recorded = [];
  loginDispatched.actions = [];
  fsCallback = undefined;
  metaCallback = undefined;
  persisted.repository = {
    id: "repo-1",
    repositoryPath: "/repo",
    statusFiles: [],
    statusRevision: { revisionLocal: "r1" },
    fileCount: 5,
  };
  persisted.repositoryPath = "/repo";
  installApi();
});

describe("user repository open", () => {
  it("opens openRepository/user, ties every Lore call to it and records the IPC steps", async () => {
    const { dispatch, getState } = makeStoreApi();

    const result = await loreLoadRepository({
      path: "/repoUser",
      localOnly: true,
      operation: openRepositoryOperation("user"),
    })(dispatch as never, getState, undefined);
    await flush();

    expect(result.meta.requestStatus).toBe("fulfilled");
    expect(openCalls).toEqual([{ kind: "openRepository", trigger: "user" }]);

    expect(invokes.calls.map((call) => call.args.loreLibCall)).toEqual(
      expect.arrayContaining(["repositoryStatus", "repositoryConfigGet"])
    );
    for (const call of invokes.calls) {
      expect(call.operation?.id()).toBe(keyOf(1));
    }

    const ipcChannels = recorded
      .filter(
        (payload) =>
          payload.kind === "operationStep" && payload.operationId === keyOf(1)
      )
      .map((payload) => (payload.step as { channel: string }).channel);
    expect(ipcChannels).toEqual(
      expect.arrayContaining([
        "normalizeRepositoryPath",
        "getPathBasename",
        "loadRepository",
        "getActiveViewRules",
      ])
    );
  });

  it("supersedes the previous open and never settles it", async () => {
    const { dispatch, getState } = makeStoreApi();

    const first = openRepositoryOperation("user");
    const runFirst = loreLoadRepository({
      path: "/repoFirst",
      localOnly: true,
      operation: first,
    })(dispatch as never, getState, undefined);
    const second = openRepositoryOperation("user");
    const runSecond = loreLoadRepository({
      path: "/repoSecond",
      localOnly: true,
      operation: second,
    })(dispatch as never, getState, undefined);

    const [a, b] = await Promise.all([runFirst, runSecond]);
    await flush();

    expect(a.meta.requestStatus).toBe("rejected");
    expect(b.meta.requestStatus).toBe("fulfilled");
    expect(recorded).toContainEqual({
      kind: "operationSuperseded",
      operationId: keyOf(1),
      by: keyOf(2),
    });
    expect(
      recorded.some(
        (payload) =>
          payload.kind === "operationSettled" &&
          payload.operationId === keyOf(1)
      )
    ).toBe(false);
  });

  it("records a refresh the load itself discards as superseded by the newer one", async () => {
    const { dispatch, getState } = makeStoreApi();
    const pending: ((p: string) => void)[] = [];
    installApi({
      normalizeRepositoryPath: vi.fn(
        () => new Promise<string>((resolve) => pending.push(resolve))
      ),
    });

    const older = toOperationRef(
      openOperation("backgroundRefresh", "fsChange")
    );
    const runOlder = loreLoadRepository({
      path: "/repoRace",
      localOnly: true,
      operation: older,
    })(dispatch as never, getState, undefined);
    const newer = toOperationRef(
      openOperation("backgroundRefresh", "fsChange")
    );
    const runNewer = loreLoadRepository({
      path: "/repoRace",
      localOnly: true,
      operation: newer,
    })(dispatch as never, getState, undefined);

    await flush();
    for (const resolve of pending) resolve("/repoRace");
    const [a, b] = await Promise.all([runOlder, runNewer]);
    await flush();

    expect(a.meta.requestStatus).toBe("rejected");
    expect(b.meta.requestStatus).toBe("fulfilled");
    expect(recorded).toContainEqual({
      kind: "operationSuperseded",
      operationId: keyOf(1),
      by: keyOf(2),
    });
    const settled = recorded.filter(
      (payload) => payload.kind === "operationSettled"
    );
    expect(settled.map((payload) => payload.operationId)).toEqual([keyOf(2)]);
    expect(settled[0].outcome).toBe("ok");
  });
});

describe("an operation the caller settles", () => {
  const settledFor = (key: string) =>
    recorded.filter(
      (payload) =>
        payload.kind === "operationSettled" && payload.operationId === key
    );

  it("leaves a fulfilled load's operation open", async () => {
    const { dispatch, getState } = makeStoreApi();

    const result = await loreLoadRepository({
      path: "/repoCaller",
      localOnly: true,
      background: true,
      operation: toOperationRef(
        openOperation("backgroundRefresh", "metaChange")
      ),
      operationSettledByCaller: true,
    })(dispatch as never, getState, undefined);
    await flush();

    expect(result.meta.requestStatus).toBe("fulfilled");
    expect(settledFor(keyOf(1))).toEqual([]);
  });

  it("leaves a failed load's operation open", async () => {
    const { dispatch, getState } = makeStoreApi();
    installApi({
      normalizeRepositoryPath: vi.fn(async () => {
        throw new Error("boom");
      }),
    });

    const result = await loreLoadRepository({
      path: "/repoCallerFail",
      localOnly: true,
      background: true,
      operation: toOperationRef(
        openOperation("backgroundRefresh", "metaChange")
      ),
      operationSettledByCaller: true,
    })(dispatch as never, getState, undefined);
    await flush();

    expect(result.meta.requestStatus).toBe("rejected");
    expect(settledFor(keyOf(1))).toEqual([]);
  });

  it("still records supersession", async () => {
    const { dispatch, getState } = makeStoreApi();
    const pending: ((p: string) => void)[] = [];
    installApi({
      normalizeRepositoryPath: vi.fn(
        () => new Promise<string>((resolve) => pending.push(resolve))
      ),
    });

    const runOlder = loreLoadRepository({
      path: "/repoCallerRace",
      localOnly: true,
      operation: toOperationRef(
        openOperation("backgroundRefresh", "metaChange")
      ),
      operationSettledByCaller: true,
    })(dispatch as never, getState, undefined);
    const runNewer = loreLoadRepository({
      path: "/repoCallerRace",
      localOnly: true,
      operation: toOperationRef(openOperation("backgroundRefresh", "fsChange")),
    })(dispatch as never, getState, undefined);

    await flush();
    for (const resolve of pending) resolve("/repoCallerRace");
    const [a] = await Promise.all([runOlder, runNewer]);
    await flush();

    expect(a.payload).toBe("superseded");
    expect(recorded).toContainEqual({
      kind: "operationSuperseded",
      operationId: keyOf(1),
      by: keyOf(2),
    });
    expect(settledFor(keyOf(1))).toEqual([]);
  });
});

describe("LoginPage", () => {
  it("opens its repository loads as openRepository/startup", async () => {
    persisted.repositoryPath = "/other-repo";
    installApi({
      getRepositoryPath: vi.fn(async () => ({
        path: "/repo",
        isValidRepositoryPath: true,
      })),
    });
    await act(async () => {
      render(createElement(LoginPage));
    });
    await flush();

    expect(loginDispatched.actions.length).toBeGreaterThan(0);
    expect(openCalls).toContainEqual({
      kind: "openRepository",
      trigger: "startup",
    });
  });
});

// The middlewares act only on a repository this session has loaded; a scoped
// read keeps it from counting as an own repo-wide read.
const markSessionLoaded = (run: (action: never) => unknown) =>
  run(
    loreLoadRepository.fulfilled({} as never, "req-session", {
      path: "/repo",
      statusArgs: { paths: ["x"] },
    } as never) as never
  );

describe("background refreshes", () => {
  it("opens an fsChange refresh for a watcher batch", async () => {
    const { storeApi, actions } = makeStoreApi();
    markSessionLoaded(repositoryFsMiddleware(storeApi)(vi.fn((a) => a)));

    await fsCallback?.(undefined, {
      added: [],
      deleted: [],
      modified: ["/repo/a.txt"],
    });
    await flush();

    expect(loadPendingArgs(actions)).toContainEqual(
      expect.objectContaining({ operation: expect.any(String) })
    );
    expect(openCalls).toContainEqual({
      kind: "backgroundRefresh",
      trigger: "fsChange",
    });
  });

  it("opens a metaChange refresh carrying the changed kinds", async () => {
    const { storeApi, actions } = makeStoreApi();
    markSessionLoaded(repositoryMetaMiddleware(storeApi)(vi.fn((a) => a)));

    await metaCallback?.({ kinds: ["lock", "view"] });
    await flush();

    expect(loadPendingArgs(actions)).toContainEqual(
      expect.objectContaining({ operation: expect.any(String) })
    );
    expect(openCalls).toContainEqual({
      kind: "backgroundRefresh",
      trigger: "metaChange",
      metaKinds: ["lock", "view"],
    });
  });

  it("settles a metaChange refresh once, from the middleware", async () => {
    const { storeApi } = makeStoreApi();
    markSessionLoaded(repositoryMetaMiddleware(storeApi)(vi.fn((a) => a)));

    await metaCallback?.({ kinds: ["lock"] });
    await flush();

    const settled = recorded.filter(
      (payload) =>
        payload.kind === "operationSettled" && payload.operationId === keyOf(1)
    );
    expect(settled).toEqual([expect.objectContaining({ outcome: "ok" })]);
  });

  it("opens a postWrite refresh caused by the write's operation", async () => {
    const { storeApi } = makeStoreApi();
    const run = refreshRepositoryStatusMiddleware(storeApi)(vi.fn((a) => a));
    const write = openOperation("commit", "user");
    const arg = {
      repositoryPath: "/repo",
      repositoryId: "repo-1",
      paths: ["/repo/a.txt"],
      operation: toOperationRef(write),
    } as never;

    run(loreFileStage.pending("req-write", arg));
    // The write settles before its terminal action, which drops the ref.
    write.settle("ok");
    run(loreFileStage.fulfilled(undefined as never, "req-write", arg));
    await flush();

    expect(openCalls).toContainEqual({
      kind: "backgroundRefresh",
      trigger: "postWrite",
      cause: keyOf(1),
    });
  });
});

describe("scan after a load", () => {
  it("opens a refresh caused by the load and ties the scan to it", async () => {
    const { storeApi } = makeStoreApi();
    const run = scanRepositoryMiddleware(storeApi)(vi.fn((a) => a));
    const load = openOperation("backgroundRefresh", "fsChange");
    const arg = {
      path: "/repo",
      statusArgs: { staged: true, checkDirty: true },
      operation: toOperationRef(load),
    };

    await run(loreLoadRepository.pending("req-load", arg));
    load.settle("ok");
    await run(loreLoadRepository.fulfilled({} as never, "req-load", arg));
    await flush();

    expect(openCalls).toContainEqual({
      kind: "backgroundRefresh",
      trigger: "fsChange",
      cause: keyOf(1),
    });
    const scan = invokes.calls.find(
      (call) => (call.args.loreLibArgs as { scan?: boolean }).scan
    );
    expect(scan?.operation?.id()).toBe(keyOf(2));
    expect(recorded).toContainEqual(
      expect.objectContaining({
        kind: "operationSettled",
        operationId: keyOf(2),
        outcome: "ok",
      })
    );
  });
});

describe("metadata signal outcomes", () => {
  const metaOutcomes = () =>
    recorded
      .filter((payload) => payload.kind === "metaChange")
      .map((payload) => payload.outcome);

  it("counts a received signal", async () => {
    const { storeApi } = makeStoreApi();
    repositoryMetaMiddleware(storeApi)(vi.fn((a) => a));

    await metaCallback?.({ kinds: ["other"] });

    expect(metaOutcomes()).toEqual(["received"]);
  });

  it("counts a signal dropped as the app's own write", async () => {
    const { storeApi } = makeStoreApi();
    const invoke = repositoryMetaMiddleware(storeApi)(vi.fn((a) => a));
    invoke(
      loreFileStage.fulfilled(undefined as never, "req", {
        repositoryPath: "/repo",
        repositoryId: "repo-1",
        paths: ["/repo/a.txt"],
      } as never)
    );

    await metaCallback?.({ kinds: ["lock"] });

    expect(metaOutcomes()).toEqual(["received", "droppedOwnWrite"]);
    expect(lastLoadedRepositorySelector).not.toHaveBeenCalled();
  });

  it("counts a signal dropped while an in-app write is in flight", async () => {
    const { storeApi } = makeStoreApi(baseState({ isCommitting: true }));
    markSessionLoaded(repositoryMetaMiddleware(storeApi)(vi.fn((a) => a)));

    await metaCallback?.({ kinds: ["config"] });

    expect(metaOutcomes()).toEqual(["received", "droppedInFlight"]);
    expect(openCalls).toEqual([]);
  });
});
