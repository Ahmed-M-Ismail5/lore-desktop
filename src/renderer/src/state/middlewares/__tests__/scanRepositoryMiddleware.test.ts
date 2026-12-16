// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Regression tests for the conflict gate. A conflict must only suppress the FS
// scan (loreRepositoryScan overwrites statusFiles and strips flagConflict). The
// first-time count and the large-repo "Scan now" classification must still run
// even while a conflict is present — they never touch statusFiles — so an
// uncounted repo is always counted and a large repo is always marked large.
//
// @vitest-environment jsdom

import { openOperation } from "@renderer/observability/operation";
import { toOperationRef } from "@renderer/observability/operationRefs";
import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import { trackRunningScan } from "@renderer/utils/runningScans";
import { SCAN_AUTO_THRESHOLD } from "@shared/scan";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { loreLoadRepository } from "../../actions/loreLoadRepository";
import { loreRepositoryCount } from "../../actions/loreRepositoryCount";
import { loreRepositoryScan } from "../../actions/loreRepositoryScan";
import { repositoryLoadReadsDone } from "../../actions/repositoryLoadReadsDone";
import { lastLoadedRepositorySelector } from "../../selectors/lastLoadedRepositorySelector";
import {
  setRepositoryFileCount,
  setRepositoryScanState,
} from "../../slices/repositoriesSlice";
import { scanRepositoryMiddleware } from "../scanRepositoryMiddleware";

import type { SliceRepository } from "../../slices/repositoriesSlice";
import type { AppDispatch, RootState } from "../../store";
import type { MiddlewareAPI } from "@reduxjs/toolkit";

const REPO_PATH = "/repo";
const REPO_ID = "repo-1";
const THRESHOLD = SCAN_AUTO_THRESHOLD;

vi.mock("../../actions/loreRepositoryScan", () => {
  const notThisAction = { match: () => false };
  return {
    loreRepositoryScan: Object.assign(
      vi.fn((arg) => ({ type: "lore/repositoryScan/mock", arg })),
      {
        pending: notThisAction,
        fulfilled: notThisAction,
        rejected: notThisAction,
      }
    ),
  };
});

// loreRepositoryCount is awaited via .unwrap(); dispatch returns a thenable
// exposing unwrap() so the middleware can read result.files.
const countResult = { files: 0 };
// Lets a test hold the count open to send a second load mid-count.
let countGate: Promise<void> = Promise.resolve();
vi.mock("../../actions/loreRepositoryCount", () => ({
  loreRepositoryCount: vi.fn((arg) => ({
    type: "lore/repositoryCount/mock",
    arg,
  })),
}));

vi.mock("../../slices/repositoriesSlice", () => ({
  setRepositoryScanState: vi.fn((arg) => ({
    type: "repositories/setRepositoryScanState",
    payload: arg,
  })),
  setRepositoryFileCount: vi.fn((arg) => ({
    type: "repositories/setRepositoryFileCount",
    payload: arg,
  })),
}));

vi.mock("../../selectors/lastLoadedRepositorySelector", () => ({
  lastLoadedRepositorySelector: vi.fn(),
}));

const setSelectedRepository = (repo: Partial<SliceRepository>) => {
  vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
    id: REPO_ID,
    repositoryPath: REPO_PATH,
    statusFiles: [],
    ...repo,
  } as unknown as SliceRepository);
};

type OpenRequest = {
  key: string;
  kind: string;
  trigger: string;
  cause?: string;
  metaKinds?: string[];
};
let openCalls: OpenRequest[];

function installApi(): void {
  (window as unknown as { api: unknown }).api = {
    openObservabilityOperation: vi.fn(async (request: OpenRequest) => {
      openCalls.push(request);
      return true;
    }),
    recordObservability: vi.fn(),
  };
}

