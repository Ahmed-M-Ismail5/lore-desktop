// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// A local refresh of the same repository never changes the server check's
// banner outcome. Real middlewares, thunks and queue; only lore is faked.
//
// @vitest-environment jsdom

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { WOULD_BLOCK_ERROR_NAME } from "@renderer/utils/wouldBlockError";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loreCheckRepositoryServer } from "../../actions/loreCheckRepositoryServer";
import {
  loreLoadRepository,
  resetLoreLoadRepositoryForTests,
} from "../../actions/loreLoadRepository";
import { loreRevisionSync } from "../../actions/loreRevisionSync";
import { lastLoadedRepositorySelector } from "../../selectors/lastLoadedRepositorySelector";
import alertBannersReducer, {
  addAlertBanner,
} from "../../slices/alertBannersSlice";
import branchesReducer from "../../slices/branchesSlice";
import filesTreeReducer from "../../slices/filesTreeSlice";
import repositoriesReducer from "../../slices/repositoriesSlice";
import revisionsReducer from "../../slices/revisionsSlice";
import submitFlowReducer from "../../slices/submitFlowSlice";
import {
  BACKGROUND_FAILURE_ALERT_ID,
  backgroundFailureMiddleware,
} from "../backgroundFailureMiddleware";
import { refreshRepositoryStatusMiddleware } from "../refreshRepositoryStatusMiddleware";
import {
  SIGNED_OUT_ALERT_ID,
  signedOutAlertMiddleware,
} from "../signedOutAlertMiddleware";

import type { SliceRepository } from "../../slices/repositoriesSlice";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";

let testCount = 0;
let repoPath = "/repo";

const abortError = () =>
  Object.assign(new Error("Aborted"), { name: "AbortError" });

const awaitLoreInvokeMock = vi.fn();
vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (options: AwaitLoreInvokeOptions<unknown>) =>
    awaitLoreInvokeMock(options),
  createAbortError: () => abortError(),
  isAbortError: (err: unknown) =>
    err instanceof Error && err.name === "AbortError",
}));

vi.mock("../../adoptRepositoryScopedState", () => ({
  adoptRepositoryScopedState: vi.fn(),
}));

vi.mock(
  "../../selectors/lastLoadedRepositorySelector",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    lastLoadedRepositorySelector: vi.fn(),
  })
);

const revisionEventWith = (remote: {
  remoteAvailable: boolean;
  remoteAuthorized: boolean;
  remoteUnauthenticated: boolean;
}) =>
  ({
    tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
    data: { repository: "repo-id", revisionLocal: "r1", ...remote },
  }) as unknown as LoreEvent;

const revisionEvent = revisionEventWith({
  remoteAvailable: true,
  remoteAuthorized: true,
  remoteUnauthenticated: false,
});

// Lore exits 0 for a server that never answers, saying so only here.
const unavailableRevisionEvent = revisionEventWith({
  remoteAvailable: false,
  remoteAuthorized: false,
  remoteUnauthenticated: false,
});

const notAuthenticatedLog = {
  tag: LoreEventTag.LOG,
  data: { location: "lorecore::error", message: "Not authenticated" },
} as unknown as LoreEvent;

// authLocalUserInfo's "no auth endpoint" completion status.
const COMPLETE_STATUS_OPERATION_NOT_SUPPORTED = 9;

type CheckAnswer =
  | "reachable"
  | "unavailable"
  | "unreachable"
  | "notLoggedIn"
  | "wouldBlock";

let loggedIn = true;
let authAnswer: "signedOut" | "authless" = "signedOut";
// While set, the next authLocalUserInfo waits for releaseAuth.
let holdNextAuth = false;
let checkAnswered = false;
let releaseAuth: (() => void) | undefined;
// Each server check waits here until the test answers it.
let checkSignal: AbortSignal | undefined;
let answerCheck: ((answer: CheckAnswer) => void) | undefined;
// Streamed by the server check before its answer.
let checkEvents: LoreEvent[] = [];

const isServerCheck = (options: AwaitLoreInvokeOptions<unknown>) =>
  (options.args.loreLibArgs as { revisionOnly?: boolean } | undefined)
    ?.revisionOnly === true;

const callsOf = (loreLibCall: string) =>
  awaitLoreInvokeMock.mock.calls
    .map(([options]: [AwaitLoreInvokeOptions<unknown>]) => options)
    .filter((options) => options.args.loreLibCall === loreLibCall);

