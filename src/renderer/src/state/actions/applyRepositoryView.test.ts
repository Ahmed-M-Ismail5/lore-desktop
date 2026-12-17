// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import {
  __resetRunningScansForTests,
  trackRunningScan,
} from "@renderer/utils/runningScans";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyRepositoryView,
  REPO_APPLY_SETTLE_TIMEOUT_MS,
  __resetApplyRepositoryViewSettlementForTests,
} from "./applyRepositoryView";
import { __resetApplyGenerationForTests } from "./reconcileAppliedRepositoryView";
import {
  clearPendingViewApply,
  setPendingViewApply,
} from "../slices/pendingViewApplySlice";
import { setRepositoryView } from "../slices/repositoryViewSlice";

import type { RootState } from "../store";

const loreRevisionSyncMock = vi.fn();
const unwrapMock = vi.fn();
const loreRepositoryScanMock = vi.fn();
const loreLoadRepositoryMock = vi.fn();

// reconcileAppliedRepositoryView dispatches this directly (no .unwrap) as the
// deferred equivalent of refreshRepositoryStatusMiddleware's post-sync
// refresh, which skips a view-apply's own sync to avoid racing the scans
// above.
vi.mock("./loreLoadRepository", () => ({
  loreLoadRepository: (args: unknown) => () => {
    loreLoadRepositoryMock(args);
    return Promise.resolve();
  },
}));

// Mirrors the real createAsyncThunk shape: dispatching the returned thunk
// function yields a Promise, and `.unwrap` lives on THAT promise, not on the
// thunk function itself.
vi.mock("./loreRevisionSync", () => ({
  loreRevisionSync: (args: unknown) => () => {
    loreRevisionSyncMock(args);
    const promise = Promise.resolve({
      type: "fulfilled",
    }) as Promise<unknown> & {
      unwrap: () => Promise<void>;
    };
    promise.unwrap = unwrapMock;
    return promise;
  },
}));

// A thunk function, same shape as loreRevisionSync above — applyRepositoryView
// awaits each scoped scan in turn (sequentially, not concurrently), so the
// mock has to behave like a real dispatched thunk, not a plain action: it
// needs its own `.unwrap`, since reconcileAppliedRepositoryView unwraps each
// scan to catch and log a failure without aborting the rest of the loop. The
// spy's own return value controls resolution timing per call, for the
// sequencing test below; other tests get the default immediate resolve.
vi.mock("./loreRepositoryScan", () => ({
  loreRepositoryScan: (args: unknown) => () => {
    const result = loreRepositoryScanMock(args);
    const promise = (
      result instanceof Promise ? result : Promise.resolve()
    ) as Promise<unknown> & { unwrap: () => Promise<void> };
    promise.unwrap = () => promise.then(() => undefined);
    return promise;
  },
}));

const REPOSITORY_PATH = "/repos/fortnite";
const REPOSITORY_HASH = hashRepositoryPath(REPOSITORY_PATH);

// lastLoadedRepositoryRevisionLocalSelector and
// lastLoadedRepositoryOutOfViewPathsSelector both read through
// lastLoadedRepositorySelector -> state.repositories.list[hash], keyed by
// the real hashed repository path, not an arbitrary label.
function stateWithRevision(
  revisionLocal: string | undefined,
  outOfViewPaths: string[] = [],
  // reconcileAppliedRepositoryView's switchedAwayFrom check compares this
  // against the repositoryPath it was dispatched with — a real repo entry
  // always has it, so the fixture must too. Overridable so a test can
  // simulate the user switching to a different repository mid-reconciliation.
  activeRepositoryPath: string = REPOSITORY_PATH
): RootState {
  return {
    repositories: {
      list: {
        [REPOSITORY_HASH]: {
          repositoryPath: activeRepositoryPath,
          statusRevision: revisionLocal ? { revisionLocal } : undefined,
          outOfViewPaths,
        },
      },
      lastLoadedRepositoryHash: REPOSITORY_HASH,
    },
  } as unknown as RootState;
}

