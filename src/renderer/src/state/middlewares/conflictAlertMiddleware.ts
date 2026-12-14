// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { Link } from "@epicgames/eds-react";
import { type Middleware, type MiddlewareAPI } from "@reduxjs/toolkit";
import i18nInstance from "@renderer/utils/i18n";
import { getStatusFilesSummary } from "@renderer/utils/statusFilesSummary";
import {
  buildConflictsUrl,
  matchRepositoryPath,
  safeDecode,
} from "@renderer/utils/urlHelpers";
import React from "react";
import { LOCATION_CHANGE, push } from "redux-first-history";

import { loreLoadRepository } from "../actions/loreLoadRepository";
import { isLoadOfOpenRepository } from "../selectors/isLoadOfOpenRepository";
import { lastLoadedRepositorySelectedFileStatusSelector } from "../selectors/lastLoadedRepositorySelectedFileStatusSelector";
import { lastLoadedRepositoryIdSelector } from "../selectors/lastLoadedRepositorySelector";
import { addAlertBanner, removeAlertBanner } from "../slices/alertBannersSlice";

import type { SliceRepository } from "../slices/repositoriesSlice";
import type { AppDispatch, RootState } from "../store";
import type { LinkProps } from "@epicgames/eds-react";
import type { ReactElement } from "react";

export const conflictAlertMiddleware: Middleware = (
  storeApi: MiddlewareAPI<AppDispatch, RootState>
) => {
  // Per-repo previous conflict count; banner fires only on 0 -> N transition.
  // Null-prototype because keys are user-controlled repo ids.
  const previousConflictCounts: Record<string, number> = Object.create(null);

  const conflictAlertPrefix = "sync-conflicts-";

  // Approximates (not exactly) FilesTreeFileConnected's isConflictView, which
  // also gates on the conflict content having loaded.
  const isViewingConflictFor = (repositoryId: string) => {
    const state = storeApi.getState();
    if (lastLoadedRepositoryIdSelector(state) !== repositoryId) return false;
    return Boolean(
      lastLoadedRepositorySelectedFileStatusSelector(state)?.flagConflict
    );
  };

  return (next) => async (unknownAction) => {
    const action = unknownAction as { type: string; payload: unknown };
    next(action);

    // Clear conflict banners when leaving in-repo routes (singular
    // "/repository/"; list is plural "/repositories/"). Reset the count so
    // the banner re-fires on reopen.
    if (action.type === LOCATION_CHANGE) {
      const pathname = storeApi.getState().router.location?.pathname ?? "";
      if (!pathname.startsWith("/repository/")) {
        for (const alert of storeApi.getState().alertBanners.alerts) {
          if (alert.id.startsWith(conflictAlertPrefix)) {
            storeApi.dispatch(removeAlertBanner(alert.id));
            const repositoryId = alert.id.slice(conflictAlertPrefix.length);
            delete previousConflictCounts[repositoryId];
          }
        }
        return;
      }

      // From the route, not the last-loaded repo — mid repo-switch that'd
      // still be the previous repo's id.
      const repositoryId = safeDecode(
        matchRepositoryPath(pathname)?.params.repositoryId
      );
      if (repositoryId && isViewingConflictFor(repositoryId)) {
        storeApi.dispatch(
          removeAlertBanner(`${conflictAlertPrefix}${repositoryId}`)
        );
        // Reset so the banner can re-fire after the user leaves; the guard
        // above stops it re-firing while still here.
        previousConflictCounts[repositoryId] = 0;
      }
      return;
    }

    if (loreLoadRepository.fulfilled.match(action)) {
      const fulfilled = action as ReturnType<
        typeof loreLoadRepository.fulfilled
      >;
      // Loads of another repository (import, clone) skip count tracking too,
      // so its later real open still sees the genuine 0 -> N transition.
      if (!isLoadOfOpenRepository(storeApi.getState(), fulfilled)) {
        return;
      }

      const repository = action.payload as SliceRepository;
      const repositoryId = repository.id;

      const conflictFiles = getStatusFilesSummary(
        repository.statusFiles
      ).conflictFiles;
      const currentCount = conflictFiles.length;
      const previousCount = previousConflictCounts[repositoryId] ?? 0;
      const alertId = `sync-conflicts-${repositoryId}`;

      if (
        currentCount > 0 &&
        previousCount === 0 &&
        !isViewingConflictFor(repositoryId)
      ) {
        storeApi.dispatch(
          addAlertBanner({
            id: alertId,
            status: "warning",
            message: i18nInstance.t("conflicts.banner.detected", {
              count: currentCount,
            }),
            link: React.createElement(
              Link,
              {
                onClick: (e: React.MouseEvent) => {
                  e.preventDefault();
                  storeApi.dispatch(removeAlertBanner(alertId));
                  storeApi.dispatch(push(buildConflictsUrl(repositoryId)));
                },
              },
              i18nInstance.t("conflicts.resolve")
            ) as ReactElement<LinkProps>,
          })
        );
      } else if (currentCount === 0 && previousCount > 0) {
        storeApi.dispatch(removeAlertBanner(alertId));
      }

      previousConflictCounts[repositoryId] = currentCount;
    }
  };
};
