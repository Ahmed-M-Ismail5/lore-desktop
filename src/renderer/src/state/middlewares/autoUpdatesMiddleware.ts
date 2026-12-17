// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { Link } from "@epicgames/eds-react";
import { type Middleware, type MiddlewareAPI } from "@reduxjs/toolkit";
import i18nInstance from "@renderer/utils/i18n";
import React from "react";

import { addAlertBanner, removeAlertBanner } from "../slices/alertBannersSlice";
import { initStore } from "../slices/globalSlice";
import {
  setCurrentVersion,
  setUpdateStatus,
  setChangelog,
  openUpdatesModal,
} from "../slices/updatesSlice";

import type { AppDispatch, RootState } from "../store";
import type { LinkProps } from "@epicgames/eds-react";
import type { UpdateStatus } from "@shared/autoUpdater";
import type { ReactElement } from "react";

let updateStatusUnsubscribe: (() => void) | null = null;
let notifiedUpdateVersion: string | null = null;
const UPDATE_ALERT_ID = "app-update-ready";

const showUpdateAlert = (
  dispatch: AppDispatch,
  messageKey: string,
  linkKey: string,
  version: string
): void => {
  dispatch(
    addAlertBanner({
      id: UPDATE_ALERT_ID,
      status: "informational",
      message: i18nInstance.t(messageKey, { version }),
      link: React.createElement(
        Link,
        {
          onClick: () => {
            dispatch(openUpdatesModal());
            dispatch(removeAlertBanner(UPDATE_ALERT_ID));
          },
        },
        i18nInstance.t(linkKey)
      ) as ReactElement<LinkProps>,
    })
  );
};

export const autoUpdatesMiddleware: Middleware = (
  storeApi: MiddlewareAPI<AppDispatch, RootState>
) => {
  return (next) => (unknownAction) => {
    const action = unknownAction as { type: string; payload: unknown };
    next(action);

    if (initStore.match(action)) {
      (async () => {
        try {
          const version = await window.api.getAppVersion();
          storeApi.dispatch(setCurrentVersion(version));
        } catch (error) {
          console.error("Failed to get app version:", error);
        }

        try {
          const changelog = await window.api.getChangelog();
          storeApi.dispatch(setChangelog(changelog));
        } catch (error) {
          console.error("Failed to load changelog:", error);
        }

        try {
          const pendingVersion = await window.api.getPendingUpdate();
          if (pendingVersion) {
            storeApi.dispatch(
              setUpdateStatus({ status: "ready", version: pendingVersion })
            );
            notifiedUpdateVersion = pendingVersion;
            showUpdateAlert(
              storeApi.dispatch,
              "updates.snackbar.ready",
              "updates.snackbar.install",
              pendingVersion
            );
          }
        } catch (error) {
          console.error("Failed to check for pending update:", error);
        }
      })();

      if (updateStatusUnsubscribe) {
        updateStatusUnsubscribe();
      }

      updateStatusUnsubscribe = window.api.onUpdateStatus(
        (status: UpdateStatus) => {
          storeApi.dispatch(setUpdateStatus(status));
          if (status.version && status.version !== notifiedUpdateVersion) {
            if (status.status === "available") {
              notifiedUpdateVersion = status.version;
              showUpdateAlert(
                storeApi.dispatch,
                "updates.snackbar.available",
                "updates.snackbar.download",
                status.version
              );
            } else if (status.status === "ready") {
              notifiedUpdateVersion = status.version;
              showUpdateAlert(
                storeApi.dispatch,
                "updates.snackbar.ready",
                "updates.snackbar.install",
                status.version
              );
            }
          }
        }
      );
    }
  };
};