beforeEach(() => {
  resetLoreLoadRepositoryForTests();
  // The lore queue outlives a test; a fresh path keeps reads from joining.
  repoPath = `/repo-${++testCount}`;
  loggedIn = true;
  authAnswer = "signedOut";
  holdNextAuth = false;
  checkAnswered = false;
  releaseAuth = undefined;
  checkSignal = undefined;
  answerCheck = undefined;
  checkEvents = [];
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(0);
  vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
    repositoryPath: repoPath,
    isLocalOnly: false,
  } as unknown as SliceRepository);
  (window as { api?: unknown }).api = {
    normalizeRepositoryPath: (p: string) => Promise.resolve(p),
    loadRepository: () => Promise.resolve(true),
    getPathBasename: () => Promise.resolve("repo"),
    getActiveViewRules: () =>
      Promise.resolve({ repositoryPath: repoPath, status: "absent" }),
    getRepositoryPath: () => Promise.resolve({ isVirtualized: false }),
    getRepositoryVfsType: () =>
      Promise.resolve({ repositoryPath: repoPath, vfsType: undefined }),
    loreCancel: vi.fn(),
  };
  awaitLoreInvokeMock.mockImplementation(
    (options: AwaitLoreInvokeOptions<unknown>) => {
      const emit = (event: LoreEvent) => options.onEvent?.(event);
      const { loreLibCall, loreLibArgs, loreGlobalArgs } = options.args as {
        loreLibCall: string;
        loreLibArgs: { key?: string };
        loreGlobalArgs?: { local?: boolean };
      };
      switch (loreLibCall) {
        case "repositoryConfigGet":
          emit({
            tag: LoreEventTag.REPOSITORY_CONFIG_GET,
            data: { key: loreLibArgs.key, value: "lores://lore.example.com" },
          } as unknown as LoreEvent);
          return Promise.resolve({ status: 0 });
        case "authLocalUserInfo":
          if (loggedIn) {
            emit({
              tag: LoreEventTag.AUTH_USER_TOKEN,
              data: {
                id: "u",
                expires: Date.now() + 3_600_000,
                refreshExpires: 0,
                refreshable: false,
                sessionValid: true,
              },
            } as unknown as LoreEvent);
            return Promise.resolve({ status: 0 });
          }
          // Only the check's own auth confirmation, after its status read.
          if (authAnswer === "authless" && checkAnswered) {
            emit({
              tag: LoreEventTag.COMPLETE,
              data: { status: COMPLETE_STATUS_OPERATION_NOT_SUPPORTED },
            } as unknown as LoreEvent);
            return Promise.reject(new Error("not supported"));
          }
          if (holdNextAuth) {
            holdNextAuth = false;
            return new Promise((_, reject) => {
              releaseAuth = () => reject(new Error("Not authenticated"));
            });
          }
          return Promise.reject(new Error("Not authenticated"));
        case "repositoryStatus":
          break;
        default:
          return Promise.resolve({ status: 0 });
      }
      if (isServerCheck(options)) {
        checkSignal = options.signal;
        return new Promise((resolve, reject) => {
          answerCheck = (answer) => {
            checkAnswered = true;
            checkEvents.forEach(emit);
            if (answer === "reachable") {
              emit(revisionEvent);
              return resolve({ status: 0 });
            }
            if (answer === "unavailable") {
              emit(unavailableRevisionEvent);
              return resolve({ status: 0 });
            }
            if (answer === "notLoggedIn") emit(notAuthenticatedLog);
            const error = new Error(answer);
            if (answer === "wouldBlock") error.name = WOULD_BLOCK_ERROR_NAME;
            reject(error);
          };
        });
      }
      if (!loreGlobalArgs?.local && !loggedIn) {
        emit(notAuthenticatedLog);
        return Promise.reject(new Error("Not authenticated"));
      }
      emit(revisionEvent);
      return Promise.resolve({ status: 0 });
    }
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

const alertIds = (store: Store) =>
  store.getState().alertBanners.alerts.map((alert) => alert.id);

const showBanner = (store: Store, id: string) =>
  store.dispatch(addAlertBanner({ id, status: "warning", message: id }));

// One earlier failed round, so a single further failure trips the banner.
const countOneFailedRound = (store: Store) => {
  store.dispatch({
    type: "lore/branchList/rejected",
    meta: { requestId: "r", arg: { path: repoPath, background: true } },
    error: { message: "Disconnected from server" },
  });
  vi.setSystemTime(60_000);
};

const syncSettles = (store: Store, failed = false) => {
  const arg = { repositoryPath: repoPath, repositoryId: "repo-1" };
  store.dispatch(
    failed
      ? loreRevisionSync.rejected(new Error("boom"), "sync", arg)
      : loreRevisionSync.fulfilled(undefined, "sync", arg)
  );
};

const localRefresh = (store: Store) =>
  store.dispatch(
    loreLoadRepository({
      path: repoPath,
      background: true,
      localStatus: true,
      statusArgs: { staged: true },
    })
  );

// Checks settle inside the middleware, so record them to wait on.
let checkResults: unknown[] = [];
let checkStarts: string[] = [];
let authRechecks: unknown[] = [];
const recordCheckResults =
  () => (next: (a: unknown) => unknown) => (a: unknown) => {
    if (loreCheckRepositoryServer.fulfilled.match(a)) checkResults.push(a);
    if (loreCheckRepositoryServer.pending.match(a)) {
      checkStarts.push(a.meta.arg.path);
    }
    if (loreLoadRepository.pending.match(a) && a.meta.arg.forceCheckAuth) {
      authRechecks.push(a.meta.arg);
    }
    return next(a);
  };

const makeStore = ({ repositoryReducers = false } = {}) => {
  checkResults = [];
  checkStarts = [];
  authRechecks = [];
  return configureStore({
    reducer: {
      alertBanners: alertBannersReducer,
      ...(repositoryReducers
        ? {
            repositories: repositoriesReducer,
            branches: branchesReducer,
            submitFlow: submitFlowReducer,
            revisions: revisionsReducer,
            filesTree: filesTreeReducer,
          }
        : { repositories: () => ({ list: {} }) }),
    },
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware({ serializableCheck: false }).concat(
        recordCheckResults,
        refreshRepositoryStatusMiddleware,
        backgroundFailureMiddleware,
        signedOutAlertMiddleware
      ),
  });
};

type Store = ReturnType<typeof makeStore>;

const runCheckAfterSync = async (
  store: Store,
  answer: CheckAnswer,
  options: { failedSync?: boolean; localRefreshDuringCheck?: boolean } = {}
) => {
  syncSettles(store, options.failedSync);
  // Starts before the check reaches lore.
  const before = localRefresh(store);
  await vi.waitFor(() => expect(answerCheck).toBeDefined());
  if (options.localRefreshDuringCheck) {
    const during = await localRefresh(store);
    expect(during.meta.requestStatus).toBe("fulfilled");
  }
  expect(checkSignal?.aborted ?? false).toBe(false);
  answerCheck!(answer);
  await vi.waitFor(() => expect(checkResults).toHaveLength(1));
  await before;
};

describe.each([
  ["before the check reaches lore", false],
  ["before and while the check reads", true],
])(
  "the server check after a sync, with a local refresh starting %s",
  (_label, localRefreshDuringCheck) => {
    it("clears the stale-data and signed-out banners when the server is reachable", async () => {
      const store = makeStore();
      showBanner(store, BACKGROUND_FAILURE_ALERT_ID);
      showBanner(store, SIGNED_OUT_ALERT_ID);

      await runCheckAfterSync(store, "reachable", { localRefreshDuringCheck });

      expect(alertIds(store)).toEqual([]);
    });

    it("counts an unreachable server toward the stale-data banner", async () => {
      const store = makeStore();
      countOneFailedRound(store);

      await runCheckAfterSync(store, "unreachable", {
        failedSync: true,
        localRefreshDuringCheck,
      });

      expect(alertIds(store)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
    });

    it("raises the signed-out banner after confirming auth, without a load", async () => {
      const store = makeStore();
      loggedIn = false;

      await runCheckAfterSync(store, "notLoggedIn", {
        localRefreshDuringCheck,
      });

      expect(alertIds(store)).toEqual([SIGNED_OUT_ALERT_ID]);
      expect(authRechecks).toEqual([]);
      expect(callsOf("authLoginInteractive")).toHaveLength(0);
    });
  }
);

describe("the server check after a sync", () => {
  it("checks only the repository that synced, not one opened before the sync settled", () => {
    const store = makeStore();

    syncSettles(store);
    expect(checkStarts).toEqual([repoPath]);

    openRepository(`${repoPath}-other`);
    syncSettles(store);
    syncSettles(store, true);
    expect(checkStarts).toEqual([repoPath]);
  });

  it("reads the revision only, from the server, refusing to wait for another process", async () => {
    const store = makeStore();

    await runCheckAfterSync(store, "reachable");

    const [check] = callsOf("repositoryStatus").filter(isServerCheck);
    expect(check.args.loreLibArgs).toEqual({ revisionOnly: true });
    expect(check.args.loreGlobalArgs).toEqual({ noBlock: true });
  });

  it("still raises the signed-out banner when a local refresh starts before auth is confirmed", async () => {
    const store = makeStore();
    loggedIn = false;
    holdNextAuth = true;

    syncSettles(store);
    await vi.waitFor(() => expect(answerCheck).toBeDefined());
    answerCheck!("notLoggedIn");
    await vi.waitFor(() => expect(releaseAuth).toBeDefined());
    const local = await localRefresh(store);
    expect(local.meta.requestStatus).toBe("fulfilled");
    releaseAuth!();
    await vi.waitFor(() => expect(checkResults).toHaveLength(1));

    expect(alertIds(store)).toEqual([SIGNED_OUT_ALERT_ID]);
  });

  it("shows no banner and counts no failure when auth reports authless", async () => {
    const store = makeStore();
    loggedIn = false;
    authAnswer = "authless";
    countOneFailedRound(store);

    await runCheckAfterSync(store, "notLoggedIn", { failedSync: true });

    expect(alertIds(store)).toEqual([]);
  });

  it("counts no failure when refused", async () => {
    const store = makeStore();
    countOneFailedRound(store);

    await runCheckAfterSync(store, "wouldBlock", { failedSync: true });

    expect(alertIds(store)).toEqual([]);
  });

  // The stale-data banner is earned by server failures: the post-sync local
  // refresh succeeds here and would clear a banner no server failure holds.
  it("clears no banner when refused", async () => {
    const store = makeStore();
    countOneFailedRound(store);
    countOneFailedRound(store);
    showBanner(store, SIGNED_OUT_ALERT_ID);

    await runCheckAfterSync(store, "wouldBlock");

    expect(alertIds(store)).toEqual([
      BACKGROUND_FAILURE_ALERT_ID,
      SIGNED_OUT_ALERT_ID,
    ]);
  });

  it("starts no auth recheck for an authless repository", async () => {
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
      repositoryPath: repoPath,
      isLocalOnly: false,
      isAuthless: true,
    } as unknown as SliceRepository);
    const store = makeStore();

    await runCheckAfterSync(store, "notLoggedIn");

    expect(alertIds(store)).toEqual([]);
    expect(authRechecks).toEqual([]);
  });

  it("does not run for a local-only repository", async () => {
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
      repositoryPath: repoPath,
      isLocalOnly: true,
    } as unknown as SliceRepository);
    const store = makeStore();

    syncSettles(store);
    await localRefresh(store);

    expect(callsOf("repositoryStatus").filter(isServerCheck)).toHaveLength(0);
  });

  it("makes the post-sync state refresh a local read", async () => {
    const store = makeStore();

    await runCheckAfterSync(store, "reachable");

    const refreshes = callsOf("repositoryStatus").filter(
      (options) => !isServerCheck(options)
    );
    expect(refreshes.length).toBeGreaterThan(0);
    for (const refresh of refreshes) {
      expect(refresh.args.loreGlobalArgs).toEqual({ local: true });
    }
  });
});

