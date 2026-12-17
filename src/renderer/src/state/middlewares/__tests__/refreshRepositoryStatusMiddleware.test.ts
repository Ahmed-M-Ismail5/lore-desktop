// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Regression tests: after a commit the working tree is unchanged on disk, so
// the fs watcher never fires its checkDirty read. The committed files stay in
// the dirty set, so a plain scan:false refresh keeps showing them as pending.
// The refresh dispatched here must request checkDirty so already-dirty files
// that now match the advanced tracked revision are cleared.
//
// @vitest-environment jsdom

import {
  clearSkippedCheckDirty,
  hasSkippedCheckDirty,
  markRepositoryRouteActive,
  markRepositoryRouteExited,
} from "@renderer/utils/repositoryRouteSession";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { loreBranchCreate } from "../../actions/loreBranchCreate";
import { loreBranchMerge } from "../../actions/loreBranchMerge";
import { loreBranchMergeAbort } from "../../actions/loreBranchMergeAbort";
import { loreBranchMergeResolve } from "../../actions/loreBranchMergeResolve";
import { loreBranchMergeResolveMine } from "../../actions/loreBranchMergeResolveMine";
import { loreBranchMergeResolveTheirs } from "../../actions/loreBranchMergeResolveTheirs";
import { loreBranchSwitch } from "../../actions/loreBranchSwitch";
import { loreCheckRepositoryServer } from "../../actions/loreCheckRepositoryServer";
import { loreFileReset } from "../../actions/loreFileReset";
import { loreFileStage } from "../../actions/loreFileStage";
import { loreFileUnstage } from "../../actions/loreFileUnstage";
import { loreLoadRepository } from "../../actions/loreLoadRepository";
import { loreRevisionCommit } from "../../actions/loreRevisionCommit";
import { loreRevisionSync } from "../../actions/loreRevisionSync";
import { refreshRepositoryStatusMiddleware } from "../refreshRepositoryStatusMiddleware";

import type { AppDispatch, RootState } from "../../store";
import type { MiddlewareAPI } from "@reduxjs/toolkit";

vi.mock("../../actions/loreLoadRepository", () => {
  // The middleware counts in-flight reads, so the mock needs the lifecycle
  // matchers as well as the thunk itself.
  const lifecycle = (suffix: string) => {
    const creator = () => ({ type: `lore/loadRepository/${suffix}` });
    creator.match = (a: { type?: string }) =>
      a?.type === `lore/loadRepository/${suffix}`;
    return creator;
  };
  const loreLoadRepository = Object.assign(
    vi.fn((arg) => ({ type: "lore/loadRepository/mock", arg })),
    {
      pending: lifecycle("pending"),
      fulfilled: lifecycle("fulfilled"),
      rejected: lifecycle("rejected"),
    }
  );
  return { loreLoadRepository };
});

vi.mock("../../actions/loreCheckRepositoryServer", () => ({
  loreCheckRepositoryServer: vi.fn((arg) => ({
    type: "lore/checkRepositoryServer/mock",
    arg,
  })),
}));

vi.mock("../../selectors/lastLoadedRepositorySelector", () => ({
  lastLoadedRepositorySelector: vi.fn(() => ({ repositoryPath: "/repo" })),
}));

function makeStoreApi() {
  const dispatch = vi.fn(() => ({ unwrap: () => Promise.resolve() }));
  const storeApi = {
    getState: vi.fn(() => ({}) as RootState),
    dispatch,
  } as unknown as MiddlewareAPI<AppDispatch, RootState>;
  return { storeApi, dispatch };
}

