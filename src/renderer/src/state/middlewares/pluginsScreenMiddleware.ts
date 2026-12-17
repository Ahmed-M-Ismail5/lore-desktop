// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { type Middleware, type MiddlewareAPI } from "@reduxjs/toolkit";
import i18nInstance from "@renderer/utils/i18n";

import { loadPlugins } from "../actions/pluginsManagement";
import { addAlertBanner, removeAlertBanner } from "../slices/alertBannersSlice";
import { initStore } from "../slices/globalSlice";
import {
  closePluginsScreen,
  installProgress,
  openPluginsScreen,
  setPluginRecords,
} from "../slices/pluginsScreenSlice";

import type { AppDispatch, RootState } from "../store";
import type {
  PluginMgmtChangedPayload,
  PluginMgmtInstallProgressPayload,
} from "@shared/plugins/pluginManagementIpc";

const DEV_RELOAD_BANNER_PREFIX = "plugin-dev-reload:";

const devReloadBannerId = (pluginId: string) =>
  `${DEV_RELOAD_BANNER_PREFIX}${pluginId}`;

const isBannerShowing = (state: RootState, bannerId: string): boolean =>
  state.alertBanners.alerts.some((alert) => alert.id === bannerId);

export const createPluginsScreenMiddleware = (): Middleware => {
  let pluginsChangedUnsubscribe: (() => void) | null = null;
  let installProgressUnsubscribe: (() => void) | null = null;

  // Last reported error per dev plugin, so a snapshot repeating a failure the
  // user has already been told about stays quiet. Null-prototype: plugin ids
  // come from manifests on disk, and one named `__proto__` or `toString` would
  // otherwise poison the lookup.
  let reportedDevErrors: Record<string, string> = Object.create(null);

  // Dropping the map alone would orphan any banner still showing: with no entry
  // left to reconcile it, no later snapshot could ever remove it. The two have
  // to go together.
  const forgetDevReloadFailures = (
    storeApi: MiddlewareAPI<AppDispatch, RootState>
  ) => {
    reportedDevErrors = Object.create(null);

    for (const alert of storeApi.getState().alertBanners.alerts) {
      if (alert.id.startsWith(DEV_RELOAD_BANNER_PREFIX)) {
        storeApi.dispatch(removeAlertBanner(alert.id));
      }
    }
  };

  // A dev plugin reloads on every file change, so a failed reload is news the
  // user never asked for. While the screen is open the row carries `error` and
  // is the surface; closed, the failure would vanish silently, so it gets a
  // banner instead. The reported-error map is updated whichever way, so a
  // failure first seen on the row does not banner again the moment the screen
  // closes and an identical snapshot arrives.
  const reportDevReloadFailures = (
    storeApi: MiddlewareAPI<AppDispatch, RootState>,
    plugins: PluginMgmtChangedPayload
  ) => {
    const screenOpen = storeApi.getState().pluginsScreen.open;

    for (const record of plugins) {
      if (record.source !== "dev" || !record.error) continue;
      if (reportedDevErrors[record.id] === record.error) continue;
      reportedDevErrors[record.id] = record.error;

      if (screenOpen) continue;

      const bannerId = devReloadBannerId(record.id);
      // addAlertBanner dedupes by id, so the banner carrying the superseded
      // message has to go before the new one can land.
      if (isBannerShowing(storeApi.getState(), bannerId)) {
        storeApi.dispatch(removeAlertBanner(bannerId));
      }
      storeApi.dispatch(
        addAlertBanner({
          id: bannerId,
          status: "critical",
          message: i18nInstance.t("plugins.devReloadFailed", {
            id: record.id,
            message: record.error,
          }),
        })
      );
    }

    // A plugin whose error cleared, that left the snapshot, or that came back as
    // an installed one sharing the name is no longer this banner's failure: the
    // entry goes so the next failure reports again, and the banner goes with it —
    // a "failed to reload" left standing after the fix landed reads as a plugin
    // still broken. Guarded, because removeAlertBanner reassigns the alerts array
    // whether or not it matched, so one the user already dismissed would cost a
    // re-render for nothing.
    for (const pluginId of Object.keys(reportedDevErrors)) {
      const stillFailing = plugins.some(
        (record) =>
          record.id === pluginId && record.source === "dev" && record.error
      );
      if (stillFailing) continue;
      delete reportedDevErrors[pluginId];

      const bannerId = devReloadBannerId(pluginId);
      if (isBannerShowing(storeApi.getState(), bannerId)) {
        storeApi.dispatch(removeAlertBanner(bannerId));
      }
    }
  };

  return (storeApi: MiddlewareAPI<AppDispatch, RootState>) => {
    return (next) => (unknownAction) => {
      const action = unknownAction as { type: string; payload: unknown };
      next(action);

      if (initStore.match(action)) {
        if (pluginsChangedUnsubscribe) {
          pluginsChangedUnsubscribe();
        }
        // The progress listener closes over the store it was built against, so
        // one surviving a re-initialisation would keep dispatching into the old
        // store until the screen next opened. Nothing re-subscribes here: the
        // open screen owns that listener.
        if (installProgressUnsubscribe) {
          installProgressUnsubscribe();
          installProgressUnsubscribe = null;
        }
        forgetDevReloadFailures(storeApi);

        pluginsChangedUnsubscribe = window.api.onPluginMgmtChanged(
          (plugins: PluginMgmtChangedPayload) => {
            storeApi.dispatch(setPluginRecords(plugins));
            reportDevReloadFailures(storeApi, plugins);
          }
        );
      }

      // Refetch on every open: plugin state can change while the screen is
      // closed, and this path must work with no repository loaded. Progress
      // is only listened to while the screen is open: installs are started
      // from its modal, and the slice drops ids it is not tracking anyway.
      if (openPluginsScreen.match(action)) {
        storeApi.dispatch(loadPlugins());

        if (installProgressUnsubscribe) {
          installProgressUnsubscribe();
        }
        installProgressUnsubscribe = window.api.onPluginMgmtInstallProgress(
          (progress: PluginMgmtInstallProgressPayload) => {
            storeApi.dispatch(installProgress(progress));
          }
        );
      }

      // Read back through next(action): the reducer refuses to close while the
      // install queue runs, so a close request is not a close. Tearing down the
      // progress listener anyway would freeze the bars on a screen that stayed
      // open — Escape on the overlay mid-install is exactly that case.
      if (
        closePluginsScreen.match(action) &&
        !storeApi.getState().pluginsScreen.open &&
        installProgressUnsubscribe
      ) {
        installProgressUnsubscribe();
        installProgressUnsubscribe = null;
      }
    };
  };
};

export const pluginsScreenMiddleware = createPluginsScreenMiddleware();
