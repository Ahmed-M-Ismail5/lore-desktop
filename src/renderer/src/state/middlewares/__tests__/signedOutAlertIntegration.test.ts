// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// ref 23020 end to end: real store, thunk, middlewares and translations; only
// lore is faked. Catches an unregistered middleware or a flag lost on re-dispatch.
//
// @vitest-environment jsdom

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import i18nInstance from "@renderer/utils/i18n";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { loreBranchList } from "../../actions/loreBranchList";
import { loreLoadRepository } from "../../actions/loreLoadRepository";
import { lastLoadedRepositorySelector } from "../../selectors/lastLoadedRepositorySelector";
import alertBannersReducer from "../../slices/alertBannersSlice";
import repositoriesReducer from "../../slices/repositoriesSlice";
import {
  BACKGROUND_FAILURE_ALERT_ID,
  backgroundFailureMiddleware,
} from "../backgroundFailureMiddleware";
import {
  SIGNED_OUT_ALERT_ID,
  signedOutAlertMiddleware,
} from "../signedOutAlertMiddleware";

import type { SliceRepository } from "../../slices/repositoriesSlice";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";
import type { ReactElement } from "react";

const REPO_PATH = "/repo";

const awaitLoreInvokeMock = vi.fn();
vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (options: AwaitLoreInvokeOptions<unknown>) =>
    awaitLoreInvokeMock(options),
  createAbortError: () => {
    const err = new Error("Aborted");
    err.name = "AbortError";
    return err;
  },
  isAbortError: (err: unknown) =>
    err instanceof Error && err.name === "AbortError",
}));

vi.mock("../../selectors/lastLoadedRepositorySelector", () => ({
  lastLoadedRepositorySelector: vi.fn(),
}));

let loggedIn = false;

const fakeLore = () =>
  awaitLoreInvokeMock.mockImplementation(
    (options: AwaitLoreInvokeOptions<unknown>) => {
      const emit = (event: unknown) => options.onEvent?.(event as LoreEvent);
      switch (options.args.loreLibCall) {
        case "repositoryConfigGet":
          emit({
            tag: LoreEventTag.REPOSITORY_CONFIG_GET,
            data: { key: "remote_url", value: "lores://example.net" },
          });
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
            });
            emit({ tag: LoreEventTag.COMPLETE, data: { status: 0 } });
            return Promise.resolve({ status: 0 });
          }
          emit({ tag: LoreEventTag.COMPLETE, data: { status: 12 } });
          return Promise.reject(new Error("Not authenticated"));
        case "authLoginInteractive":
          loggedIn = true;
          return Promise.resolve({ status: 0 });
        case "repositoryStatus":
          if (!loggedIn) {
            emit({
              tag: LoreEventTag.LOG,
              data: {
                location: "lorecore::error",
                message: "Not authenticated",
              },
            });
            return Promise.reject(new Error("Not authenticated"));
          }
          emit({
            tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
            data: { repository: "repo-id", revisionLocal: "r1" },
          });
          return Promise.resolve({ status: 0 });
        default:
          return Promise.resolve({ status: 0 });
      }
    }
  );

const interactiveLogins = () =>
  awaitLoreInvokeMock.mock.calls.filter(
    ([options]: [AwaitLoreInvokeOptions<unknown>]) =>
      options.args.loreLibCall === "authLoginInteractive"
  ).length;

const makeStore = () =>
  configureStore({
    reducer: {
      alertBanners: alertBannersReducer,
      repositories: repositoriesReducer,
    },
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware({ serializableCheck: false }).concat(
        backgroundFailureMiddleware,
        signedOutAlertMiddleware
      ),
  });

// The exact arg refreshRepositoryStatusMiddleware dispatches after a commit.
const postCommitRefresh = () =>
  loreLoadRepository({
    path: REPO_PATH,
    background: true,
    statusArgs: { staged: true, checkDirty: true },
  });

const alertIds = (store: ReturnType<typeof makeStore>) =>
  store.getState().alertBanners.alerts.map((alert) => alert.id);

beforeEach(() => {
  loggedIn = false;
  awaitLoreInvokeMock.mockReset();
  fakeLore();
  vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
    repositoryPath: REPO_PATH,
    isLocalOnly: false,
  } as unknown as SliceRepository);
  (globalThis as { window?: unknown }).window ??= {};
  (window as unknown as { api: unknown }).api = {
    normalizeRepositoryPath: (p: string) => Promise.resolve(p),
    loadRepository: () => Promise.resolve(true),
    getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
    loreCancel: vi.fn(),
  };
});

describe("expired token during a background refresh (wired)", () => {
  it("shows a translated sign-in banner instead of opening the browser", async () => {
    const store = makeStore();

    await store.dispatch(postCommitRefresh());

    expect(interactiveLogins()).toBe(0);
    expect(alertIds(store)).toEqual([SIGNED_OUT_ALERT_ID]);
    const [alert] = store.getState().alertBanners.alerts;
    expect(alert.message).toBe(
      i18nInstance.t("backgroundRefresh.banner.signedOut")
    );
    expect(alert.message).not.toBe("backgroundRefresh.banner.signedOut");
  });

  it("never stacks the stale-data banner on top while signed out", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const store = makeStore();

    await store.dispatch(postCommitRefresh());
    vi.setSystemTime(Date.now() + 60_000);
    await store.dispatch(postCommitRefresh());
    vi.setSystemTime(Date.now() + 60_000);
    store.dispatch({
      type: `${loreBranchList.typePrefix}/rejected`,
      meta: { requestId: "r", arg: { path: REPO_PATH, background: true } },
      error: { message: "Disconnected from server" },
    });

    expect(alertIds(store)).toEqual([SIGNED_OUT_ALERT_ID]);
    expect(alertIds(store)).not.toContain(BACKGROUND_FAILURE_ALERT_ID);
    vi.useRealTimers();
  });

  it("signs in from the banner link and clears the banner", async () => {
    const store = makeStore();
    await store.dispatch(postCommitRefresh());

    const link = store.getState().alertBanners.alerts[0].link as ReactElement<{
      onClick: (e: { preventDefault: () => void }) => void;
    }>;
    link.props.onClick({ preventDefault: vi.fn() });

    await vi.waitFor(() =>
      expect(store.getState().repositories.list).not.toEqual({})
    );
    expect(interactiveLogins()).toBe(1);
    expect(alertIds(store)).toEqual([]);
  });

  it("still opens the browser at app launch", async () => {
    const store = makeStore();

    const result = await store.dispatch(
      loreLoadRepository({
        path: REPO_PATH,
        background: true,
        allowInteractiveLogin: true,
      })
    );

    expect(interactiveLogins()).toBe(1);
    expect(result.meta.requestStatus).toBe("fulfilled");
    expect(alertIds(store)).toEqual([]);
  });
});
