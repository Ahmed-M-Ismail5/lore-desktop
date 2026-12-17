// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Tests for backgroundFailureMiddleware — the single stale-data warning for
// refreshes the user never asked for and therefore never sees fail.
//
// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";

import { NOT_AUTHENTICATED_ERROR_NAME } from "../../actions/authResult";
import { loreCheckRepositoryServer } from "../../actions/loreCheckRepositoryServer";
import { lastLoadedRepositorySelector } from "../../selectors/lastLoadedRepositorySelector";
import {
  addAlertBanner,
  removeAlertBanner,
} from "../../slices/alertBannersSlice";
import {
  BACKGROUND_FAILURE_ALERT_ID,
  backgroundFailureMiddleware,
} from "../backgroundFailureMiddleware";
import { REPOSITORY_METADATA_MISSING_ALERT_ID } from "../repositoryMetadataMissingAlertMiddleware";
import { SIGNED_OUT_ALERT_ID } from "../signedOutAlertMiddleware";

import type { SliceRepository } from "../../slices/repositoriesSlice";
import type { AppDispatch, RootState } from "../../store";
import type { MiddlewareAPI } from "@reduxjs/toolkit";

vi.mock("../../selectors/lastLoadedRepositorySelector", () => ({
  lastLoadedRepositorySelector: vi.fn(),
}));

const remoteRepo = {
  id: "repo-1",
  repositoryPath: "/repo",
  isLocalOnly: false,
} as unknown as SliceRepository;

const rejected = (type: string, background: boolean, path = "/repo") => ({
  type: `${type}/rejected`,
  meta: { requestId: "r", arg: { background, path } },
});

const fulfilled = (type: string, background: boolean, path = "/repo") => ({
  type: `${type}/fulfilled`,
  meta: { requestId: "r", arg: { background, path } },
});

// RTK surfaces a cancelled read as a rejection carrying an AbortError.
const aborted = (type: string, background: boolean, path = "/repo") => ({
  ...rejected(type, background, path),
  error: { name: "AbortError" },
});

// loreLoadRepository's per-repository cursor rejects a superseded background
// load with rejectWithValue("superseded") instead of throwing — no error.name.
const superseded = (type: string, background: boolean, path = "/repo") => ({
  ...rejected(type, background, path),
  payload: "superseded",
});

const refusedWhileBusy = (type: string, background: boolean) => ({
  ...rejected(type, background),
  error: { name: "WouldBlockError", message: "busy" },
});

// Main refuses any command naming a repository other than the loaded one.
const refusedNotLoaded = (type: string, background: boolean) => ({
  ...rejected(type, background),
  error: { name: "Error", message: "branchList: no repository is loaded" },
});

// A post-write refresh that read status from local data only.
const localStatusFulfilled = (path = "/repo") => ({
  type: "lore/loadRepository/fulfilled",
  meta: {
    requestId: "r",
    arg: { background: true, path, localStatus: true },
  },
});

const localStatusRejected = (path = "/repo") => ({
  type: "lore/loadRepository/rejected",
  meta: {
    requestId: "r",
    arg: { background: true, path, localStatus: true },
  },
  error: { message: "lock held" },
});

const removedAlertIds = (dispatch: ReturnType<typeof vi.fn>) =>
  dispatch.mock.calls
    .map((call) => call[0])
    .filter((action) => action?.type?.includes("removeAlertBanner"))
    .map((action) => action.payload);

const checked = (
  outcome: "reachable" | "unreachable" | "notLoggedIn" | "refused",
  path = "/repo"
) =>
  loreCheckRepositoryServer.fulfilled({ path, outcome }, "c", {
    path,
  });

const setup = (alerts: { id: string }[] = []) => {
  const dispatch = vi.fn();
  const storeApi = {
    dispatch,
    getState: () => ({ alertBanners: { alerts } }) as unknown as RootState,
  } as unknown as MiddlewareAPI<AppDispatch, RootState>;
  const invoke = backgroundFailureMiddleware(storeApi)(vi.fn());
  return { dispatch, invoke };
};

const addedAlertIds = (dispatch: ReturnType<typeof vi.fn>) =>
  dispatch.mock.calls
    .map((call) => call[0])
    .filter((action) => action?.type?.includes("addAlertBanner"))
    .map((action) => action.payload.id);

