// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loreCheckRepositoryServer } from "../../actions/loreCheckRepositoryServer";
import { loreLoadRepository } from "../../actions/loreLoadRepository";
import { repositoryRouteExited } from "../../actions/repositoryRouteExited";
import { lastLoadedRepositorySelector } from "../../selectors/lastLoadedRepositorySelector";
import {
  REMOTE_STATUS_MAX_AGE_MS,
  remoteStatusFocusRefreshMiddleware,
} from "../remoteStatusFocusRefreshMiddleware";

import type { SliceRepository } from "../../slices/repositoriesSlice";
import type { AppDispatch, RootState } from "../../store";
import type { MiddlewareAPI } from "@reduxjs/toolkit";

vi.mock("../../selectors/lastLoadedRepositorySelector", () => ({
  lastLoadedRepositorySelector: vi.fn(),
}));

vi.mock("../../actions/loreLoadRepository", () => {
  const lifecycle = (suffix: string) => ({
    match: (a: { type?: string }) =>
      a?.type === `lore/loadRepository/${suffix}`,
  });
  return {
    loreLoadRepository: Object.assign(
      vi.fn((arg: unknown) => ({ type: "lore/loadRepository/mock", arg })),
      {
        pending: lifecycle("pending"),
        fulfilled: lifecycle("fulfilled"),
        rejected: lifecycle("rejected"),
      }
    ),
  };
});

vi.mock("../../actions/loreCheckRepositoryServer", () => {
  const lifecycle = (suffix: string) => ({
    match: (a: { type?: string }) =>
      a?.type === `lore/checkRepositoryServer/${suffix}`,
  });
  return {
    loreCheckRepositoryServer: Object.assign(
      vi.fn((arg: unknown) => ({
        type: "lore/checkRepositoryServer/mock",
        arg,
      })),
      {
        pending: lifecycle("pending"),
        fulfilled: lifecycle("fulfilled"),
        rejected: lifecycle("rejected"),
      }
    ),
  };
});

const checkPending = (path = "/repo") => ({
  type: "lore/checkRepositoryServer/pending",
  meta: { arg: { path } },
});
const checked = (outcome: string, path = "/repo") => ({
  type: "lore/checkRepositoryServer/fulfilled",
  payload: { path, outcome },
  meta: { arg: { path } },
});

const repo = {
  id: "repo-1",
  repositoryPath: "/repo",
  isLocalOnly: false,
} as unknown as SliceRepository;

const idleState = {
  branches: { isSwitchingBranch: false, isMergingBranch: false },
  revisions: { isCommitting: false, isSyncing: false },
};

const listeners: (() => void)[] = [];

const setup = (state: unknown = idleState) => {
  const dispatch = vi.fn();
  const storeApi = {
    dispatch,
    getState: () => state as RootState,
  } as unknown as MiddlewareAPI<AppDispatch, RootState>;
  const addEventListener = vi.spyOn(window, "addEventListener");
  const invoke = remoteStatusFocusRefreshMiddleware(storeApi)(vi.fn());
  const onFocus = addEventListener.mock.calls.find(
    ([type]) => type === "focus"
  )?.[1] as () => void;
  addEventListener.mockRestore();
  listeners.push(onFocus);
  return { invoke, focus: () => onFocus() };
};

const loaded = (arg: { localStatus?: boolean; activate?: boolean } = {}) => ({
  type: "lore/loadRepository/fulfilled",
  payload: { repositoryPath: "/repo" },
  meta: { requestId: "r", arg: { path: "/repo", ...arg } },
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(0);
  vi.mocked(lastLoadedRepositorySelector).mockReturnValue(repo);
});

afterEach(() => {
  for (const listener of listeners.splice(0)) {
    window.removeEventListener("focus", listener);
  }
  vi.useRealTimers();
});

