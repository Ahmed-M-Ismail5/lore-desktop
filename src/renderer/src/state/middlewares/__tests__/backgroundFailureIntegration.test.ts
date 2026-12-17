// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Real store, real reducer, real translations. The unit tests mock all three, so
// only this catches an unregistered middleware, a `background` flag that never
// reaches the matcher, or a translation key that resolves to itself.
//
// @vitest-environment jsdom

import { configureStore } from "@reduxjs/toolkit";
import i18nInstance from "@renderer/utils/i18n";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { loreBranchList } from "../../actions/loreBranchList";
import { loreCheckRepositoryServer } from "../../actions/loreCheckRepositoryServer";
import { loreLoadRepository } from "../../actions/loreLoadRepository";
import { loreRevisionHistory } from "../../actions/loreRevisionHistory";
import { lastLoadedRepositorySelector } from "../../selectors/lastLoadedRepositorySelector";
import alertBannersReducer from "../../slices/alertBannersSlice";
import {
  BACKGROUND_FAILURE_ALERT_ID,
  backgroundFailureMiddleware,
} from "../backgroundFailureMiddleware";

import type { SliceRepository } from "../../slices/repositoriesSlice";

vi.mock("../../selectors/lastLoadedRepositorySelector", () => ({
  lastLoadedRepositorySelector: vi.fn(),
}));

const makeStore = () =>
  configureStore({
    reducer: { alertBanners: alertBannersReducer },
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware().concat(backgroundFailureMiddleware),
  });

// The shape RTK produces for a rejected thunk, built from the real action
// creators so a renamed thunk type breaks this test.
const rejectedBackground = (
  thunkType: string,
  arg: Record<string, unknown>
) => ({
  type: `${thunkType}/rejected`,
  meta: { requestId: "req", arg, aborted: false, condition: false },
  error: { message: "Disconnected from server" },
  payload: undefined,
});

beforeEach(() => {
  vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
    repositoryPath: "/repo",
    isLocalOnly: false,
  } as unknown as SliceRepository);
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

describe("background failure warning (wired)", () => {
  it("puts a translated banner in real store state after two failed rounds", () => {
    const store = makeStore();

    store.dispatch(
      rejectedBackground(loreLoadRepository.typePrefix, {
        path: "/repo",
        background: true,
      })
    );
    vi.setSystemTime(60_000);
    store.dispatch(
      rejectedBackground(loreBranchList.typePrefix, {
        repositoryId: "repo-1",
        path: "/repo",
        background: true,
      })
    );

    const { alerts } = store.getState().alertBanners;
    expect(alerts).toHaveLength(1);
    expect(alerts[0].id).toBe(BACKGROUND_FAILURE_ALERT_ID);
    expect(alerts[0].status).toBe("warning");
    // A missing key makes i18next echo the key back — assert real copy.
    expect(alerts[0].message).not.toBe("backgroundRefresh.banner.stale");
    expect(alerts[0].message).toBe(
      i18nInstance.t("backgroundRefresh.banner.stale")
    );
    expect(String(alerts[0].message)).toContain("stale");
  });

  it("leaves no banner when the failures were user-initiated", () => {
    const store = makeStore();

    store.dispatch(
      rejectedBackground(loreLoadRepository.typePrefix, { path: "/repo" })
    );
    vi.setSystemTime(60_000);
    store.dispatch(
      rejectedBackground(loreBranchList.typePrefix, {
        repositoryId: "repo-1",
        path: "/repo",
      })
    );

    expect(store.getState().alertBanners.alerts).toHaveLength(0);
  });

  it("keeps a banner from failed local refreshes until a local refresh succeeds", () => {
    const store = makeStore();
    const localArg = { path: "/repo", background: true, localStatus: true };
    const alertIds = () =>
      store.getState().alertBanners.alerts.map((alert) => alert.id);

    store.dispatch(rejectedBackground(loreLoadRepository.typePrefix, localArg));
    vi.setSystemTime(60_000);
    store.dispatch(rejectedBackground(loreLoadRepository.typePrefix, localArg));
    expect(alertIds()).toEqual([BACKGROUND_FAILURE_ALERT_ID]);

    store.dispatch(
      loreCheckRepositoryServer.fulfilled(
        { path: "/repo", outcome: "reachable" },
        "check",
        { path: "/repo" }
      )
    );
    store.dispatch({
      type: `${loreLoadRepository.typePrefix}/fulfilled`,
      meta: { requestId: "remote", arg: { path: "/repo", background: true } },
    });
    expect(alertIds()).toEqual([BACKGROUND_FAILURE_ALERT_ID]);

    store.dispatch({
      type: `${loreLoadRepository.typePrefix}/fulfilled`,
      meta: { requestId: "local", arg: localArg },
    });
    expect(alertIds()).toEqual([]);
  });

  // Recorded against a server that never answers: branch list and revision
  // history can succeed from local data, and used to drop the banner each Sync.
  it("keeps a server-caused banner through background successes that never reached the server", () => {
    const store = makeStore();
    const alertIds = () =>
      store.getState().alertBanners.alerts.map((alert) => alert.id);
    const unreachableCheck = () =>
      loreCheckRepositoryServer.fulfilled(
        { path: "/repo", outcome: "unreachable" },
        "check",
        { path: "/repo" }
      );
    const fulfilledBackground = (
      thunkType: string,
      arg: Record<string, unknown>
    ) => ({
      type: `${thunkType}/fulfilled`,
      meta: { requestId: "req", arg, requestStatus: "fulfilled" },
      payload: undefined,
    });
    const branchListArg = {
      repositoryId: "repo-1",
      path: "/repo",
      background: true,
    };
    const historyArg = { path: "/repo", background: true };

    store.dispatch(unreachableCheck());
    vi.setSystemTime(60_000);
    store.dispatch(unreachableCheck());
    expect(alertIds()).toEqual([BACKGROUND_FAILURE_ALERT_ID]);

    vi.setSystemTime(120_000);
    store.dispatch(
      fulfilledBackground(loreBranchList.typePrefix, branchListArg)
    );
    store.dispatch(unreachableCheck());
    store.dispatch(
      rejectedBackground(loreRevisionHistory.typePrefix, historyArg)
    );
    store.dispatch(
      fulfilledBackground(loreRevisionHistory.typePrefix, historyArg)
    );

    expect(alertIds()).toEqual([BACKGROUND_FAILURE_ALERT_ID]);
  });
});
