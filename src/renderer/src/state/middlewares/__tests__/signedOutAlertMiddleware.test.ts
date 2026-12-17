// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// A background load that finds the user signed out skips the browser login
// (ref 23020); this banner is the only way back in.
//
// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";

import { NOT_AUTHENTICATED_ERROR_NAME } from "../../actions/authResult";
import { loreLoadRepository } from "../../actions/loreLoadRepository";
import { lastLoadedRepositorySelector } from "../../selectors/lastLoadedRepositorySelector";
import {
  SIGNED_OUT_ALERT_ID,
  signedOutAlertMiddleware,
} from "../signedOutAlertMiddleware";

import type { SliceRepository } from "../../slices/repositoriesSlice";
import type { AppDispatch, RootState } from "../../store";
import type { MiddlewareAPI } from "@reduxjs/toolkit";
import type { ReactElement } from "react";

vi.mock("../../selectors/lastLoadedRepositorySelector", () => ({
  lastLoadedRepositorySelector: vi.fn(),
}));

vi.mock("../../actions/loreLoadRepository", () => {
  const thunk = vi.fn((arg: unknown) => ({ type: "lore/loadRepository", arg }));
  const matcher = (suffix: string) => (action: { type?: string }) =>
    action?.type === `lore/loadRepository/${suffix}`;
  return {
    loreLoadRepository: Object.assign(thunk, {
      fulfilled: { match: matcher("fulfilled") },
      rejected: { match: matcher("rejected") },
    }),
  };
});

const repo = {
  id: "repo-1",
  repositoryPath: "/repo",
} as unknown as SliceRepository;

const rejected = (
  arg: { background?: boolean; path?: string },
  errorName = NOT_AUTHENTICATED_ERROR_NAME
) => ({
  type: "lore/loadRepository/rejected",
  meta: { requestId: "r", arg: { path: "/repo", ...arg } },
  error: { name: errorName, message: "Not authenticated" },
});

const fulfilled = (
  arg: { activate?: boolean; localStatus?: boolean } = {}
) => ({
  type: "lore/loadRepository/fulfilled",
  meta: { requestId: "r", arg: { path: "/repo", ...arg } },
});

const setup = (alerts: { id: string }[] = []) => {
  const dispatch = vi.fn();
  const storeApi = {
    dispatch,
    getState: () => ({ alertBanners: { alerts } }) as unknown as RootState,
  } as unknown as MiddlewareAPI<AppDispatch, RootState>;
  const invoke = signedOutAlertMiddleware(storeApi)(vi.fn());
  return { dispatch, invoke };
};

const actionsOfType = (dispatch: ReturnType<typeof vi.fn>, type: string) =>
  dispatch.mock.calls
    .map((call) => call[0])
    .filter((action) => action?.type?.includes(type));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(lastLoadedRepositorySelector).mockReturnValue(repo);
});

describe("signedOutAlertMiddleware", () => {
  it("shows the banner when a background load finds the user signed out", () => {
    const { dispatch, invoke } = setup();

    invoke(rejected({ background: true }));

    const added = actionsOfType(dispatch, "addAlertBanner");
    expect(added.map((action) => action.payload.id)).toEqual([
      SIGNED_OUT_ALERT_ID,
    ]);
  });

  it("ignores a signed-out failure the user asked for", () => {
    const { dispatch, invoke } = setup();

    invoke(rejected({ background: false }));

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("ignores background failures for any other reason", () => {
    const { dispatch, invoke } = setup();

    invoke(rejected({ background: true }, "Error"));

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("ignores a refresh that outlived a switch to another repository", () => {
    const { dispatch, invoke } = setup();

    invoke(rejected({ background: true, path: "/other-repo" }));

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("signs in with a load the user asked for when the link is clicked", () => {
    const { dispatch, invoke } = setup();
    invoke(rejected({ background: true }));

    const [added] = actionsOfType(dispatch, "addAlertBanner");
    const link = added.payload.link as ReactElement<{
      onClick: (e: { preventDefault: () => void }) => void;
    }>;
    link.props.onClick({ preventDefault: vi.fn() });

    expect(
      actionsOfType(dispatch, "removeAlertBanner").map((a) => a.payload)
    ).toEqual([SIGNED_OUT_ALERT_ID]);
    expect(loreLoadRepository).toHaveBeenCalledWith({
      path: "/repo",
      forceCheckAuth: true,
      operation: expect.any(String),
    });
  });

  it("clears the banner once a load succeeds", () => {
    const { dispatch, invoke } = setup([{ id: SIGNED_OUT_ALERT_ID }]);

    invoke(fulfilled());

    expect(
      actionsOfType(dispatch, "removeAlertBanner").map((a) => a.payload)
    ).toEqual([SIGNED_OUT_ALERT_ID]);
  });

  // An import refreshes a list entry; it says nothing about the open repo.
  it("keeps the banner after a non-activating load succeeds", () => {
    const { dispatch, invoke } = setup([{ id: SIGNED_OUT_ALERT_ID }]);

    invoke(fulfilled({ activate: false }));

    expect(dispatch).not.toHaveBeenCalled();
  });

  // A local read never reaches the server, so it cannot prove the session.
  it("keeps the banner after a local status read succeeds", () => {
    const { dispatch, invoke } = setup([{ id: SIGNED_OUT_ALERT_ID }]);

    invoke(fulfilled({ localStatus: true }));

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("dispatches nothing on success when no banner is showing", () => {
    const { dispatch, invoke } = setup();

    invoke(fulfilled());

    expect(dispatch).not.toHaveBeenCalled();
  });
});