beforeEach(() => {
  loreRevisionSyncMock.mockReset();
  unwrapMock.mockReset();
  unwrapMock.mockResolvedValue(undefined);
  loreRepositoryScanMock.mockReset();
  loreLoadRepositoryMock.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
  // Belt-and-suspenders alongside the settle-on-completion cleanup: a test
  // that ever leaves a reconciliation unsettled for REPOSITORY_PATH must not
  // block a later test using the same path.
  __resetApplyRepositoryViewSettlementForTests();
  // Same reasoning for the generation counter: a test claiming a generation
  // for REPOSITORY_PATH must not make an unrelated later test's claim for
  // the same path look non-latest.
  __resetApplyGenerationForTests();
  __resetRunningScansForTests();
});

// loreRepositoryScan is dispatched sequentially, not awaited by the outer
// thunk — give the microtask queue a turn so the fire-and-forget loop runs.
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("applyRepositoryView", () => {
  it("syncs to the current local revision with the new view's rules, then records the view", async () => {
    const dispatch = vi.fn((thunkOrAction: unknown) => {
      if (typeof thunkOrAction === "function") {
        return (thunkOrAction as (...a: unknown[]) => unknown)(
          dispatch,
          () => stateWithRevision("rev-local-1"),
          undefined
        );
      }
      return thunkOrAction;
    });

    const view = {
      kind: "custom" as const,
      name: null,
      rules: ["/Engine", "!/Engine/Plugins"],
    };

    await applyRepositoryView({
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      view,
    })(dispatch, () => stateWithRevision("rev-local-1"), undefined);
    await flush();

    expect(loreRevisionSyncMock).toHaveBeenCalledWith(
      expect.objectContaining({
        repositoryPath: "/repos/fortnite",
        repositoryId: "repo-1",
        revision: "rev-local-1",
        viewRules: ["/Engine", "!/Engine/Plugins"],
        showProgress: true,
      })
    );

    expect(dispatch).toHaveBeenCalledWith(
      setRepositoryView({ repositoryHash: REPOSITORY_HASH, view })
    );

    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "alertBannersSlice/addAlertBanner",
        payload: expect.objectContaining({
          status: "success",
          autoDismissMs: 5000,
        }),
      })
    );

    // Scoped to "Engine" — the only top-level folder either rule touches —
    // not a full repo scan, so this stays cheap for a large repo too.
    expect(loreRepositoryScanMock).toHaveBeenCalledWith({
      reason: "view-apply-folder",
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      folderPath: "/repos/fortnite/Engine",
      folderRelativePath: "Engine",
    });
    expect(loreRepositoryScanMock).toHaveBeenCalledTimes(1);

    // Deferred equivalent of refreshRepositoryStatusMiddleware's post-sync
    // refresh, run once the scan above settles instead of racing it.
    // activate: false — a user can switch repositories before this
    // fire-and-forget call runs; it must not switch the active repo and fs
    // watcher back to this one.
    expect(loreLoadRepositoryMock).toHaveBeenCalledWith({
      path: "/repos/fortnite",
      activate: false,
      background: true,
      localStatus: true,
      statusArgs: { staged: true, checkDirty: true },
      operation: expect.any(String),
    });
  });

  // This reconciliation is fire-and-forget by default, so it can still be
  // running after the user switches to a different repository entirely —
  // the deferred refresh must only update this repository's own entry, never
  // reactivate it as the current one.
  it("does not reactivate the repository the deferred refresh targets", async () => {
    const dispatch = vi.fn((thunkOrAction: unknown) => {
      if (typeof thunkOrAction === "function") {
        return (thunkOrAction as (...a: unknown[]) => unknown)(
          dispatch,
          () => stateWithRevision("rev-local-1"),
          undefined
        );
      }
      return thunkOrAction;
    });

    const view = { kind: "custom" as const, name: null, rules: ["/Engine"] };

    await applyRepositoryView({
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      view,
    })(dispatch, () => stateWithRevision("rev-local-1"), undefined);
    await flush();

    expect(loreLoadRepositoryMock).toHaveBeenCalledWith(
      expect.objectContaining({ activate: false })
    );
  });

  it("scans every top-level folder the old exclusions or the new rules touch, not a full scan", async () => {
    const dispatch = vi.fn((thunkOrAction: unknown) => {
      if (typeof thunkOrAction === "function") {
        return (thunkOrAction as (...a: unknown[]) => unknown)(
          dispatch,
          () => stateWithRevision("rev-local-1", ["Docs/old-excluded.md"]),
          undefined
        );
      }
      return thunkOrAction;
    });

    const view = {
      kind: "custom" as const,
      name: null,
      rules: ["/Engine"],
    };

    await applyRepositoryView({
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      view,
    })(
      dispatch,
      () => stateWithRevision("rev-local-1", ["Docs/old-excluded.md"]),
      undefined
    );
    await flush();

    // "Docs" (previously excluded, might now be back in view) and "Engine"
    // (newly excluded) — exactly those two, never a plain repo-wide call.
    expect(loreRepositoryScanMock).toHaveBeenCalledTimes(2);
    expect(loreRepositoryScanMock).toHaveBeenCalledWith(
      expect.objectContaining({ folderRelativePath: "Docs" })
    );
    expect(loreRepositoryScanMock).toHaveBeenCalledWith(
      expect.objectContaining({ folderRelativePath: "Engine" })
    );
  });

  // cancelRepositoryScans aborts a scan (e.g. the user switches
  // repositories, or a newer scoped scan takes the slot) as expected,
  // non-error operation — .unwrap() must not turn that into console.warn
  // noise on every repository switch, but the loop must still continue to
  // the next folder.
  it("does not log a cancelled scan as a failure, and still scans the next folder", async () => {
    loreRepositoryScanMock.mockImplementationOnce(() =>
      Promise.reject(
        Object.assign(new Error("Aborted"), { name: "AbortError" })
      )
    );
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const dispatch = vi.fn((thunkOrAction: unknown) => {
      if (typeof thunkOrAction === "function") {
        return (thunkOrAction as (...a: unknown[]) => unknown)(
          dispatch,
          () => stateWithRevision("rev-local-1", ["Docs/old-excluded.md"]),
          undefined
        );
      }
      return thunkOrAction;
    });

    await applyRepositoryView({
      repositoryPath: REPOSITORY_PATH,
      repositoryId: "repo-1",
      view: { kind: "custom", name: null, rules: ["/Engine"] },
    })(
      dispatch,
      () => stateWithRevision("rev-local-1", ["Docs/old-excluded.md"]),
      undefined
    );
    await flush();

    expect(loreRepositoryScanMock).toHaveBeenCalledTimes(2);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("scans sequentially, not concurrently", async () => {
    // repositoriesSlice tracks one in-flight scanCommandId per repo —
    // concurrent scoped scans would race for it and drop a result.
    let resolveFirst: (() => void) | undefined;
    const firstScan = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    loreRepositoryScanMock
      .mockImplementationOnce(() => firstScan)
      .mockImplementationOnce(() => Promise.resolve());

    const dispatch = vi.fn((thunkOrAction: unknown) => {
      if (typeof thunkOrAction === "function") {
        return (thunkOrAction as (...a: unknown[]) => unknown)(
          dispatch,
          () =>
            stateWithRevision("rev-local-1", [
              "Content/old.uasset",
              "Docs/old.md",
            ]),
          undefined
        );
      }
      return thunkOrAction;
    });

    const view = { kind: "whole" as const, name: null, rules: [] };

    const applyPromise = applyRepositoryView({
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      view,
    })(
      dispatch,
      () =>
        stateWithRevision("rev-local-1", ["Content/old.uasset", "Docs/old.md"]),
      undefined
    );

    await flush();
    // Only the first scan should have started while it's still pending.
    expect(loreRepositoryScanMock).toHaveBeenCalledTimes(1);
    // The deferred refresh must not race the scans either — it waits for
    // both, not just the first.
    expect(loreLoadRepositoryMock).not.toHaveBeenCalled();

    resolveFirst?.();
    await flush();
    await applyPromise;

    expect(loreRepositoryScanMock).toHaveBeenCalledTimes(2);
    expect(loreLoadRepositoryMock).toHaveBeenCalledTimes(1);
  });

  // Without serialization, apply B's own affected folders can be computed
  // before apply A's scan lands, so B dispatches no scan of its own for a
  // folder A is still scanning. Nothing then reclaims scanCommandId from A,
  // so A's late, now-stale scan result would overwrite outOfViewPaths after
  // B's more recent apply already settled. Serializing per repository means
  // B's sync (and so everything after it) cannot even start until A's scan
  // has actually landed.
  it("does not start a second apply for the same repository until the first one's reconciliation settles", async () => {
    let resolveFirstScan: (() => void) | undefined;
    const firstScan = new Promise<void>((resolve) => {
      resolveFirstScan = resolve;
    });
    loreRepositoryScanMock.mockImplementationOnce(() => firstScan);

    const dispatch = vi.fn((thunkOrAction: unknown) => {
      if (typeof thunkOrAction === "function") {
        return (thunkOrAction as (...a: unknown[]) => unknown)(
          dispatch,
          () => stateWithRevision("rev-local-1", []),
          undefined
        );
      }
      return thunkOrAction;
    });

    // A excludes Engine, so its reconciliation scopes a scan to it.
    const applyA = applyRepositoryView({
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      view: { kind: "custom", name: null, rules: ["/Engine"] },
    })(dispatch, () => stateWithRevision("rev-local-1", []), undefined);
    await flush();

    // B, for the same repository, switches to a view with nothing new to
    // exclude or restore — its own reconciliation would scope no scan at all.
    const applyB = applyRepositoryView({
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      view: { kind: "whole", name: null, rules: [] },
    })(dispatch, () => stateWithRevision("rev-local-1", []), undefined);
    await flush();

    // B must not have started its own sync yet — A's scan (and so its whole
    // reconciliation) is still pending.
    expect(loreRevisionSyncMock).toHaveBeenCalledTimes(1);

    resolveFirstScan?.();
    await flush();
    await applyA;
    await applyB;

    // Only now, after A's reconciliation fully settled, does B's sync run.
    expect(loreRevisionSyncMock).toHaveBeenCalledTimes(2);
  });

  // An abandoned reconciliation must stop spending lore-queue slots a
  // newly-active repository's own reads need instead, and must not hold
  // back that repository's watcher (reconcilingCount is per repository).
  it("stops rescanning further folders once the user switches to a different repository", async () => {
    let resolveFirstScan: (() => void) | undefined;
    const firstScan = new Promise<void>((resolve) => {
      resolveFirstScan = resolve;
    });
    loreRepositoryScanMock
      .mockImplementationOnce(() => firstScan)
      .mockImplementationOnce(() => Promise.resolve());

    let activeRepositoryPath = REPOSITORY_PATH;
    const dispatch = vi.fn((thunkOrAction: unknown) => {
      if (typeof thunkOrAction === "function") {
        return (thunkOrAction as (...a: unknown[]) => unknown)(
          dispatch,
          () =>
            stateWithRevision(
              "rev-local-1",
              ["Content/old.uasset", "Docs/old.md"],
              activeRepositoryPath
            ),
          undefined
        );
      }
      return thunkOrAction;
    });

    const view = { kind: "whole" as const, name: null, rules: [] };

    const applyPromise = applyRepositoryView({
      repositoryPath: REPOSITORY_PATH,
      repositoryId: "repo-1",
      view,
    })(
      dispatch,
      () =>
        stateWithRevision(
          "rev-local-1",
          ["Content/old.uasset", "Docs/old.md"],
          activeRepositoryPath
        ),
      undefined
    );

    await flush();
    expect(loreRepositoryScanMock).toHaveBeenCalledTimes(1);

    // The user switches to a different repository while the first folder's
    // scan is still pending.
    activeRepositoryPath = "/repos/other";
    resolveFirstScan?.();
    await flush();
    await applyPromise;

    // The second folder's scan never ran, and neither did the trailing
    // deferred refresh — both bail out once the active repo no longer
    // matches the one being reconciled.
    expect(loreRepositoryScanMock).toHaveBeenCalledTimes(1);
    expect(loreLoadRepositoryMock).not.toHaveBeenCalled();
  });

  // A stuck reconciliation (lore-queue saturation, a hung invoke) must not
  // block every later apply for this repository forever with no way out.
  it("proceeds without waiting forever when a previous apply's reconciliation never settles", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // A's scan never resolves — simulates a hung invoke.
      loreRepositoryScanMock.mockImplementationOnce(
        () => new Promise(() => {})
      );

      const dispatch = vi.fn((thunkOrAction: unknown) => {
        if (typeof thunkOrAction === "function") {
          return (thunkOrAction as (...a: unknown[]) => unknown)(
            dispatch,
            () => stateWithRevision("rev-local-1", []),
            undefined
          );
        }
        return thunkOrAction;
      });

      void applyRepositoryView({
        repositoryPath: REPOSITORY_PATH,
        repositoryId: "repo-1",
        view: { kind: "custom", name: null, rules: ["/Engine"] },
      })(dispatch, () => stateWithRevision("rev-local-1", []), undefined);
      // Lets A reach its hung scan: sync, reconcile dispatch, scan dispatch
      // are all promise-microtask chains, no real timers of their own.
      await vi.advanceTimersByTimeAsync(0);
      expect(loreRevisionSyncMock).toHaveBeenCalledTimes(1);

      const applyBPromise = applyRepositoryView({
        repositoryPath: REPOSITORY_PATH,
        repositoryId: "repo-1",
        view: { kind: "whole", name: null, rules: [] },
      })(dispatch, () => stateWithRevision("rev-local-1", []), undefined);

      // Still within the timeout window — B keeps waiting on A.
      await vi.advanceTimersByTimeAsync(REPO_APPLY_SETTLE_TIMEOUT_MS - 1);
      expect(loreRevisionSyncMock).toHaveBeenCalledTimes(1);

      // Past the timeout, B proceeds anyway and logs why.
      await vi.advanceTimersByTimeAsync(1);
      await applyBPromise;

      expect(loreRevisionSyncMock).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("did not settle")
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // The timeout above lets B proceed while A's reconciliation is still
  // running — A's eventual, now-stale completion must not publish its own
  // refresh over B's fresher one. (Whether A's settle correctly releases
  // repositoriesSlice's reconcilingCount is covered separately in
  // repositoriesSlice.test.ts — that gate is intentionally unconditional/
  // generation-blind, not based on this same generation check.)
  it("does not let a stale reconciliation publish its refresh after a newer apply superseded it via the timeout", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let resolveHungScan: (() => void) | undefined;
      loreRepositoryScanMock.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveHungScan = resolve;
          })
      );

      const dispatch = vi.fn((thunkOrAction: unknown) => {
        if (typeof thunkOrAction === "function") {
          return (thunkOrAction as (...a: unknown[]) => unknown)(
            dispatch,
            () => stateWithRevision("rev-local-1", []),
            undefined
          );
        }
        return thunkOrAction;
      });

      // A: scoped to /Engine, so its scan hangs.
      void applyRepositoryView({
        repositoryPath: REPOSITORY_PATH,
        repositoryId: "repo-1",
        view: { kind: "custom", name: null, rules: ["/Engine"] },
      })(dispatch, () => stateWithRevision("rev-local-1", []), undefined);
      await vi.advanceTimersByTimeAsync(0);

      // B: needs no scan of its own (no rules, nothing previously out of
      // view) — the exact case that lets a stale A publish over it.
      const applyBPromise = applyRepositoryView({
        repositoryPath: REPOSITORY_PATH,
        repositoryId: "repo-1",
        view: { kind: "whole", name: null, rules: [] },
      })(dispatch, () => stateWithRevision("rev-local-1", []), undefined);

      // Past the timeout: B proceeds while A's scan is still hung.
      await vi.advanceTimersByTimeAsync(REPO_APPLY_SETTLE_TIMEOUT_MS);
      await applyBPromise;

      // B's own refresh landed.
      expect(loreLoadRepositoryMock).toHaveBeenCalledTimes(1);

      // A's hung scan finally resolves, long after B finished.
      resolveHungScan?.();
      await vi.advanceTimersByTimeAsync(0);

      // A's now-stale reconciliation must not have dispatched a second,
      // superseding refresh over B's.
      expect(loreLoadRepositoryMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // B claims its generation before its own sync runs, so a rejected sync
  // means B never reaches its own reconcile dispatch — nothing with B's
  // generation ever settles. repositoriesSlice.test.ts covers the actual
  // fix (an unconditional decrement so A's settle still clears the gate);
  // this pins down the behavioural fact that fix depends on: B's failure
  // here must never dispatch reconcileAppliedRepositoryView at all.
  it("never dispatches reconcileAppliedRepositoryView for a newer apply whose sync rejects before reaching it", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let resolveHungScan: (() => void) | undefined;
      loreRepositoryScanMock.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveHungScan = resolve;
          })
      );

      const dispatched: unknown[] = [];
      const dispatch = vi.fn((thunkOrAction: unknown) => {
        if (typeof thunkOrAction === "function") {
          return (thunkOrAction as (...a: unknown[]) => unknown)(
            dispatch,
            () => stateWithRevision("rev-local-1", []),
            undefined
          );
        }
        dispatched.push(thunkOrAction);
        return thunkOrAction;
      });

      // A: scoped to /Engine, so its scan hangs.
      void applyRepositoryView({
        repositoryPath: REPOSITORY_PATH,
        repositoryId: "repo-1",
        view: { kind: "custom", name: null, rules: ["/Engine"] },
      })(dispatch, () => stateWithRevision("rev-local-1", []), undefined);
      await vi.advanceTimersByTimeAsync(0);

      // B: its own revisionSync rejects, once it finally runs past the
      // timeout — before it ever reaches its own reconcile dispatch.
      unwrapMock.mockRejectedValueOnce(new Error("sync refused"));
      const applyBPromise = applyRepositoryView({
        repositoryPath: REPOSITORY_PATH,
        repositoryId: "repo-1",
        view: { kind: "whole", name: null, rules: [] },
      })(dispatch, () => stateWithRevision("rev-local-1", []), undefined);

      await vi.advanceTimersByTimeAsync(REPO_APPLY_SETTLE_TIMEOUT_MS);
      const bResult = await applyBPromise;
      expect(applyRepositoryView.rejected.match(bResult)).toBe(true);

      // Only A's own reconcile pending exists so far — B never got that far.
      const reconcileTypes = (type: string) =>
        dispatched.filter((a) => (a as { type?: string }).type === type).length;
      expect(
        reconcileTypes("lore/reconcileAppliedRepositoryView/pending")
      ).toBe(1);
      expect(
        reconcileTypes("lore/reconcileAppliedRepositoryView/fulfilled")
      ).toBe(0);

      // A's hung scan finally resolves, settling A's reconciliation.
      resolveHungScan?.();
      await vi.advanceTimersByTimeAsync(0);

      // A's reconcile settled; B's rejected sync never dispatched a second
      // reconcile lifecycle for repositoriesSlice to have to disambiguate.
      expect(
        reconcileTypes("lore/reconcileAppliedRepositoryView/pending")
      ).toBe(1);
      expect(
        reconcileTypes("lore/reconcileAppliedRepositoryView/fulfilled")
      ).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not scan anything when nothing was or will be excluded", async () => {
    const dispatch = vi.fn((thunkOrAction: unknown) => {
      if (typeof thunkOrAction === "function") {
        return (thunkOrAction as (...a: unknown[]) => unknown)(
          dispatch,
          () => stateWithRevision("rev-local-1", []),
          undefined
        );
      }
      return thunkOrAction;
    });

    const view = { kind: "whole" as const, name: null, rules: [] };

    await applyRepositoryView({
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      view,
    })(dispatch, () => stateWithRevision("rev-local-1", []), undefined);
    await flush();

    expect(loreRepositoryScanMock).not.toHaveBeenCalled();
    // Still runs even with nothing to scan: the sync can leave dirty flags
    // elsewhere in the tree that only this refresh clears.
    expect(loreLoadRepositoryMock).toHaveBeenCalledWith({
      path: "/repos/fortnite",
      activate: false,
      background: true,
      localStatus: true,
      statusArgs: { staged: true, checkDirty: true },
      operation: expect.any(String),
    });
  });

  // "**" names nothing a folder-scoped scan could
  // target, so switching to a root-exclude view needs the one unscoped
  // scan instead of the (empty, in this case) per-folder loop.
  it("dispatches one unscoped scan for a root-exclude (**) view, not a per-folder scan", async () => {
    const dispatch = vi.fn((thunkOrAction: unknown) => {
      if (typeof thunkOrAction === "function") {
        return (thunkOrAction as (...a: unknown[]) => unknown)(
          dispatch,
          () => stateWithRevision("rev-local-1", []),
          undefined
        );
      }
      return thunkOrAction;
    });

    const view = {
      kind: "custom" as const,
      name: null,
      rules: ["**", "!/Content"],
    };

    await applyRepositoryView({
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      view,
    })(dispatch, () => stateWithRevision("rev-local-1", []), undefined);
    await flush();

    expect(loreRepositoryScanMock).toHaveBeenCalledTimes(1);
    expect(loreRepositoryScanMock).toHaveBeenCalledWith({
      reason: "view-apply",
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
    });
    expect(loreLoadRepositoryMock).toHaveBeenCalledWith({
      path: "/repos/fortnite",
      activate: false,
      background: true,
      localStatus: true,
      statusArgs: { staged: true, checkDirty: true },
      operation: expect.any(String),
    });
  });

  it("waits for a running scan before starting its own", async () => {
    const endAutoScan = trackRunningScan("/repos/fortnite");
    const dispatch = vi.fn((thunkOrAction: unknown) => {
      if (typeof thunkOrAction === "function") {
        return (thunkOrAction as (...a: unknown[]) => unknown)(
          dispatch,
          () => stateWithRevision("rev-local-1", []),
          undefined
        );
      }
      return thunkOrAction;
    });

    const applied = applyRepositoryView({
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      view: { kind: "custom" as const, name: null, rules: ["**", "!/Content"] },
    })(dispatch, () => stateWithRevision("rev-local-1", []), undefined);
    await flush();
    expect(loreRepositoryScanMock).not.toHaveBeenCalled();

    endAutoScan();
    await applied;
    await flush();
    expect(loreRepositoryScanMock).toHaveBeenCalledTimes(1);
  });

  it("dispatches one unscoped scan for a root-exclude view even with prior exclusions on record", async () => {
    const dispatch = vi.fn((thunkOrAction: unknown) => {
      if (typeof thunkOrAction === "function") {
        return (thunkOrAction as (...a: unknown[]) => unknown)(
          dispatch,
          () => stateWithRevision("rev-local-1", ["Docs/old.md"]),
          undefined
        );
      }
      return thunkOrAction;
    });

    const view = { kind: "custom" as const, name: null, rules: ["**"] };

    await applyRepositoryView({
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      view,
    })(
      dispatch,
      () => stateWithRevision("rev-local-1", ["Docs/old.md"]),
      undefined
    );
    await flush();

    // Not scoped to "Docs" — "**" also newly excludes every other
    // unnamed folder, which only an unscoped scan can discover.
    expect(loreRepositoryScanMock).toHaveBeenCalledTimes(1);
    expect(loreRepositoryScanMock).toHaveBeenCalledWith({
      reason: "view-apply",
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
    });
  });

  it("sets a pending-apply marker before syncing and clears it after (ref 25924)", async () => {
    const dispatch = vi.fn((thunkOrAction: unknown) => {
      if (typeof thunkOrAction === "function") {
        return (thunkOrAction as (...a: unknown[]) => unknown)(
          dispatch,
          () => stateWithRevision("rev-local-1"),
          undefined
        );
      }
      return thunkOrAction;
    });

    const view = {
      kind: "custom" as const,
      name: null,
      rules: ["/Engine"],
    };

    await applyRepositoryView({
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      view,
    })(dispatch, () => stateWithRevision("rev-local-1"), undefined);

    const calls = dispatch.mock.calls.map(([action]) => action);
    const setIndex = calls.findIndex(
      (action) =>
        typeof action === "object" &&
        action !== null &&
        "type" in action &&
        (action as { type: unknown }).type === setPendingViewApply.type
    );
    const clearIndex = calls.findIndex(
      (action) =>
        typeof action === "object" &&
        action !== null &&
        "type" in action &&
        (action as { type: unknown }).type === clearPendingViewApply.type
    );

    expect(setIndex).toBeGreaterThanOrEqual(0);
    expect(clearIndex).toBeGreaterThan(setIndex);
    expect(dispatch).toHaveBeenCalledWith(
      setPendingViewApply({
        repositoryPath: "/repos/fortnite",
        repositoryId: "repo-1",
        view,
      })
    );
    expect(dispatch).toHaveBeenCalledWith(clearPendingViewApply());
    // Confirms the sync actually ran — set-before-sync (asserted above) is
    // the whole point of the marker.
    expect(loreRevisionSyncMock).toHaveBeenCalled();
  });

  it("throws without syncing when no local revision is loaded", async () => {
    const dispatch = vi.fn();
    const view = { kind: "whole" as const, name: null, rules: [] };

    const action = await applyRepositoryView({
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      view,
    })(dispatch, () => stateWithRevision(undefined), undefined);

    expect(applyRepositoryView.rejected.match(action)).toBe(true);
    expect(loreRevisionSyncMock).not.toHaveBeenCalled();
    expect(loreRepositoryScanMock).not.toHaveBeenCalled();
    expect(loreLoadRepositoryMock).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalledWith(
      setRepositoryView({ repositoryHash: REPOSITORY_HASH, view })
    );
    // Never got far enough to set a marker, so nothing to clear either.
    expect(dispatch).not.toHaveBeenCalledWith(
      setPendingViewApply({
        repositoryPath: "/repos/fortnite",
        repositoryId: "repo-1",
        view,
      })
    );
  });

  it("clears the pending-apply marker even when the sync fails", async () => {
    unwrapMock.mockRejectedValueOnce(new Error("sync refused"));

    const dispatch = vi.fn((thunkOrAction: unknown) => {
      if (typeof thunkOrAction === "function") {
        return (thunkOrAction as (...a: unknown[]) => unknown)(
          dispatch,
          () => stateWithRevision("rev-local-1"),
          undefined
        );
      }
      return thunkOrAction;
    });

    const view = { kind: "whole" as const, name: null, rules: [] };

    const action = await applyRepositoryView({
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      view,
    })(dispatch, () => stateWithRevision("rev-local-1"), undefined);

    expect(applyRepositoryView.rejected.match(action)).toBe(true);
    expect(loreRepositoryScanMock).not.toHaveBeenCalled();
    expect(loreLoadRepositoryMock).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalledWith(
      setRepositoryView({ repositoryHash: REPOSITORY_HASH, view })
    );
    // A terminal failure is not an interrupted apply — nothing is left to
    // resume, so the marker must not outlive the attempt.
    expect(dispatch).toHaveBeenCalledWith(clearPendingViewApply());
  });
});
