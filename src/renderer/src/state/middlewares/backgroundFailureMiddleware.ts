// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { type Middleware, type MiddlewareAPI } from "@reduxjs/toolkit";
import i18nInstance from "@renderer/utils/i18n";
import { isWouldBlockError } from "@renderer/utils/wouldBlockError";

import { createBackgroundFailureTracker } from "./backgroundFailureTracker";
import {
  isMetadataMissingAlertShowing,
  REPOSITORY_METADATA_MISSING_ALERT_ID,
} from "./repositoryMetadataMissingAlertMiddleware";
import { isSignedOutAlertShowing } from "./signedOutAlertMiddleware";
import { NOT_AUTHENTICATED_ERROR_NAME } from "../actions/authResult";
import { lastLoadedRepositorySelector } from "../selectors/lastLoadedRepositorySelector";
import { addAlertBanner, removeAlertBanner } from "../slices/alertBannersSlice";

import type { AppDispatch, RootState } from "../store";

// One shared id, so repeat warnings collapse into the single banner the slice
// already dedupes by id. User-initiated failures keep their per-request banner;
// a background refresh fans out to several calls at once (a sync triggers four),
// which as separate banners would pile up.
export const BACKGROUND_FAILURE_ALERT_ID = "background-refresh-stale";

// A refresh opts in with `background: true`. Never infer it from a missing
// showProgress: seven user-facing screens dispatch these same thunks without it
// and report failures themselves, so a blanket rule would warn twice.
//
// Marked — a failure leaves the UI showing something untrue:
//   refreshRepositoryStatus  tree keeps pre-commit state
//   branchList               a new branch stays missing
//   repositoryMeta           an external commit leaves the tree stale
//   refreshRevisions         a new revision never appears
//
// Deliberately NOT marked:
//   scans              loreRepositoryScan.rejected restores scanState, so the
//                      scan banner returns asking for a retry — its own UI.
//   fs-watcher reads   the watcher refires on the next file change, so a failure
//                      self-heals; warning would nag during editing.

interface BackgroundAction {
  type: string;
  meta?: { arg?: { background?: boolean; path?: string } };
  error?: { name?: string };
  payload?: unknown;
}

const isBackgroundLoreAction = (
  action: unknown
): action is BackgroundAction => {
  const candidate = action as BackgroundAction;
  return (
    typeof candidate?.type === "string" &&
    candidate.type.startsWith("lore/") &&
    Boolean(candidate.meta?.arg?.background)
  );
};

const isWarningShowing = (state: RootState): boolean =>
  state.alertBanners.alerts.some(
    (alert) => alert.id === BACKGROUND_FAILURE_ALERT_ID
  );

export const backgroundFailureMiddleware: Middleware = (
  storeApi: MiddlewareAPI<AppDispatch, RootState>
) => {
  const tracker = createBackgroundFailureTracker();
  // Repo the counted rounds belong to; reset on change so repo A's failed
  // round cannot trip the threshold on repo B's first failure.
  let trackedPath: string | undefined;

  return (next) => (action) => {
    const result = next(action);

    // Removed here, not by that middleware, to keep the import one-way.
    if (
      addAlertBanner.match(action) &&
      action.payload.id === REPOSITORY_METADATA_MISSING_ALERT_ID &&
      isWarningShowing(storeApi.getState())
    ) {
      storeApi.dispatch(removeAlertBanner(BACKGROUND_FAILURE_ALERT_ID));
      return result;
    }

    if (!isBackgroundLoreAction(action)) return result;

    const isFulfilled = action.type.endsWith("/fulfilled");
    if (!isFulfilled && !action.type.endsWith("/rejected")) return result;

    // A branch or repository switch cancels in-flight reads; a superseded read
    // gives no verdict on freshness, so counting it would banner stale data on
    // ordinary branch switching. Not a reset either — silence is not success.
    // "superseded" is loreLoadRepository's rejectWithValue equivalent for the
    // same case — it carries no error.name, since it's not a thrown abort.
    if (
      !isFulfilled &&
      (action.error?.name === "AbortError" || action.payload === "superseded")
    ) {
      return result;
    }

    // A refused noBlock read says nothing about freshness; the caller retries.
    if (!isFulfilled && isWouldBlockError(action.error)) return result;

    // Signed out isn't stale data; signedOutAlertMiddleware owns that banner.
    if (!isFulfilled && action.error?.name === NOT_AUTHENTICATED_ERROR_NAME) {
      return result;
    }

    // A refresh can outlive a repo switch; its verdict is about the old repo —
    // its failure would banner the new repo, its success would clear a warning
    // the new repo earned. Dispatchers pass the state-canonical path, so
    // equality is exact.
    const repository = lastLoadedRepositorySelector(storeApi.getState());
    if (!repository || action.meta?.arg?.path !== repository.repositoryPath) {
      return result;
    }

    // Accepted limit: one tracked path, so leaving a repo and returning drops
    // the rounds it had counted. Returning re-reads the repo, so a still-failing
    // one just starts counting again — the warning arrives a round late rather
    // than never. Per-repo trackers would need eviction to avoid growing for the
    // session, which buys little for a switch-away-and-back inside the window.
    if (trackedPath !== repository.repositoryPath) {
      trackedPath = repository.repositoryPath;
      tracker.reset();
    }

    if (isFulfilled) {
      tracker.reset();
      // removeAlertBanner reassigns the alerts array whether or not it matched,
      // so dispatching on every background success — one per commit, stage, sync
      // and file change — would re-render the banner list each time.
      if (isWarningShowing(storeApi.getState())) {
        storeApi.dispatch(removeAlertBanner(BACKGROUND_FAILURE_ALERT_ID));
      }
      return result;
    }

    // A local-only repo's remote-touching refreshes fail every time by design,
    // so warning would be permanent noise rather than news. The guard above
    // makes this the action's own repo, not a bystander.
    if (repository.isLocalOnly) {
      return result;
    }

    // Signed out or missing .lore: those banners already say why.
    const state = storeApi.getState();
    if (
      tracker.recordFailure(Date.now()) &&
      !isSignedOutAlertShowing(state) &&
      !isMetadataMissingAlertShowing(state)
    ) {
      storeApi.dispatch(
        addAlertBanner({
          id: BACKGROUND_FAILURE_ALERT_ID,
          status: "warning",
          message: i18nInstance.t("backgroundRefresh.banner.stale"),
        })
      );
    }

    return result;
  };
};
