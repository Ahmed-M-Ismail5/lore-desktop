// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Tests for conflictAlertMiddleware's auto-dismiss (ref 24090). The banner is
// redundant whenever the *currently selected file* is itself a conflict file
// — true on the dedicated conflicts route, but also on the plain file
// browser, since FilesTreeFileConnected renders the same merge view there
// independent of route. Covers both the LOCATION_CHANGE dismiss and the
// loreLoadRepository.fulfilled add-banner guard (merge flows navigate to
// conflicts BEFORE the fulfilled action lands).
//
// @vitest-environment jsdom

import { LOCATION_CHANGE } from "redux-first-history";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { loreLoadRepository } from "../../actions/loreLoadRepository";
import {
  addAlertBanner,
  removeAlertBanner,
} from "../../slices/alertBannersSlice";
import { conflictAlertMiddleware } from "../conflictAlertMiddleware";

import type { IAlertBanner } from "../../slices/alertBannersSlice";
import type { AppDispatch, RootState } from "../../store";
import type { LoreRepositoryStatusFileEventData } from "@lore-vcs/sdk/types/events";
import type { MiddlewareAPI } from "@reduxjs/toolkit";

vi.mock("@renderer/utils/i18n", () => ({
  default: { t: (key: string) => key },
}));

const REPO_ID = "repo-1";
const REPO_PATH = "/repo";
const OPEN_REPOSITORY_ROUTE = `/repository/${REPO_ID}/changes`;

const conflictAlert = (repositoryId: string): IAlertBanner => ({
  id: `sync-conflicts-${repositoryId}`,
  status: "warning",
  message: "conflicts.banner.detected",
});

const statusFile = (
  path: string,
  flagConflict = false
): LoreRepositoryStatusFileEventData =>
  ({ path, flagConflict }) as unknown as LoreRepositoryStatusFileEventData;

const setup = (options: {
  alerts?: IAlertBanner[];
  statusFiles?: LoreRepositoryStatusFileEventData[];
  pathname?: string;
}) => {
  let pathname = options.pathname ?? "";
  const dispatch = vi.fn();
  const storeApi = {
    dispatch,
    getState: () =>
      ({
        router: { location: { pathname } },
        alertBanners: { alerts: options.alerts ?? [] },
        repositories: {
          list: {
            [REPO_ID]: {
              id: REPO_ID,
              repositoryPath: REPO_PATH,
              statusFiles: options.statusFiles ?? [],
            },
          },
          lastLoadedRepositoryHash: REPO_ID,
        },
        filesTree: { files: {} },
        submitFlow: { conflictOriginalContents: {}, conflictInitialized: {} },
      }) as unknown as RootState,
  } as unknown as MiddlewareAPI<AppDispatch, RootState>;

  // Single middleware instance per setup() call — previousConflictCounts is
  // closure state scoped to it, so tests that need both a LOCATION_CHANGE
  // and a later fulfilled action to see each other's effects must reuse the
  // same `invoke`.
  const invoke = conflictAlertMiddleware(storeApi)(vi.fn());

  const navigateTo = (next: string) => {
    pathname = next;
    return invoke({ type: LOCATION_CHANGE });
  };

  return { navigateTo, invoke, dispatch };
};