function makeStoreApi() {
  const dispatch = vi.fn((action: unknown) => {
    // Only the count thunk's dispatch result is unwrapped by the middleware.
    if ((action as { type?: string })?.type === "lore/repositoryCount/mock") {
      return { unwrap: () => countGate.then(() => countResult) };
    }
    return action;
  });
  const storeApi = {
    getState: vi.fn(
      () =>
        ({
          router: { location: { pathname: `/repository/${REPO_ID}` } },
        }) as unknown as RootState
    ),
    dispatch,
  } as unknown as MiddlewareAPI<AppDispatch, RootState>;
  return { storeApi, dispatch };
}

const loadAction = (arg: Record<string, unknown> = {}) => {
  const finalArg = {
    path: "/repo",
    ...arg,
  };
  return loreLoadRepository.fulfilled({} as never, "req-1", finalArg as never);
};

// Runs the middleware and flushes the awaited count microtask chain.
const run = async (
  storeApi: MiddlewareAPI<AppDispatch, RootState>,
  arg: Record<string, unknown> = {}
) => {
  const next = vi.fn((a) => a);
  await scanRepositoryMiddleware(storeApi)(next)(loadAction(arg));
  // Let the awaited count/unwrap promise chain settle.
  await Promise.resolve();
  await Promise.resolve();
};

