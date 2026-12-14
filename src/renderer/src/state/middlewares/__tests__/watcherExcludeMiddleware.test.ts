// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// One-way bridge from the loaded repo's SDK-reported ignoredPaths to the main
// process watcher's dynamic exclude set. Fires on load (fresh) and scan (user
// edited .loreignore + rescanned). Loads of another repository (import) must
// not push or they would overwrite the currently open repo's excludes.
//
// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";

import { filesTreeAddToIgnore } from "../../actions/filesTreeAddToIgnore";
import { loreLoadRepository } from "../../actions/loreLoadRepository";
import { loreRepositoryScan } from "../../actions/loreRepositoryScan";
import { repositoryRouteExited } from "../../actions/repositoryRouteExited";
import {
  lastLoadedRepositoryIgnoredPathsSelector,
  lastLoadedRepositoryOutOfViewPathsSelector,
  lastLoadedRepositorySelector,
} from "../../selectors/lastLoadedRepositorySelector";
import { watcherExcludeMiddleware } from "../watcherExcludeMiddleware";

import type { SliceRepository } from "../../slices/repositoriesSlice";
import type { AppDispatch, RootState } from "../../store";
import type { MiddlewareAPI } from "@reduxjs/toolkit";

vi.mock("../../selectors/lastLoadedRepositorySelector", () => ({
  lastLoadedRepositoryIgnoredPathsSelector: vi.fn(() => []),
  lastLoadedRepositoryOutOfViewPathsSelector: vi.fn(() => []),
  lastLoadedRepositorySelector: vi.fn(),
}));

let mockSetExcludedPaths: ReturnType<typeof vi.fn>;

function makeStoreApi() {
  const dispatch = vi.fn();
  const storeApi = {
    getState: vi.fn(
      () =>
        ({
          router: { location: { pathname: "/repository/repo-1" } },
        }) as unknown as RootState
    ),
    dispatch,
  } as unknown as MiddlewareAPI<AppDispatch, RootState>;
  return { storeApi, dispatch };
}

// Full fulfilled-action shape (payload + meta.arg) so isAnyOf matchers hit.
const loadAction = (arg: Record<string, unknown> = {}) =>
  loreLoadRepository.fulfilled({} as never, "req-1", arg as never);
const scanAction = () =>
  loreRepositoryScan.fulfilled(
    { statusFiles: [], ignoredPaths: [] } as never,
    "req-1",
    { repositoryPath: "/repo", repositoryId: "repo-1" } as never
  );

const addToIgnoreAction = () =>
  filesTreeAddToIgnore.fulfilled(undefined, "req-1", {
    repositoryPath: "/repo",
    relativePath: "build",
    isDirectory: true,
  });