describe("remoteStatusFocusRefreshMiddleware", () => {
  it("checks the server on focus when no server check completed in the last 5 minutes, without loading the repository", () => {
    const { invoke, focus } = setup();
    invoke(loaded());
    vi.setSystemTime(REMOTE_STATUS_MAX_AGE_MS);

    focus();

    expect(loreCheckRepositoryServer).toHaveBeenCalledTimes(1);
    expect(loreCheckRepositoryServer).toHaveBeenCalledWith({
      path: "/repo",
    });
    expect(loreLoadRepository).not.toHaveBeenCalled();
  });

  it("does not count local status reads as a remote read", () => {
    const { invoke, focus } = setup();
    invoke(loaded());
    vi.setSystemTime(REMOTE_STATUS_MAX_AGE_MS);
    invoke(loaded({ localStatus: true }));

    focus();

    expect(loreCheckRepositoryServer).toHaveBeenCalledTimes(1);
  });

  it("does not refresh again on a second focus within 5 minutes", () => {
    const { invoke, focus } = setup();
    invoke(loaded());
    vi.setSystemTime(REMOTE_STATUS_MAX_AGE_MS);
    focus();
    vi.setSystemTime(2 * REMOTE_STATUS_MAX_AGE_MS - 1);

    focus();

    expect(loreCheckRepositoryServer).toHaveBeenCalledTimes(1);
  });

  it("does not refresh while a recent completed check covers the repository", () => {
    const { invoke, focus } = setup();
    invoke(loaded());
    invoke(checkPending());
    invoke(checked("reachable"));
    vi.setSystemTime(60_000);

    focus();

    expect(loreCheckRepositoryServer).not.toHaveBeenCalled();
  });

  // A remote load succeeds even when the server is unreachable.
  it("does not let a remote load such as a metadata refresh postpone the check", () => {
    const { invoke, focus } = setup();
    invoke(loaded());
    invoke(checkPending());
    invoke(checked("reachable"));
    vi.setSystemTime(REMOTE_STATUS_MAX_AGE_MS - 1);
    invoke(loaded());
    vi.setSystemTime(REMOTE_STATUS_MAX_AGE_MS);

    focus();

    expect(loreCheckRepositoryServer).toHaveBeenCalledTimes(1);
  });

  it("checks on the first focus after a remote load when no check has completed yet", () => {
    const { invoke, focus } = setup();
    invoke(loaded());
    vi.setSystemTime(60_000);

    focus();

    expect(loreCheckRepositoryServer).toHaveBeenCalledTimes(1);
  });

  it("tries again on the next focus after a check refused while the repository was busy", () => {
    const { invoke, focus } = setup();
    invoke(loaded());
    vi.setSystemTime(REMOTE_STATUS_MAX_AGE_MS);
    focus();
    invoke(checkPending());
    invoke(checked("refused"));

    focus();

    expect(loreCheckRepositoryServer).toHaveBeenCalledTimes(2);
  });

  it.each(["reachable", "unreachable", "notLoggedIn", "authless"])(
    "restarts the cooldown after a post-sync check that was %s",
    (outcome) => {
      const { invoke, focus } = setup();
      invoke(loaded());
      vi.setSystemTime(REMOTE_STATUS_MAX_AGE_MS);
      invoke(checkPending());
      invoke(checked(outcome));
      vi.setSystemTime(REMOTE_STATUS_MAX_AGE_MS + 60_000);

      focus();

      expect(loreCheckRepositoryServer).not.toHaveBeenCalled();
    }
  );

  it("keeps the cooldown after a check the server failed", () => {
    const { invoke, focus } = setup();
    invoke(loaded());
    vi.setSystemTime(REMOTE_STATUS_MAX_AGE_MS);
    focus();
    invoke(checkPending());
    invoke(checked("unreachable"));

    focus();

    expect(loreCheckRepositoryServer).toHaveBeenCalledTimes(1);
  });

  it("sends no second check while one is still in flight", () => {
    const { invoke, focus } = setup();
    invoke(loaded());
    vi.setSystemTime(REMOTE_STATUS_MAX_AGE_MS);
    focus();
    invoke(checkPending());
    vi.setSystemTime(3 * REMOTE_STATUS_MAX_AGE_MS);

    focus();

    expect(loreCheckRepositoryServer).toHaveBeenCalledTimes(1);
  });

  it("lets a pending check for a repository the user left not hold off the current one's", () => {
    const { invoke, focus } = setup();
    invoke(loaded());
    invoke(checkPending("/repo"));
    const other = { ...repo, repositoryPath: "/other" } as SliceRepository;
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(other);
    invoke({
      type: "lore/loadRepository/fulfilled",
      payload: { repositoryPath: "/other" },
      meta: { requestId: "r2", arg: { path: "/other", localStatus: true } },
    });
    vi.setSystemTime(REMOTE_STATUS_MAX_AGE_MS);

    focus();

    expect(loreCheckRepositoryServer).toHaveBeenCalledTimes(1);
    expect(loreCheckRepositoryServer).toHaveBeenCalledWith({ path: "/other" });
  });

  it("does not restart the cooldown after a post-sync check that was refused", () => {
    const { invoke, focus } = setup();
    invoke(loaded());
    invoke(checkPending());
    invoke(checked("reachable"));
    vi.setSystemTime(60_000);
    invoke(checkPending());
    invoke(checked("refused"));
    vi.setSystemTime(REMOTE_STATUS_MAX_AGE_MS);

    focus();

    expect(loreCheckRepositoryServer).toHaveBeenCalledTimes(1);
  });

  it("stops after the repository is closed and resumes once one is opened", () => {
    const { invoke, focus } = setup();
    invoke(loaded());
    invoke(repositoryRouteExited());
    vi.setSystemTime(REMOTE_STATUS_MAX_AGE_MS);

    focus();
    expect(loreCheckRepositoryServer).not.toHaveBeenCalled();

    invoke(loaded({ localStatus: true }));
    focus();
    expect(loreCheckRepositoryServer).toHaveBeenCalledTimes(1);
  });

  it("never refreshes a local-only repository", () => {
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
      ...repo,
      isLocalOnly: true,
    });
    const { invoke, focus } = setup();
    invoke(loaded());
    vi.setSystemTime(REMOTE_STATUS_MAX_AGE_MS);

    focus();

    expect(loreCheckRepositoryServer).not.toHaveBeenCalled();
  });

  it("waits while a write is in flight", () => {
    const { invoke, focus } = setup({
      ...idleState,
      revisions: { isCommitting: true, isSyncing: false },
    });
    invoke(loaded());
    vi.setSystemTime(REMOTE_STATUS_MAX_AGE_MS);

    focus();

    expect(loreCheckRepositoryServer).not.toHaveBeenCalled();
  });

  // The selector returns the repository restored from saved state until this
  // session opens one.
  it("does nothing before this session has opened a repository", () => {
    const { focus } = setup();
    vi.setSystemTime(REMOTE_STATUS_MAX_AGE_MS);

    focus();

    expect(loreCheckRepositoryServer).not.toHaveBeenCalled();
  });

  it("does nothing when no repository is open", () => {
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(undefined);
    const { focus } = setup();

    focus();

    expect(loreCheckRepositoryServer).not.toHaveBeenCalled();
  });
});