describe("scanRepositoryMiddleware conflict gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    countResult.files = 0;
    countGate = Promise.resolve();
    openCalls = [];
    installApi();
  });

  it("first open, large repo WITH conflict: counts, persists, marks unscanned, does NOT scan", async () => {
    setSelectedRepository({
      fileCount: undefined,
      statusFiles: [{ flagConflict: true }] as never,
    });
    countResult.files = THRESHOLD + 1;
    const { storeApi } = makeStoreApi();

    await run(storeApi);

    // Always counts an uncounted repo, even with a conflict.
    expect(loreRepositoryCount).toHaveBeenCalledWith({
      repositoryPath: REPO_PATH,
      repositoryId: REPO_ID,
      operation: expect.any(String),
    });
    // Persists the count so future loads skip it.
    expect(setRepositoryFileCount).toHaveBeenCalledWith({
      repositoryPath: REPO_PATH,
      fileCount: THRESHOLD + 1,
    });
    // Large repo classified: "Scan now" banner surfaced.
    expect(setRepositoryScanState).toHaveBeenCalledWith({
      repositoryPath: REPO_PATH,
      scanState: "unscanned",
    });
    // Never auto-scans (would strip flagConflict).
    expect(loreRepositoryScan).not.toHaveBeenCalled();
  });

  it("first open, small repo WITH conflict: counts and persists but does NOT scan", async () => {
    setSelectedRepository({
      fileCount: undefined,
      statusFiles: [{ flagConflict: true }] as never,
    });
    countResult.files = 5;
    const { storeApi } = makeStoreApi();

    await run(storeApi);

    expect(loreRepositoryCount).toHaveBeenCalled();
    expect(setRepositoryFileCount).toHaveBeenCalledWith({
      repositoryPath: REPO_PATH,
      fileCount: 5,
    });
    // Small repo would normally auto-scan; suppressed by the conflict.
    expect(loreRepositoryScan).not.toHaveBeenCalled();
  });

  it("first open, small repo NO conflict: counts and auto-scans (unchanged)", async () => {
    setSelectedRepository({ fileCount: undefined, statusFiles: [] });
    countResult.files = 5;
    const { storeApi } = makeStoreApi();

    await run(storeApi);

    expect(setRepositoryFileCount).toHaveBeenCalledWith({
      repositoryPath: REPO_PATH,
      fileCount: 5,
    });
    expect(loreRepositoryScan).toHaveBeenCalledWith({
      reason: "after-count",
      repositoryPath: REPO_PATH,
      repositoryId: REPO_ID,
      operation: expect.any(String),
    });
  });

  it("first open, repo at exact auto-scan threshold: counts and auto-scans", async () => {
    setSelectedRepository({ fileCount: undefined, statusFiles: [] });
    countResult.files = THRESHOLD;
    const { storeApi } = makeStoreApi();

    await run(storeApi);

    expect(setRepositoryFileCount).toHaveBeenCalledWith({
      repositoryPath: REPO_PATH,
      fileCount: THRESHOLD,
    });
    expect(setRepositoryScanState).not.toHaveBeenCalledWith({
      repositoryPath: REPO_PATH,
      scanState: "unscanned",
    });
    expect(loreRepositoryScan).toHaveBeenCalledWith({
      reason: "after-count",
      repositoryPath: REPO_PATH,
      repositoryId: REPO_ID,
      operation: expect.any(String),
    });
  });

  it("known large repo WITH conflict: marks unscanned, no count, no scan", async () => {
    setSelectedRepository({
      fileCount: THRESHOLD + 1,
      scanState: "unscanned",
      statusFiles: [{ flagConflict: true }] as never,
    });
    const { storeApi } = makeStoreApi();

    await run(storeApi);

    expect(loreRepositoryCount).not.toHaveBeenCalled();
    expect(setRepositoryScanState).toHaveBeenCalledWith({
      repositoryPath: REPO_PATH,
      scanState: "unscanned",
    });
    expect(loreRepositoryScan).not.toHaveBeenCalled();
  });

  it("known small repo NO conflict: auto-scans (unchanged)", async () => {
    setSelectedRepository({ fileCount: 5, statusFiles: [] });
    const { storeApi } = makeStoreApi();

    await run(storeApi);

    expect(loreRepositoryCount).not.toHaveBeenCalled();
    expect(loreRepositoryScan).toHaveBeenCalledWith({
      reason: "repository-open",
      repositoryPath: REPO_PATH,
      repositoryId: REPO_ID,
      operation: expect.any(String),
    });
  });

  it("known repo at exact auto-scan threshold: auto-scans without counting", async () => {
    setSelectedRepository({ fileCount: THRESHOLD, statusFiles: [] });
    const { storeApi } = makeStoreApi();

    await run(storeApi);

    expect(loreRepositoryCount).not.toHaveBeenCalled();
    expect(setRepositoryScanState).not.toHaveBeenCalledWith({
      repositoryPath: REPO_PATH,
      scanState: "unscanned",
    });
    expect(loreRepositoryScan).toHaveBeenCalledWith({
      reason: "repository-open",
      repositoryPath: REPO_PATH,
      repositoryId: REPO_ID,
      operation: expect.any(String),
    });
  });

  it("refresh load records the scan state the scan was started from", async () => {
    setSelectedRepository({
      fileCount: 5,
      scanState: "unscanned",
      statusFiles: [],
    });
    const { storeApi } = makeStoreApi();

    await run(storeApi, { statusArgs: { staged: true, checkDirty: true } });

    expect(loreRepositoryScan).toHaveBeenCalledWith({
      reason: "repository-refresh (was unscanned)",
      repositoryPath: REPO_PATH,
      repositoryId: REPO_ID,
      operation: expect.any(String),
    });
  });

  it("known small repo: no full scan for a read settling during a folder scan", async () => {
    setSelectedRepository({
      fileCount: 5,
      scanState: "scanning-folder",
      scanCommandId: "scan-1",
    });
    const { storeApi } = makeStoreApi();

    await run(storeApi, { statusArgs: { staged: true, checkDirty: true } });

    expect(loreRepositoryScan).not.toHaveBeenCalled();
  });

  it("known small repo WITH conflict: does NOT scan", async () => {
    setSelectedRepository({
      fileCount: 5,
      statusFiles: [{ flagConflict: true }] as never,
    });
    const { storeApi } = makeStoreApi();

    await run(storeApi);

    expect(loreRepositoryScan).not.toHaveBeenCalled();
  });

  it("non-activating load of another repository (import) is a no-op", async () => {
    setSelectedRepository({ fileCount: undefined, statusFiles: [] });
    const { storeApi } = makeStoreApi();

    await run(storeApi, { path: "/other-repo", activate: false });

    expect(loreRepositoryCount).not.toHaveBeenCalled();
    expect(loreRepositoryScan).not.toHaveBeenCalled();
    expect(setRepositoryScanState).not.toHaveBeenCalled();
  });

  it("f12: non-activating refresh of the open large repository marks it unscanned", async () => {
    setSelectedRepository({
      fileCount: THRESHOLD + 1,
      scanState: undefined,
      statusFiles: [],
    });
    const { storeApi } = makeStoreApi();

    await run(storeApi, {
      activate: false,
      statusArgs: { staged: true, checkDirty: true },
    });

    expect(setRepositoryScanState).toHaveBeenCalledWith({
      repositoryPath: REPO_PATH,
      scanState: "unscanned",
    });
    expect(loreRepositoryScan).not.toHaveBeenCalled();
  });

  it("f12: non-activating refresh of the open small repository auto-scans like an activating one", async () => {
    setSelectedRepository({
      fileCount: 5,
      scanState: "unscanned",
      statusFiles: [],
    });
    const { storeApi } = makeStoreApi();

    await run(storeApi, {
      activate: false,
      statusArgs: { staged: true, checkDirty: true },
    });

    expect(loreRepositoryScan).toHaveBeenCalledWith({
      reason: "repository-refresh (was unscanned)",
      repositoryPath: REPO_PATH,
      repositoryId: REPO_ID,
      operation: expect.any(String),
    });
  });

  it("f12: non-activating load of the open, uncounted repository counts it", async () => {
    setSelectedRepository({ fileCount: undefined, statusFiles: [] });
    countResult.files = 5;
    const { storeApi } = makeStoreApi();

    await run(storeApi, { activate: false });

    expect(loreRepositoryCount).toHaveBeenCalledWith({
      repositoryPath: REPO_PATH,
      repositoryId: REPO_ID,
      operation: expect.any(String),
    });
    expect(setRepositoryFileCount).toHaveBeenCalledWith({
      repositoryPath: REPO_PATH,
      fileCount: 5,
    });
  });

  it("f12: a trailing separator on the load path still matches the open repository", async () => {
    setSelectedRepository({ fileCount: 5, statusFiles: [] });
    const { storeApi } = makeStoreApi();

    await run(storeApi, { path: `${REPO_PATH}/`, activate: false });

    expect(loreRepositoryScan).toHaveBeenCalled();
  });

  it("f12: non-activating load with no open repository is a no-op", async () => {
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(undefined);
    const { storeApi } = makeStoreApi();

    await run(storeApi, { activate: false });

    expect(loreRepositoryCount).not.toHaveBeenCalled();
    expect(loreRepositoryScan).not.toHaveBeenCalled();
    expect(setRepositoryScanState).not.toHaveBeenCalled();
  });

  it("inherits trigger from load: fsChange load produces fsChange scan", async () => {
    setSelectedRepository({
      fileCount: 5,
      statusFiles: [],
      scanState: "unscanned",
    });
    const { storeApi } = makeStoreApi();
    const run = scanRepositoryMiddleware(storeApi);
    const next = vi.fn((a) => a);
    const load = openOperation("backgroundRefresh", "fsChange");
    const arg = {
      path: "/repo",
      statusArgs: { staged: true, checkDirty: true },
      operation: toOperationRef(load),
    };

    // Middleware stores operation on pending
    await run(next)(loreLoadRepository.pending("req-load", arg));
    load.settle("ok");
    // Then processes the fulfilled action with operation cached
    await run(next)(loreLoadRepository.fulfilled({} as never, "req-load", arg));
    await Promise.resolve();

    // The scan inherits fsChange trigger from the load
    const scanCall = openCalls.find(
      (call) => call.kind === "backgroundRefresh" && call.cause
    );
    expect(scanCall?.trigger).toBe("fsChange");
    expect(scanCall?.cause).toBe(openCalls[0].key);
  });
});

