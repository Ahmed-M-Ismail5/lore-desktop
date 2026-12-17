// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { configureStore } from "@reduxjs/toolkit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import alertBannersReducer, {
  addAlertBanner,
  removeAlertBanner,
} from "../../slices/alertBannersSlice";
import globalReducer, { initStore } from "../../slices/globalSlice";
import pluginsScreenReducer, {
  closePluginsScreen,
  openPluginsScreen,
  setInstallRunning,
  setPluginRecords,
  stageInstallFiles,
} from "../../slices/pluginsScreenSlice";
import { createPluginsScreenMiddleware } from "../pluginsScreenMiddleware";

import type { IAlertBanner } from "../../slices/alertBannersSlice";
import type { Middleware, UnknownAction } from "@reduxjs/toolkit";
import type {
  PluginMgmtChangedPayload,
  PluginMgmtInstallProgressPayload,
} from "@shared/plugins/pluginManagementIpc";
import type { PluginRecord } from "@shared/plugins/pluginRecord";

// Asserts on the key and its interpolation values rather than the copy, so
// rewording common.json cannot fail these tests.
vi.mock("@renderer/utils/i18n", () => ({
  default: {
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key} ${JSON.stringify(opts)}` : key,
  },
}));

type ChangedListener = (plugins: PluginMgmtChangedPayload) => void;

type ProgressListener = (progress: PluginMgmtInstallProgressPayload) => void;

let dispatchedActions: UnknownAction[] = [];

const makeStore = () => {
  // Records what the store sees, including the middleware's own dispatches,
  // which store.dispatch cannot be spied on to reveal.
  const recorder: Middleware = () => (next) => (action) => {
    dispatchedActions.push(action as UnknownAction);
    return next(action);
  };
  return configureStore({
    reducer: {
      pluginsScreen: pluginsScreenReducer,
      global: globalReducer,
      alertBanners: alertBannersReducer,
    },
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware({ serializableCheck: false }).concat(
        recorder,
        createPluginsScreenMiddleware()
      ),
  });
};

const OBSERVED_TYPES: string[] = [
  setPluginRecords.type,
  addAlertBanner.type,
  removeAlertBanner.type,
];

const observedActionTypes = () =>
  dispatchedActions
    .map((action) => action.type)
    .filter((type) => OBSERVED_TYPES.includes(type));

const addedBanners = (): IAlertBanner[] =>
  dispatchedActions
    .filter((action) => action.type === addAlertBanner.type)
    .map((action) => (action as ReturnType<typeof addAlertBanner>).payload);

const removedBannerIds = (): string[] =>
  dispatchedActions
    .filter((action) => action.type === removeAlertBanner.type)
    .map((action) => (action as ReturnType<typeof removeAlertBanner>).payload);

const devPlugin = (error?: string, id = "beta"): PluginRecord => ({
  id,
  version: "0.0.1",
  source: "dev",
  userDisabled: false,
  phase: null,
  error,
  hasReadme: false,
  needsRestart: false,
});

const ALPHA: PluginRecord = {
  id: "alpha",
  version: "1.0.0",
  source: "user",
  userDisabled: false,
  phase: null,
  hasReadme: false,
  needsRestart: false,
};

let capturedListener: ChangedListener | undefined;
let capturedProgressListener: ProgressListener | undefined;
let unsubscribe: ReturnType<typeof vi.fn>;
let unsubscribeProgress: ReturnType<typeof vi.fn>;
let pluginMgmtList: ReturnType<typeof vi.fn>;
let onPluginMgmtChanged: ReturnType<typeof vi.fn>;
let onPluginMgmtInstallProgress: ReturnType<typeof vi.fn>;
let originalApi: typeof window.api;

beforeEach(() => {
  dispatchedActions = [];
  capturedListener = undefined;
  capturedProgressListener = undefined;
  unsubscribe = vi.fn();
  unsubscribeProgress = vi.fn();
  pluginMgmtList = vi.fn(() => Promise.resolve([]));
  onPluginMgmtChanged = vi.fn((cb: ChangedListener) => {
    capturedListener = cb;
    return unsubscribe;
  });
  onPluginMgmtInstallProgress = vi.fn((cb: ProgressListener) => {
    capturedProgressListener = cb;
    return unsubscribeProgress;
  });
  originalApi = window.api;
  window.api = {
    pluginMgmtList,
    onPluginMgmtChanged,
    onPluginMgmtInstallProgress,
  } as unknown as typeof window.api;
});

afterEach(() => {
  window.api = originalApi;
});

describe("pluginsScreenMiddleware", () => {
  it("replaces records from a change broadcast after initStore", () => {
    const store = makeStore();
    store.dispatch(initStore());

    expect(onPluginMgmtChanged).toHaveBeenCalledTimes(1);

    capturedListener?.([ALPHA]);

    expect(store.getState().pluginsScreen.records).toEqual([ALPHA]);
    expect(store.getState().pluginsScreen.listStatus).toBe("loaded");
  });

  it("drops a previous subscription when initStore fires again", () => {
    const store = makeStore();
    store.dispatch(initStore());
    expect(unsubscribe).not.toHaveBeenCalled();

    store.dispatch(initStore());

    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(onPluginMgmtChanged).toHaveBeenCalledTimes(2);
  });

  it("refetches the list every time the screen opens", async () => {
    const store = makeStore();
    store.dispatch(initStore());

    expect(pluginMgmtList).not.toHaveBeenCalled();

    store.dispatch(openPluginsScreen());
    expect(pluginMgmtList).toHaveBeenCalledTimes(1);

    await vi.waitFor(() =>
      expect(store.getState().pluginsScreen.listStatus).toBe("loaded")
    );

    store.dispatch(openPluginsScreen());
    expect(pluginMgmtList).toHaveBeenCalledTimes(2);
  });

  it("loads without initStore, so no repository is required", () => {
    const store = makeStore();
    store.dispatch(openPluginsScreen());

    expect(pluginMgmtList).toHaveBeenCalledTimes(1);
    expect(store.getState().pluginsScreen.open).toBe(true);
  });

  it("listens for install progress only while the screen is open", () => {
    const store = makeStore();
    expect(onPluginMgmtInstallProgress).not.toHaveBeenCalled();

    store.dispatch(openPluginsScreen());
    expect(onPluginMgmtInstallProgress).toHaveBeenCalledTimes(1);
    expect(unsubscribeProgress).not.toHaveBeenCalled();

    store.dispatch(closePluginsScreen());
    expect(unsubscribeProgress).toHaveBeenCalledTimes(1);

    store.dispatch(closePluginsScreen());
    expect(unsubscribeProgress).toHaveBeenCalledTimes(1);
  });

  // Escape on the overlay mid-install: the reducer drops the close, so the
  // listener has to survive it or the bars freeze on a screen still showing.
  it("keeps listening when a close is refused by a running install", () => {
    const store = makeStore();
    store.dispatch(openPluginsScreen());
    expect(onPluginMgmtInstallProgress).toHaveBeenCalledTimes(1);

    store.dispatch(setInstallRunning(true));
    store.dispatch(closePluginsScreen());

    expect(store.getState().pluginsScreen.open).toBe(true);
    expect(unsubscribeProgress).not.toHaveBeenCalled();

    store.dispatch(setInstallRunning(false));
    store.dispatch(closePluginsScreen());

    expect(store.getState().pluginsScreen.open).toBe(false);
    expect(unsubscribeProgress).toHaveBeenCalledTimes(1);
  });

  it("replaces the progress subscription when the screen reopens", () => {
    const store = makeStore();
    store.dispatch(openPluginsScreen());
    store.dispatch(openPluginsScreen());

    expect(unsubscribeProgress).toHaveBeenCalledTimes(1);
    expect(onPluginMgmtInstallProgress).toHaveBeenCalledTimes(2);
  });

  // A listener built against the previous store would keep dispatching into
  // it, so re-initialising drops it rather than waiting for a close.
  it("drops the progress subscription when initStore fires again", () => {
    const store = makeStore();
    store.dispatch(openPluginsScreen());
    expect(onPluginMgmtInstallProgress).toHaveBeenCalledTimes(1);

    store.dispatch(initStore());

    expect(unsubscribeProgress).toHaveBeenCalledTimes(1);
    // Progress belongs to the open screen, so nothing re-subscribes until it
    // opens again — and that open finds no handle left to unsubscribe.
    expect(onPluginMgmtInstallProgress).toHaveBeenCalledTimes(1);

    store.dispatch(openPluginsScreen());

    expect(onPluginMgmtInstallProgress).toHaveBeenCalledTimes(2);
    expect(unsubscribeProgress).toHaveBeenCalledTimes(1);
  });

  it("routes progress events to the staged item and drops unknown ids", () => {
    const store = makeStore();
    store.dispatch(openPluginsScreen());
    store.dispatch(
      stageInstallFiles([
        {
          installId: "i1",
          path: "/tmp/a.zip",
          fileName: "a.zip",
          size: 1,
          origin: "drop",
        },
      ])
    );

    capturedProgressListener?.({
      installId: "i1",
      phase: "extracting",
      percent: 42,
    });
    const [item] = store.getState().pluginsScreen.install.items;
    expect(item.phase).toBe("extracting");
    expect(item.percent).toBe(42);

    const before = store.getState();
    capturedProgressListener?.({
      installId: "ghost",
      phase: "failed",
      message: "nope",
    });
    expect(store.getState()).toBe(before);
  });

  describe("dev reload failures", () => {
    it("banners a failed dev reload while the screen is closed", () => {
      const store = makeStore();
      store.dispatch(initStore());

      capturedListener?.([devPlugin("boom")]);

      const banners = addedBanners();
      expect(banners).toHaveLength(1);
      const [banner] = banners;
      expect(banner.id).toBe("plugin-dev-reload:beta");
      expect(banner.status).toBe("critical");
      expect(String(banner.message)).toContain("plugins.devReloadFailed");
      expect(String(banner.message)).toContain("beta");
      expect(String(banner.message)).toContain("boom");
      // The banner is extra, not a substitute: the row keeps the error for
      // whenever the screen is opened.
      expect(store.getState().pluginsScreen.records[0].error).toBe("boom");
      expect(observedActionTypes()).toEqual([
        setPluginRecords.type,
        addAlertBanner.type,
      ]);
    });

    it("stays quiet when a later snapshot repeats the same error", () => {
      makeStore().dispatch(initStore());

      capturedListener?.([devPlugin("boom")]);
      capturedListener?.([devPlugin("boom")]);

      expect(addedBanners()).toHaveLength(1);
      expect(observedActionTypes()).toEqual([
        setPluginRecords.type,
        addAlertBanner.type,
        setPluginRecords.type,
      ]);
    });

    it("replaces the banner when the error message changes", () => {
      const store = makeStore();
      store.dispatch(initStore());

      capturedListener?.([devPlugin("boom")]);
      capturedListener?.([devPlugin("worse")]);

      const messages = addedBanners().map((banner) => String(banner.message));
      expect(messages).toHaveLength(2);
      expect(messages[1]).toContain("worse");
      // The order is contract, not implementation detail: addAlertBanner
      // dedupes by id, so without the removal first the new message is
      // silently dropped.
      expect(observedActionTypes()).toEqual([
        setPluginRecords.type,
        addAlertBanner.type,
        setPluginRecords.type,
        removeAlertBanner.type,
        addAlertBanner.type,
      ]);
      const { alerts } = store.getState().alertBanners;
      expect(alerts).toHaveLength(1);
      expect(String(alerts[0].message)).toContain("worse");
    });

    it("clears the banner once the dev plugin reloads cleanly", () => {
      const store = makeStore();
      store.dispatch(initStore());
      capturedListener?.([devPlugin("boom")]);

      capturedListener?.([devPlugin()]);

      expect(removedBannerIds()).toEqual(["plugin-dev-reload:beta"]);
      expect(store.getState().alertBanners.alerts).toEqual([]);
    });

    it("clears the banner when the dev plugin leaves the snapshot", () => {
      const store = makeStore();
      store.dispatch(initStore());
      capturedListener?.([devPlugin("boom")]);

      capturedListener?.([ALPHA]);

      expect(removedBannerIds()).toEqual(["plugin-dev-reload:beta"]);
      expect(store.getState().alertBanners.alerts).toEqual([]);
    });

    it("clears the banner when the id returns as a non-dev record", () => {
      const store = makeStore();
      store.dispatch(initStore());
      capturedListener?.([devPlugin("boom")]);

      capturedListener?.([{ ...ALPHA, id: "beta", error: "install broke" }]);

      expect(removedBannerIds()).toEqual(["plugin-dev-reload:beta"]);
      expect(store.getState().alertBanners.alerts).toEqual([]);

      // The entry went with the banner, so a later dev failure is news again.
      capturedListener?.([devPlugin("boom")]);
      expect(addedBanners()).toHaveLength(2);
    });

    it("clears only the banner of the dev plugin that recovered", () => {
      const store = makeStore();
      store.dispatch(initStore());
      capturedListener?.([devPlugin("boom"), devPlugin("bang", "gamma")]);
      expect(addedBanners()).toHaveLength(2);

      capturedListener?.([devPlugin(), devPlugin("bang", "gamma")]);

      expect(removedBannerIds()).toEqual(["plugin-dev-reload:beta"]);
      const { alerts } = store.getState().alertBanners;
      expect(alerts.map((alert) => alert.id)).toEqual([
        "plugin-dev-reload:gamma",
      ]);
    });

    it("clears orphaned dev banners when initStore fires again", () => {
      const store = makeStore();
      store.dispatch(initStore());
      capturedListener?.([devPlugin("boom")]);
      store.dispatch(
        addAlertBanner({ id: "unrelated", status: "warning", message: "keep" })
      );
      // Only what the second initStore causes is under test.
      dispatchedActions = [];

      store.dispatch(initStore());

      expect(removedBannerIds()).toEqual(["plugin-dev-reload:beta"]);
      const { alerts } = store.getState().alertBanners;
      expect(alerts.map((alert) => alert.id)).toEqual(["unrelated"]);
    });

    it("leaves a dismissed banner alone when the error clears", () => {
      const store = makeStore();
      store.dispatch(initStore());
      capturedListener?.([devPlugin("boom")]);
      // The dismissal is a dispatch of its own; drop it so the assertions see
      // only what the next snapshot causes.
      store.dispatch(removeAlertBanner("plugin-dev-reload:beta"));
      dispatchedActions = [];

      capturedListener?.([devPlugin()]);

      expect(observedActionTypes()).toEqual([setPluginRecords.type]);
    });

    it("banners again after the error clears and returns", () => {
      makeStore().dispatch(initStore());

      capturedListener?.([devPlugin("boom")]);
      capturedListener?.([devPlugin()]);
      capturedListener?.([devPlugin("boom")]);

      expect(addedBanners()).toHaveLength(2);
    });

    it("leaves the error to the row while the screen is open", () => {
      const store = makeStore();
      store.dispatch(initStore());
      store.dispatch(openPluginsScreen());

      capturedListener?.([devPlugin("boom")]);

      expect(store.getState().pluginsScreen.records).toEqual([
        devPlugin("boom"),
      ]);
      expect(addedBanners()).toEqual([]);
    });

    // Already reported on the row, so closing the screen is not new news.
    it("does not re-banner a failure seen while the screen was open", () => {
      const store = makeStore();
      store.dispatch(initStore());
      store.dispatch(openPluginsScreen());
      capturedListener?.([devPlugin("boom")]);

      store.dispatch(closePluginsScreen());
      capturedListener?.([devPlugin("boom")]);

      expect(addedBanners()).toEqual([]);
    });

    // An installed plugin's failure is a state, not a reload event.
    it("ignores errors on records that are not dev-sourced", () => {
      makeStore().dispatch(initStore());

      capturedListener?.([{ ...ALPHA, error: "boom" }]);

      expect(addedBanners()).toEqual([]);
      expect(observedActionTypes()).toEqual([setPluginRecords.type]);
    });
  });
});