describe("conflictAlertMiddleware auto-dismiss", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("dismisses the banner when the selected file in the plain file browser has a conflict", async () => {
    const { navigateTo, dispatch } = setup({
      alerts: [conflictAlert(REPO_ID)],
      statusFiles: [statusFile("README.md", true)],
    });

    await navigateTo("/repository/repo-1/files-browser/tree/main/README.md");

    expect(dispatch).toHaveBeenCalledWith(
      removeAlertBanner(`sync-conflicts-${REPO_ID}`)
    );
  });

  it("dismisses the banner on the dedicated conflicts route", async () => {
    const { navigateTo, dispatch } = setup({
      alerts: [conflictAlert(REPO_ID)],
      statusFiles: [statusFile("README.md", true)],
    });

    await navigateTo("/repository/repo-1/conflicts/README.md");

    expect(dispatch).toHaveBeenCalledWith(
      removeAlertBanner(`sync-conflicts-${REPO_ID}`)
    );
  });

  it("stays silent when the file browser is showing a non-conflict file", async () => {
    const { navigateTo, dispatch } = setup({
      alerts: [conflictAlert(REPO_ID)],
      statusFiles: [
        statusFile("README.md", true),
        statusFile("other.txt", false),
      ],
    });

    await navigateTo("/repository/repo-1/files-browser/tree/main/other.txt");

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("clears all conflict banners when leaving the repository entirely", async () => {
    const { navigateTo, dispatch } = setup({
      alerts: [conflictAlert(REPO_ID), conflictAlert("repo-2")],
    });

    await navigateTo("/repositories/");

    expect(dispatch).toHaveBeenCalledWith(
      removeAlertBanner(`sync-conflicts-${REPO_ID}`)
    );
    expect(dispatch).toHaveBeenCalledWith(
      removeAlertBanner("sync-conflicts-repo-2")
    );
  });

  const fulfilledAction = (statusFiles: LoreRepositoryStatusFileEventData[]) =>
    loreLoadRepository.fulfilled(
      { id: REPO_ID, statusFiles } as never,
      "req-1",
      { path: REPO_PATH } as never
    );

  // The meta-change refresh of the open repository, or an import of another.
  const backgroundLoadAction = (
    repository: { id: string; repositoryPath: string },
    statusFiles: LoreRepositoryStatusFileEventData[]
  ) =>
    loreLoadRepository.fulfilled(
      { ...repository, statusFiles } as never,
      "req-2",
      { path: repository.repositoryPath, activate: false } as never
    );

  it("f12: a non-activating load of another repository raises no banner", async () => {
    const { invoke, dispatch } = setup({ pathname: OPEN_REPOSITORY_ROUTE });

    await invoke(
      backgroundLoadAction({ id: "repo-2", repositoryPath: "/other-repo" }, [
        statusFile("README.md", true),
      ])
    );

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("f12: a non-activating refresh of the open repository raises the banner on 0->N", async () => {
    const conflictFiles = [statusFile("README.md", true)];
    const { invoke, dispatch } = setup({
      statusFiles: conflictFiles,
      pathname: OPEN_REPOSITORY_ROUTE,
    });

    await invoke(
      backgroundLoadAction(
        { id: REPO_ID, repositoryPath: REPO_PATH },
        conflictFiles
      )
    );

    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: addAlertBanner.type,
        payload: expect.objectContaining({ id: `sync-conflicts-${REPO_ID}` }),
      })
    );
  });

  it("f13: a non-activating load of the last-loaded repository off its route raises no banner", async () => {
    const conflictFiles = [statusFile("README.md", true)];
    const { invoke, dispatch } = setup({
      statusFiles: conflictFiles,
      pathname: "/repositories/local",
    });

    await invoke(
      backgroundLoadAction(
        { id: REPO_ID, repositoryPath: REPO_PATH },
        conflictFiles
      )
    );

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("f12: a non-activating refresh of the open repository clears the banner on N->0", async () => {
    const { invoke, dispatch } = setup({ pathname: OPEN_REPOSITORY_ROUTE });
    const openRepository = { id: REPO_ID, repositoryPath: REPO_PATH };
    await invoke(
      backgroundLoadAction(openRepository, [statusFile("README.md", true)])
    );
    dispatch.mockClear();

    await invoke(backgroundLoadAction(openRepository, []));

    expect(dispatch).toHaveBeenCalledWith(
      removeAlertBanner(`sync-conflicts-${REPO_ID}`)
    );
  });

  it("does not add the banner on a fulfilled 0->N transition if already viewing the conflict", async () => {
    const conflictFiles = [statusFile("README.md", true)];
    const { navigateTo, invoke, dispatch } = setup({
      statusFiles: conflictFiles,
    });
    // Land on the conflict file first (no banner exists yet — mirrors the
    // merge flow, which pushes to conflicts before loreLoadRepository
    // resolves).
    await navigateTo("/repository/repo-1/conflicts/README.md");
    dispatch.mockClear();

    await invoke(fulfilledAction(conflictFiles));

    expect(dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: addAlertBanner.type })
    );
  });

  it("adds the banner normally on a fulfilled 0->N transition when not viewing the conflict", async () => {
    const conflictFiles = [statusFile("README.md", true)];
    const { invoke, dispatch } = setup({
      statusFiles: conflictFiles,
      pathname: "/repositories/local",
    });

    await invoke(fulfilledAction(conflictFiles));

    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: addAlertBanner.type })
    );
  });

  it("re-fires the banner once the user leaves the conflict file while it's still unresolved", async () => {
    const conflictFiles = [
      statusFile("README.md", true),
      statusFile("other.txt", false),
    ];
    const { navigateTo, invoke, dispatch } = setup({
      alerts: [conflictAlert(REPO_ID)],
      statusFiles: conflictFiles,
    });

    // Dismissed while viewing the conflict — count resets rather than
    // staying frozen, so the banner isn't gone for the rest of the session.
    await navigateTo("/repository/repo-1/conflicts/README.md");
    dispatch.mockClear();

    // Moving to a non-conflict file within the repo stays silent...
    await navigateTo("/repository/repo-1/files-browser/tree/main/other.txt");
    expect(dispatch).not.toHaveBeenCalled();

    // ...but the next status read sees the reset count and re-adds the
    // banner, since the conflict is still unresolved and off-screen.
    await invoke(fulfilledAction(conflictFiles));
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: addAlertBanner.type })
    );
  });
});