describe("scanRepositoryMiddleware while a scan or count is running", () => {
  const refresh = { statusArgs: { staged: true, checkDirty: true } };

  beforeEach(() => {
    vi.clearAllMocks();
    countResult.files = 0;
    countGate = Promise.resolve();
  });

  it("refresh mid-scan does not start another scan", async () => {
    setSelectedRepository({
      fileCount: 5,
      scanState: "scanning",
      scanCommandId: "scan-1",
    });
    const { storeApi } = makeStoreApi();

    await run(storeApi, refresh);

    expect(loreRepositoryScan).not.toHaveBeenCalled();
  });

  it("refresh mid folder scan does not start a full scan", async () => {
    setSelectedRepository({
      fileCount: 5,
      scanState: "scanning-folder",
      scanCommandId: "scan-1",
    });
    const { storeApi } = makeStoreApi();

    await run(storeApi, refresh);

    expect(loreRepositoryScan).not.toHaveBeenCalled();
  });

  it("reopening mid-scan does not start another scan", async () => {
    setSelectedRepository({
      fileCount: 5,
      scanState: "scanning",
      scanCommandId: "scan-1",
    });
    const { storeApi } = makeStoreApi();

    await run(storeApi);

    expect(loreRepositoryScan).not.toHaveBeenCalled();
  });

  it("large repo: refresh mid manual scan keeps the scanning state", async () => {
    setSelectedRepository({
      fileCount: THRESHOLD + 1,
      scanState: "scanning",
      scanCommandId: "scan-1",
    });
    const { storeApi } = makeStoreApi();

    await run(storeApi, refresh);

    expect(setRepositoryScanState).not.toHaveBeenCalled();
  });

  it("a load arriving mid-count does not start a second count", async () => {
    setSelectedRepository({ fileCount: undefined });
    countResult.files = 5;
    let releaseCount = () => {};
    countGate = new Promise((resolve) => {
      releaseCount = resolve;
    });
    const { storeApi } = makeStoreApi();
    const dispatchLoad = scanRepositoryMiddleware(storeApi)(vi.fn());

    const first = dispatchLoad(loadAction());
    await dispatchLoad(loadAction(refresh));
    releaseCount();
    await first;

    expect(loreRepositoryCount).toHaveBeenCalledTimes(1);
    expect(loreRepositoryScan).toHaveBeenCalledTimes(1);
  });

  const countingCalls = () =>
    vi
      .mocked(setRepositoryScanState)
      .mock.calls.filter(([arg]) => arg.scanState === "counting").length;

  it("restores the counting state when a load lands mid-count", async () => {
    setSelectedRepository({ fileCount: undefined });
    let releaseCount = () => {};
    countGate = new Promise((resolve) => {
      releaseCount = resolve;
    });
    const { storeApi } = makeStoreApi();
    const dispatchLoad = scanRepositoryMiddleware(storeApi)(vi.fn());

    const first = dispatchLoad(loadAction());
    await dispatchLoad(loadAction(refresh));
    expect(countingCalls()).toBe(2);

    releaseCount();
    await first;
  });

  it("does not restore counting once a scan started during the count", async () => {
    setSelectedRepository({ fileCount: undefined });
    let releaseCount = () => {};
    countGate = new Promise((resolve) => {
      releaseCount = resolve;
    });
    const { storeApi } = makeStoreApi();
    const dispatchLoad = scanRepositoryMiddleware(storeApi)(vi.fn());

    const first = dispatchLoad(loadAction());
    const endUserScan = trackRunningScan(REPO_PATH);
    await dispatchLoad(loadAction(refresh));
    expect(countingCalls()).toBe(1);

    releaseCount();
    await first;
    endUserScan();
  });

  it("counts again on a later load once the first count settled", async () => {
    setSelectedRepository({ fileCount: undefined });
    countResult.files = 5;
    const { storeApi } = makeStoreApi();

    const dispatchLoad = scanRepositoryMiddleware(storeApi)(vi.fn());

    await dispatchLoad(loadAction());
    await dispatchLoad(loadAction());

    expect(loreRepositoryCount).toHaveBeenCalledTimes(2);
  });

  const runWithScanDuringCount = async (endScanBeforeCount: boolean) => {
    let releaseCount = () => {};
    countGate = new Promise((resolve) => {
      releaseCount = resolve;
    });
    const { storeApi } = makeStoreApi();
    const counting = run(storeApi);
    const endUserScan = trackRunningScan(REPO_PATH);
    if (endScanBeforeCount) endUserScan();
    releaseCount();
    await counting;
    if (!endScanBeforeCount) endUserScan();
  };

  it("skips the auto-scan when a scan is still running after the count", async () => {
    setSelectedRepository({ fileCount: undefined });
    countResult.files = 5;

    await runWithScanDuringCount(false);

    expect(loreRepositoryScan).not.toHaveBeenCalled();
  });

  it("skips the auto-scan when a scan started and finished during the count", async () => {
    setSelectedRepository({ fileCount: undefined });
    countResult.files = 5;

    await runWithScanDuringCount(true);

    expect(loreRepositoryScan).not.toHaveBeenCalled();
  });

  it("skips the auto-scan when a scan was already running before the count", async () => {
    setSelectedRepository({
      fileCount: undefined,
      scanState: "scanning",
      scanCommandId: "manual-scan",
    });
    countResult.files = 5;
    const { storeApi } = makeStoreApi();

    await run(storeApi, refresh);

    expect(loreRepositoryCount).toHaveBeenCalledTimes(1);
    expect(loreRepositoryScan).not.toHaveBeenCalled();
  });

  it("large repo: keeps a scan that was already running before the count", async () => {
    setSelectedRepository({
      fileCount: undefined,
      scanState: "scanning",
      scanCommandId: "manual-scan",
    });
    countResult.files = THRESHOLD + 1;
    const { storeApi } = makeStoreApi();

    await run(storeApi, refresh);

    expect(setRepositoryScanState).not.toHaveBeenCalledWith({
      repositoryPath: REPO_PATH,
      scanState: "unscanned",
    });
  });

  it("large repo: keeps the state a scan finished during the count left", async () => {
    setSelectedRepository({ fileCount: undefined });
    countResult.files = THRESHOLD + 1;

    await runWithScanDuringCount(true);

    expect(setRepositoryScanState).not.toHaveBeenCalledWith({
      repositoryPath: REPO_PATH,
      scanState: "unscanned",
    });
  });
});

