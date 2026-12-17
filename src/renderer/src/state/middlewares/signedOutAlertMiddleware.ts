// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { Link } from "@epicgames/eds-react";
import { type Middleware, type MiddlewareAPI } from "@reduxjs/toolkit";
import { openOperation } from "@renderer/observability/operation";
import { toOperationRef } from "@renderer/observability/operationRefs";
import i18nInstance from "@renderer/utils/i18n";
import React from "react";

import { NOT_AUTHENTICATED_ERROR_NAME } from "../actions/authResult";
import { loreCheckRepositoryServer } from "../actions/loreCheckRepositoryServer";
import { loreLoadRepository } from "../actions/loreLoadRepository";
import { lastLoadedRepositorySelector } from "../selectors/lastLoadedRepositorySelector";
import { addAlertBanner, removeAlertBanner } from "../slices/alertBannersSlice";

import type { AppDispatch, RootState } from "../store";
import type { LinkProps } from "@epicgames/eds-react";
import type { ReactElement } from "react";

export const SIGNED_OUT_ALERT_ID = "background-refresh-signed-out";

export const isSignedOutAlertShowing = (state: RootState): boolean =>
  state.alertBanners.alerts.some((alert) => alert.id === SIGNED_OUT_ALERT_ID);

// Its Sign in link is a user action, so that load may open the browser login.
const showSignedOutBanner = (
  storeApi: MiddlewareAPI<AppDispatch, RootState>,
  repositoryPath: string
) =>
  storeApi.dispatch(
    addAlertBanner({
      id: SIGNED_OUT_ALERT_ID,
      status: "warning",
      message: i18nInstance.t("backgroundRefresh.banner.signedOut"),
      link: React.createElement(
        Link,
        {
          onClick: (e: React.MouseEvent) => {
            e.preventDefault();
            storeApi.dispatch(removeAlertBanner(SIGNED_OUT_ALERT_ID));
            storeApi.dispatch(
              loreLoadRepository({
                path: repositoryPath,
                forceCheckAuth: true,
                operation: toOperationRef(
                  openOperation("backgroundRefresh", "user")
                ),
              })
            );
          },
        },
        i18nInstance.t("backgroundRefresh.banner.signIn")
      ) as ReactElement<LinkProps>,
    })
  );

// A background load skips the browser login so it can't steal focus (ref 23020).
// Without this banner the user would stay signed out with no way back in.
export const signedOutAlertMiddleware: Middleware = (
  storeApi: MiddlewareAPI<AppDispatch, RootState>
) => {
  return (next) => (action) => {
    const result = next(action);

    if (loreCheckRepositoryServer.fulfilled.match(action)) {
      const { path, outcome } = action.payload;
      const state = storeApi.getState();
      if (path !== lastLoadedRepositorySelector(state)?.repositoryPath) {
        return result;
      }
      if (outcome === "reachable" && isSignedOutAlertShowing(state)) {
        storeApi.dispatch(removeAlertBanner(SIGNED_OUT_ALERT_ID));
      } else if (outcome === "notLoggedIn") {
        showSignedOutBanner(storeApi, path);
      }
      return result;
    }

    if (loreLoadRepository.fulfilled.match(action)) {
      const { arg } = (
        action as ReturnType<typeof loreLoadRepository.fulfilled>
      ).meta;
      // An activating load proves the session works, or moved to another repo.
      // Non-activating loads (imports) and local status reads prove nothing.
      if (
        arg.activate !== false &&
        !arg.localStatus &&
        isSignedOutAlertShowing(storeApi.getState())
      ) {
        storeApi.dispatch(removeAlertBanner(SIGNED_OUT_ALERT_ID));
      }
      return result;
    }

    if (!loreLoadRepository.rejected.match(action)) return result;
    const rejected = action as ReturnType<typeof loreLoadRepository.rejected>;
    const { arg } = rejected.meta;
    if (
      !arg.background ||
      rejected.error.name !== NOT_AUTHENTICATED_ERROR_NAME
    ) {
      return result;
    }

    // A refresh that outlived a repo switch says nothing about the open repo.
    const repository = lastLoadedRepositorySelector(storeApi.getState());
    const repositoryPath = repository?.repositoryPath;
    if (!repositoryPath || arg.path !== repositoryPath) return result;

    showSignedOutBanner(storeApi, repositoryPath);

    return result;
  };
};
