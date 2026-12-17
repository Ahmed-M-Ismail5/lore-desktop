// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { type Middleware, type MiddlewareAPI } from "@reduxjs/toolkit";
import i18nInstance from "@renderer/utils/i18n";
import { isWouldBlockError } from "@renderer/utils/wouldBlockError";
import { isRepositoryNotLoadedError } from "@shared/loreErrors";

import {
  type BackgroundFailureTracker,
  createBackgroundFailureTracker,
} from "./backgroundFailureTracker";
import {
  isMetadataMissingAlertShowing,
  REPOSITORY_METADATA_MISSING_ALERT_ID,
} from "./repositoryMetadataMissingAlertMiddleware";
import { isSignedOutAlertShowing } from "./signedOutAlertMiddleware";
import { NOT_AUTHENTICATED_ERROR_NAME } from "../actions/authResult";
import { loreCheckRepositoryServer } from "../actions/loreCheckRepositoryServer";
import { loreLoadRepository } from "../actions/loreLoadRepository";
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
  meta?: {
    arg?: {
      background?: boolean;
      path?: string;
      localStatus?: boolean;
      statusArgs?: { paths?: string[] };
    };
  };
  error?: { name?: string; message?: string };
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

// Tracked apart so a success of one kind never clears the other's failures: a
// local read never reaches the server, and a reachable server says nothing
// about a local refresh that keeps failing on a lock or disk error.
type FailureCause = "local" | "server";

interface BackgroundOutcome {
  isFulfilled: boolean;
  cause: FailureCause;
  path?: string;
  error?: { name?: string; message?: string };
  payload?: unknown;
}

const isLoadRepositoryAction = (type: string): boolean =>
  type.startsWith(`${loreLoadRepository.typePrefix}/`);

// fs-watcher reads stay unmarked so their failures never warn, but their
// success refreshes the tree just the same, so it clears local failures too.
// A path-scoped read (e.g. after staging one file) leaves the rest of the tree
// unrefreshed, so only a whole-repository read counts. Empty paths means whole
// repository, matching the dispatchers and repositoriesSlice's scoped merge.
const isLocalLoadRecovery = (action: unknown): action is BackgroundAction => {
  const candidate = action as BackgroundAction;
  return (
    candidate?.type === `${loreLoadRepository.typePrefix}/fulfilled` &&
    Boolean(candidate.meta?.arg?.localStatus) &&
    !candidate.meta?.arg?.statusArgs?.paths?.length
  );
};

const toBackgroundOutcome = (
  action: unknown
): BackgroundOutcome | undefined => {
  if (loreCheckRepositoryServer.fulfilled.match(action)) {
    const { path, outcome } = action.payload;
    // Signed out and refused say nothing about freshness.
    if (outcome === "reachable") {
      return { isFulfilled: true, cause: "server", path };
    }
    if (outcome === "unreachable") {
      return { isFulfilled: false, cause: "server", path };
    }
    return undefined;
  }
  if (isLocalLoadRecovery(action)) {
    return { isFulfilled: true, cause: "local", path: action.meta?.arg?.path };
  }
  if (!isBackgroundLoreAction(action)) return undefined;
  // Remote status, branch list and revision history calls can all succeed with
  // the server unreachable, so only a reachable check clears server failures;
  // successful whole-repository local loads were taken by isLocalLoadRecovery
  // above, and path-scoped ones are ignored here.
  if (!action.type.endsWith("/rejected")) return undefined;
  return {
    isFulfilled: false,
    cause:
      isLoadRepositoryAction(action.type) && action.meta?.arg?.localStatus
        ? "local"
        : "server",
    path: action.meta?.arg?.path,
    error: action.error,
    payload: action.payload,
  };
};

const isWarningShowing = (state: RootState): boolean =>
  state.alertBanners.alerts.some(
    (alert) => alert.id === BACKGROUND_FAILURE_ALERT_ID
  );

export const backgroundFailureMiddleware: Middleware = (
  storeApi: MiddlewareAPI<AppDispatch, RootState>
) => {
  const trackers: Record<FailureCause, BackgroundFailureTracker> = {
    local: createBackgroundFailureTracker(),
    server: createBackgroundFailureTracker(),
  };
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

    const outcome = toBackgroundOutcome(action);
    if (!outcome) return result;
    const { isFulfilled, cause } = outcome;

    // A branch or repository switch cancels in-flight reads; a superseded read
    // gives no verdict on freshness, so counting it would banner stale data on
    // ordinary branch switching. Not a reset either — silence is not success.
    // "superseded" is loreLoadRepository's rejectWithValue equivalent for the
    // same case — it carries no error.name, since it's not a thrown abort.
    if (
      !isFulfilled &&
      (outcome.error?.name === "AbortError" || outcome.payload === "superseded")
    ) {
      return result;
    }

    // A refused noBlock read says nothing about freshness; the caller retries.
    if (!isFulfilled && isWouldBlockError(outcome.error)) return result;

    // Main refuses work for a repository that is no longer loaded; that is a
    // stale refresh outliving its repository, not stale data on screen.
    if (!isFulfilled && isRepositoryNotLoadedError(outcome.error?.message)) {
      return result;
    }

    // Signed out isn't stale data; signedOutAlertMiddleware owns that banner.
    if (!isFulfilled && outcome.error?.name === NOT_AUTHENTICATED_ERROR_NAME) {
      return result;
    }

    // A refresh can outlive a repo switch; its verdict is about the old repo —
    // its failure would banner the new repo, its success would clear a warning
    // the new repo earned. Dispatchers pass the state-canonical path, so
    // equality is exact.
    const repository = lastLoadedRepositorySelector(storeApi.getState());
    if (!repository || outcome.path !== repository.repositoryPath) {
      return result;
    }

    // Accepted limit: one tracked path, so leaving a repo and returning drops
    // the rounds it had counted. Returning re-reads the repo, so a still-failing
    // one just starts counting again — the warning arrives a round late rather
    // than never. Per-repo trackers would need eviction to avoid growing for the
    // session, which buys little for a switch-away-and-back inside the window.
    if (trackedPath !== repository.repositoryPath) {
      trackedPath = repository.repositoryPath;
      trackers.local.reset();
      trackers.server.reset();
    }

    if (isFulfilled) {
      trackers[cause].reset();
      const otherCause: FailureCause = cause === "local" ? "server" : "local";
      if (trackers[otherCause].hasReachedThreshold()) return result;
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
      trackers[cause].recordFailure(Date.now()) &&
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