const openRepository = (path: string) =>
  vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
    repositoryPath: path,
    isLocalOnly: false,
  } as unknown as SliceRepository);

// Dispatches the real thunk and waits until it is reading from lore. Wrapped
// because an async function returning the thunk's promise would await it.
const startCheck = async (store: Store) => {
  answerCheck = undefined;
  const check = store.dispatch(loreCheckRepositoryServer({ path: repoPath }));
  await vi.waitFor(() => expect(answerCheck).toBeDefined());
  return { check };
};

const settleCheck = async (
  { check }: Awaited<ReturnType<typeof startCheck>>,
  answer: CheckAnswer
) => {
  answerCheck!(answer);
  const settled = await check;
  expect(settled.meta.requestStatus).toBe("fulfilled");
};

const repositoryState = (store: Store) => {
  const { alertBanners: _alertBanners, ...rest } = store.getState() as Record<
    string,
    unknown
  >;
  return structuredClone(rest);
};

describe("a server check that exits 0 with the server unavailable", () => {
  it("counts toward the stale-data banner: two checks in the window raise it", async () => {
    const store = makeStore();

    await settleCheck(await startCheck(store), "unavailable");
    expect(alertIds(store)).toEqual([]);
    vi.setSystemTime(60_000);
    await settleCheck(await startCheck(store), "unavailable");

    expect(alertIds(store)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
  });

  it("does not clear a stale-data banner already showing", async () => {
    const store = makeStore();
    showBanner(store, BACKGROUND_FAILURE_ALERT_ID);

    await settleCheck(await startCheck(store), "unavailable");

    expect(alertIds(store)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
  });

  it("is still cleared by a later reachable check", async () => {
    const store = makeStore();
    await settleCheck(await startCheck(store), "unavailable");
    vi.setSystemTime(60_000);
    await settleCheck(await startCheck(store), "unavailable");
    expect(alertIds(store)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);

    await settleCheck(await startCheck(store), "reachable");

    expect(alertIds(store)).toEqual([]);
  });
});

describe("the server check's effect on repository state", () => {
  beforeEach(() => {
    checkEvents = [
      {
        tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
        data: { repository: "repo-id", revisionLocal: "r2" },
      } as unknown as LoreEvent,
      {
        tag: LoreEventTag.REPOSITORY_STATUS_FILE,
        data: { path: "new.txt" },
      } as unknown as LoreEvent,
      {
        tag: LoreEventTag.REPOSITORY_STATUS_FILE,
        data: { path: "changed.txt" },
      } as unknown as LoreEvent,
    ];
  });

  it.each<[string, CheckAnswer]>([
    ["reachable", "reachable"],
    ["unavailable", "unavailable"],
    ["unreachable", "unreachable"],
    ["not logged in", "notLoggedIn"],
  ])(
    "writes no repository state when the server is %s, even with a newer revision and file events",
    async (_label, answer) => {
      loggedIn = answer !== "notLoggedIn";
      const store = makeStore({ repositoryReducers: true });
      await localRefresh(store);
      const before = repositoryState(store);

      await settleCheck(await startCheck(store), answer);

      expect(repositoryState(store)).toEqual(before);
    }
  );

  it("writes no repository state when it settles after the open repository changes", async () => {
    const store = makeStore({ repositoryReducers: true });
    await localRefresh(store);
    const before = repositoryState(store);

    const check = await startCheck(store);
    openRepository(`${repoPath}-other`);
    await settleCheck(check, "reachable");

    expect(repositoryState(store)).toEqual(before);
  });
});

describe("a server check for a repository the user has left", () => {
  const leave = async (store: Store) => {
    const started = await startCheck(store);
    openRepository(`${repoPath}-other`);
    return started;
  };

  it("clears no banner of the new repository when reachable", async () => {
    const store = makeStore();
    const check = await leave(store);
    showBanner(store, BACKGROUND_FAILURE_ALERT_ID);
    showBanner(store, SIGNED_OUT_ALERT_ID);

    await settleCheck(check, "reachable");

    expect(alertIds(store)).toEqual([
      BACKGROUND_FAILURE_ALERT_ID,
      SIGNED_OUT_ALERT_ID,
    ]);
  });

  it("counts no failure for the new repository when unreachable, across two rounds", async () => {
    const store = makeStore();

    await settleCheck(await leave(store), "unreachable");
    vi.setSystemTime(60_000);
    openRepository(repoPath);
    await settleCheck(await leave(store), "unreachable");

    expect(alertIds(store)).toEqual([]);
  });

  it("raises no signed-out banner for the new repository when not logged in", async () => {
    const store = makeStore();
    loggedIn = false;

    await settleCheck(await leave(store), "notLoggedIn");

    expect(alertIds(store)).toEqual([]);
    expect(callsOf("authLoginInteractive")).toHaveLength(0);
  });
});

describe("loreCheckRepositoryServer skips lore", () => {
  const dispatchCheck = async (store: Store) => {
    const check = await store.dispatch(
      loreCheckRepositoryServer({ path: repoPath })
    );
    expect(check.meta.requestStatus).toBe("rejected");
    expect(callsOf("repositoryStatus")).toHaveLength(0);
    expect(callsOf("authLocalUserInfo")).toHaveLength(0);
  };

  it("when the path is not the open repository", async () => {
    openRepository(`${repoPath}-other`);
    await dispatchCheck(makeStore());
  });

  it("when no repository is open", async () => {
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(undefined);
    await dispatchCheck(makeStore());
  });

  it("for a local-only repository", async () => {
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
      repositoryPath: repoPath,
      isLocalOnly: true,
    } as unknown as SliceRepository);
    await dispatchCheck(makeStore());
  });
});