describe("watcherExcludeMiddleware", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSetExcludedPaths = vi.fn().mockResolvedValue(undefined);
    window.api = {
      setRepositoryExcludedPaths: mockSetExcludedPaths,
    } as unknown as typeof window.api;
    vi.mocked(lastLoadedRepositoryIgnoredPathsSelector).mockReturnValue([]);
    vi.mocked(lastLoadedRepositoryOutOfViewPathsSelector).mockReturnValue([]);
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
      id: "repo-1",
      repositoryPath: "/repo",
    } as SliceRepository);
  });

  it("pushes ignoredPaths on activating loreLoadRepository.fulfilled", () => {
    vi.mocked(lastLoadedRepositoryIgnoredPathsSelector).mockReturnValue([
      "node_modules",
      "dist",
    ]);
    const { storeApi } = makeStoreApi();
    const next = vi.fn((a) => a);

    watcherExcludeMiddleware(storeApi)(next)(loadAction({ path: "/repo" }));

    expect(mockSetExcludedPaths).toHaveBeenCalledTimes(1);
    expect(mockSetExcludedPaths).toHaveBeenCalledWith(["node_modules", "dist"]);
  });

  it("pushes outOfViewPaths alongside ignoredPaths", () => {
    vi.mocked(lastLoadedRepositoryIgnoredPathsSelector).mockReturnValue([
      "node_modules",
    ]);
    vi.mocked(lastLoadedRepositoryOutOfViewPathsSelector).mockReturnValue([
      "levels/unowned",
    ]);
    const { storeApi } = makeStoreApi();
    const next = vi.fn((a) => a);

    watcherExcludeMiddleware(storeApi)(next)(loadAction({ path: "/repo" }));

    expect(mockSetExcludedPaths).toHaveBeenCalledWith([
      "node_modules",
      "levels/unowned",
    ]);
  });

  it("pushes ignoredPaths on loreRepositoryScan.fulfilled", () => {
    vi.mocked(lastLoadedRepositoryIgnoredPathsSelector).mockReturnValue([
      "build",
    ]);
    const { storeApi } = makeStoreApi();
    const next = vi.fn((a) => a);

    watcherExcludeMiddleware(storeApi)(next)(scanAction());

    expect(mockSetExcludedPaths).toHaveBeenCalledTimes(1);
    expect(mockSetExcludedPaths).toHaveBeenCalledWith(["build"]);
  });

  it("pushes ignoredPaths on filesTreeAddToIgnore.fulfilled", () => {
    vi.mocked(lastLoadedRepositoryIgnoredPathsSelector).mockReturnValue([
      "node_modules",
      "build",
    ]);
    const { storeApi } = makeStoreApi();
    const next = vi.fn((a) => a);

    watcherExcludeMiddleware(storeApi)(next)(addToIgnoreAction());

    expect(mockSetExcludedPaths).toHaveBeenCalledTimes(1);
    expect(mockSetExcludedPaths).toHaveBeenCalledWith([
      "node_modules",
      "build",
    ]);
  });

  it("still pushes an empty list so stale excludes are cleared", () => {
    // Selector already returns [] via the default mock.
    const { storeApi } = makeStoreApi();
    const next = vi.fn((a) => a);

    watcherExcludeMiddleware(storeApi)(next)(loadAction({ path: "/repo" }));

    expect(mockSetExcludedPaths).toHaveBeenCalledTimes(1);
    expect(mockSetExcludedPaths).toHaveBeenCalledWith([]);
  });

  it("does NOT push on a non-activating load of another repository (import case)", () => {
    vi.mocked(lastLoadedRepositoryIgnoredPathsSelector).mockReturnValue([
      "node_modules",
    ]);
    const { storeApi } = makeStoreApi();
    const next = vi.fn((a) => a);

    watcherExcludeMiddleware(storeApi)(next)(
      loadAction({ path: "/other-repo", activate: false })
    );

    expect(mockSetExcludedPaths).not.toHaveBeenCalled();
  });

  it("f12: pushes the open repository's paths on its non-activating refresh", () => {
    vi.mocked(lastLoadedRepositoryIgnoredPathsSelector).mockReturnValue([
      "node_modules",
    ]);
    vi.mocked(lastLoadedRepositoryOutOfViewPathsSelector).mockReturnValue([
      "levels/unowned",
    ]);
    const { storeApi } = makeStoreApi();
    const next = vi.fn((a) => a);

    watcherExcludeMiddleware(storeApi)(next)(
      loadAction({ path: "/repo", activate: false })
    );

    expect(mockSetExcludedPaths).toHaveBeenCalledTimes(1);
    expect(mockSetExcludedPaths).toHaveBeenCalledWith([
      "node_modules",
      "levels/unowned",
    ]);
  });

  it("f12: does NOT push on a load when no repository is open", () => {
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(undefined);
    const { storeApi } = makeStoreApi();
    const next = vi.fn((a) => a);

    watcherExcludeMiddleware(storeApi)(next)(
      loadAction({ path: "/repo", activate: false })
    );

    expect(mockSetExcludedPaths).not.toHaveBeenCalled();
  });

  it("does NOT push on an unrelated action", () => {
    const { storeApi } = makeStoreApi();
    const next = vi.fn((a) => a);

    watcherExcludeMiddleware(storeApi)(next)({ type: "some/other/action" });

    expect(mockSetExcludedPaths).not.toHaveBeenCalled();
    expect(lastLoadedRepositoryIgnoredPathsSelector).not.toHaveBeenCalled();
  });

  it("forwards the action through next() and returns next's result", () => {
    const { storeApi } = makeStoreApi();
    const nextResult = { forwarded: true };
    const next = vi.fn(() => nextResult);
    const action = loadAction({ path: "/repo" });

    const result = watcherExcludeMiddleware(storeApi)(next)(action);

    expect(next).toHaveBeenCalledWith(action);
    expect(result).toBe(nextResult);
  });

  it("reads ignoredPaths AFTER next() so reducers see the fresh state first", () => {
    // Middleware calls next(action) first, then reads state. Prove ordering:
    // the selector must not be called before next().
    const callOrder: string[] = [];
    vi.mocked(lastLoadedRepositoryIgnoredPathsSelector).mockImplementation(
      () => {
        callOrder.push("selector");
        return ["node_modules"];
      }
    );
    const { storeApi } = makeStoreApi();
    const next = vi.fn((a) => {
      callOrder.push("next");
      return a;
    });

    watcherExcludeMiddleware(storeApi)(next)(loadAction({ path: "/repo" }));

    expect(callOrder).toEqual(["next", "selector"]);
  });

  it("does not re-send an unchanged exclude set on later reads", () => {
    vi.mocked(lastLoadedRepositoryIgnoredPathsSelector).mockReturnValue([
      "dist",
    ]);
    const { storeApi } = makeStoreApi();
    const next = vi.fn((a) => a);
    const run = watcherExcludeMiddleware(storeApi)(next);

    run(loadAction({ path: "/repo" }));
    run(loadAction({ path: "/repo" }));
    vi.mocked(lastLoadedRepositoryIgnoredPathsSelector).mockReturnValue([
      "dist",
    ]);
    run(loadAction({ path: "/repo" }));

    expect(mockSetExcludedPaths).toHaveBeenCalledTimes(1);
  });

  it("re-sends once the exclude set changes", () => {
    const { storeApi } = makeStoreApi();
    const next = vi.fn((a) => a);
    const run = watcherExcludeMiddleware(storeApi)(next);

    run(loadAction({ path: "/repo" }));
    vi.mocked(lastLoadedRepositoryIgnoredPathsSelector).mockReturnValue([
      "build",
    ]);
    run(loadAction({ path: "/repo" }));

    expect(mockSetExcludedPaths).toHaveBeenCalledTimes(2);
    expect(mockSetExcludedPaths).toHaveBeenLastCalledWith(["build"]);
  });

  it("sends identical excludes again for a different repository", () => {
    vi.mocked(lastLoadedRepositoryIgnoredPathsSelector).mockReturnValue([
      "dist",
    ]);
    const { storeApi } = makeStoreApi();
    const run = watcherExcludeMiddleware(storeApi)(vi.fn((a) => a));

    run(loadAction({ path: "/repo" }));
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
      id: "repo-2",
      repositoryPath: "/other",
    } as SliceRepository);
    run(loadAction({ path: "/other" }));

    expect(mockSetExcludedPaths).toHaveBeenCalledTimes(2);
  });

  it("re-sends identical excludes after the route is exited and reopened", () => {
    vi.mocked(lastLoadedRepositoryIgnoredPathsSelector).mockReturnValue([
      "dist",
    ]);
    const { storeApi } = makeStoreApi();
    const run = watcherExcludeMiddleware(storeApi)(vi.fn((a) => a));

    run(loadAction({ path: "/repo" }));
    run(repositoryRouteExited());
    run(loadAction({ path: "/repo" }));

    expect(mockSetExcludedPaths).toHaveBeenCalledTimes(2);
  });

  it("retries an identical set after a failed send", async () => {
    vi.mocked(lastLoadedRepositoryIgnoredPathsSelector).mockReturnValue([
      "dist",
    ]);
    mockSetExcludedPaths.mockRejectedValueOnce(new Error("no handler"));
    const { storeApi } = makeStoreApi();
    const run = watcherExcludeMiddleware(storeApi)(vi.fn((a) => a));

    run(loadAction({ path: "/repo" }));
    await Promise.resolve();
    await Promise.resolve();
    run(loadAction({ path: "/repo" }));

    expect(mockSetExcludedPaths).toHaveBeenCalledTimes(2);
  });
});