describe("scanRepositoryMiddleware open scan once the load's reads are done", () => {
  const openRepository = (repo: Partial<SliceRepository>) => {
    const entry = {
      id: REPO_ID,
      repositoryPath: REPO_PATH,
      statusFiles: [],
      fileCount: 5,
      ...repo,
    } as unknown as SliceRepository;
    setSelectedRepository(entry);
    const { storeApi, dispatch } = makeStoreApi();
    vi.mocked(storeApi.getState).mockReturnValue({
      router: { location: { pathname: `/repository/${REPO_ID}` } },
      repositories: { list: { [hashRepositoryPath(REPO_PATH)]: entry } },
    } as unknown as RootState);
    const next = vi.fn((a) => a);
    return { handle: scanRepositoryMiddleware(storeApi)(next), dispatch };
  };
  const readsDone = (hasConflict = false, requestId = "req-1") =>
    repositoryLoadReadsDone({
      requestId,
      repositoryPath: REPO_PATH,
      repositoryId: REPO_ID,
      hasConflict,
    });
  const openScanCalls = () =>
    vi
      .mocked(loreRepositoryScan)
      .mock.calls.filter(([arg]) => arg.reason === "repository-open");

  beforeEach(() => {
    vi.clearAllMocks();
    openCalls = [];
    installApi();
  });

  it("[open-scan] starts the open scan on the action, before the load is fulfilled", async () => {
    const { handle } = openRepository({});

    await handle(readsDone());

    expect(loreRepositoryScan).toHaveBeenCalledWith({
      reason: "repository-open",
      repositoryPath: REPO_PATH,
      repositoryId: REPO_ID,
      operation: expect.any(String),
      loadRequestId: "req-1",
    });
  });

  it("[open-scan] scans started on fulfilled carry no load request id", async () => {
    const { handle } = openRepository({});

    await handle(loadAction());

    expect(openScanCalls()).toHaveLength(1);
    expect(openScanCalls()[0][0]).not.toHaveProperty("loadRequestId");
  });

  it("[open-scan] a conflict in the load's read starts no open scan, early or on fulfilled", async () => {
    const { handle } = openRepository({});

    await handle(readsDone(true));
    // The store now holds the conflicting payload the load fulfilled with.
    setSelectedRepository({
      fileCount: 5,
      statusFiles: [{ flagConflict: true }] as never,
    });
    await handle(loadAction());

    expect(loreRepositoryScan).not.toHaveBeenCalled();
  });

  it("[open-scan] a reauth whose child and parent both reject leaves no record behind", async () => {
    const { handle } = openRepository({});
    const error = new Error("Not authenticated");

    await handle(readsDone());
    await handle(
      loreLoadRepository.rejected(error, "req-child", {
        path: REPO_PATH,
        _parentRequestId: "req-1",
      })
    );
    await handle(
      loreLoadRepository.rejected(error, "req-1", { path: REPO_PATH })
    );
    // A later, unrelated load reusing the id must still scan.
    await handle(loadAction());

    expect(openScanCalls()).toHaveLength(2);
  });

  it("[open-scan] does not start a second scan on that load's fulfilled", async () => {
    const { handle } = openRepository({});

    await handle(readsDone());
    await handle(loadAction());

    expect(openScanCalls()).toHaveLength(1);
  });

  it("[open-scan] a later load of the same repository still scans on fulfilled", async () => {
    const { handle } = openRepository({});

    await handle(readsDone());
    await handle(loadAction());
    await handle(
      loreLoadRepository.fulfilled({} as never, "req-2", { path: REPO_PATH })
    );

    expect(openScanCalls()).toHaveLength(2);
  });

  it("[open-scan] neither a reauth re-dispatch's fulfilled nor its parent's scans again", async () => {
    const { handle } = openRepository({});

    await handle(readsDone());
    await handle(
      loreLoadRepository.fulfilled({} as never, "req-inner", {
        path: REPO_PATH,
        _parentRequestId: "req-1",
      })
    );
    await handle(loadAction());

    expect(openScanCalls()).toHaveLength(1);
  });

  it("[open-scan] the scan's operation is caused by the load's operation", async () => {
    const { handle } = openRepository({});
    const load = openOperation("openRepository", "user");
    const arg = { path: REPO_PATH, operation: toOperationRef(load) };

    await handle(loreLoadRepository.pending("req-1", arg));
    await handle(readsDone());
    await Promise.resolve();

    const scanCall = openCalls.find(
      (call) => call.kind === "backgroundRefresh" && call.cause
    );
    expect(scanCall?.cause).toBe(openCalls[0].key);
  });

  it.each([
    ["an unknown fileCount", { fileCount: undefined }, false],
    ["a repository over the threshold", { fileCount: THRESHOLD + 1 }, false],
    ["a conflict in the load's status read", {}, true],
    ["a scan already in flight", { scanCommandId: "scan-1" }, false],
  ])(
    "[open-scan] does not start early for %s",
    async (_name, repo, hasConflict) => {
      const { handle } = openRepository(repo as Partial<SliceRepository>);

      await handle(readsDone(hasConflict));

      expect(loreRepositoryScan).not.toHaveBeenCalled();
    }
  );

  it("[open-scan] does not start early when the repository has no entry", async () => {
    const { handle } = openRepository({});
    const other = repositoryLoadReadsDone({
      requestId: "req-1",
      repositoryPath: "/other",
      repositoryId: "other",
      hasConflict: false,
    });

    await handle(other);

    expect(loreRepositoryScan).not.toHaveBeenCalled();
  });

  it("[open-scan] fulfilled still scans when the early scan did not start", async () => {
    const { handle } = openRepository({ scanCommandId: "scan-1" });

    await handle(readsDone());

    expect(loreRepositoryScan).not.toHaveBeenCalled();
    // The store entry, not the early decision, gates fulfilled.
    setSelectedRepository({ fileCount: 5 });
    await handle(loadAction());
    expect(openScanCalls()).toHaveLength(1);
  });
});