beforeEach(() => {
  vi.mocked(lastLoadedRepositorySelector).mockReturnValue(remoteRepo);
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

describe("backgroundFailureMiddleware", () => {
  it("warns once after two separate rounds of background failures", () => {
    const { dispatch, invoke } = setup();

    invoke(rejected("lore/loadRepository", true));
    vi.setSystemTime(60_000);
    invoke(rejected("lore/branchList", true));

    expect(addedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
  });

  it("ignores failures the user asked for and can already see", () => {
    const { dispatch, invoke } = setup();

    invoke(rejected("lore/loadRepository", false));
    vi.setSystemTime(60_000);
    invoke(rejected("lore/branchList", false));

    expect(addedAlertIds(dispatch)).toEqual([]);
  });

  // Its remote-touching refreshes fail every time by design.
  it("stays quiet for a local-only repository", () => {
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
      ...remoteRepo,
      isLocalOnly: true,
    } as unknown as SliceRepository);
    const { dispatch, invoke } = setup();

    invoke(rejected("lore/loadRepository", true));
    vi.setSystemTime(60_000);
    invoke(rejected("lore/branchList", true));

    expect(addedAlertIds(dispatch)).toEqual([]);
  });

  // A refresh can outlive a repository switch; its verdict is about the old
  // repo, not the one now active.
  it("ignores completions not targeting the active repository", () => {
    const { dispatch, invoke } = setup();

    invoke(rejected("lore/loadRepository", true, "/other-repo"));
    vi.setSystemTime(60_000);
    invoke(rejected("lore/branchList", true, "/other-repo"));

    expect(addedAlertIds(dispatch)).toEqual([]);
  });

  it("does not let a stale success clear the active repository's warning", () => {
    const { dispatch, invoke } = setup([{ id: BACKGROUND_FAILURE_ALERT_ID }]);

    invoke(checked("reachable", "/other-repo"));
    invoke(localStatusFulfilled("/other-repo"));

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("does not count failed rounds across a repository switch", () => {
    const { dispatch, invoke } = setup();

    invoke(rejected("lore/loadRepository", true));

    vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
      ...remoteRepo,
      id: "repo-2",
      repositoryPath: "/repo-b",
    } as unknown as SliceRepository);
    vi.setSystemTime(60_000);
    // First failed round for /repo-b — repo A's round must not make it warn.
    invoke(rejected("lore/branchList", true, "/repo-b"));

    expect(addedAlertIds(dispatch)).toEqual([]);

    vi.setSystemTime(120_000);
    invoke(rejected("lore/loadRepository", true, "/repo-b"));

    expect(addedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
  });

  // Successes are constant, and a removal dispatch would re-render the banner
  // list every time — see backgroundFailureMiddleware.
  it("dispatches nothing on success when no warning is showing", () => {
    const { dispatch, invoke } = setup();

    invoke(fulfilled("lore/branchList", true));
    invoke(localStatusFulfilled());
    invoke(checked("reachable"));

    expect(dispatch).not.toHaveBeenCalled();
  });

  // Branch-switch cancellations share the repo's path, so the bystander-path
  // guard cannot filter them — only the AbortError exemption keeps them quiet.
  it("never warns about reads cancelled by a branch switch", () => {
    const { dispatch, invoke } = setup();

    invoke(aborted("lore/revisionHistory", true));
    vi.setSystemTime(60_000);
    invoke(aborted("lore/revisionHistory", true));
    vi.setSystemTime(120_000);
    invoke(aborted("lore/revisionHistory", true));

    expect(addedAlertIds(dispatch)).toEqual([]);
  });

  // A background load of the same repository can now win the per-repository
  // cursor and reject the older one as superseded — not a real failure.
  it("never warns about a load superseded by a newer load of the same repository", () => {
    const { dispatch, invoke } = setup();

    invoke(superseded("lore/loadRepository", true));
    vi.setSystemTime(60_000);
    invoke(superseded("lore/loadRepository", true));
    vi.setSystemTime(120_000);
    invoke(superseded("lore/loadRepository", true));

    expect(addedAlertIds(dispatch)).toEqual([]);
  });

  it("never warns about refresh refused after the repository was unloaded", () => {
    const { dispatch, invoke } = setup();

    invoke(refusedNotLoaded("lore/branchList", true));
    vi.setSystemTime(60_000);
    invoke(refusedNotLoaded("lore/branchList", true));
    vi.setSystemTime(120_000);
    invoke(refusedNotLoaded("lore/branchList", true));

    expect(addedAlertIds(dispatch)).toEqual([]);
  });

  it("never warns about reads refused while another process has the repository open", () => {
    const { dispatch, invoke } = setup();

    invoke(refusedWhileBusy("lore/loadRepository", true));
    vi.setSystemTime(60_000);
    invoke(refusedWhileBusy("lore/revisionHistory", true));
    vi.setSystemTime(120_000);
    invoke(refusedWhileBusy("lore/loadRepository", true));

    expect(addedAlertIds(dispatch)).toEqual([]);
  });

  // Silence, not good news: must not clear rounds a failing repo earned.
  it("does not let a cancelled read reset counted failure rounds", () => {
    const { dispatch, invoke } = setup();

    invoke(rejected("lore/loadRepository", true));
    vi.setSystemTime(60_000);
    invoke(aborted("lore/revisionHistory", true));
    vi.setSystemTime(120_000);
    invoke(rejected("lore/branchList", true));

    expect(addedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
  });

  it("keeps a server-caused warning showing after a local status refresh succeeds", () => {
    const { dispatch, invoke } = setup([{ id: BACKGROUND_FAILURE_ALERT_ID }]);

    invoke(rejected("lore/branchList", true));
    vi.setSystemTime(60_000);
    invoke(rejected("lore/revisionHistory", true));
    invoke(localStatusFulfilled());

    expect(removedAlertIds(dispatch)).toEqual([]);
  });

  it("does not let a local status refresh reset counted failure rounds", () => {
    const { dispatch, invoke } = setup();

    invoke(rejected("lore/loadRepository", true));
    vi.setSystemTime(60_000);
    invoke(localStatusFulfilled());
    vi.setSystemTime(120_000);
    invoke(rejected("lore/branchList", true));

    expect(addedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
  });

  it("still counts failed local status refreshes", () => {
    const { dispatch, invoke } = setup();

    invoke(localStatusRejected());
    vi.setSystemTime(60_000);
    invoke(localStatusRejected());

    expect(addedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
  });

  // signedOutAlertMiddleware owns that case.
  it("does not count signed-out failures as stale data", () => {
    const { dispatch, invoke } = setup();
    const signedOut = (type: string) => ({
      ...rejected(type, true),
      error: { name: NOT_AUTHENTICATED_ERROR_NAME },
    });

    invoke(signedOut("lore/loadRepository"));
    vi.setSystemTime(60_000);
    invoke(signedOut("lore/loadRepository"));

    expect(addedAlertIds(dispatch)).toEqual([]);
  });

  it("does not add the stale warning while the signed-out banner shows", () => {
    const { dispatch, invoke } = setup([{ id: SIGNED_OUT_ALERT_ID }]);

    invoke(rejected("lore/branchList", true));
    vi.setSystemTime(60_000);
    invoke(rejected("lore/revisionHistory", true));

    expect(addedAlertIds(dispatch)).toEqual([]);
  });

  it("drops a showing warning when the metadata-missing banner appears", () => {
    const { dispatch, invoke } = setup([{ id: BACKGROUND_FAILURE_ALERT_ID }]);

    invoke(
      addAlertBanner({
        id: REPOSITORY_METADATA_MISSING_ALERT_ID,
        status: "critical",
        message: "missing",
      })
    );

    expect(dispatch).toHaveBeenCalledWith(
      removeAlertBanner(BACKGROUND_FAILURE_ALERT_ID)
    );
  });

  // With the server unreachable these calls can still succeed from local data,
  // so a success says nothing about the server.
  it.each([
    "lore/branchList",
    "lore/revisionHistory",
    "lore/loadRepository",
    "lore/someFutureCall",
  ])(
    "does not let a successful background %s clear or reset server failures",
    (type) => {
      const { dispatch, invoke } = setup([{ id: BACKGROUND_FAILURE_ALERT_ID }]);

      invoke(rejected("lore/loadRepository", true));
      vi.setSystemTime(60_000);
      invoke(rejected("lore/branchList", true));
      invoke(fulfilled(type, true));
      expect(removedAlertIds(dispatch)).toEqual([]);

      // No reset: a later failure stays past the crossing, so no second add.
      vi.setSystemTime(120_000);
      invoke(rejected("lore/branchList", true));
      expect(addedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);

      invoke(checked("reachable"));
      expect(removedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
    }
  );

  it("does not let a successful background call before any failure stop server failures from warning", () => {
    const { dispatch, invoke } = setup();

    invoke(checked("unreachable"));
    vi.setSystemTime(60_000);
    invoke(fulfilled("lore/branchList", true));
    invoke(fulfilled("lore/revisionHistory", true));
    invoke(checked("unreachable"));

    expect(addedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
  });

  describe("server check", () => {
    it("clears the warning and resets counted rounds when the server is reachable", () => {
      const { dispatch, invoke } = setup([{ id: BACKGROUND_FAILURE_ALERT_ID }]);

      invoke(rejected("lore/loadRepository", true));
      invoke(checked("reachable"));
      vi.setSystemTime(60_000);
      invoke(rejected("lore/branchList", true));

      expect(dispatch).toHaveBeenCalledWith(
        removeAlertBanner(BACKGROUND_FAILURE_ALERT_ID)
      );
      expect(addedAlertIds(dispatch)).toEqual([]);
    });

    it("counts an unreachable server as a failed round", () => {
      const { dispatch, invoke } = setup();

      invoke(checked("unreachable"));
      vi.setSystemTime(60_000);
      invoke(checked("unreachable"));

      expect(addedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
    });

    it("neither counts nor clears for a signed-out or refused check", () => {
      const { dispatch, invoke } = setup([{ id: BACKGROUND_FAILURE_ALERT_ID }]);

      invoke(checked("notLoggedIn"));
      vi.setSystemTime(60_000);
      invoke(checked("refused"));

      expect(dispatch).not.toHaveBeenCalled();
    });

    it("ignores a check of a repository the user left", () => {
      const { dispatch, invoke } = setup([{ id: BACKGROUND_FAILURE_ALERT_ID }]);

      invoke(checked("reachable", "/other-repo"));
      invoke(checked("unreachable", "/other-repo"));
      vi.setSystemTime(60_000);
      invoke(checked("unreachable", "/other-repo"));

      expect(dispatch).not.toHaveBeenCalled();
    });

    it("never warns for a local-only repository", () => {
      vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
        ...remoteRepo,
        isLocalOnly: true,
      } as unknown as SliceRepository);
      const { dispatch, invoke } = setup();

      invoke(checked("unreachable"));
      vi.setSystemTime(60_000);
      invoke(checked("unreachable"));

      expect(addedAlertIds(dispatch)).toEqual([]);
    });
  });

  describe("local and server causes", () => {
    const tripLocal = (invoke: (action: unknown) => unknown, at: number) => {
      vi.setSystemTime(at);
      invoke(localStatusRejected());
      vi.setSystemTime(at + 60_000);
      invoke(localStatusRejected());
    };
    const tripServer = (invoke: (action: unknown) => unknown, at: number) => {
      vi.setSystemTime(at);
      invoke(checked("unreachable"));
      vi.setSystemTime(at + 60_000);
      invoke(rejected("lore/branchList", true));
    };

    it("raises the warning after two failed local refreshes", () => {
      const { dispatch, invoke } = setup();

      tripLocal(invoke, 0);

      expect(addedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
    });

    it("does not let a reachable server clear a local-caused warning", () => {
      const { dispatch, invoke } = setup([{ id: BACKGROUND_FAILURE_ALERT_ID }]);

      tripLocal(invoke, 0);
      invoke(checked("reachable"));
      invoke(fulfilled("lore/branchList", true));

      expect(removedAlertIds(dispatch)).toEqual([]);
    });

    it("clears a local-caused warning once a local refresh succeeds", () => {
      const { dispatch, invoke } = setup([{ id: BACKGROUND_FAILURE_ALERT_ID }]);

      tripLocal(invoke, 0);
      invoke(localStatusFulfilled());

      expect(removedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
    });

    // A post-write refresh after staging one file reads only that path.
    const scopedLocalStatusFulfilled = (
      paths: string[],
      background = true
    ) => ({
      type: "lore/loadRepository/fulfilled",
      meta: {
        requestId: "s",
        arg: {
          ...(background ? { background: true } : {}),
          path: "/repo",
          localStatus: true,
          statusArgs: { staged: true, paths },
        },
      },
    });

    it("keeps a local-caused warning after a path-scoped local refresh succeeds, clearing it on a whole-repository post-write refresh", () => {
      const { dispatch, invoke } = setup([{ id: BACKGROUND_FAILURE_ALERT_ID }]);

      tripLocal(invoke, 0);
      expect(addedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
      invoke(scopedLocalStatusFulfilled(["a.txt"]));
      expect(removedAlertIds(dispatch)).toEqual([]);

      invoke({
        type: "lore/loadRepository/fulfilled",
        meta: {
          requestId: "r",
          arg: {
            background: true,
            path: "/repo",
            localStatus: true,
            statusArgs: { staged: true, checkDirty: true },
          },
        },
      });
      expect(removedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
    });

    it("keeps a local-caused warning after a path-scoped local refresh succeeds, clearing it on a whole-repository fs-watcher refresh", () => {
      const { dispatch, invoke } = setup([{ id: BACKGROUND_FAILURE_ALERT_ID }]);

      tripLocal(invoke, 0);
      invoke(scopedLocalStatusFulfilled(["a.txt"], false));
      expect(removedAlertIds(dispatch)).toEqual([]);

      invoke({
        type: "lore/loadRepository/fulfilled",
        meta: {
          requestId: "w",
          arg: {
            path: "/repo",
            localStatus: true,
            statusArgs: { staged: true, checkDirty: true },
          },
        },
      });
      expect(removedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
    });

    it("does not let a path-scoped local success reset counted local failure rounds", () => {
      const { dispatch, invoke } = setup();

      invoke(localStatusRejected());
      invoke(scopedLocalStatusFulfilled(["a.txt"]));
      vi.setSystemTime(60_000);
      invoke(localStatusRejected());

      expect(addedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
    });

    it("treats an empty paths list as a whole-repository local refresh", () => {
      const { dispatch, invoke } = setup([{ id: BACKGROUND_FAILURE_ALERT_ID }]);

      tripLocal(invoke, 0);
      invoke(scopedLocalStatusFulfilled([]));

      expect(removedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
    });

    it("dispatches nothing on a path-scoped local success when no warning is showing", () => {
      const { dispatch, invoke } = setup();

      invoke(scopedLocalStatusFulfilled(["a.txt"]));
      invoke(scopedLocalStatusFulfilled(["a.txt"], false));

      expect(dispatch).not.toHaveBeenCalled();
    });

    it("raises the warning after two server failures and clears it only on a reachable check", () => {
      const { dispatch, invoke } = setup([{ id: BACKGROUND_FAILURE_ALERT_ID }]);

      tripServer(invoke, 0);
      expect(addedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);

      invoke(localStatusFulfilled());
      expect(removedAlertIds(dispatch)).toEqual([]);

      invoke(checked("reachable"));
      expect(removedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
    });

    // A remote status call exits 0 with the server unreachable, so the .lore
    // metadata refresh succeeding proves nothing about the server.
    it("does not let a successful remote status load clear a server-caused warning", () => {
      const { dispatch, invoke } = setup([{ id: BACKGROUND_FAILURE_ALERT_ID }]);

      tripServer(invoke, 0);
      invoke(fulfilled("lore/loadRepository", true));
      vi.setSystemTime(200_000);
      invoke(checked("unreachable"));

      expect(removedAlertIds(dispatch)).toEqual([]);
      // Still counted from the earlier rounds: no reset, so no second crossing.
      expect(addedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
    });

    it("keeps the warning until both causes have cleared", () => {
      const { dispatch, invoke } = setup([{ id: BACKGROUND_FAILURE_ALERT_ID }]);

      tripLocal(invoke, 0);
      tripServer(invoke, 200_000);

      invoke(checked("reachable"));
      expect(removedAlertIds(dispatch)).toEqual([]);

      invoke(localStatusFulfilled());
      expect(removedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
    });

    it("keeps the warning until both causes have cleared, local first", () => {
      const { dispatch, invoke } = setup([{ id: BACKGROUND_FAILURE_ALERT_ID }]);

      tripServer(invoke, 0);
      tripLocal(invoke, 200_000);

      invoke(localStatusFulfilled());
      expect(removedAlertIds(dispatch)).toEqual([]);

      invoke(checked("reachable"));
      expect(removedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
    });

    it("does not combine one local and one server failure into a warning", () => {
      const { dispatch, invoke } = setup();

      invoke(localStatusRejected());
      vi.setSystemTime(60_000);
      invoke(checked("unreachable"));

      expect(addedAlertIds(dispatch)).toEqual([]);
    });

    it("does not combine one server and one local failure into a warning", () => {
      const { dispatch, invoke } = setup();

      invoke(rejected("lore/branchList", true));
      vi.setSystemTime(60_000);
      invoke(localStatusRejected());

      expect(addedAlertIds(dispatch)).toEqual([]);
    });

    it("never warns about local failures in a local-only repository", () => {
      vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
        ...remoteRepo,
        isLocalOnly: true,
      } as unknown as SliceRepository);
      const { dispatch, invoke } = setup();

      tripLocal(invoke, 0);

      expect(addedAlertIds(dispatch)).toEqual([]);
    });

    it("ignores local refreshes of a repository the user left", () => {
      const { dispatch, invoke } = setup([{ id: BACKGROUND_FAILURE_ALERT_ID }]);

      tripLocal(invoke, 0);
      invoke(localStatusRejected("/other-repo"));
      vi.setSystemTime(200_000);
      invoke(localStatusRejected("/other-repo"));
      invoke(localStatusFulfilled("/other-repo"));

      expect(addedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
      expect(removedAlertIds(dispatch)).toEqual([]);
    });

    it("never counts aborted, superseded or refused local refreshes", () => {
      const { dispatch, invoke } = setup();
      const local = {
        requestId: "r",
        arg: { background: true, path: "/repo", localStatus: true },
      };

      invoke({ ...aborted("lore/loadRepository", true), meta: local });
      vi.setSystemTime(60_000);
      invoke({ ...superseded("lore/loadRepository", true), meta: local });
      vi.setSystemTime(120_000);
      invoke({ ...refusedWhileBusy("lore/loadRepository", true), meta: local });

      expect(addedAlertIds(dispatch)).toEqual([]);
    });

    it("does not raise a local-caused warning while the signed-out banner shows", () => {
      const { dispatch, invoke } = setup([{ id: SIGNED_OUT_ALERT_ID }]);

      tripLocal(invoke, 0);

      expect(addedAlertIds(dispatch)).toEqual([]);
    });

    it("resets both causes on a repository switch", () => {
      const { dispatch, invoke } = setup();

      invoke(localStatusRejected());
      invoke(checked("unreachable"));
      vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
        ...remoteRepo,
        id: "repo-2",
        repositoryPath: "/repo-b",
      } as unknown as SliceRepository);
      vi.setSystemTime(60_000);
      invoke(localStatusRejected("/repo-b"));
      invoke(checked("unreachable", "/repo-b"));

      expect(addedAlertIds(dispatch)).toEqual([]);
    });

    // The fs watcher's reads are deliberately not background, so their
    // failures stay silent, but a success still refreshes the tree.
    it("clears a local-caused warning on a successful fs-watcher refresh, never counting its failures", () => {
      const { dispatch, invoke } = setup([{ id: BACKGROUND_FAILURE_ALERT_ID }]);
      const watcherArg = { path: "/repo", localStatus: true };

      invoke({
        ...localStatusRejected(),
        meta: { requestId: "w", arg: watcherArg },
      });
      vi.setSystemTime(60_000);
      invoke({
        ...localStatusRejected(),
        meta: { requestId: "w", arg: watcherArg },
      });
      expect(addedAlertIds(dispatch)).toEqual([]);

      tripLocal(invoke, 120_000);
      invoke({
        type: "lore/loadRepository/fulfilled",
        meta: { requestId: "w", arg: watcherArg },
      });
      expect(removedAlertIds(dispatch)).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
    });

    it("does not let a successful fs-watcher refresh clear a server-caused warning", () => {
      const { dispatch, invoke } = setup([{ id: BACKGROUND_FAILURE_ALERT_ID }]);

      tripServer(invoke, 0);
      invoke({
        type: "lore/loadRepository/fulfilled",
        meta: { requestId: "w", arg: { path: "/repo", localStatus: true } },
      });
      invoke({
        type: "lore/loadRepository/fulfilled",
        meta: {
          requestId: "w",
          arg: { path: "/other-repo", localStatus: true },
        },
      });

      expect(removedAlertIds(dispatch)).toEqual([]);
    });
  });
});