describe("refreshRepositoryStatusMiddleware", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearSkippedCheckDirty("/repo");
  });

  it("re-checks dirty files after a commit so committed files clear", () => {
    const { storeApi } = makeStoreApi();
    const next = vi.fn((a) => a);
    const invoke = refreshRepositoryStatusMiddleware(storeApi)(next);

    const action = loreRevisionCommit.fulfilled(undefined, "req-1", {
      repositoryPath: "/repo",
      message: "msg",
      repositoryId: "repo-1",
    });
    invoke(action);

    expect(loreLoadRepository).toHaveBeenCalledWith({
      path: "/repo",
      background: true,
      localStatus: true,
      statusArgs: { staged: true, checkDirty: true },
      operation: expect.any(String),
    });
  });

  it("re-checks dirty files after a sync", () => {
    const { storeApi } = makeStoreApi();
    const next = vi.fn((a) => a);
    const invoke = refreshRepositoryStatusMiddleware(storeApi)(next);

    const action = loreRevisionSync.fulfilled(undefined, "req-2", {
      repositoryPath: "/repo",
      repositoryId: "repo-1",
    });
    invoke(action);

    expect(loreLoadRepository).toHaveBeenCalledWith({
      path: "/repo",
      background: true,
      localStatus: true,
      statusArgs: { staged: true, checkDirty: true },
      operation: expect.any(String),
    });
  });

  it("re-checks dirty files after a reset, scoped to the reset paths", () => {
    const { storeApi } = makeStoreApi();
    const next = vi.fn((a) => a);
    const invoke = refreshRepositoryStatusMiddleware(storeApi)(next);

    const action = loreFileReset.fulfilled(undefined, "req-reset", {
      repositoryPath: "/repo",
      repositoryId: "repo-1",
      paths: ["/repo/src/a.txt", "/repo/b.txt"],
    });
    invoke(action);

    expect(loreLoadRepository).toHaveBeenCalledWith({
      path: "/repo",
      background: true,
      localStatus: true,
      statusArgs: {
        staged: true,
        checkDirty: true,
        paths: ["src/a.txt", "b.txt"],
      },
      operation: expect.any(String),
    });
  });

  it("re-checks dirty files after a rejected reset, scoped to the reset paths", () => {
    const { storeApi } = makeStoreApi();
    const next = vi.fn((a) => a);
    const invoke = refreshRepositoryStatusMiddleware(storeApi)(next);

    const action = loreFileReset.rejected(
      new Error("partial failure"),
      "req-reset-fail",
      {
        repositoryPath: "/repo",
        repositoryId: "repo-1",
        paths: ["/repo/src/a.txt", "/repo/b.txt"],
      }
    );
    invoke(action);

    expect(loreLoadRepository).toHaveBeenCalledWith({
      path: "/repo",
      background: true,
      localStatus: true,
      statusArgs: {
        staged: true,
        checkDirty: true,
        paths: ["src/a.txt", "b.txt"],
      },
      operation: expect.any(String),
    });
  });

  // reconcileAppliedRepositoryView dispatches this same refresh itself once
  // its own rescans settle — dispatching it here too would race those
  // rescans for the same paths.
  describe("skips a view-apply's own sync", () => {
    it("does not refresh when the sync carried viewRules", () => {
      const { storeApi } = makeStoreApi();
      const next = vi.fn((a) => a);
      const invoke = refreshRepositoryStatusMiddleware(storeApi)(next);

      invoke(
        loreRevisionSync.fulfilled(undefined, "req-view", {
          repositoryPath: "/repo",
          repositoryId: "repo-1",
          viewRules: ["/Art", "/Audio"],
        })
      );

      expect(loreLoadRepository).not.toHaveBeenCalled();
    });

    // [] explicitly clears the view to Everything — not the same as omitting
    // viewRules, which leaves the view untouched on an ordinary sync.
    it("does not refresh when viewRules is an empty array", () => {
      const { storeApi } = makeStoreApi();
      const next = vi.fn((a) => a);
      const invoke = refreshRepositoryStatusMiddleware(storeApi)(next);

      invoke(
        loreRevisionSync.fulfilled(undefined, "req-view", {
          repositoryPath: "/repo",
          repositoryId: "repo-1",
          viewRules: [],
        })
      );

      expect(loreLoadRepository).not.toHaveBeenCalled();
    });

    // reconcileAppliedRepositoryView never runs for a rejected sync
    // (applyRepositoryView only dispatches it after the sync's own .unwrap()
    // succeeds), so a rejected view-apply still needs this refresh same as
    // any other failed write — it's the only thing left to flush a watcher
    // batch buffered while isSyncing was true.
    it("still refreshes a rejected view-apply sync", () => {
      const { storeApi } = makeStoreApi();
      const next = vi.fn((a) => a);
      const invoke = refreshRepositoryStatusMiddleware(storeApi)(next);

      invoke(
        loreRevisionSync.rejected(new Error("boom"), "req-view", {
          repositoryPath: "/repo",
          repositoryId: "repo-1",
          viewRules: ["/Art"],
        })
      );

      expect(loreLoadRepository).toHaveBeenCalledWith({
        path: "/repo",
        background: true,
        localStatus: true,
        statusArgs: { staged: true, checkDirty: true },
        operation: expect.any(String),
      });
    });

    it("still refreshes an ordinary sync with no viewRules", () => {
      const { storeApi } = makeStoreApi();
      const next = vi.fn((a) => a);
      const invoke = refreshRepositoryStatusMiddleware(storeApi)(next);

      invoke(
        loreRevisionSync.fulfilled(undefined, "req-plain", {
          repositoryPath: "/repo",
          repositoryId: "repo-1",
        })
      );

      expect(loreLoadRepository).toHaveBeenCalledWith({
        path: "/repo",
        background: true,
        localStatus: true,
        statusArgs: { staged: true, checkDirty: true },
        operation: expect.any(String),
      });
    });
  });

  describe("path scoping", () => {
    const run = (action: unknown) => {
      const { storeApi, dispatch } = makeStoreApi();
      const next = vi.fn((a) => a);
      refreshRepositoryStatusMiddleware(storeApi)(next)(action);
      return dispatch;
    };

    const REPO = "/repo";
    const STAGE_ARG = {
      repositoryPath: REPO,
      repositoryId: "repo-1",
      paths: [`${REPO}/src/a.txt`, `${REPO}/b.txt`],
    };
    const scopedArgs = (paths: string[]) => ({
      path: REPO,
      background: true,
      localStatus: true,
      statusArgs: { staged: true, paths },
      operation: expect.any(String),
    });

    it("scopes the refresh to the staged paths, made repository-relative", () => {
      run(loreFileStage.fulfilled(undefined, "req", STAGE_ARG));

      expect(loreLoadRepository).toHaveBeenCalledWith(
        scopedArgs(["src/a.txt", "b.txt"])
      );
    });

    it("scopes the refresh to the unstaged paths", () => {
      run(loreFileUnstage.fulfilled(undefined, "req", STAGE_ARG));

      expect(loreLoadRepository).toHaveBeenCalledWith(
        scopedArgs(["src/a.txt", "b.txt"])
      );
    });

    it.each([
      ["resolve", loreBranchMergeResolve],
      ["resolveMine", loreBranchMergeResolveMine],
      ["resolveTheirs", loreBranchMergeResolveTheirs],
    ])("scopes the refresh after a %s", (_name, thunk) => {
      run(
        thunk.fulfilled(undefined, "req", {
          repositoryPath: REPO,
          repositoryId: "repo-1",
          paths: [`${REPO}/conflict.txt`],
        })
      );

      expect(loreLoadRepository).toHaveBeenCalledWith(
        scopedArgs(["conflict.txt"])
      );
    });

    // A failed resolve can leave partially-written content on disk, so unlike
    // the other rejections this one still refreshes.
    it("still refreshes, scoped, after a failed resolve", () => {
      run(
        loreBranchMergeResolveMine.rejected(new Error("boom"), "req", {
          repositoryPath: REPO,
          repositoryId: "repo-1",
          paths: [`${REPO}/conflict.txt`],
        })
      );

      expect(loreLoadRepository).toHaveBeenCalledWith(
        scopedArgs(["conflict.txt"])
      );
    });

    it.each([
      [
        "branchCreate",
        loreBranchCreate.fulfilled(undefined, "req", {
          repositoryPath: REPO,
          repositoryId: "repo-1",
          branch: "b",
        }),
      ],
      [
        "branchMerge",
        loreBranchMerge.fulfilled(undefined, "req", {
          repositoryPath: REPO,
          repositoryId: "repo-1",
          branch: "b",
          message: "merge msg",
        }),
      ],
      [
        "branchMerge rejected",
        loreBranchMerge.rejected(new Error("boom"), "req", {
          repositoryPath: REPO,
          repositoryId: "repo-1",
          branch: "b",
          message: "merge msg",
        }),
      ],
      [
        "branchMergeAbort",
        loreBranchMergeAbort.fulfilled(undefined, "req", {
          repositoryPath: REPO,
          repositoryId: "repo-1",
        }),
      ],
      [
        "branchSwitch",
        loreBranchSwitch.fulfilled(undefined, "req", {
          repositoryPath: REPO,
          repositoryId: "repo-1",
          branch: "b",
        }),
      ],
    ])(
      "leaves the %s refresh repo-wide — no paths to scope to",
      (_name, action) => {
        run(action);

        expect(loreLoadRepository).toHaveBeenCalledWith({
          path: REPO,
          background: true,
          localStatus: true,
          statusArgs: { staged: true },
          operation: expect.any(String),
        });
      }
    );
  });

  // loreLoadRepository discards a read superseded by a newer dispatch. A scoped
  // winner cannot cover a loser of unknown scope, so contention must widen.
  describe("widens when another read is in flight", () => {
    const REPO = "/repo";
    const stage = () =>
      loreFileStage.fulfilled(undefined, "req-s", {
        repositoryPath: REPO,
        repositoryId: "repo-1",
        paths: [`${REPO}/a.txt`],
      });

    it("drops the scope while a repository read is pending", () => {
      const { storeApi } = makeStoreApi();
      const invoke = refreshRepositoryStatusMiddleware(storeApi)(
        vi.fn((a) => a)
      );

      invoke(loreLoadRepository.pending());
      invoke(stage());

      expect(loreLoadRepository).toHaveBeenCalledWith({
        path: REPO,
        background: true,
        localStatus: true,
        statusArgs: { staged: true },
        operation: expect.any(String),
      });
    });

    it("scopes again once that read settles", () => {
      const { storeApi } = makeStoreApi();
      const invoke = refreshRepositoryStatusMiddleware(storeApi)(
        vi.fn((a) => a)
      );

      invoke(loreLoadRepository.pending());
      invoke(loreLoadRepository.fulfilled());
      invoke(stage());

      expect(loreLoadRepository).toHaveBeenLastCalledWith({
        path: REPO,
        background: true,
        localStatus: true,
        statusArgs: { staged: true, paths: ["a.txt"] },
        operation: expect.any(String),
      });
    });

    it("counts nested reads so an inner settle does not re-enable scoping early", () => {
      const { storeApi } = makeStoreApi();
      const invoke = refreshRepositoryStatusMiddleware(storeApi)(
        vi.fn((a) => a)
      );

      invoke(loreLoadRepository.pending());
      invoke(loreLoadRepository.pending());
      invoke(loreLoadRepository.fulfilled());
      invoke(stage());

      expect(loreLoadRepository).toHaveBeenCalledWith({
        path: REPO,
        background: true,
        localStatus: true,
        statusArgs: { staged: true },
        operation: expect.any(String),
      });
    });
  });

  describe("commit-in-flight guard", () => {
    const REPO = "/repo";
    const COMMIT_ARG = {
      repositoryPath: REPO,
      repositoryId: "repo-1",
      message: "msg",
    };
    const paths = [`${REPO}/a.txt`];

    // One middleware instance across the whole cycle — the guard is closure
    // state, so a fresh instance per action would never see the commit.
    const runCycle = (actions: unknown[]) => {
      const { storeApi } = makeStoreApi();
      const invoke = refreshRepositoryStatusMiddleware(storeApi)(
        vi.fn((a) => a)
      );
      for (const action of actions) invoke(action);
    };

    it("issues one repo-wide read for a commit that stages and unstages", () => {
      runCycle([
        loreRevisionCommit.pending("req", COMMIT_ARG),
        loreFileStage.fulfilled(undefined, "req-s", {
          repositoryPath: REPO,
          repositoryId: "repo-1",
          paths,
        }),
        loreFileUnstage.fulfilled(undefined, "req-u", {
          repositoryPath: REPO,
          repositoryId: "repo-1",
          paths,
        }),
        loreRevisionCommit.fulfilled(undefined, "req", COMMIT_ARG),
      ]);

      expect(loreLoadRepository).toHaveBeenCalledTimes(1);
      expect(loreLoadRepository).toHaveBeenCalledWith({
        path: REPO,
        background: true,
        localStatus: true,
        statusArgs: { staged: true, checkDirty: true },
        operation: expect.any(String),
      });
    });

    it("issues one read for a commit that resolves conflicts first", () => {
      runCycle([
        loreRevisionCommit.pending("req", COMMIT_ARG),
        loreBranchMergeResolveMine.fulfilled(undefined, "req-r", {
          repositoryPath: REPO,
          repositoryId: "repo-1",
          paths,
        }),
        loreRevisionCommit.fulfilled(undefined, "req", COMMIT_ARG),
      ]);

      expect(loreLoadRepository).toHaveBeenCalledTimes(1);
    });

    it("still issues the read when the commit fails", () => {
      runCycle([
        loreRevisionCommit.pending("req", COMMIT_ARG),
        loreFileStage.fulfilled(undefined, "req-s", {
          repositoryPath: REPO,
          repositoryId: "repo-1",
          paths,
        }),
        loreRevisionCommit.rejected(new Error("boom"), "req", COMMIT_ARG),
      ]);

      expect(loreLoadRepository).toHaveBeenCalledTimes(1);
    });

    // A stuck counter would silently suppress every post-write read for the
    // rest of the session, so both terminal outcomes must release it.
    it("releases the guard after a rejected commit", async () => {
      const { storeApi } = makeStoreApi();
      const invoke = refreshRepositoryStatusMiddleware(storeApi)(
        vi.fn((a) => a)
      );
      invoke(loreRevisionCommit.pending("req", COMMIT_ARG));
      invoke(loreRevisionCommit.rejected(new Error("boom"), "req", COMMIT_ARG));
      await Promise.resolve();
      vi.mocked(loreLoadRepository).mockClear();

      invoke(
        loreFileStage.fulfilled(undefined, "req-s", {
          repositoryPath: REPO,
          repositoryId: "repo-1",
          paths,
        })
      );

      expect(loreLoadRepository).toHaveBeenCalledWith({
        path: REPO,
        background: true,
        localStatus: true,
        statusArgs: { staged: true, paths: ["a.txt"] },
        operation: expect.any(String),
      });
    });

    it("does not go negative when a commit settles without a pending", () => {
      const { storeApi } = makeStoreApi();
      const invoke = refreshRepositoryStatusMiddleware(storeApi)(
        vi.fn((a) => a)
      );
      invoke(loreRevisionCommit.fulfilled(undefined, "req", COMMIT_ARG));
      invoke(loreRevisionCommit.fulfilled(undefined, "req2", COMMIT_ARG));
      vi.mocked(loreLoadRepository).mockClear();

      invoke(
        loreFileStage.fulfilled(undefined, "req-s", {
          repositoryPath: REPO,
          repositoryId: "repo-1",
          paths,
        })
      );

      expect(loreLoadRepository).toHaveBeenCalledTimes(1);
    });

    // Pins the recovery path: a merge settling mid-commit gets no refresh of
    // its own; the merge gate's release rides on the commit's terminal
    // repo-wide read (its pending registers as a release candidate).
    it("covers a merge that settles mid-commit with the commit's terminal read", () => {
      runCycle([
        loreRevisionCommit.pending("req", COMMIT_ARG),
        loreBranchMerge.fulfilled(undefined, "req-m", {
          repositoryPath: REPO,
          repositoryId: "repo-1",
          branch: "b",
          message: "merge msg",
        }),
        loreRevisionCommit.fulfilled(undefined, "req", COMMIT_ARG),
      ]);

      expect(loreLoadRepository).toHaveBeenCalledTimes(1);
      expect(loreLoadRepository).toHaveBeenCalledWith({
        path: REPO,
        background: true,
        localStatus: true,
        statusArgs: { staged: true, checkDirty: true },
        operation: expect.any(String),
      });
    });

    it("scopes a stage again once the commit has settled", async () => {
      const { storeApi } = makeStoreApi();
      const invoke = refreshRepositoryStatusMiddleware(storeApi)(
        vi.fn((a) => a)
      );
      invoke(loreRevisionCommit.pending("req", COMMIT_ARG));
      invoke(loreRevisionCommit.fulfilled(undefined, "req", COMMIT_ARG));
      await Promise.resolve();
      invoke(
        loreFileStage.fulfilled(undefined, "req-s", {
          repositoryPath: REPO,
          repositoryId: "repo-1",
          paths,
        })
      );

      expect(loreLoadRepository).toHaveBeenCalledTimes(2);
      expect(loreLoadRepository).toHaveBeenLastCalledWith({
        path: REPO,
        background: true,
        localStatus: true,
        statusArgs: { staged: true, paths: ["a.txt"] },
        operation: expect.any(String),
      });
    });
  });

  describe("dropped rejections", () => {
    const expectNoRefresh = (action: unknown) => {
      const { storeApi, dispatch } = makeStoreApi();
      const next = vi.fn((a) => a);
      refreshRepositoryStatusMiddleware(storeApi)(next)(action);

      expect(loreLoadRepository).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
    };

    const error = new Error("boom");
    const base = { repositoryPath: "/repo", repositoryId: "repo-1" };

    // Stage/unstage are atomic index writes: a failed one changed nothing, so
    // the pre-write status still holds.
    it("does not refresh after a failed stage", () => {
      expectNoRefresh(
        loreFileStage.rejected(error, "req", {
          ...base,
          paths: ["/repo/a.txt"],
        })
      );
    });

    it("does not refresh after a failed unstage", () => {
      expectNoRefresh(
        loreFileUnstage.rejected(error, "req", {
          ...base,
          paths: ["/repo/a.txt"],
        })
      );
    });
  });

  // Failure is when the watchers are least able to cover for us: both
  // watcher middlewares suppress while an operation flag is set, so a write
  // that dies mid-checkout falls into a gap neither fills on its own.
  describe("rejections of writes that can half-apply", () => {
    const error = new Error("boom");
    const base = { repositoryPath: "/repo", repositoryId: "repo-1" };

    const expectRepoWideRefresh = (action: unknown, checkDirty = false) => {
      const { storeApi } = makeStoreApi();
      refreshRepositoryStatusMiddleware(storeApi)(vi.fn((a) => a))(action);

      expect(loreLoadRepository).toHaveBeenCalledWith({
        path: "/repo",
        background: true,
        localStatus: true,
        statusArgs: checkDirty
          ? { staged: true, checkDirty: true }
          : { staged: true },
        operation: expect.any(String),
      });
    };

    it("refreshes after a failed branch switch", () => {
      expectRepoWideRefresh(
        loreBranchSwitch.rejected(error, "req", { ...base, branch: "b" })
      );
    });

    it("refreshes after a failed sync", () => {
      expectRepoWideRefresh(
        loreRevisionSync.rejected(error, "req", base),
        true
      );
    });

    it("refreshes after a failed merge abort", () => {
      expectRepoWideRefresh(loreBranchMergeAbort.rejected(error, "req", base));
    });

    it("refreshes after a failed commit", () => {
      expectRepoWideRefresh(
        loreRevisionCommit.rejected(error, "req", { ...base, message: "msg" }),
        true
      );
    });

    // A failed merge may still have written files to disk, and the buffered
    // watcher batches flush only after the read this rejection triggers.
    it("refreshes after a failed merge", () => {
      expectRepoWideRefresh(
        loreBranchMerge.rejected(error, "req", {
          ...base,
          branch: "b",
          message: "merge msg",
        })
      );
    });

    // Sounds metadata-only, but given a baseBranch loreBranchCreate dispatches
    // loreBranchSwitch and awaits it, so it can die partway through a checkout.
    it("refreshes after a failed branch create", () => {
      expectRepoWideRefresh(
        loreBranchCreate.rejected(error, "req", { ...base, branch: "b" })
      );
    });
  });

  describe("route exit", () => {
    it("records a replay for a repo-wide write that settles after exit", () => {
      const { storeApi } = makeStoreApi();
      markRepositoryRouteExited();
      try {
        refreshRepositoryStatusMiddleware(storeApi)(vi.fn((a) => a))(
          loreBranchSwitch.fulfilled(undefined, "req", {
            repositoryPath: "/repo",
            repositoryId: "repo-1",
            branch: "b",
          })
        );
      } finally {
        markRepositoryRouteActive();
      }

      expect(loreLoadRepository).not.toHaveBeenCalled();
      expect(hasSkippedCheckDirty("/repo")).toBe(true);
    });
  });

  describe("server check after a sync", () => {
    const base = { repositoryPath: "/repo", repositoryId: "repo-1" };
    const run = (...actions: unknown[]) => {
      const { storeApi } = makeStoreApi();
      const invoke = refreshRepositoryStatusMiddleware(storeApi)(
        vi.fn((a) => a)
      );
      for (const action of actions) invoke(action);
    };

    it.each([
      ["a sync", loreRevisionSync.fulfilled(undefined, "req", base)],
      [
        "a failed sync",
        loreRevisionSync.rejected(new Error("boom"), "req", base),
      ],
      [
        "a view-apply sync",
        loreRevisionSync.fulfilled(undefined, "req", {
          ...base,
          viewRules: ["/Art"],
        }),
      ],
    ])("checks the server of the open repository after %s", (_, action) => {
      run(action);

      expect(loreCheckRepositoryServer).toHaveBeenCalledTimes(1);
      expect(loreCheckRepositoryServer).toHaveBeenCalledWith({
        path: "/repo",
      });
    });

    it("checks the server after a sync that settles during a commit", () => {
      run(
        loreRevisionCommit.pending("req-c", { ...base, message: "m" }),
        loreRevisionSync.fulfilled(undefined, "req", base)
      );

      expect(loreCheckRepositoryServer).toHaveBeenCalledTimes(1);
    });

    it("does not check the server after other writes", () => {
      run(
        loreRevisionCommit.fulfilled(undefined, "req", {
          ...base,
          message: "m",
        }),
        loreBranchSwitch.fulfilled(undefined, "req", { ...base, branch: "b" })
      );

      expect(loreCheckRepositoryServer).not.toHaveBeenCalled();
    });
  });
});
